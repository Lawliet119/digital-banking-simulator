import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { durationSeconds, maxTransfers, workload } from "../lib/config.js";

const require = createRequire(import.meta.url);
const { summarizeDelayedScoring } = require("../lib/delayed-scoring.cjs");
const { runReviewPhase } = require("../kb12-review.cjs");

test("P0-H summarizeDelayedScoring computes 24h & 168h lag, coverage, closed exclusion, and KB-02 60s SLO", () => {
  const t0 = Date.parse("2026-12-06T00:00:00.000Z");
  const iso = (ms) => new Date(t0 + ms).toISOString();
  const mark24 = 180_000;
  const mark168 = 1_260_000;

  const transfers = [
    { id: "tx-1", created_at: iso(0) },
    { id: "tx-2", created_at: iso(1000) },
    { id: "tx-closed", created_at: iso(2000) },
  ];
  const graphFeatures = [
    { transfer_id: "tx-1", as_of_ms: String(t0 + mark24), in_graph: true },
    { transfer_id: "tx-2", as_of_ms: String(t0 + 1000 + mark24), in_graph: true },
    { transfer_id: "tx-1", as_of_ms: String(t0 + mark168), in_graph: false },
  ];
  const delayedScores = [
    { transfer_id: "tx-1", mark_hours: 24, scored_at: iso(mark24 + 12_000), flag_outcome: "OPENED" },
    { transfer_id: "tx-2", mark_hours: 24, scored_at: iso(1000 + mark24 + 25_000), flag_outcome: "NONE" },
    { transfer_id: "tx-1", mark_hours: 168, scored_at: iso(mark168 + 8_000), flag_outcome: "CONFIRMED" },
  ];

  const report = summarizeDelayedScoring({
    transfers,
    graphFeatures,
    delayedScores,
    closedTransferIds: new Set(["tx-closed"]),
    mark24Ms: mark24,
    mark168Ms: mark168,
    nowMs: t0 + mark168 + 60_000,
  });

  assert.equal(report.mark24.eligible, 2);
  assert.equal(report.mark24.scored, 2);
  assert.equal(report.mark24.unscoredDue, 0);
  assert.equal(report.mark24.inGraphTrue, 2);
  assert.equal(report.mark24.lagMs.max, 25_000);
  assert.equal(report.mark24.meetsKb02SloUnder60s, true);

  assert.equal(report.mark168.eligible, 2);
  assert.equal(report.mark168.scored, 1);
  assert.equal(report.mark168.unscoredDue, 1);
  assert.equal(report.mark168.inGraphFalse, 1);
});

test("P0-D KB-12: v2-baseline with staff=true adds read-only OPS polling (<500 ms) without review", () => {
  const kb02WithStaff = workload("v2-baseline", false, { staff: true });
  assert(kb02WithStaff.scenarios.ops_flags);
  assert(kb02WithStaff.scenarios.ops_graph_alerts);
  assert.equal(kb02WithStaff.scenarios.ops_flags.exec, "staffPollFlags");
  assert.equal(kb02WithStaff.scenarios.ops_graph_alerts.exec, "staffPollGraphAlerts");
  assert.equal(kb02WithStaff.scenarios.ops_flags.tags.journey, "OPS");
  assert.deepEqual(kb02WithStaff.thresholds["read_latency{operation:ops_flags}"], ["p(95)<500"]);

  const kb02NoStaff = workload("v2-baseline", false, { staff: false });
  assert.equal(kb02NoStaff.scenarios.ops_flags, undefined);
});

test("P0-D KB-12 review phase filters to injected OPEN flags and rotates across 3 staff tokens", async () => {
  const calls = [];
  const fakeCall = async (_base, path, token, opts) => {
    calls.push({ path, token, body: opts?.body });
    if (path.startsWith("/v1/operator/fraud-flags?")) {
      return {
        status: 200,
        json: {
          items: [
            { transferId: "tx-clean-1" },
            { transferId: "tx-inj-1" },
            { transferId: "tx-inj-2" },
            { transferId: "tx-inj-3" },
          ],
          nextCursor: null,
        },
      };
    }
    const id = path.split("/")[4];
    return { status: 200, json: { transferId: id, reviewStatus: "CONFIRMED_FRAUD" } };
  };
  const res = await runReviewPhase({
    baseUrl: "http://127.0.0.1:3000",
    staffTokens: ["s1", "s2", "s3"],
    injectedIds: ["tx-inj-1", "tx-inj-2", "tx-inj-3"],
    limit: 100,
    rate: 2,
    callFn: fakeCall,
    sleep: async () => {},
  });
  assert.equal(res.targeted, 3);
  assert.equal(res.reviewed, 3);
  assert.equal(res.failures, 0);
  const reviews = calls.filter((c) => c.path.endsWith("/review"));
  assert.deepEqual(
    reviews.map((r) => r.token),
    ["s1", "s2", "s3"],
  );
  assert(reviews.every((r) => r.body.decision === "CONFIRMED_FRAUD"));
});

test("P0-E KB-08 v2-ramp uses ramping-arrival-rate 120->360 RPS with abortOnFail thresholds", () => {
  const ramp = workload("v2-ramp", false);
  assert.deepEqual(Object.keys(ramp.scenarios).sort(), ["j1_ramp", "j2_ramp", "j3_ramp"]);
  assert.equal(ramp.scenarios.j2_ramp.executor, "ramping-arrival-rate");
  assert.equal(ramp.scenarios.j2_ramp.stages.length, 1 + 8 * 2);
  assert.equal(ramp.thresholds.system_errors[0].abortOnFail, true);
  assert.equal(ramp.thresholds.transfer_latency[0].abortOnFail, true);
  assert.equal(durationSeconds("v2-ramp", false), 1680);
  assert(maxTransfers("v2-ramp", false) > 35000);
});

test("P0-E KB-09 v2-spike ramps 12->240->12 RPS with 10-minute recovery tail", () => {
  const spike = workload("v2-spike", false);
  assert.deepEqual(Object.keys(spike.scenarios).sort(), ["j1_spike", "j2_spike", "j3_spike"]);
  assert.equal(spike.scenarios.j2_spike.executor, "ramping-arrival-rate");
  assert.deepEqual(
    spike.scenarios.j2_spike.stages.map((s) => s.duration),
    ["180s", "10s", "180s", "10s", "600s"],
  );
  assert.deepEqual(spike.thresholds.system_errors, ["rate<0.01"]);
  assert.equal(durationSeconds("v2-spike", false), 1020);
});

test("P0-G aggregateLines counts http_503_by_reason into busy503 breakdown", async () => {
  const { aggregateLines } = require("../aggregate-raw.cjs");
  const pt = (metric, value, tags) =>
    JSON.stringify({ type: "Point", metric, data: { time: "2026-12-06T00:00:00Z", value, tags } });
  const agg = await aggregateLines([
    pt("http_req_duration", 25, { scenario: "j2_120", name: "POST /v1/transfers", status: "503" }),
    pt("http_503_by_reason", 1, { reason: "bulkhead" }),
    pt("http_503_by_reason", 1, { reason: "lock_timeout" }),
    pt("http_503_by_reason", 1, { reason: "bulkhead" }),
  ]);
  assert.deepEqual(agg.busy503, { bulkhead: 2, lock_timeout: 1 });
});
