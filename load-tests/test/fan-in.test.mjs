import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
  workload,
  fanInPlan,
  fanInTransfers,
  validateFanIn,
  durationSeconds,
  maxTransfers,
  SCENARIOS,
  FANIN_MIN_SENDERS,
  fanInDonors,
} from "../lib/config.js";

const require = createRequire(import.meta.url);
const { assertFanIn } = require("../postflight.cjs");
const { aggregateLines } = require("../aggregate-raw.cjs");

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const token = "aaa.bbb.ccc";
const party = (n) => ({ accountId: uuid(n), sub: `s${n}`, token });
const fixture = (senders = FANIN_MIN_SENDERS) => ({
  baseUrl: "http://127.0.0.1:3000",
  customers: [party(1), party(2), party(3)],
  fanIn: {
    fund: party(10),
    relief: party(11),
    senders: Array.from({ length: senders }, (_, i) => party(100 + i)),
  },
});

test("fan-in is a scenario with the plan phases 50, 100, 200, 300, 400 and five 600/s bursts in 30 minutes", () => {
  assert(SCENARIOS.includes("fan-in"));
  const plan = fanInPlan();
  assert.deepEqual(
    plan.phases.filter((p) => !p.label.startsWith("burst")).map((p) => [p.label, p.rate, p.seconds]),
    [
      ["p50", 50, 180],
      ["p100", 100, 420],
      ["p200", 200, 300],
      ["p300", 300, 300],
      ["p400", 400, 300],
      ["rec", 100, 300],
    ],
  );
  const bursts = plan.phases.filter((p) => p.phase === "burst");
  assert.equal(bursts.length, 5);
  const rec = plan.phases.find((p) => p.label === "rec");
  for (const b of bursts) {
    // 500 on top of the 100/s recovery = 600/s, entirely inside the recovery window and never inside 400/s.
    assert.equal(b.rate + rec.rate, 600);
    assert.equal(b.seconds, 10);
    assert(b.start >= rec.start && b.start + b.seconds <= rec.start + rec.seconds);
  }
  // Phases follow each other without overlap up to the recovery section.
  const steady = plan.phases.filter((p) => p.phase !== "burst");
  for (let i = 1; i < steady.length; i += 1)
    assert.equal(steady[i].start, steady[i - 1].start + steady[i - 1].seconds);
  assert.equal(plan.seconds, 1800);
  assert.equal(durationSeconds("fan-in"), 1830);
  assert.equal(fanInTransfers(), 376011);
});

test("fan-in workload: one k6 scenario per phase, background 120 RPS, a spend a minute, owner reads", () => {
  const w = workload("fan-in");
  for (const p of fanInPlan().phases) {
    const s = w.scenarios[`fanin_${p.label}`];
    assert.equal(s.executor, "constant-arrival-rate");
    assert.equal(s.rate, p.rate);
    assert.equal(s.duration, `${p.seconds}s`);
    assert.equal(s.startTime, `${p.start}s`);
    assert.equal(s.exec, "donate");
    assert.equal(s.tags.phase, p.phase);
    // Enough VUs for ~3 s of latency at the phase rate (the fan-in client waits up to 10 s).
    assert(s.maxVUs >= p.rate * 3);
  }
  assert.equal(w.scenarios.read_120.rate + w.scenarios.write_120.rate, 600); // per 5 s = 120 RPS
  assert.equal(w.scenarios.read_120.duration, "1800s");
  assert.equal(w.scenarios.fanin_spend.exec, "spend");
  assert.equal(w.scenarios.fanin_spend.timeUnit, "60s");
  assert.equal(w.scenarios.fanin_owner_read.timeUnit, "2s");
  for (const ph of ["p50", "p100", "p200", "p300"])
    assert.deepEqual(w.thresholds[`transfer_latency{phase:${ph}}`], ["p(95)<300", "p(99)<1000"]);
  assert.equal(w.thresholds["transfer_latency{phase:p400}"], undefined); // the ceiling probe is measured only
  assert.deepEqual(w.thresholds["transfer_latency{phase:burst}"], ["p(99)<2000"]);
  assert.deepEqual(w.thresholds["transfer_latency{plateau:120}"], ["p(95)<300", "p(99)<1000"]);
  assert.deepEqual(w.thresholds.dropped_iterations, ["count==0"]);
  assert.deepEqual(w.thresholds.system_errors, ["rate<0.001"]);
  assert.equal(maxTransfers("fan-in"), 43201);
});

test("fan-in smoke is short and keeps the same structure", () => {
  const w = workload("fan-in", true);
  assert(w.scenarios.fanin_p300 && w.scenarios.fanin_burst1 && w.scenarios.fanin_spend);
  assert(durationSeconds("fan-in", true) <= 60);
  assert(fanInTransfers(true) < 200);
});

test("validateFanIn needs enough distinct senders, a fund and a relief point", () => {
  assert.doesNotThrow(() => validateFanIn(fixture()));
  assert.throws(() => validateFanIn(fixture(FANIN_MIN_SENDERS - 1)), /too few senders/);
  assert.doesNotThrow(() => validateFanIn(fixture(5), 5));
  const dup = fixture();
  dup.fanIn.senders[3] = party(10); // the fund as a sender
  assert.throws(() => validateFanIn(dup), /distinct/);
  const overlap = fixture();
  overlap.fanIn.relief = party(1); // a background customer
  assert.throws(() => validateFanIn(overlap), /distinct/);
  const bad = fixture();
  bad.fanIn.fund.token = "not-a-jwt";
  assert.throws(() => validateFanIn(bad), /account\/token/);
  assert.throws(() => validateFanIn({ customers: [] }), /too few senders/);
});

const totals = (over = {}) => ({
  fundBefore: "0",
  fundAfter: "370000",
  inCount: 400,
  inSum: "400000",
  outSum: "30000",
  badDonations: 0,
  outCount: 30,
  fundLines: 430,
  clientCompleted: 398,
  ...over,
});

test("assertFanIn: the fund matches donations minus payments to the dong", () => {
  assert.equal(assertFanIn(totals()).committedNotSeen, 2);
  assert.throws(() => assertFanIn(totals({ fundAfter: "369999" })), /fund balance delta/);
  assert.throws(() => assertFanIn(totals({ clientCompleted: 401 })), /missing from the database/);
  assert.throws(() => assertFanIn(totals({ fundLines: 431 })), /not from this run/);
  assert.throws(() => assertFanIn(totals({ fundLines: 429 })), /not from this run/);
  assert.throws(() => assertFanIn(totals({ badDonations: 1 })), /two ledger lines/);
  // Above the 2^53 range the comparison stays exact (bigint).
  assert.doesNotThrow(() =>
    assertFanIn(totals({ fundBefore: "9007199254740993", fundAfter: "9007199255110993" })),
  );
});

test("aggregateLines gives each fan-in phase its own plateau with its own dropped iterations", async () => {
  const T0 = Date.parse("2026-11-29T10:00:00.000Z");
  const http = (scenario, status, ms) =>
    JSON.stringify({
      type: "Point",
      metric: "http_req_duration",
      data: { time: new Date(T0 + ms).toISOString(), value: 50, tags: { scenario, name: "POST /v1/transfers", status: String(status) } },
    });
  const dropped = (scenario, n) =>
    JSON.stringify({
      type: "Point",
      metric: "dropped_iterations",
      data: { time: new Date(T0).toISOString(), value: n, tags: { scenario } },
    });
  const lines = [
    http("fanin_p300", 201, 0),
    http("fanin_p300", 201, 1000),
    http("fanin_p400", 201, 2000),
    http("fanin_p400", 503, 3000),
    http("read_120", 200, 0),
    http("write_120", 201, 500),
    dropped("fanin_p400", 3),
  ];
  async function* gen() {
    yield* lines;
  }
  const agg = await aggregateLines(gen());
  assert.equal(agg.plateaus.fanin_p300.requests, 2);
  assert.equal(agg.plateaus.fanin_p300.meetsDoD3, true);
  assert.equal(agg.plateaus.fanin_p400.systemErrors, 1);
  assert.equal(agg.plateaus.fanin_p400.droppedIterations, 3);
  assert.equal(agg.plateaus.fanin_p400.meetsDoD3, false);
  assert.equal(agg.plateaus["120"].requests, 2);
  assert.equal(agg.plateaus["120"].droppedIterations, 0);
});

test("fan-in without the fund payout (FANIN_SPEND=0) drops only the spend scenario", () => {
  const w = workload("fan-in", false, { spend: false });
  assert.equal(w.scenarios.fanin_spend, undefined);
  assert(w.scenarios.fanin_p300 && w.scenarios.fanin_burst1 && w.scenarios.fanin_owner_read);
  assert.equal(Object.keys(w.scenarios).length, Object.keys(workload("fan-in").scenarios).length - 1);
  assert(workload("fan-in", false, { spend: true }).scenarios.fanin_spend); // default unchanged
});

test("fan-in with the population background swaps only the ordinary traffic for the J1/J2/J3 session mix", () => {
  const base = workload("fan-in");
  const w = workload("fan-in", false, { background: "population" });
  for (const k of ["read_120", "write_120"]) assert.equal(w.scenarios[k], undefined);
  assert.equal(w.scenarios.j1_120.exec, "journey1");
  assert.equal(w.scenarios.j2_120.exec, "journey2");
  assert.equal(w.scenarios.j3_120.exec, "journey3");
  for (const k of ["j1_120", "j2_120", "j3_120"]) {
    assert.equal(w.scenarios[k].duration, "1800s");
    assert.equal(w.scenarios[k].tags.plateau, "120"); // the same plateau tag as the 3-customer background
    assert(w.scenarios[k].maxVUs >= w.scenarios[k].preAllocatedVUs);
  }
  // about 11.9 transfers/s and 108 reads/s: the J2 share of 120 RPS
  const sessionsPerSecond = (w.scenarios.j1_120.rate + w.scenarios.j2_120.rate + w.scenarios.j3_120.rate) / 1000;
  assert(Math.abs(sessionsPerSecond - 120 / 5.55) < 0.05);
  // every fund phase and threshold is untouched
  for (const k of Object.keys(base.scenarios).filter((k) => k.startsWith("fanin_")))
    assert.deepEqual(w.scenarios[k], base.scenarios[k]);
  assert.deepEqual(w.thresholds, base.thresholds);
  assert.equal(workload("fan-in", false, { background: "" }).scenarios.read_120.rate, base.scenarios.read_120.rate);
});

test("fan-in with FANIN_BACKGROUND=none drives the fund alone: no ordinary traffic and no thresholds for it", () => {
  const base = workload("fan-in");
  const w = workload("fan-in", false, { background: "none" });
  assert.deepEqual(
    Object.keys(w.scenarios),
    Object.keys(base.scenarios).filter((k) => k.startsWith("fanin_")),
  );
  for (const k of Object.keys(w.scenarios)) assert.deepEqual(w.scenarios[k], base.scenarios[k]);
  assert.equal(Object.keys(w.thresholds).filter((k) => k.includes("plateau:120")).length, 0);
  assert.deepEqual(w.thresholds["transfer_latency{phase:p300}"], ["p(95)<300", "p(99)<1000"]);
  // a typo must not silently add 120 RPS of background to a paid run
  assert.throws(() => workload("fan-in", false, { background: "None" }), /FANIN_BACKGROUND/);
});

test("FANIN_PLAN=short climbs 100, 200, 300 and stops: no bursts, no 400 probe", () => {
  const plan = fanInPlan(false, "short");
  assert.deepEqual(
    plan.phases.map((p) => [p.label, p.rate, p.start, p.seconds]),
    [["p100", 100, 0, 120], ["p200", 200, 120, 120], ["p300", 300, 240, 180]],
  );
  assert.equal(plan.seconds, 420);
  assert.equal(fanInTransfers(false, "short"), 100 * 120 + 200 * 120 + 300 * 180 + 3);
  assert.equal(durationSeconds("fan-in", false, "short"), 450);
  const w = workload("fan-in", false, { plan: "short", background: "none", spend: false });
  assert.deepEqual(Object.keys(w.scenarios), ["fanin_p100", "fanin_p200", "fanin_p300", "fanin_owner_read"]);
  assert.equal(w.scenarios.fanin_owner_read.duration, "420s");
  assert.deepEqual(w.thresholds["transfer_latency{phase:p300}"], ["p(95)<300", "p(99)<1000"]);
  for (const phase of ["p50", "burst"]) assert.equal(w.thresholds[`transfer_latency{phase:${phase}}`], undefined);
});

test("FANIN_PLAN=hold300 is five minutes at 300/s; an unknown plan is refused", () => {
  const plan = fanInPlan(false, "hold300");
  assert.deepEqual(plan.phases.map((p) => [p.label, p.rate, p.start, p.seconds]), [["p300", 300, 0, 300]]);
  assert.equal(plan.seconds, 300);
  assert.equal(workload("fan-in", false, { plan: "hold300" }).scenarios.read_120.duration, "300s");
  assert.equal(fanInPlan(false, "").seconds, 1800);
  assert.equal(fanInPlan(false, "full").seconds, 1800);
  assert.throws(() => fanInPlan(false, "shrot"), /FANIN_PLAN/);
});

test("fan-in with population donors: the customers donate, there are no own senders", () => {
  const pop = (customers, senders = []) => ({
    population: { clean: customers.length },
    customers,
    fanIn: { fund: party(10), relief: party(11), senders, donors: "population" },
  });
  const customers = Array.from({ length: 8 }, (_, i) => party(200 + i));
  const f = pop(customers);
  assert.doesNotThrow(() => validateFanIn(f, 5));
  assert.equal(fanInDonors(f), customers); // the same people that carry the background
  const own = fixture(5);
  assert.equal(fanInDonors(own), own.fanIn.senders); // without the flag the donors are the own senders
  assert.throws(() => validateFanIn(pop(customers.slice(0, 3)), 5), /population donors/); // too few people
  assert.throws(() => validateFanIn(pop(customers, [party(300)]), 5), /population donors/); // own senders are not allowed
  assert.throws(() => validateFanIn({ ...f, population: undefined }, 5), /population donors/);
  // The accounts of the fund and the relief point still must not be a customer's.
  assert.throws(() => validateFanIn(pop([...customers.slice(1), party(10)]), 5), /distinct/);
  // A VU checks the fixture before the shared array of customers exists.
  assert.doesNotThrow(() => validateFanIn({ ...f, customers: undefined }, 5));
});

test("populationBudget: donations cost their own amount, only background transfers are priced as v2 transfers", async () => {
  const { populationBudget } = await import("../lib/config.js");
  // The full fund run with population donors and no background: 8.000 donors on a 50M clean deposit.
  assert.equal(populationBudget({ customers: 8000, background: 0, donations: fanInTransfers(false, "full") }), 48_000n);
  assert.equal(populationBudget({ customers: 8000, background: 43_201, donations: 0 }), 9_000_000n);
  assert.equal(populationBudget({ customers: 8000, background: 43_201, donations: 376_011 }), 9_048_000n);
  assert.equal(populationBudget({ customers: 10, background: 400, donations: 0 }), 60_000_000n);
});
