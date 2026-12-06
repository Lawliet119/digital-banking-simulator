#!/usr/bin/env node
"use strict";
/**
 * P0-H CLI: measures delayed re-scoring coverage and lag (24h & 168h marks) from PostgreSQL
 * (`dbs_readonly`) after a drain window, writing `<results-dir>/delayed-scoring.json`.
 *
 * Usage:
 *   DATABASE_URL=... node load-tests/delayed-scoring.cjs <results-dir> \
 *     [--from ISO --to ISO] [--mark24-ms 180000] [--mark168-ms 1260000]
 */
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");
const { withDb } = require("./postflight.cjs");
const { summarizeDelayedScoring } = require("./lib/delayed-scoring.cjs");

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

function windowFrom(dir, args) {
  if (args.from && args.to) return { from: args.from, to: args.to };
  const aggPath = join(dir, "aggregate.json");
  if (!existsSync(aggPath)) throw new Error("Provide --from/--to or run aggregate-raw.cjs first");
  const agg = JSON.parse(readFileSync(aggPath, "utf8"));
  if (!agg.window?.start || !agg.window?.end) throw new Error("aggregate.json has no window");
  return { from: agg.window.start, to: new Date(Date.parse(agg.window.end) + 1000).toISOString() };
}

async function measureDelayed(dir, args) {
  const win = windowFrom(dir, args);
  return withDb(async (client) => {
    const transfers = (
      await client.query(
        `SELECT id, created_at FROM transfers
         WHERE type = 'TRANSFER' AND status = 'COMPLETED'
           AND created_at >= $1::timestamptz AND created_at < $2::timestamptz`,
        [win.from, win.to],
      )
    ).rows;
    const ids = transfers.map((t) => t.id);
    if (!ids.length) {
      return summarizeDelayedScoring({
        transfers: [],
        graphFeatures: [],
        delayedScores: [],
        mark24Ms: args.mark24Ms,
        mark168Ms: args.mark168Ms,
      });
    }
    const graphFeatures = (
      await client.query(
        `SELECT transfer_id, as_of_ms::text AS as_of_ms, in_graph, computed_at
         FROM graph_features WHERE transfer_id = ANY($1::uuid[])`,
        [ids],
      )
    ).rows;
    const delayedScores = (
      await client.query(
        `SELECT transfer_id, as_of_ms::text AS as_of_ms, mark_hours, scored_at, score, would_flag, flag_outcome
         FROM delayed_risk_scores WHERE transfer_id = ANY($1::uuid[])`,
        [ids],
      )
    ).rows;
    const closedRows = (
      await client.query(
        `SELECT transfer_id FROM fraud_flags WHERE transfer_id = ANY($1::uuid[]) AND review_status <> 'OPEN'`,
        [ids],
      )
    ).rows;
    return {
      window: win,
      ...summarizeDelayedScoring({
        transfers,
        graphFeatures,
        delayedScores,
        closedTransferIds: new Set(closedRows.map((r) => r.transfer_id)),
        mark24Ms: args.mark24Ms,
        mark168Ms: args.mark168Ms,
      }),
    };
  }, 120_000);
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const dir = resolve(args.dir);
  const report = await measureDelayed(dir, args);
  const out = join(dir, "delayed-scoring.json");
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  console.log(
    JSON.stringify({
      delayedScoring: out,
      transfers: report.transfers,
      mark24Scored: report.mark24.scored,
      mark24UnscoredDue: report.mark24.unscoredDue,
      mark24LagP95Ms: report.mark24.lagMs.p95,
      mark168Scored: report.mark168.scored,
      mark168LagP95Ms: report.mark168.lagMs.p95,
    }),
  );
  return report.mark24.unscoredDue > 0 ? 1 : 0;
}

if (require.main === module) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(`delayed-scoring failed: ${err.message}`);
      process.exitCode = 2;
    });
}

module.exports = { parseArgs, measureDelayed };
