"use strict";
/**
 * P0-C evaluator (docs/plans/2026-12-05-load-scenarios-v2.md §2, §3.2, A2, A13):
 * Joins `injected.jsonl` with `transfers`, `risk_decisions`, `fraud_flags`, `delayed_risk_scores`
 * and `graph_alerts`.
 *
 * A13 rule: NEVER hardcode which patterns "must" flag at t = 0 under v7 (one-score model).
 * Ground truth is the label (`FRAUD` vs clean); scores and flags at t = 0 / 24h / 168h are measured.
 * Hard gates checked here are only the spec's KB-02 NFRs:
 *  - clean flag rate <= 20 / 1.000 transfers (NFR-FRD-02), excluding density-induced > 269 RPS (A2);
 *  - time to flag p95 < 5.000 ms (NFR-FRD-01) when flagged count > 0.
 */

const FLAG_SLO_MS = 5000;
const CLEAN_FLAG_RATE_LIMIT_PER_1000 = 20;
const DENSITY_RPS_THRESHOLD = 269;

function toMs(v) {
  if (v instanceof Date) return v.getTime();
  return typeof v === "number" ? v : Date.parse(v);
}

function round(v) {
  return v === null || v === undefined || Number.isNaN(Number(v)) ? null : Math.round(Number(v) * 100) / 100;
}

function pct(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return round(sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo));
}

function stats(values) {
  if (!values.length) return { count: 0, p50: null, p95: null, p99: null, max: null };
  return {
    count: values.length,
    p50: pct(values, 50),
    p95: pct(values, 95),
    p99: pct(values, 99),
    max: round(Math.max(...values)),
  };
}

function parseManifest(text) {
  const entries = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    entries.push(JSON.parse(trimmed));
  }
  return entries;
}

/**
 * Pure evaluation over pre-fetched DB rows and manifest entries so tests run without PostgreSQL.
 */
function evaluateRows({
  manifestEntries,
  transfers,
  decisions,
  flags,
  delayedScores,
  graphAlerts,
  mark24Ms = 180_000,
  mark168Ms = 1_260_000,
  densityWindows = [],
}) {
  const injectedByTx = new Map(); // transferId -> { pattern, instance }
  const patternInstances = new Map(); // pattern -> manifest entries[]
  for (const entry of manifestEntries) {
    (patternInstances.get(entry.pattern) || (() => { const a = []; patternInstances.set(entry.pattern, a); return a; })()).push(entry);
    for (const id of entry.transferIds || []) {
      injectedByTx.set(id, { pattern: entry.pattern, instance: entry.instance });
    }
  }

  const decisionByTx = new Map(decisions.map((d) => [d.transfer_id, d]));
  const flagByTx = new Map(flags.map((f) => [f.transfer_id, f]));
  const delayedByTx = new Map(); // transferId -> rows[]
  for (const row of delayedScores) {
    const arr = delayedByTx.get(row.transfer_id) || [];
    arr.push(row);
    delayedByTx.set(row.transfer_id, arr);
  }

  const inDensityWindow = (createdMs) =>
    densityWindows.some((w) => createdMs >= toMs(w.from) && createdMs < toMs(w.to));

  const cleanNormal = { total: 0, decided: 0, flagged: 0, decisionLagMs: [], flagLagMs: [] };
  const cleanDensity = { total: 0, decided: 0, flagged: 0 };
  const injectedAll = { total: 0, decided: 0, flagged: 0, decisionLagMs: [], flagLagMs: [] };
  const byPattern = {};

  const delayedSummary = {
    mark24: { expected: 0, scored: 0, lagMs: [], outcomes: {} },
    mark168: { expected: 0, scored: 0, lagMs: [], outcomes: {} },
  };

  for (const tr of transfers) {
    const createdMs = toMs(tr.created_at);
    const dec = decisionByTx.get(tr.id);
    const flag = flagByTx.get(tr.id);
    const decLag = dec ? toMs(dec.decided_at) - createdMs : null;
    const flagLag = flag ? toMs(flag.created_at) - createdMs : null;
    const isT0Flag =
      flag !== undefined &&
      (flag.ml_mark_hours === 0 || (flag.ml_mark_hours == null && flagLag !== null && flagLag < mark24Ms));
    const inj = injectedByTx.get(tr.id);

    if (inj) {
      injectedAll.total += 1;
      const p = (byPattern[inj.pattern] ||= {
        instances: (patternInstances.get(inj.pattern) || []).length,
        transfers: 0,
        decided: 0,
        flaggedAtT0: 0,
        flaggedAny: 0,
        scoresAtT0: [],
        flagLagMs: [],
        delayed24: { scored: 0, scores: [], outcomes: {} },
        delayed168: { scored: 0, scores: [], outcomes: {} },
      });
      p.transfers += 1;
      if (dec) {
        injectedAll.decided += 1;
        p.decided += 1;
        if (Number.isFinite(decLag)) injectedAll.decisionLagMs.push(decLag);
        if (dec.score !== null && dec.score !== undefined) p.scoresAtT0.push(Number(dec.score));
      }
      if (flag) {
        injectedAll.flagged += 1;
        p.flaggedAny += 1;
        // NFR-FRD-01 (< 5 s) applies to t = 0 flags; delayed-mark flags (24h/168h) are measured under `delayed`.
        if (isT0Flag) {
          p.flaggedAtT0 += 1;
          if (Number.isFinite(flagLag)) {
            injectedAll.flagLagMs.push(flagLag);
            p.flagLagMs.push(flagLag);
          }
        }
      }
    } else if (inDensityWindow(createdMs)) {
      cleanDensity.total += 1;
      if (dec) cleanDensity.decided += 1;
      if (flag) cleanDensity.flagged += 1;
    } else {
      cleanNormal.total += 1;
      if (dec) {
        cleanNormal.decided += 1;
        if (Number.isFinite(decLag)) cleanNormal.decisionLagMs.push(decLag);
      }
      if (flag) {
        cleanNormal.flagged += 1;
        if (isT0Flag && Number.isFinite(flagLag)) cleanNormal.flagLagMs.push(flagLag);
      }
    }

    // Delayed marks (24h and 168h)
    delayedSummary.mark24.expected += 1;
    delayedSummary.mark168.expected += 1;
    for (const ds of delayedByTx.get(tr.id) || []) {
      const hours = Number(ds.mark_hours ?? 24);
      const bucket = hours === 168 ? delayedSummary.mark168 : delayedSummary.mark24;
      const markMs = hours === 168 ? mark168Ms : mark24Ms;
      const lag = toMs(ds.scored_at) - (createdMs + markMs);
      bucket.scored += 1;
      if (Number.isFinite(lag)) bucket.lagMs.push(lag);
      const out = ds.flag_outcome || "UNKNOWN";
      bucket.outcomes[out] = (bucket.outcomes[out] || 0) + 1;
      if (inj && byPattern[inj.pattern]) {
        const pb = hours === 168 ? byPattern[inj.pattern].delayed168 : byPattern[inj.pattern].delayed24;
        pb.scored += 1;
        if (ds.score !== null && ds.score !== undefined) pb.scores.push(Number(ds.score));
        pb.outcomes[out] = (pb.outcomes[out] || 0) + 1;
      }
    }
  }

  // Graph alerts matched against injected transferIds
  const transferCreatedMs = new Map(transfers.map((t) => [t.id, toMs(t.created_at)]));
  const graphSummary = { matched: 0, outsideManifest: 0, byPattern: {}, lagMs: [] };
  for (const ga of graphAlerts) {
    const ids = Array.isArray(ga.transfer_ids) ? ga.transfer_ids : [];
    const matchedInjected = ids.some((id) => injectedByTx.has(id));
    if (matchedInjected) {
      graphSummary.matched += 1;
      graphSummary.byPattern[ga.pattern] = (graphSummary.byPattern[ga.pattern] || 0) + 1;
      const lastTxMs = Math.max(
        ...ids.map((id) => transferCreatedMs.get(id)).filter((v) => Number.isFinite(v)),
      );
      if (Number.isFinite(lastTxMs)) {
        graphSummary.lagMs.push(toMs(ga.detected_at ?? ga.created_at) - lastTxMs);
      }
    } else {
      graphSummary.outsideManifest += 1;
    }
  }

  const cleanFlagsPer1000 =
    cleanNormal.total > 0 ? round((cleanNormal.flagged / cleanNormal.total) * 1000) : null;
  const injectedFlagStats = stats(injectedAll.flagLagMs);

  const formattedPatterns = {};
  for (const [pat, p] of Object.entries(byPattern)) {
    formattedPatterns[pat] = {
      instances: p.instances,
      transfers: p.transfers,
      decided: p.decided,
      flaggedAtT0: p.flaggedAtT0,
      flaggedAny: p.flaggedAny,
      t0Score: stats(p.scoresAtT0),
      flagLagMs: stats(p.flagLagMs),
      delayed24: { scored: p.delayed24.scored, score: stats(p.delayed24.scores), outcomes: p.delayed24.outcomes },
      delayed168: { scored: p.delayed168.scored, score: stats(p.delayed168.scores), outcomes: p.delayed168.outcomes },
    };
  }

  return {
    manifest: {
      instances: manifestEntries.length,
      injectedTransfers: injectedByTx.size,
      patternsPresent: [...patternInstances.keys()].sort(),
    },
    injected: {
      total: injectedAll.total,
      decided: injectedAll.decided,
      flagged: injectedAll.flagged,
      decisionLagMs: stats(injectedAll.decisionLagMs),
      flagLagMs: injectedFlagStats,
      flagP95UnderSlo: injectedFlagStats.p95 === null ? null : injectedFlagStats.p95 < FLAG_SLO_MS,
      byPattern: formattedPatterns,
    },
    clean: {
      normal: {
        total: cleanNormal.total,
        decided: cleanNormal.decided,
        flagged: cleanNormal.flagged,
        flagsPer1000: cleanFlagsPer1000,
        meetsNfrFrd02: cleanFlagsPer1000 === null ? null : cleanFlagsPer1000 <= CLEAN_FLAG_RATE_LIMIT_PER_1000,
        decisionLagMs: stats(cleanNormal.decisionLagMs),
        flagLagMs: stats(cleanNormal.flagLagMs),
      },
      densityInducedAbove269Rps: {
        ...cleanDensity,
        flagsPer1000: cleanDensity.total > 0 ? round((cleanDensity.flagged / cleanDensity.total) * 1000) : null,
      },
    },
    delayed: {
      mark24: {
        expected: delayedSummary.mark24.expected,
        scored: delayedSummary.mark24.scored,
        lagMs: stats(delayedSummary.mark24.lagMs),
        outcomes: delayedSummary.mark24.outcomes,
      },
      mark168: {
        expected: delayedSummary.mark168.expected,
        scored: delayedSummary.mark168.scored,
        lagMs: stats(delayedSummary.mark168.lagMs),
        outcomes: delayedSummary.mark168.outcomes,
      },
    },
    graphAlerts: {
      matched: graphSummary.matched,
      outsideManifest: graphSummary.outsideManifest,
      byPattern: graphSummary.byPattern,
      lagMs: stats(graphSummary.lagMs),
    },
    gates: {
      nfrFrd01FlagP95Under5s: injectedFlagStats.p95 === null ? null : injectedFlagStats.p95 < FLAG_SLO_MS,
      nfrFrd02CleanFlagsLe20Per1000:
        cleanFlagsPer1000 === null ? null : cleanFlagsPer1000 <= CLEAN_FLAG_RATE_LIMIT_PER_1000,
      densityRpsThreshold: DENSITY_RPS_THRESHOLD,
    },
  };
}

module.exports = {
  FLAG_SLO_MS,
  CLEAN_FLAG_RATE_LIMIT_PER_1000,
  DENSITY_RPS_THRESHOLD,
  parseManifest,
  evaluateRows,
  stats,
};
