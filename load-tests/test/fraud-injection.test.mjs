import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { PATTERNS, buildSchedule, executePattern, planPatternSteps } = require("../lib/fraud-patterns.cjs");
const { runInjection } = require("../inject-fraud.cjs");
const { evaluateRows, parseManifest } = require("../lib/eval-fraud.cjs");

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function fakeFixture(agentCount = 12, atoCount = 3) {
  const agents = Array.from({ length: agentCount }, (_, i) => ({
    accountId: uuid(1000 + i),
    accountNumber: String(2000000 + i),
    sub: `load-pop-agent-${i + 1}`,
    token: `tok-agent-${i + 1}`,
  }));
  const atoAgents = Array.from({ length: atoCount }, (_, i) => ({
    sub: `load-pop-ato-${i + 1}`,
    token: `tok-ato-${i + 1}`,
    signup: { idCardQr: "qr", phoneNumber: `096600000${i}`, transactionPin: "482915" },
  }));
  return { baseUrl: "http://127.0.0.1:3000", agents, atoAgents, operator: "tok-op" };
}

test("P0-C buildSchedule covers all 6 patterns once in smoke and scales to ~145 transfers in baseline", () => {
  const smoke = buildSchedule({ profile: "smoke", durationSeconds: 120 });
  assert.equal(smoke.length, 6);
  assert.deepEqual([...new Set(smoke.map((j) => j.pattern))].sort(), [...PATTERNS].sort());

  const base = buildSchedule({ profile: "baseline", durationSeconds: 900 });
  const counts = {};
  for (const j of base) counts[j.pattern] = (counts[j.pattern] || 0) + 1;
  assert.deepEqual(counts, {
    VELOCITY_BURST: 15,
    MULE_FANOUT: 7,
    ATO_DRAIN: 3,
    LAYERING_CYCLE: 5,
    SMURF_GATHER: 3,
    PASS_THROUGH: 5,
  });
});

test("P0-C planPatternSteps matches Neo4j alert specs (LAYERING_CYCLE >=95%, SMURF_GATHER 5 mules, PASS_THROUGH +-1%)", () => {
  const { agents } = fakeFixture(20, 3);
  const cycle = planPatternSteps("LAYERING_CYCLE", agents, 0).steps;
  assert.equal(cycle.length, 3);
  assert.equal(cycle[0].from.accountId, cycle[2].to.accountId);
  assert(Number(cycle[1].amount) * 100 >= Number(cycle[0].amount) * 95);
  assert(Number(cycle[2].amount) * 100 >= Number(cycle[1].amount) * 95);

  const smurf = planPatternSteps("SMURF_GATHER", agents, 0).steps;
  assert.equal(smurf.length, 10);
  const mules = new Set(smurf.slice(0, 5).map((s) => s.to.accountId));
  assert.equal(mules.size, 5);
  assert.deepEqual(new Set(smurf.slice(5).map((s) => s.from.accountId)), mules);

  const pt = planPatternSteps("PASS_THROUGH", agents, 0).steps;
  assert.equal(pt.length, 2);
  assert.equal(pt[0].to.accountId, pt[1].from.accountId);
  assert(Math.abs(Number(pt[1].amount) - Number(pt[0].amount)) * 100 <= Number(pt[0].amount));
});

test("P0-C runInjection executes all 6 patterns including mid-run ATO_DRAIN and writes injected.jsonl", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dbs-inj-"));
  try {
    const outFile = join(dir, "injected.jsonl");
    let txSeq = 1;
    const calls = [];
    const fakeCall = async (_base, path, _tok, opts) => {
      calls.push({ path, body: opts?.body });
      if (path === "/v1/customers/me") return { status: 201, json: { id: "cust-1" } };
      if (path === "/v1/accounts") return { status: 201, json: { id: uuid(9000 + txSeq++), accountNumber: "100000000006" } };
      if (path === "/v1/workflow-files") return { status: 201, json: { id: "slip-1" } };
      if (path === "/v1/workflows/counter-deposit/start") return { status: 202, json: { instanceId: uuid(8000 + txSeq++), status: "COMPLETED" } };
      if (path === "/v1/transfers") return { status: 201, json: { status: "COMPLETED", transferId: uuid(txSeq++) } };
      throw new Error(`Unexpected path ${path}`);
    };
    const res = await runInjection({
      fixture: fakeFixture(12, 3),
      outFile,
      runId: "run-1",
      profile: "smoke",
      duration: 120,
      scale: 1,
      stepDelayMs: 1,
      fast: true,
      pin: "482915",
      callFn: fakeCall,
      sleep: async () => {},
    });
    assert.equal(res.instances, 6);
    assert.equal(res.failedSteps, 0);
    // 3 (VELOCITY) + 6 (MULE) + 1 (ATO) + 3 (CYCLE) + 10 (SMURF) + 2 (PASS_THROUGH) = 25 transfers
    assert.equal(res.transfers, 25);
    const entries = parseManifest(readFileSync(outFile, "utf8"));
    assert.equal(entries.length, 6);
    assert(entries.every((e) => e.label === "FRAUD"));
    // Verify ATO_DRAIN opened a fresh account and deposited 13M then drained 12M
    const atoDeposit = calls.find((c) => c.path === "/v1/workflows/counter-deposit/start");
    assert.deepEqual(atoDeposit.body.input, { accountNumber: "100000000006", amount: "13000000", cashCount: "500000:26", payerName: "Load test", payerIdNumber: "000000000000", depositSlip: "slip-1" });
    const atoEntry = entries.find((e) => e.pattern === "ATO_DRAIN");
    assert.equal(atoEntry.steps[0].amount, "12000000");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("counterDeposit stops on a run that did not complete, and on a refused request", async () => {
  const { counterDeposit } = createRequire(import.meta.url)("../lib/counter-deposit.cjs");
  const account = { accountNumber: "100000000006" };
  const slipThen = (answer) => async (_base, path) =>
    path === "/v1/workflow-files" ? { status: 201, json: { id: "slip-1" } } : answer;
  const waiting = slipThen({ status: 202, json: { instanceId: "run-1", status: "WAITING" } });
  await assert.rejects(counterDeposit(waiting, "http://api", "t", account, "150000000", "k"), /run-1 is WAITING/);
  const refused = slipThen({ status: 403, json: { errorCode: "STAFF_NOT_REGISTERED" } });
  await assert.rejects(counterDeposit(refused, "http://api", "t", account, "1000", "k"), /403 STAFF_NOT_REGISTERED/);
});

test("P0-C evaluator (A13): measures t=0, 24h, 168h, graph alerts and separates density-induced (>269 RPS) clean flags", () => {
  const t0 = Date.parse("2026-12-06T00:00:00.000Z");
  const iso = (ms) => new Date(t0 + ms).toISOString();
  const manifestEntries = [
    { pattern: "LAYERING_CYCLE", instance: 0, label: "FRAUD", transferIds: ["tx-inj-1", "tx-inj-2"] },
    { pattern: "ATO_DRAIN", instance: 0, label: "FRAUD", transferIds: ["tx-inj-3"] },
  ];
  const transfers = [
    { id: "tx-inj-1", created_at: iso(1000) },
    { id: "tx-inj-2", created_at: iso(2000) },
    { id: "tx-inj-3", created_at: iso(3000) },
    // 100 clean transfers in normal window (1 flagged -> 10/1000 <= 20/1000 PASS)
    ...Array.from({ length: 100 }, (_, i) => ({ id: `tx-clean-${i}`, created_at: iso(10000 + i * 100) })),
    // 10 clean transfers in density window >269 RPS (5 flagged -> isolated from clean normal rate!)
    ...Array.from({ length: 10 }, (_, i) => ({ id: `tx-dense-${i}`, created_at: iso(600000 + i * 100) })),
  ];
  const decisions = transfers.map((tr) => ({
    transfer_id: tr.id,
    decided_at: new Date(Date.parse(tr.created_at) + 120).toISOString(),
    score: tr.id === "tx-inj-3" ? 72 : 12,
  }));
  const flags = [
    { transfer_id: "tx-inj-3", created_at: iso(3200), score: 72, risk_level: "MEDIUM", source: "MODEL", review_status: "OPEN", ml_mark_hours: 0 },
    { transfer_id: "tx-clean-0", created_at: iso(10300), score: 55, risk_level: "MEDIUM", source: "MODEL", review_status: "OPEN", ml_mark_hours: 0 },
    ...Array.from({ length: 5 }, (_, i) => ({
      transfer_id: `tx-dense-${i}`,
      created_at: iso(600200 + i * 100),
      score: 60,
      risk_level: "MEDIUM",
      source: "MODEL",
      review_status: "OPEN",
      ml_mark_hours: 0,
    })),
  ];
  const delayedScores = [
    {
      transfer_id: "tx-inj-1",
      mark_hours: 24,
      scored_at: iso(1000 + 180_000 + 4000),
      score: 85,
      would_flag: true,
      flag_outcome: "OPENED",
    },
    {
      transfer_id: "tx-inj-1",
      mark_hours: 168,
      scored_at: iso(1000 + 1_260_000 + 6000),
      score: 88,
      would_flag: true,
      flag_outcome: "CONFIRMED",
    },
  ];
  const graphAlerts = [
    { id: 1, pattern: "LAYERING_CYCLE", transfer_ids: ["tx-inj-1", "tx-inj-2"], detected_at: iso(3500), score: 80 },
    { id: 2, pattern: "PASS_THROUGH", transfer_ids: ["tx-clean-1", "tx-clean-2"], detected_at: iso(15000), score: 65 },
  ];

  const report = evaluateRows({
    manifestEntries,
    transfers,
    decisions,
    flags,
    delayedScores,
    graphAlerts,
    mark24Ms: 180_000,
    mark168Ms: 1_260_000,
    densityWindows: [{ from: iso(599000), to: iso(620000) }],
  });

  assert.equal(report.injected.total, 3);
  assert.equal(report.injected.flagged, 1);
  assert.equal(report.injected.flagLagMs.p95, 200);
  assert.equal(report.gates.nfrFrd01FlagP95Under5s, true);
  // Clean normal: 1 / 100 = 10 per 1.000 (PASS); dense window separated (5 / 10 = 500 per 1.000)
  assert.equal(report.clean.normal.total, 100);
  assert.equal(report.clean.normal.flagsPer1000, 10);
  assert.equal(report.gates.nfrFrd02CleanFlagsLe20Per1000, true);
  assert.equal(report.clean.densityInducedAbove269Rps.total, 10);
  assert.equal(report.clean.densityInducedAbove269Rps.flagged, 5);
  // Delayed marks
  assert.equal(report.delayed.mark24.scored, 1);
  assert.equal(report.delayed.mark24.lagMs.p50, 4000);
  assert.equal(report.delayed.mark168.scored, 1);
  assert.equal(report.delayed.mark168.lagMs.p50, 6000);
  // Graph alerts
  assert.equal(report.graphAlerts.matched, 1);
  assert.equal(report.graphAlerts.outsideManifest, 1);
  assert.equal(report.graphAlerts.lagMs.p50, 1500);
});

test("P0-C executePattern never mixes clean customers into agent pools", async () => {
  const fixture = fakeFixture(10, 2);
  const res = await executePattern({
    pattern: "VELOCITY_BURST",
    instance: 0,
    fixture,
    cursor: 0,
    atoCursor: 0,
    runId: "r1",
    pin: "482915",
    call: async () => ({ status: 201, json: { status: "COMPLETED", transferId: uuid(55) } }),
    sleep: async () => {},
    stepDelayMs: 0,
  });
  const agentIds = new Set(fixture.agents.map((a) => a.accountId));
  assert(res.record.steps.every((s) => agentIds.has(s.fromAccountId) && agentIds.has(s.toAccountId)));
});
