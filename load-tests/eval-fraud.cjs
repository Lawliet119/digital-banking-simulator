#!/usr/bin/env node
"use strict";
/**
 * P0-C CLI: evaluates injected fraud manifest (`injected.jsonl`) and clean traffic against PostgreSQL
 * (`dbs_readonly`), writing `<results-dir>/fraud-eval.json`.
 *
 * Usage:
 *   DATABASE_URL=... node load-tests/eval-fraud.cjs <results-dir> [--from ISO --to ISO] \
 *     [--mark24-ms 180000] [--mark168-ms 1260000]
 */
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");
const { withDb } = require("./postflight.cjs");
const { evaluateRows, parseManifest } = require("./lib/eval-fraud.cjs");

function parseArgs(argv) {
  const args = {
    dir: undefined,
    from: undefined,
    to: undefined,
    mark24Ms: Number(process.env.GRAPH_DELAYED_MARK_MS || 180_000),
    mark168Ms: Number(process.env.GRAPH_DELAYED_MARK_168_MS || 1_260_000),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--from") args.from = argv[++i];
    else if (a === "--to") args.to = argv[++i];
    else if (a === "--mark24-ms") args.mark24Ms = Number(argv[++i]);
    else if (a === "--mark168-ms") args.mark168Ms = Number(argv[++i]);
    else if (a.startsWith("--")) throw new Error(`Unknown flag: ${a}`);
    else if (args.dir === undefined) args.dir = a;
    else throw new Error(`Unexpected argument: ${a}`);
  }
  if (!args.dir) throw new Error("Missing results directory");
  return args;
}

function windowFromDir(dir, args) {
  if (args.from && args.to) return { from: args.from, to: args.to, densityWindows: [] };
  const aggPath = join(dir, "aggregate.json");
  if (existsSync(aggPath)) {
    const agg = JSON.parse(readFileSync(aggPath, "utf8"));
    const densityWindows = [];
    for (const [k, p] of Object.entries(agg.plateaus || {})) {
      const rate = Number(k);
      if (Number.isFinite(rate) && rate > 269 && p.startedAt && p.endedAt) {
        densityWindows.push({ from: p.startedAt, to: new Date(Date.parse(p.endedAt) + 1).toISOString() });
      }
    }
    if (agg.window?.start && agg.window?.end) {
      return {
        from: agg.window.start,
        to: new Date(Date.parse(agg.window.end) + 1000).toISOString(),
        densityWindows,
      };
    }
  }
  throw new Error("Provide --from/--to or run aggregate-raw.cjs first");
}

async function fetchAndEvaluate(dir, args) {
  const manifestPath = join(dir, "injected.jsonl");
  const manifestEntries = existsSync(manifestPath) ? parseManifest(readFileSync(manifestPath, "utf8")) : [];
  const win = windowFromDir(dir, args);
  const injectedIds = manifestEntries.flatMap((e) => e.transferIds || []);

  return withDb(async (client) => {
    const transfers = (
      await client.query(
        `SELECT id, created_at FROM transfers
         WHERE type = 'TRANSFER' AND status = 'COMPLETED'
           AND ((created_at >= $1::timestamptz AND created_at < $2::timestamptz) OR id = ANY($3::uuid[]))`,
        [win.from, win.to, injectedIds],
      )
    ).rows;
    const txIds = transfers.map((t) => t.id);
    if (!txIds.length) {
      return evaluateRows({
        manifestEntries,
        transfers: [],
        decisions: [],
        flags: [],
        delayedScores: [],
        graphAlerts: [],
        mark24Ms: args.mark24Ms,
        mark168Ms: args.mark168Ms,
        densityWindows: win.densityWindows,
      });
    }
    const decisions = (
      await client.query(
        `SELECT transfer_id, decided_at, rule_score AS score FROM risk_decisions WHERE transfer_id = ANY($1::uuid[])`,
        [txIds],
      )
    ).rows;
    const flags = (
      await client.query(
        `SELECT transfer_id, created_at, score, risk_level, source, review_status, ml_mark_hours
         FROM fraud_flags WHERE transfer_id = ANY($1::uuid[])`,
        [txIds],
      )
    ).rows;
    const delayedScores = (
      await client.query(
        `SELECT transfer_id, as_of_ms, mark_hours, scored_at, score, would_flag, flag_outcome
         FROM delayed_risk_scores WHERE transfer_id = ANY($1::uuid[])`,
        [txIds],
      )
    ).rows;
    const graphAlerts = (
      await client.query(
        `SELECT id, pattern, transfer_ids, detected_at, score, status
         FROM graph_alerts WHERE detected_at >= $1::timestamptz`,
        [win.from],
      )
    ).rows;
    return evaluateRows({
      manifestEntries,
      transfers,
      decisions,
      flags,
      delayedScores,
      graphAlerts,
      mark24Ms: args.mark24Ms,
      mark168Ms: args.mark168Ms,
      densityWindows: win.densityWindows,
    });
  }, 120_000);
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const dir = resolve(args.dir);
  const report = await fetchAndEvaluate(dir, args);
  const out = join(dir, "fraud-eval.json");
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  console.log(
    JSON.stringify({
      fraudEval: out,
      injectedTransfers: report.injected.total,
      injectedFlagged: report.injected.flagged,
      cleanTransfers: report.clean.normal.total,
      cleanFlagsPer1000: report.clean.normal.flagsPer1000,
      graphAlertsMatched: report.graphAlerts.matched,
      gates: report.gates,
    }),
  );
  return report.gates.nfrFrd02CleanFlagsLe20Per1000 === false ? 1 : 0;
}

if (require.main === module) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(`eval-fraud failed: ${err.message}`);
      process.exitCode = 2;
    });
}

module.exports = { parseArgs, fetchAndEvaluate };
