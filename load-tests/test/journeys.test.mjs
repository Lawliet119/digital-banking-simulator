import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
  AVG_REQUESTS_PER_SESSION,
  LOGNORMAL_MAX,
  LOGNORMAL_MEDIAN,
  LOGNORMAL_MIN,
  j2Customer,
  j2CustomerFromRows,
  journeyRates,
  logNormalAmount,
  planPopulation,
  recipientFromRows,
  recipientOf,
  zipfCustomer,
  zipfCustomerFromRows,
} from "../lib/population.js";
import { durationSeconds, maxTransfers, workload } from "../lib/config.js";

const require = createRequire(import.meta.url);
const { aggregateLines } = require("../aggregate-raw.cjs");

test("logNormalAmount: deterministic, clamped in [10k, 9M], median ~300k, P(>5x) ~5.4 % (§1.3)", () => {
  assert.equal(logNormalAmount("dbs-load-v2", 42), logNormalAmount("dbs-load-v2", 42));
  assert.notEqual(logNormalAmount("dbs-load-v2", 42), logNormalAmount("dbs-load-v2", 43));
  const draws = [];
  let overFiveX = 0;
  for (let i = 0; i < 20000; i += 1) {
    const s = logNormalAmount("dbs-load-v2", i);
    assert.match(s, /^\d+$/);
    const n = Number(s);
    assert(n >= LOGNORMAL_MIN && n <= LOGNORMAL_MAX, `out of bounds: ${n}`);
    assert.equal(n % 1000, 0);
    draws.push(n);
    if (n > 5 * LOGNORMAL_MEDIAN) overFiveX += 1;
  }
  draws.sort((a, b) => a - b);
  const median = draws[Math.floor(draws.length / 2)];
  assert(Math.abs(median - LOGNORMAL_MEDIAN) / LOGNORMAL_MEDIAN < 0.05, `median=${median}`);
  const tail = overFiveX / draws.length;
  assert(tail > 0.044 && tail < 0.064, `P(>5x median)=${tail}`);
});

test("journeyRates matches §1.2 request mix (9.9 % transfers, exact target RPS)", () => {
  assert(Math.abs(AVG_REQUESTS_PER_SESSION - 5.55) < 1e-9);
  for (const rps of [2, 12, 60, 120, 240]) {
    const r = journeyRates(rps);
    const achieved = (r.j1 * 4 + r.j2 * 7 + r.j3 * 3) / 1000;
    assert(Math.abs(achieved - rps) / rps < 0.01, `rps=${rps} achieved=${achieved}`);
    const transferShare = r.j2 / (r.j1 * 4 + r.j2 * 7 + r.j3 * 3);
    assert(Math.abs(transferShare - 0.55 / 5.55) < 0.005, `share=${transferShare}`);
  }
});

test("row-oriented helpers match planPopulation helpers identically", () => {
  const plan = planPopulation({ seed: "row-test", clean: 200 });
  const rows = plan.perm.map((_, i) => ({
    perm: plan.perm[i],
    rank: plan.rank[i],
    cdf: plan.cdf[i],
    contacts: plan.contacts[i],
  }));
  for (let k = 0; k < 250; k += 1) {
    assert.equal(j2CustomerFromRows(rows, k), j2Customer(plan, k));
  }
  for (const u of [0, 0.01, 0.25, 0.5, 0.89, 0.9999]) {
    assert.equal(zipfCustomerFromRows(rows, u), zipfCustomer(plan, u));
  }
  for (let i = 0; i < 20; i += 1) {
    for (let n = 0; n < 6; n += 1) {
      assert.equal(recipientFromRows(rows, i, n), recipientOf(plan, i, n));
    }
  }
});

test("P0-B workloads: v2-smoke, v2-warmup, v2-baseline, v2-write-heavy, v2-hot-account", () => {
  const kb00 = workload("v2-smoke", false);
  assert.deepEqual(Object.keys(kb00.scenarios).sort(), ["j1_2", "j2_2", "j3_2"]);
  assert.equal(kb00.scenarios.j2_2.duration, "120s");
  assert.deepEqual(kb00.thresholds.system_errors, ["rate==0"]);
  assert.equal(kb00.scenarios.j2_2.tags.journey, "J2");
  assert.equal(kb00.scenarios.j2_2.tags.plateau, "2");

  const kb01 = workload("v2-warmup", false);
  assert.equal(kb01.scenarios.j2_60.duration, "1800s");
  assert(maxTransfers("v2-warmup", false) > 10500 && maxTransfers("v2-warmup", false) < 11000);

  const kb02 = workload("v2-baseline", false);
  assert.deepEqual(Object.keys(kb02.scenarios).sort(), [
    "j1_12",
    "j1_120",
    "j1_60",
    "j2_12",
    "j2_120",
    "j2_60",
    "j3_12",
    "j3_120",
    "j3_60",
  ]);
  assert.equal(kb02.scenarios.j2_12.startTime, "0s");
  assert.equal(kb02.scenarios.j2_60.startTime, "910s");
  assert.equal(kb02.scenarios.j2_120.startTime, "1820s");
  assert.deepEqual(kb02.thresholds["transfer_latency{plateau:120}"], ["p(95)<300", "p(99)<1000"]);
  assert.deepEqual(kb02.thresholds["read_latency{plateau:120,operation:lookup}"], ["p(95)<150"]);
  assert.equal(durationSeconds("v2-baseline", false), 2750);

  const kb03 = workload("v2-write-heavy", false);
  assert.deepEqual(Object.keys(kb03.scenarios).sort(), ["w_read_120", "w_write_120"]);
  assert.equal(kb03.scenarios.w_write_120.tags.journey, "W");

  const kb04 = workload("v2-hot-account", false);
  assert.deepEqual(Object.keys(kb04.scenarios).sort(), ["hot_merchant", "j1_60", "j2_60", "j3_60"]);
  assert.deepEqual(kb04.thresholds["transfer_latency{plateau:hot_20}"], ["p(95)<1000"]);
});

test("aggregateLines groups v2 journey scenarios into plateaus and summarizes byJourney + journey_duration", async () => {
  const mkReq = (time, scenario, journey, step, value, status = 200) =>
    JSON.stringify({
      type: "Point",
      metric: "http_req_duration",
      data: { time, value, tags: { scenario, name: step, status: String(status), journey, step } },
    });
  const lines = [
    mkReq("2026-12-06T00:00:00Z", "j1_120", "J1", "GET /v1/accounts", 12),
    mkReq("2026-12-06T00:00:01Z", "j2_120", "J2", "POST /v1/transfers", 45, 201),
    mkReq("2026-12-06T00:00:02Z", "j3_120", "J3", "GET /v1/insights/summary", 18),
    JSON.stringify({
      type: "Point",
      metric: "journey_duration",
      data: { time: "2026-12-06T00:00:02Z", value: 130, tags: { scenario: "j2_120", journey: "J2", plateau: "120" } },
    }),
    JSON.stringify({
      type: "Point",
      metric: "dropped_iterations",
      data: { time: "2026-12-06T00:00:02Z", value: 1, tags: { scenario: "j2_120" } },
    }),
  ];
  const agg = await aggregateLines(lines);
  assert.equal(agg.plateaus["120"].requests, 3);
  assert.equal(agg.plateaus["120"].droppedIterations, 1);
  assert.equal(agg.plateaus["120"].meetsDoD3, false);
  assert.equal(agg.byJourney.J2["POST /v1/transfers"].count, 1);
  assert.equal(agg.byJourney.J1["GET /v1/accounts"].p50, 12);
  assert.equal(agg.metrics.journey_duration["journey=J2,plateau=120"].p50, 130);
});
