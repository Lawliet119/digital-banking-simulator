"use strict";
/**
 * P0-H (docs/plans/2026-12-05-load-scenarios-v2.md §3.2, §4 KB-02, §6 P0-H):
 * Pure summarization of delayed re-scoring (`delayed_risk_scores` + `graph_features`) at the
 * 24-hour and 168-hour marks after a drain window.
 */
const { stats } = require("./eval-fraud.cjs");

const MARK_24_SLO_MS = 60_000;

function toMs(v) {
  if (v instanceof Date) return v.getTime();
  return typeof v === "number" ? v : Date.parse(v);
}

function summarizeDelayedScoring({
  transfers,
  graphFeatures,
  delayedScores,
  closedTransferIds = new Set(),
  mark24Ms = 180_000,
  mark168Ms = 1_260_000,
  nowMs = Date.now(),
}) {
  const closed = closedTransferIds instanceof Set ? closedTransferIds : new Set(closedTransferIds);
  const gfByKey = new Map();
  for (const row of graphFeatures) {
    gfByKey.set(`${row.transfer_id}|${row.as_of_ms}`, row);
  }
  const dsByKey = new Map();
  for (const row of delayedScores) {
    const hours = Number(row.mark_hours ?? 24);
    dsByKey.set(`${row.transfer_id}|${hours}`, row);
  }

  const evalMark = (hours, markMs) => {
    let eligible = 0;
    let due = 0;
    let gfComputed = 0;
    let inGraphTrue = 0;
    let inGraphFalse = 0;
    let scored = 0;
    let unscoredDue = 0;
    let oldestUnscoredDueAgeMs = 0;
    const lagMs = [];
    const outcomes = {};

    for (const tr of transfers) {
      const createdMs = toMs(tr.created_at);
      const asOfMs = Math.trunc(createdMs) + markMs;
      const isClosed = closed.has(tr.id);
      const ds = dsByKey.get(`${tr.id}|${hours}`);
      // Match graph_features either by exact as_of_ms or within +-1 ms (date_trunc milliseconds)
      const gf =
        gfByKey.get(`${tr.id}|${asOfMs}`) ||
        gfByKey.get(`${tr.id}|${asOfMs - 1}`) ||
        gfByKey.get(`${tr.id}|${asOfMs + 1}`);

      if (!isClosed || ds) eligible += 1;
      const isDue = nowMs >= asOfMs;
      if (isDue && (!isClosed || ds)) due += 1;

      if (gf) {
        gfComputed += 1;
        if (gf.in_graph) inGraphTrue += 1;
        else inGraphFalse += 1;
      }
      if (ds) {
        scored += 1;
        const lag = toMs(ds.scored_at) - asOfMs;
        if (Number.isFinite(lag)) lagMs.push(lag);
        const out = ds.flag_outcome || "UNKNOWN";
        outcomes[out] = (outcomes[out] || 0) + 1;
      } else if (isDue && !isClosed) {
        unscoredDue += 1;
        oldestUnscoredDueAgeMs = Math.max(oldestUnscoredDueAgeMs, nowMs - asOfMs);
      }
    }

    const lag = stats(lagMs);
    return {
      markHours: hours,
      markMs,
      eligible,
      due,
      graphFeaturesComputed: gfComputed,
      inGraphTrue,
      inGraphFalse,
      scored,
      unscoredDue,
      oldestUnscoredDueAgeSeconds: Math.round(oldestUnscoredDueAgeMs / 1000),
      lagMs: lag,
      outcomes,
      ...(hours === 24
        ? { meetsKb02SloUnder60s: unscoredDue === 0 && lag.p95 !== null ? lag.p95 < MARK_24_SLO_MS : null }
        : {}),
    };
  };

  return {
    transfers: transfers.length,
    mark24: evalMark(24, mark24Ms),
    mark168: evalMark(168, mark168Ms),
  };
}

module.exports = { MARK_24_SLO_MS, summarizeDelayedScoring };
