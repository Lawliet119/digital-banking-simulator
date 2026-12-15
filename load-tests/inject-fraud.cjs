#!/usr/bin/env node
"use strict";
/**
 * P0-C CLI: injects ground-truth fraud patterns (§2) concurrently with a load run and writes
 * `<results-dir>/injected.jsonl` (one JSON line per pattern instance).
 *
 * Usage:
 *   LOAD_FIXTURE=<path> LOAD_RUN_ID=<uuid> node load-tests/inject-fraud.cjs <results-dir> \
 *     [--profile smoke|baseline] [--duration <sec>] [--scale <float>] [--step-delay-ms <ms>] [--fast]
 */
const { appendFileSync, mkdirSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");
const { randomUUID } = require("node:crypto");
const { call } = require("./prepare-fan-in.cjs");
const { loadFixture } = require("./prepare-population.cjs");
const { buildSchedule, executePattern } = require("./lib/fraud-patterns.cjs");

function parseArgs(argv) {
  const args = {
    dir: undefined,
    profile: "smoke",
    duration: 120,
    scale: 1,
    stepDelayMs: 1000,
    fast: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--profile") args.profile = String(argv[++i]);
    else if (a === "--duration") args.duration = Number(argv[++i]);
    else if (a === "--scale") args.scale = Number(argv[++i]);
    else if (a === "--step-delay-ms") args.stepDelayMs = Number(argv[++i]);
    else if (a === "--fast") args.fast = true;
    else if (a.startsWith("--")) throw new Error(`Unknown flag: ${a}`);
    else if (args.dir === undefined) args.dir = a;
    else throw new Error(`Unexpected argument: ${a}`);
  }
  if (!args.dir) throw new Error("Missing results directory");
  if (!["smoke", "baseline"].includes(args.profile)) throw new Error("profile must be smoke or baseline");
  if (!Number.isFinite(args.duration) || args.duration <= 0) throw new Error("duration must be > 0");
  return args;
}

async function runInjection({
  fixture,
  outFile,
  runId,
  profile,
  duration,
  scale,
  stepDelayMs,
  fast,
  pin,
  callFn = call,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const schedule = buildSchedule({ profile, durationSeconds: duration, scale });
  writeFileSync(outFile, "");
  const tStart = Date.now();
  let cursor = 0;
  let atoCursor = 0;
  const records = [];
  let failedSteps = 0;

  for (const job of schedule) {
    if (!fast) {
      const waitMs = job.startOffsetMs - (Date.now() - tStart);
      if (waitMs > 0) await sleep(waitMs);
    }
    const res = await executePattern({
      pattern: job.pattern,
      instance: job.instance,
      fixture,
      cursor,
      atoCursor,
      runId,
      pin,
      call: callFn,
      sleep,
      stepDelayMs: fast ? 50 : stepDelayMs,
    });
    cursor = res.nextCursor;
    atoCursor = res.nextAtoCursor;
    records.push(res.record);
    failedSteps += res.record.steps.filter((s) => s.status !== 201 || !s.transferId).length;
    appendFileSync(outFile, `${JSON.stringify(res.record)}\n`);
  }

  return {
    instances: records.length,
    transfers: records.reduce((n, r) => n + r.transferIds.length, 0),
    failedSteps,
    outFile,
  };
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const fixturePath = process.env.LOAD_FIXTURE;
  if (!fixturePath) throw new Error("LOAD_FIXTURE is required");
  const fixture = loadFixture(resolve(fixturePath));
  const dir = resolve(args.dir);
  mkdirSync(dir, { recursive: true });
  const outFile = join(dir, "injected.jsonl");
  const runId = process.env.LOAD_RUN_ID || randomUUID();
  const pin = process.env.LOAD_TRANSACTION_PIN || "482915";
  const summary = await runInjection({
    fixture,
    outFile,
    runId,
    profile: args.profile,
    duration: args.duration,
    scale: args.scale,
    stepDelayMs: args.stepDelayMs,
    fast: args.fast,
    pin,
  });
  console.log(JSON.stringify({ fraudInjection: summary.failedSteps === 0 ? "PASS" : "WARN", ...summary }));
  return summary.failedSteps === 0 ? 0 : 1;
}

if (require.main === module) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(`inject-fraud failed: ${err.message}`);
      process.exitCode = 2;
    });
}

module.exports = { parseArgs, runInjection };
