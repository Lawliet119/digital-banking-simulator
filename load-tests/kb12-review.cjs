#!/usr/bin/env node
"use strict";
/**
 * P0-D (docs/plans/2026-12-05-load-scenarios-v2.md §4 KB-12):
 * Dedicated post-drain review phase: reviews up to N (default 100) OPEN fraud flags of injected
 * transfers at 2 reviews/second rotating across the 3 staff tokens, checks p95 < 500 ms and
 * verifies via SQL (when DATABASE_URL is set) that reviewed flags are closed (excluded from due queue).
 *
 * Usage:
 *   LOAD_FIXTURE=<path> [DATABASE_URL=...] node load-tests/kb12-review.cjs <results-dir> \
 *     [--limit 100] [--rate 2]
 */
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");
const { call } = require("./prepare-fan-in.cjs");
const { loadFixture } = require("./prepare-population.cjs");
const { parseManifest, stats } = require("./lib/eval-fraud.cjs");
const { withDb } = require("./postflight.cjs");

function parseArgs(argv) {
  const args = { dir: undefined, limit: 100, rate: 2 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--limit") args.limit = Number(argv[++i]);
    else if (a === "--rate") args.rate = Number(argv[++i]);
    else if (a.startsWith("--")) throw new Error(`Unknown flag: ${a}`);
    else if (args.dir === undefined) args.dir = a;
    else throw new Error(`Unexpected argument: ${a}`);
  }
  if (!args.dir) throw new Error("Missing results directory");
  if (!Number.isInteger(args.limit) || args.limit < 1) throw new Error("--limit must be >= 1");
  if (!Number.isFinite(args.rate) || args.rate <= 0) throw new Error("--rate must be > 0");
  return args;
}

/**
 * Fetches OPEN fraud flags belonging to `injectedIds` (or any OPEN flags when manifest is empty),
 * then reviews up to `limit` flags at `rate` requests/second rotating across `staffTokens`.
 */
async function runReviewPhase({
  baseUrl,
  staffTokens,
  injectedIds = [],
  limit = 100,
  rate = 2,
  callFn = call,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  if (!Array.isArray(staffTokens) || staffTokens.length === 0) {
    throw new Error("Fixture must include staff tokens");
  }
  const injectedSet = new Set(injectedIds);
  const targets = [];
  let cursor = null;
  while (targets.length < limit) {
    const path = `/v1/operator/fraud-flags?review_status=OPEN&limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const res = await callFn(baseUrl, path, staffTokens[0]);
    if (res.status !== 200 || !Array.isArray(res.json?.items)) {
      throw new Error(`Failed to list OPEN fraud flags (${res.status})`);
    }
    for (const item of res.json.items) {
      if (injectedSet.size === 0 || injectedSet.has(item.transferId)) {
        targets.push(item.transferId);
        if (targets.length >= limit) break;
      }
    }
    if (!res.json.nextCursor || res.json.items.length === 0) break;
    cursor = res.json.nextCursor;
  }

  const intervalMs = Math.round(1000 / rate);
  const latencies = [];
  const reviewedIds = [];
  let failures = 0;
  for (let i = 0; i < targets.length; i += 1) {
    const transferId = targets[i];
    const token = staffTokens[i % staffTokens.length];
    const t0 = Date.now();
    const res = await callFn(baseUrl, `/v1/operator/fraud-flags/${transferId}/review`, token, {
      method: "POST",
      body: { decision: "CONFIRMED_FRAUD", note: "KB-12 load test review" },
    });
    const elapsed = Date.now() - t0;
    latencies.push(elapsed);
    if (res.status === 200 && res.json?.reviewStatus === "CONFIRMED_FRAUD") {
      reviewedIds.push(transferId);
    } else {
      failures += 1;
    }
    if (i + 1 < targets.length) {
      const waitMs = intervalMs - elapsed;
      if (waitMs > 0) await sleep(waitMs);
    }
  }

  const latency = stats(latencies);
  return {
    targeted: targets.length,
    reviewed: reviewedIds.length,
    failures,
    reviewedIds,
    latencyMs: latency,
    meetsP95Under500ms: latency.p95 === null ? null : latency.p95 < 500,
  };
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const fixturePath = process.env.LOAD_FIXTURE;
  if (!fixturePath) throw new Error("LOAD_FIXTURE is required");
  const fixture = loadFixture(resolve(fixturePath));
  const dir = resolve(args.dir);
  const manifestPath = join(dir, "injected.jsonl");
  const injectedIds = existsSync(manifestPath)
    ? parseManifest(readFileSync(manifestPath, "utf8")).flatMap((e) => e.transferIds || [])
    : [];

  const result = await runReviewPhase({
    baseUrl: fixture.baseUrl,
    staffTokens: fixture.staff,
    injectedIds,
    limit: args.limit,
    rate: args.rate,
  });

  let stillOpenInDb = null;
  if (process.env.DATABASE_URL && result.reviewedIds.length > 0) {
    stillOpenInDb = await withDb(async (client) => {
      const r = await client.query(
        `SELECT count(*)::int AS n FROM fraud_flags
         WHERE transfer_id = ANY($1::uuid[]) AND review_status = 'OPEN'`,
        [result.reviewedIds],
      );
      return r.rows[0].n;
    });
  }

  const report = { ...result, stillOpenInDb };
  const out = join(dir, "kb12-review.json");
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  console.log(
    JSON.stringify({
      kb12Review: out,
      targeted: report.targeted,
      reviewed: report.reviewed,
      failures: report.failures,
      p95Ms: report.latencyMs.p95,
      stillOpenInDb,
    }),
  );
  return report.failures === 0 && (stillOpenInDb === null || stillOpenInDb === 0) ? 0 : 1;
}

if (require.main === module) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(`kb12-review failed: ${err.message}`);
      process.exitCode = 2;
    });
}

module.exports = { parseArgs, runReviewPhase };
