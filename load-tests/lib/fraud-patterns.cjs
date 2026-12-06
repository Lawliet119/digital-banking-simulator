"use strict";
/**
 * P0-C (docs/plans/2026-12-05-load-scenarios-v2.md §2, A13):
 * Builds and executes the 6 behavioral fraud patterns exclusively from the dedicated `agents` and
 * deferred `atoAgents` pools (never clean customers), writing a ground-truth manifest `injected.jsonl`.
 * Does NOT touch `load-tests/fraud-dataset/`.
 */
const { randomUUID } = require("node:crypto");

const PATTERNS = [
  "VELOCITY_BURST",
  "MULE_FANOUT",
  "ATO_DRAIN",
  "LAYERING_CYCLE",
  "SMURF_GATHER",
  "PASS_THROUGH",
];

/** Default counts per 15-minute 120 RPS plateau (§2 table: ~145 transfers). */
const BASELINE_120_COUNTS = {
  VELOCITY_BURST: 15,
  MULE_FANOUT: 7,
  ATO_DRAIN: 3,
  LAYERING_CYCLE: 5,
  SMURF_GATHER: 3,
  PASS_THROUGH: 5,
};

/** KB-00 smoke: each of the 6 patterns once (§4 KB-00). */
const SMOKE_COUNTS = {
  VELOCITY_BURST: 1,
  MULE_FANOUT: 1,
  ATO_DRAIN: 1,
  LAYERING_CYCLE: 1,
  SMURF_GATHER: 1,
  PASS_THROUGH: 1,
};

/**
 * Builds a schedule of injection jobs spread across `[0, durationSeconds)` so patterns run
 * concurrently with background load without clumping at t=0.
 */
function buildSchedule({ profile = "smoke", durationSeconds = 120, scale = 1 } = {}) {
  const counts = profile === "smoke" ? SMOKE_COUNTS : BASELINE_120_COUNTS;
  const jobs = [];
  for (const pattern of PATTERNS) {
    const n = Math.max(1, Math.round((counts[pattern] || 0) * scale));
    for (let i = 0; i < n; i += 1) {
      // Spread evenly within [5 %, 80 %] of the run window so all steps finish before k6 stops.
      const frac = n === 1 ? 0.15 + PATTERNS.indexOf(pattern) * 0.1 : 0.05 + (0.75 * i) / (n - 1);
      jobs.push({
        pattern,
        instance: i,
        startOffsetMs: Math.round(durationSeconds * 1000 * frac),
      });
    }
  }
  return jobs.sort((a, b) => a.startOffsetMs - b.startOffsetMs || a.pattern.localeCompare(b.pattern));
}

/**
 * Picks `count` distinct active agents starting at a rotating cursor so consecutive instances
 * use disjoint accounts whenever the agent pool is large enough.
 */
function pickAgents(agents, cursor, count) {
  if (!Array.isArray(agents) || agents.length < count) {
    throw new Error(`Pattern needs ${count} active agents, fixture only has ${agents?.length || 0}`);
  }
  const picked = [];
  for (let i = 0; i < count; i += 1) {
    picked.push(agents[(cursor + i) % agents.length]);
  }
  return picked;
}

/**
 * Defines the transfer plan for one non-ATO pattern instance.
 * Amounts and timing match §2 and `backend/src/modules/risk/graph/neo4j/neo4j-alerts.ts`:
 *  - LAYERING_CYCLE: 5.0M -> 4.9M -> 4.8M (>= 95 % retained at every hop)
 *  - SMURF_GATHER: S -> M1..M5 (1.0M each), then M1..M5 -> D (950k each)
 *  - PASS_THROUGH: A -> R (3.0M), R -> W (2.98M, within +-1 %)
 */
function planPatternSteps(pattern, agents, cursor, { stepDelayMs = 1000 } = {}) {
  switch (pattern) {
    case "VELOCITY_BURST": {
      const [a, b] = pickAgents(agents, cursor, 2);
      return {
        nextCursor: cursor + 2,
        steps: [
          { from: a, to: b, amount: "500000", delayBeforeMs: 0 },
          { from: a, to: b, amount: "600000", delayBeforeMs: stepDelayMs },
          { from: a, to: b, amount: "700000", delayBeforeMs: stepDelayMs },
        ],
      };
    }
    case "MULE_FANOUT": {
      const [a, ...recipients] = pickAgents(agents, cursor, 7);
      return {
        nextCursor: cursor + 7,
        steps: recipients.map((r, i) => ({
          from: a,
          to: r,
          amount: "400000",
          delayBeforeMs: i === 0 ? 0 : stepDelayMs,
        })),
      };
    }
    case "LAYERING_CYCLE": {
      const [a, b, c] = pickAgents(agents, cursor, 3);
      return {
        nextCursor: cursor + 3,
        steps: [
          { from: a, to: b, amount: "5000000", delayBeforeMs: 0 },
          { from: b, to: c, amount: "4900000", delayBeforeMs: stepDelayMs },
          { from: c, to: a, amount: "4800000", delayBeforeMs: stepDelayMs },
        ],
      };
    }
    case "SMURF_GATHER": {
      const [s, m1, m2, m3, m4, m5, d] = pickAgents(agents, cursor, 7);
      const mules = [m1, m2, m3, m4, m5];
      return {
        nextCursor: cursor + 7,
        steps: [
          ...mules.map((m, i) => ({
            from: s,
            to: m,
            amount: "1000000",
            delayBeforeMs: i === 0 ? 0 : Math.max(200, Math.floor(stepDelayMs / 2)),
          })),
          ...mules.map((m) => ({
            from: m,
            to: d,
            amount: "950000",
            delayBeforeMs: Math.max(300, Math.floor(stepDelayMs / 2)),
          })),
        ],
      };
    }
    case "PASS_THROUGH": {
      const [a, r, w] = pickAgents(agents, cursor, 3);
      return {
        nextCursor: cursor + 3,
        steps: [
          { from: a, to: r, amount: "3000000", delayBeforeMs: 0 },
          { from: r, to: w, amount: "2980000", delayBeforeMs: stepDelayMs },
        ],
      };
    }
    default:
      throw new Error(`Unsupported synchronous pattern: ${pattern}`);
  }
}

/**
 * Executes a single pattern instance against `call(baseUrl, path, token, opts)` and returns one
 * manifest record (ground truth `label: "FRAUD"`, `transferIds`, per-step status and timing).
 */
async function executePattern({
  pattern,
  instance,
  fixture,
  cursor,
  atoCursor,
  runId,
  pin,
  call,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  stepDelayMs = 1000,
}) {
  const startedAt = new Date().toISOString();
  const baseUrl = fixture.baseUrl;
  const stepsOut = [];
  const transferIds = [];
  let nextCursor = cursor;
  let nextAtoCursor = atoCursor;

  if (pattern === "ATO_DRAIN") {
    const atoList = fixture.atoAgents || [];
    if (atoCursor >= atoList.length) {
      throw new Error(`Not enough deferred atoAgents for ATO_DRAIN instance ${instance} (have ${atoList.length})`);
    }
    const ato = atoList[atoCursor];
    nextAtoCursor = atoCursor + 1;
    const [recipient] = pickAgents(fixture.agents, cursor, 1);
    nextCursor = cursor + 1;

    // 1. Open brand-new customer + CHECKING account mid-run so account_age_hours ≈ 0 (§5.2)
    const signUp = await call(baseUrl, "/v1/customers/me", ato.token, { method: "POST", body: ato.signup });
    if (![200, 201, 409].includes(signUp.status)) {
      throw new Error(`ATO sign-up failed (${signUp.status})`);
    }
    const opened = await call(baseUrl, "/v1/accounts", ato.token, { method: "POST", body: { type: "CHECKING" } });
    if (opened.status !== 201 || !opened.json?.id) {
      throw new Error(`ATO open CHECKING failed (${opened.status})`);
    }
    const accountId = opened.json.id;
    // 2. Deposit 13.000.000 VND via operator
    const dep = await call(baseUrl, "/v1/operator/deposits", fixture.operator, {
      method: "POST",
      body: { toAccountId: accountId, amount: "13000000" },
      key: `${runId}:inj:ato-dep:${instance}:${randomUUID()}`,
    });
    if (dep.status !== 201) {
      throw new Error(`ATO deposit failed (${dep.status})`);
    }
    // 3. Immediately drain 12.000.000 VND (92.3 % of balance on brand-new account)
    const t0 = Date.now();
    const res = await call(baseUrl, "/v1/transfers", ato.token, {
      method: "POST",
      body: {
        fromAccountId: accountId,
        toAccountId: recipient.accountId,
        amount: "12000000",
        transactionPin: ato.signup?.transactionPin || pin,
      },
      key: `${runId}:inj:${pattern}:${instance}:0`,
    });
    const latencyMs = Date.now() - t0;
    const transferId = res.json?.transferId || null;
    if (res.status === 201 && transferId) transferIds.push(transferId);
    stepsOut.push({
      step: 0,
      fromAccountId: accountId,
      toAccountId: recipient.accountId,
      amount: "12000000",
      status: res.status,
      transferId,
      latencyMs,
      at: new Date().toISOString(),
    });
  } else {
    const planned = planPatternSteps(pattern, fixture.agents, cursor, { stepDelayMs });
    nextCursor = planned.nextCursor;
    for (let i = 0; i < planned.steps.length; i += 1) {
      const s = planned.steps[i];
      if (s.delayBeforeMs > 0) await sleep(s.delayBeforeMs);
      const t0 = Date.now();
      const res = await call(baseUrl, "/v1/transfers", s.from.token, {
        method: "POST",
        body: {
          fromAccountId: s.from.accountId,
          toAccountId: s.to.accountId,
          amount: s.amount,
          transactionPin: pin,
        },
        key: `${runId}:inj:${pattern}:${instance}:${i}`,
      });
      const latencyMs = Date.now() - t0;
      const transferId = res.json?.transferId || null;
      if (res.status === 201 && transferId) transferIds.push(transferId);
      stepsOut.push({
        step: i,
        fromAccountId: s.from.accountId,
        toAccountId: s.to.accountId,
        amount: s.amount,
        status: res.status,
        transferId,
        latencyMs,
        at: new Date().toISOString(),
      });
    }
  }

  return {
    nextCursor,
    nextAtoCursor,
    record: {
      pattern,
      instance,
      label: "FRAUD",
      startedAt,
      finishedAt: new Date().toISOString(),
      transferIds,
      steps: stepsOut,
    },
  };
}

module.exports = {
  PATTERNS,
  BASELINE_120_COUNTS,
  SMOKE_COUNTS,
  buildSchedule,
  pickAgents,
  planPatternSteps,
  executePattern,
};
