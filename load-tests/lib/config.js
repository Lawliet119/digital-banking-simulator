import { journeyRates, AVG_REQUESTS_PER_SESSION, JOURNEY_WEIGHTS, LOGNORMAL_MAX } from "./population.js";

export const V2_SCENARIOS = [
  "v2-smoke",
  "v2-warmup",
  "v2-baseline",
  "v2-write-heavy",
  "v2-hot-account",
  "v2-ramp",
  "v2-spike",
];
export const SCENARIOS = [
  "baseline",
  "hot-account",
  "duplicate",
  "stress",
  "rate-limit",
  "redis-fault",
  "fan-in",
  ...V2_SCENARIOS,
];
export const AMOUNT = "1000";
/**
 * The HTTP statuses a scenario treats as an answer of the system (everything else, and 0, is a system error).
 * 429 belongs to the `rate-limit` scenario only: there the application limiter is the thing under test. In every other
 * scenario the limits are raised for the run (README, «Chuẩn bị môi trường riêng»), so a 429 is the WAF or the ALB
 * pushing back and has to count against `system_errors` (BL-415, DBS-166 review #2). `aggregate-raw.cjs` applies the
 * same rule to the raw file.
 */
export function validStatuses(kind) {
  return kind === "rate-limit" ? [200, 201, 422, 429] : [200, 201, 422];
}
export const SYSTEM_TAGS = [
  "status",
  "method",
  "name",
  "scenario",
  "expected_response",
];

export function sameCompletedBodies(bodies) {
  const first = bodies[0];
  return (
    bodies.length > 0 &&
    bodies.every(
      (b) =>
        b &&
        Object.keys(b).length === 2 &&
        typeof b.transferId === "string" &&
        b.transferId === first.transferId &&
        b.status === "COMPLETED",
    )
  );
}

/**
 * Hot-account plan, stage 0b: many donors, ONE receiving account (a charity fund after a livestream call). Each phase
 * is its own k6 scenario `fanin_<label>` so latency, errors and dropped iterations are read per phase. The 300/s phase
 * is the stop rule of stage 0c ("ceiling >= 300: stop and discuss"). The bursts add 500/s on top of the 100/s recovery
 * scenario for 10 s each (600/s in total); they are separate scenarios tagged `phase:burst` so they never mix into the
 * 400/s statistics. Times are seconds from the start of the run.
 *
 * `name` (env FANIN_PLAN): "full" (default, 30 min); "short" climbs 100 → 200 → 300 in 7 minutes, to check an
 * environment before the full run; "hold300" is 5 minutes at 300/s alone. A smoke run ignores it.
 */
export function fanInPlan(smoke = false, name = "full") {
  if (name && !FANIN_PLANS.includes(name)) throw new Error(`FANIN_PLAN must be one of ${FANIN_PLANS.join(", ")}`);
  if (smoke)
    return {
      phases: [
        { label: "p300", rate: 5, start: 0, seconds: 10, phase: "p300" },
        { label: "rec", rate: 2, start: 10, seconds: 10, phase: "rec" },
        { label: "burst1", rate: 8, start: 12, seconds: 5, phase: "burst" },
      ],
      seconds: 20,
      background: 5,
      spend: { every: 5, start: 5, amount: AMOUNT },
      ownerReadEvery: 2,
    };
  if (name === "short") return steadyPlan([["p100", 100, 120], ["p200", 200, 120], ["p300", 300, 180]]);
  if (name === "hold300") return steadyPlan([["p300", 300, 300]]);
  const phases = [
    { label: "p50", rate: 50, start: 0, seconds: 180, phase: "p50" },
    { label: "p100", rate: 100, start: 180, seconds: 420, phase: "p100" },
    { label: "p200", rate: 200, start: 600, seconds: 300, phase: "p200" },
    { label: "p300", rate: 300, start: 900, seconds: 300, phase: "p300" },
    { label: "p400", rate: 400, start: 1200, seconds: 300, phase: "p400" },
    { label: "rec", rate: 100, start: 1500, seconds: 300, phase: "rec" },
  ];
  for (let i = 0; i < 5; i += 1)
    phases.push({
      label: `burst${i + 1}`,
      rate: 500,
      start: 1520 + i * 60,
      seconds: 10,
      phase: "burst",
    });
  return {
    phases,
    seconds: 1800,
    background: 120,
    // The fund pays a relief point once a minute while donations pour in: it takes the fund row lock.
    spend: { every: 60, start: 60, amount: "100000" },
    // Stand-in for the public fund page (not built yet): the owner's history every 2 s.
    ownerReadEvery: 2,
  };
}

const FANIN_PLANS = ["full", "short", "hold300"];

/** Phases one after the other, with the payout and the owner's reads of the full plan. */
function steadyPlan(steps) {
  let start = 0;
  const phases = steps.map(([label, rate, seconds]) => {
    const phase = { label, rate, start, seconds, phase: label };
    start += seconds;
    return phase;
  });
  return {
    phases,
    seconds: start,
    background: 120,
    spend: { every: 60, start: 60, amount: "100000" },
    ownerReadEvery: 2,
  };
}

/** Donations of the plan, plus one per scenario for an iteration released on the duration boundary. */
export function fanInTransfers(smoke = false, name = "full") {
  const { phases } = fanInPlan(smoke, name);
  return phases.reduce((n, p) => n + p.rate * p.seconds + 1, 0);
}

export function workload(kind, smoke = false, opts = {}) {
  if (!SCENARIOS.includes(kind)) throw new Error("Unknown load scenario");
  const thresholds = { checks: ["rate==1"], system_errors: ["rate<0.001"] };
  const options = {
    scenarios: {},
    thresholds,
    systemTags: SYSTEM_TAGS,
    batch: 10,
    batchPerHost: 10,
  };
  const profile = smoke ? "smoke" : "full";
  const arrival = (
    rate,
    timeUnit,
    duration,
    exec,
    plateau,
    startTime = "0s",
  ) => ({
    executor: "constant-arrival-rate",
    rate,
    timeUnit,
    duration,
    exec,
    startTime,
    preAllocatedVUs: smoke ? 10 : 100,
    maxVUs: smoke ? 20 : 300,
    gracefulStop: "10s",
    tags: { plateau: String(plateau), profile },
  });
  if (kind === "rate-limit") {
    options.scenarios.boundary = {
      executor: "shared-iterations",
      vus: 1,
      iterations: 1,
      maxDuration: "180s",
      tags: { profile },
    };
  } else {
    thresholds.dropped_iterations = ["count==0"];
    if (kind === "baseline" || kind === "stress" || kind === "redis-fault") {
      // redis-fault (DBS-167): one 120 RPS plateau of 900 s, the same mix and thresholds as the baseline plateau.
      const rates = smoke
        ? [5]
        : kind === "baseline"
          ? [12, 60, 120]
          : kind === "redis-fault"
            ? [120]
            : [120, 180, 240];
      const seconds = smoke ? 5 : kind === "stress" ? 300 : 900;
      rates.forEach((rate, i) => {
        options.scenarios[`read_${rate}`] = arrival(
          rate * 4,
          "5s",
          `${seconds}s`,
          "read",
          rate,
          `${i * (seconds + 10)}s`,
        );
        options.scenarios[`write_${rate}`] = arrival(
          rate,
          "5s",
          `${seconds}s`,
          "write",
          rate,
          `${i * (seconds + 10)}s`,
        );
        for (const operation of ["balance", "history"]) {
          thresholds[`read_latency{plateau:${rate},operation:${operation}}`] = [
            "p(95)<150",
          ];
        }
        thresholds[`transfer_latency{plateau:${rate}}`] = [
          "p(95)<300",
          "p(99)<1000",
        ];
      });
    } else if (kind === "fan-in") {
      const plan = fanInPlan(smoke, opts.plan);
      // FANIN_BACKGROUND: empty = the 3-customer mix, "population" = the v2 session mix, "none" = the fund alone.
      // Anything else is refused: a typo must not put 120 RPS of background into a paid run.
      if (opts.background && !["population", "none"].includes(opts.background))
        throw new Error('FANIN_BACKGROUND must be empty, "population" or "none"');
      for (const p of plan.phases) {
        options.scenarios[`fanin_${p.label}`] = {
          executor: "constant-arrival-rate",
          rate: p.rate,
          timeUnit: "1s",
          duration: `${p.seconds}s`,
          exec: "donate",
          startTime: `${p.start}s`,
          // The fan-in client waits up to 10 s (FANIN_TIMEOUT): size VUs for a few seconds of latency, so a dropped
          // iteration means the system could not keep up, not that k6 ran out of VUs at the first slow second.
          preAllocatedVUs: Math.max(10, Math.ceil(p.rate / 2)),
          maxVUs: Math.max(20, p.rate * 3),
          gracefulStop: "15s",
          tags: { plateau: `fanin_${p.label}`, phase: p.phase, profile },
        };
      }
      // Ordinary traffic in parallel: the baseline 120 RPS mix (80% reads / 20% transfers among the 3 customers).
      const bg = plan.background;
      if (opts.background === "none") {
        // No ordinary traffic at all.
      } else if (opts.background === "population") {
        // Ordinary traffic as the v2 session mix on the 8.000-customer population (J1 35 % / J2 55 % / J3 10 %), the
        // same background as KB-04 (hot merchant). The 3-customer 80/20 mix makes three accounts hot and takes the
        // PIN row lock of three customers on every transfer; it measured the fund and that background together.
        const r = journeyRates(bg);
        const sized = (share) => ({
          preAllocatedVUs: smoke ? 2 : Math.max(2, Math.ceil(bg * share)),
          maxVUs: smoke ? 10 : Math.max(10, Math.ceil(bg * share * 4)),
        });
        for (const [k, rate, exec, journey, share] of [
          [`j1_${bg}`, r.j1, "journey1", "J1", 0.15],
          [`j2_${bg}`, r.j2, "journey2", "J2", 0.35],
          [`j3_${bg}`, r.j3, "journey3", "J3", 0.08],
        ])
          options.scenarios[k] = {
            executor: "constant-arrival-rate",
            rate,
            timeUnit: "1000s",
            duration: `${plan.seconds}s`,
            exec,
            ...sized(share),
            gracefulStop: "15s",
            tags: { journey, plateau: String(bg), profile },
          };
      } else {
        options.scenarios[`read_${bg}`] = arrival(bg * 4, "5s", `${plan.seconds}s`, "read", bg);
        options.scenarios[`write_${bg}`] = arrival(bg, "5s", `${plan.seconds}s`, "write", bg);
      }
      // The fund pays out once a minute by default. `opts.spend === false` (FANIN_SPEND=0) leaves the payout out: during the drive a payout
      // queues behind the donors' row locks (ADR-17 amendment: ~9 s with 40 donations in flight, past the 2 s lock timeout), so at 300/s
      // it returns 503 and says nothing about what the fund can receive.
      if (opts.spend !== false)
      options.scenarios.fanin_spend = {
        executor: "constant-arrival-rate",
        rate: 1,
        timeUnit: `${plan.spend.every}s`,
        duration: `${plan.seconds - plan.spend.start}s`,
        exec: "spend",
        startTime: `${plan.spend.start}s`,
        preAllocatedVUs: 2,
        maxVUs: 4,
        gracefulStop: "15s",
        tags: { plateau: "fanin_spend", phase: "spend", profile },
      };
      options.scenarios.fanin_owner_read = {
        executor: "constant-arrival-rate",
        rate: 1,
        timeUnit: `${plan.ownerReadEvery}s`,
        duration: `${plan.seconds}s`,
        exec: "ownerRead",
        preAllocatedVUs: 2,
        maxVUs: 6,
        gracefulStop: "15s",
        tags: { plateau: "fanin_owner_read", phase: "owner_read", profile },
      };
      // Targets of the plan (docs: PLAN-hot-account §2): steady phases up to 300/s keep the NFR transfer latency;
      // the bursts may be slow but complete. 400/s is the probe for the ceiling: measured, no latency threshold.
      for (const phase of ["p50", "p100", "p200", "p300"].filter((ph) =>
        plan.phases.some((p) => p.phase === ph),
      ))
        thresholds[`transfer_latency{phase:${phase}}`] = ["p(95)<300", "p(99)<1000"];
      if (plan.phases.some((p) => p.phase === "burst"))
        thresholds["transfer_latency{phase:burst}"] = ["p(99)<2000"];
      if (opts.background !== "none") {
        thresholds[`transfer_latency{plateau:${bg}}`] = ["p(95)<300", "p(99)<1000"];
        for (const operation of ["balance", "history"])
          thresholds[`read_latency{plateau:${bg},operation:${operation}}`] = ["p(95)<150"];
      }
      thresholds.fanin_completed = ["count>0"];
    } else if (kind === "v2-smoke" || kind === "v2-warmup" || kind === "v2-baseline") {
      // P0-B (§1.2, §4 KB-00 / KB-01 / KB-02): session mix J1 (35 %) / J2 (55 %) / J3 (10 %).
      const rates =
        kind === "v2-smoke"
          ? [2]
          : kind === "v2-warmup"
            ? [smoke ? 5 : 60]
            : smoke
              ? [5]
              : [12, 60, 120];
      const seconds =
        kind === "v2-smoke"
          ? smoke
            ? 15
            : 120
          : kind === "v2-warmup"
            ? smoke
              ? 15
              : 1800
            : smoke
              ? 15
              : 900;
      const addJourney = (name, rate, exec, journey, plateau, startTime, vusBase) => {
        options.scenarios[name] = {
          executor: "constant-arrival-rate",
          rate,
          timeUnit: "1000s",
          duration: `${seconds}s`,
          exec,
          startTime,
          preAllocatedVUs: Math.max(2, Math.ceil(vusBase)),
          maxVUs: Math.max(10, Math.ceil(vusBase * 4)),
          gracefulStop: "15s",
          tags: { journey, plateau: String(plateau), profile },
        };
      };
      rates.forEach((rps, i) => {
        const startTime = `${i * (seconds + 10)}s`;
        const r = journeyRates(rps);
        addJourney(`j1_${rps}`, r.j1, "journey1", "J1", rps, startTime, Math.max(2, rps * 0.15));
        addJourney(`j2_${rps}`, r.j2, "journey2", "J2", rps, startTime, Math.max(2, rps * 0.35));
        addJourney(`j3_${rps}`, r.j3, "journey3", "J3", rps, startTime, Math.max(1, rps * 0.08));
        if (kind === "v2-baseline") {
          thresholds[`transfer_latency{plateau:${rps}}`] = ["p(95)<300", "p(99)<1000"];
          for (const op of ["accounts", "balance", "history", "notifications", "lookup", "limits", "transfer_status", "insights"]) {
            thresholds[`read_latency{plateau:${rps},operation:${op}}`] = ["p(95)<150"];
          }
        }
      });
      if (kind === "v2-smoke") {
        thresholds.system_errors = ["rate==0"];
      }
      if (kind === "v2-baseline" && opts.staff) {
        // P0-D (§4 KB-12): 3 staff polling fraud-flags every 15 s and graph-alerts every 30 s in parallel with KB-02 (no review).
        const totalSec = rates.length * seconds + (rates.length - 1) * 10;
        options.scenarios.ops_flags = {
          executor: "constant-arrival-rate",
          rate: 3,
          timeUnit: "15s",
          duration: `${totalSec}s`,
          exec: "staffPollFlags",
          preAllocatedVUs: 2,
          maxVUs: 6,
          gracefulStop: "15s",
          tags: { journey: "OPS", plateau: "ops", profile },
        };
        options.scenarios.ops_graph_alerts = {
          executor: "constant-arrival-rate",
          rate: 3,
          timeUnit: "30s",
          duration: `${totalSec}s`,
          exec: "staffPollGraphAlerts",
          preAllocatedVUs: 2,
          maxVUs: 6,
          gracefulStop: "15s",
          tags: { journey: "OPS", plateau: "ops", profile },
        };
        thresholds["read_latency{operation:ops_flags}"] = ["p(95)<500"];
        thresholds["read_latency{operation:ops_flag_detail}"] = ["p(95)<500"];
        thresholds["read_latency{operation:ops_graph_alerts}"] = ["p(95)<500"];
      }
    } else if (kind === "v2-ramp") {
      // P0-E (§4 KB-08): breakpoint ramp 120 -> 360 RPS (+30 RPS every 3 min) with abortOnFail.
      const stepList = smoke ? [5, 10] : [120, 150, 180, 210, 240, 270, 300, 330, 360];
      const stepSec = smoke ? 10 : 180;
      const makeStages = (leg) =>
        stepList.flatMap((rps, idx) => {
          const target = journeyRates(rps)[leg];
          return idx === 0
            ? [{ target, duration: `${stepSec}s` }]
            : [
                { target, duration: "1s" },
                { target, duration: `${stepSec - 1}s` },
              ];
        });
      const start = journeyRates(stepList[0]);
      for (const [name, leg, exec, journey, vusMax] of [
        ["j1_ramp", "j1", "journey1", "J1", smoke ? 15 : 120],
        ["j2_ramp", "j2", "journey2", "J2", smoke ? 25 : 240],
        ["j3_ramp", "j3", "journey3", "J3", smoke ? 10 : 60],
      ]) {
        options.scenarios[name] = {
          executor: "ramping-arrival-rate",
          startRate: start[leg],
          timeUnit: "1000s",
          stages: makeStages(leg),
          exec,
          preAllocatedVUs: Math.max(4, Math.ceil(vusMax / 4)),
          maxVUs: vusMax,
          gracefulStop: "15s",
          tags: { journey, plateau: "ramp", profile },
        };
      }
      thresholds.system_errors = [
        { threshold: "rate<0.01", abortOnFail: true, delayAbortEval: smoke ? "10s" : "60s" },
      ];
      thresholds.transfer_latency = [
        { threshold: "p(95)<1000", abortOnFail: true, delayAbortEval: smoke ? "15s" : "120s" },
      ];
    } else if (kind === "v2-spike") {
      // P0-E (§4 KB-09): 12 RPS (3 min) -> 240 RPS in 10 s -> hold 3 min -> 12 RPS (10 min recovery).
      const rawStages = smoke
        ? [
            { rps: 2, duration: "5s" },
            { rps: 10, duration: "2s" },
            { rps: 10, duration: "5s" },
            { rps: 2, duration: "2s" },
            { rps: 2, duration: "10s" },
          ]
        : [
            { rps: 12, duration: "180s" },
            { rps: 240, duration: "10s" },
            { rps: 240, duration: "180s" },
            { rps: 12, duration: "10s" },
            { rps: 12, duration: "600s" },
          ];
      const start = journeyRates(rawStages[0].rps);
      for (const [name, leg, exec, journey, vusMax] of [
        ["j1_spike", "j1", "journey1", "J1", smoke ? 15 : 100],
        ["j2_spike", "j2", "journey2", "J2", smoke ? 25 : 200],
        ["j3_spike", "j3", "journey3", "J3", smoke ? 10 : 50],
      ]) {
        options.scenarios[name] = {
          executor: "ramping-arrival-rate",
          startRate: start[leg],
          timeUnit: "1000s",
          stages: rawStages.map((s) => ({ target: journeyRates(s.rps)[leg], duration: s.duration })),
          exec,
          preAllocatedVUs: Math.max(4, Math.ceil(vusMax / 4)),
          maxVUs: vusMax,
          gracefulStop: "15s",
          tags: { journey, plateau: "spike", profile },
        };
      }
      thresholds.system_errors = ["rate<0.01"];
    } else if (kind === "v2-write-heavy") {
      // P0-B (§1.2, §4 KB-03): variant W — 120 RPS, 80 % reads / 20 % transfers on population (8.000 customers).
      const rate = smoke ? 5 : 120;
      const seconds = smoke ? 15 : 900;
      options.scenarios[`w_read_${rate}`] = {
        ...arrival(rate * 4, "5s", `${seconds}s`, "wRead", rate),
        tags: { journey: "W", plateau: String(rate), profile },
      };
      options.scenarios[`w_write_${rate}`] = {
        ...arrival(rate, "5s", `${seconds}s`, "wWrite", rate),
        tags: { journey: "W", plateau: String(rate), profile },
      };
      thresholds[`transfer_latency{plateau:${rate}}`] = ["p(95)<300", "p(99)<1000"];
      for (const operation of ["balance", "history"]) {
        thresholds[`read_latency{plateau:${rate},operation:${operation}}`] = ["p(95)<150"];
      }
    } else if (kind === "v2-hot-account") {
      // P0-B (§4 KB-04): merchant M receives 20 transfers/s from rotating clean population + 60 RPS journey mix background.
      const hotRate = smoke ? 2 : 20;
      const bgRps = smoke ? 5 : 60;
      const seconds = smoke ? 15 : 900;
      options.scenarios.hot_merchant = {
        executor: "constant-arrival-rate",
        rate: hotRate,
        timeUnit: "1s",
        duration: `${seconds}s`,
        exec: "hotMerchant",
        preAllocatedVUs: smoke ? 5 : 40,
        maxVUs: smoke ? 15 : 120,
        gracefulStop: "15s",
        tags: { journey: "HOT", plateau: `hot_${hotRate}`, profile },
      };
      const r = journeyRates(bgRps);
      for (const [k, rate, exec, journey] of [
        [`j1_${bgRps}`, r.j1, "journey1", "J1"],
        [`j2_${bgRps}`, r.j2, "journey2", "J2"],
        [`j3_${bgRps}`, r.j3, "journey3", "J3"],
      ]) {
        options.scenarios[k] = {
          executor: "constant-arrival-rate",
          rate,
          timeUnit: "1000s",
          duration: `${seconds}s`,
          exec,
          preAllocatedVUs: smoke ? 2 : 20,
          maxVUs: smoke ? 10 : 80,
          gracefulStop: "15s",
          tags: { journey, plateau: String(bgRps), profile },
        };
      }
      thresholds[`transfer_latency{plateau:hot_${hotRate}}`] = ["p(95)<1000"];
      thresholds[`transfer_latency{plateau:${bgRps}}`] = ["p(95)<300", "p(99)<1000"];
    } else if (kind === "hot-account") {
      options.scenarios.hot = arrival(
        smoke ? 2 : 20,
        "1s",
        smoke ? "5s" : "900s",
        "default",
        smoke ? 2 : 20,
      );
      thresholds.transfer_latency = ["p(95)<1000"];
    } else {
      options.scenarios.duplicates = arrival(
        1,
        "1s",
        smoke ? "3s" : "60s",
        "default",
        1,
      );
      thresholds.transfer_latency = ["p(95)<300"];
    }
  }
  return options;
}

export function durationSeconds(kind, smoke = false, fanInName = "full") {
  if (kind === "rate-limit") return 180;
  if (kind === "fan-in") return fanInPlan(smoke, fanInName).seconds + 30;
  if (kind === "v2-smoke") return smoke ? 30 : 150;
  if (kind === "v2-warmup") return smoke ? 30 : 1830;
  if (kind === "v2-baseline") return smoke ? 30 : 2750;
  if (kind === "v2-ramp") return smoke ? 40 : 1680;
  if (kind === "v2-spike") return smoke ? 40 : 1020;
  if (kind === "v2-write-heavy" || kind === "v2-hot-account") return smoke ? 30 : 930;
  if (smoke) return 30;
  return kind === "baseline"
    ? 2750
    : kind === "stress"
      ? 950
      : kind === "hot-account" || kind === "redis-fault"
        ? 930
        : 90;
}

export function maxTransfers(kind, smoke = false) {
  if (smoke && kind === "fan-in") return 5 * 20 / 5 + 1;
  if (kind === "v2-smoke") return Math.ceil((2 * (smoke ? 15 : 120) * JOURNEY_WEIGHTS.J2) / AVG_REQUESTS_PER_SESSION) + 2;
  if (kind === "v2-warmup") return Math.ceil(((smoke ? 5 : 60) * (smoke ? 15 : 1800) * JOURNEY_WEIGHTS.J2) / AVG_REQUESTS_PER_SESSION) + 5;
  if (kind === "v2-baseline")
    return smoke
      ? Math.ceil((5 * 15 * JOURNEY_WEIGHTS.J2) / AVG_REQUESTS_PER_SESSION) + 2
      : Math.ceil(((12 + 60 + 120) * 900 * JOURNEY_WEIGHTS.J2) / AVG_REQUESTS_PER_SESSION) + 10;
  if (kind === "v2-ramp")
    return smoke
      ? 20
      : Math.ceil(((120 + 150 + 180 + 210 + 240 + 270 + 300 + 330 + 360) * 180 * JOURNEY_WEIGHTS.J2) / AVG_REQUESTS_PER_SESSION) + 20;
  if (kind === "v2-spike")
    return smoke
      ? 20
      : Math.ceil(((12 * 780 + 240 * 200) * JOURNEY_WEIGHTS.J2) / AVG_REQUESTS_PER_SESSION) + 20;
  if (kind === "v2-write-heavy") return smoke ? 16 : 120 * 900 / 5 + 5;
  if (kind === "v2-hot-account")
    return smoke
      ? 35 + Math.ceil((5 * 15 * JOURNEY_WEIGHTS.J2) / AVG_REQUESTS_PER_SESSION)
      : 20 * 900 + Math.ceil((60 * 900 * JOURNEY_WEIGHTS.J2) / AVG_REQUESTS_PER_SESSION) + 10;
  if (smoke) return kind === "rate-limit" ? 10 : 12;
  // Arrival executors may release a final iteration on the duration boundary.
  return {
    baseline: 34563,
    stress: 32403,
    "hot-account": 18001,
    duplicate: 61,
    "rate-limit": 10,
    "redis-fault": 21601,
    // fan-in: the background transfers among the 3 customers; donations are budgeted per sender (fanInTransfers).
    "fan-in": 120 * 1800 / 5 + 1,
  }[kind];
}

/**
 * The per-customer daily limit of the target. The backend default is 200000000
 * (TRANSFER_LIMIT_PER_DAY); a load environment that lowers it must export the same value to the
 * runner, otherwise the preflight would pass and the run would receive 422s.
 */
export function dailyLimit(env = process.env) {
  const raw = env.TRANSFER_LIMIT_PER_DAY ?? "200000000";
  if (!/^[1-9][0-9]{0,18}$/.test(raw))
    throw new Error("Invalid TRANSFER_LIMIT_PER_DAY");
  return BigInt(raw);
}

/**
 * Conservative per-customer budget for v2 population runs where transfers are log-normal (median 300k, mean ~495k,
 * clamped to 9M). Requires at least one max transfer (9M) and 1.5M per planned transfer so preflight catches an
 * under-funded or reused DB without false failures on the 50M clean deposit.
 */
export function populationRequiredBudget(transfersPerCustomer) {
  const n = BigInt(Math.max(1, Math.ceil(transfersPerCustomer)));
  const scaled = n * 1500000n;
  const minOne = BigInt(LOGNORMAL_MAX);
  return scaled > minOne ? scaled : minOne;
}

/**
 * What one population customer must hold before a run: the background transfers at the v2 budget above, plus its share of
 * the donations, which are AMOUNT each. Pricing donations as v2 transfers asks for more than the clean deposit.
 */
export function populationBudget({ customers, background, donations }) {
  const transfers = background ? populationRequiredBudget(Math.ceil(background / customers)) : 0n;
  return transfers + BigInt(Math.ceil(donations / customers)) * BigInt(AMOUNT);
}

export function requireBudget(row, transfers, limit = dailyLimit(), perTransfer = AMOUNT) {
  const required =
    typeof perTransfer === "bigint" ? perTransfer : BigInt(transfers) * BigInt(perTransfer);
  if (BigInt(row.balance) < required || BigInt(row.spent) + required > limit) {
    throw new Error(
      "Insufficient balance or remaining daily budget; use a fresh dedicated database",
    );
  }
}

export function cleanUrl(raw) {
  if (typeof raw !== "string" || !/^https?:\/\/[^\s?#@]+$/.test(raw))
    throw new Error("Invalid fixture URL");
  return raw.replace(/\/+$/, "");
}

function checkTokenExpiry(token, expectedSub, minExp) {
  const claims = JSON.parse(
    Buffer.from(token.split(".")[1], "base64url").toString(),
  );
  if (
    (expectedSub !== undefined && claims.sub !== expectedSub) ||
    !Number.isFinite(claims.exp) ||
    claims.exp < minExp
  )
    throw new Error("Token expires before run ends");
}

/**
 * Every fixture token must belong to its customer and stay valid until the run (and a minute more)
 * has ended; the claims are read from the payload only, the signature is the target's business.
 */
export function assertTokensOutliveRun(fixture, runSeconds, nowMs = Date.now()) {
  const minExp = nowMs / 1000 + runSeconds + 60;
  for (const c of fixture.customers) checkTokenExpiry(c.token, c.sub, minExp);
  for (const c of fixture.agents || []) checkTokenExpiry(c.token, c.sub, minExp);
  for (const c of fixture.atoAgents || []) checkTokenExpiry(c.token, c.sub, minExp);
  if (fixture.merchant) checkTokenExpiry(fixture.merchant.token, fixture.merchant.sub, minExp);
  if (typeof fixture.operator === "string") checkTokenExpiry(fixture.operator, undefined, minExp);
  for (const t of fixture.staff || []) checkTokenExpiry(t, undefined, minExp);
}

/**
 * P0-A: a population fixture has `population` (the plan meta) and `customers`, the clean customers (a SharedArray in
 * k6, so only the ends are decoded: checking 8.000 tokens on every VU start would cost more than it protects; prepare
 * checked them all). The 3-customer fixture of the older scenarios still goes through the branch below.
 */
function validatePopulationFixture(fixture, baseUrl) {
  const { customers, population } = fixture;
  if (!customers || typeof customers.length !== "number" || customers.length !== population.clean || customers.length < 6)
    throw new Error("Invalid population fixture customers");
  if (cleanUrl(fixture.baseUrl) !== cleanUrl(baseUrl)) throw new Error("Fixture target mismatch");
  for (const i of [0, 1, customers.length - 2, customers.length - 1]) {
    const c = customers[i];
    if (
      !c ||
      !/^[0-9a-f-]{36}$/i.test(c.accountId || "") ||
      !c.sub ||
      !c.accountNumber ||
      !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(c.token || "")
    )
      throw new Error("Invalid fixture account/token");
  }
  if (
    fixture.staff !== undefined &&
    (!Array.isArray(fixture.staff) ||
      fixture.staff.length !== 3 ||
      fixture.staff.some((t) => typeof t !== "string" || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(t)))
  )
    throw new Error("Invalid fixture staff");
  return fixture;
}

export function validateFixture(fixture, baseUrl) {
  if (fixture && fixture.population) return validatePopulationFixture(fixture, baseUrl);
  if (
    !fixture ||
    !Array.isArray(fixture.customers) ||
    fixture.customers.length !== 3
  )
    throw new Error("Invalid fixture customers");
  if (cleanUrl(fixture.baseUrl) !== cleanUrl(baseUrl))
    throw new Error("Fixture target mismatch");
  const ids = new Set();
  for (const c of fixture.customers) {
    if (
      !/^[0-9a-f-]{36}$/i.test(c.accountId || "") ||
      !c.sub ||
      !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(c.token || "")
    )
      throw new Error("Invalid fixture account/token");
    ids.add(c.accountId);
  }
  if (ids.size !== 3) throw new Error("Fixture must contain distinct accounts");
  return fixture;
}

/** The accounts that donate: the population's customers or the fixture's own senders. */
export function fanInDonors(fixture) {
  return fixture.fanIn.donors === "population" ? fixture.customers : fixture.fanIn.senders;
}

/** Senders per run: each stays at <= 5 donations/s even in the 600/s burst (plan stage 0b). */
export const FANIN_MIN_SENDERS = 120;

/**
 * The fan-in part of a fixture: a fund (the one receiving account), a relief point the fund pays, and the donors. The
 * three ordinary customers of `validateFixture` stay for the background traffic.
 */
export function validateFanIn(fixture, minSenders = FANIN_MIN_SENDERS) {
  const f = fixture && fixture.fanIn;
  if (!f || !Array.isArray(f.senders)) throw new Error("Invalid fan-in fixture: too few senders");
  if (f.donors === "population") {
    // The donors are the population's clean customers (one after the other, 8.000 different people), not own senders.
    // A VU checks the fixture before the customers' shared array exists (checking 8.000 per VU would cost too much).
    if (!fixture.population || f.senders.length || (fixture.customers && fixture.customers.length < minSenders))
      throw new Error("Invalid fan-in fixture: population donors need a population fixture and no own senders");
  } else if (f.senders.length < minSenders) throw new Error("Invalid fan-in fixture: too few senders");
  const parties = [f.fund, f.relief, ...f.senders];
  const ids = new Set();
  for (const c of parties) {
    if (
      !c ||
      !/^[0-9a-f-]{36}$/i.test(c.accountId || "") ||
      !c.sub ||
      !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(c.token || "")
    )
      throw new Error("Invalid fan-in account/token");
    ids.add(c.accountId);
  }
  for (const c of fixture.customers || []) ids.add(c.accountId);
  if (ids.size !== parties.length + (fixture.customers || []).length)
    throw new Error("Fan-in accounts must be distinct from each other and from the customers");
  return fixture;
}
