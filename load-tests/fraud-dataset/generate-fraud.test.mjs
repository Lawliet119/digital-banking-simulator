import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { generateFraudDataset } from "./generate-fraud.mjs";
import { generateSplitDataset } from "./split.mjs";
import { inspectDataset } from "./inspect-fraud.mjs";
import { planScenarios } from "./scenarios.mjs";

const DAY = 86400000,
  HOUR = 3600000;
const fraudNames = [
  "ATO_DRAIN",
  "MULE_FANOUT",
  "VELOCITY_BURST",
  "BUST_OUT",
  "ROUND_TRIP",
  "SLOW_DRIP",
  "STRUCTURING",
  "FAN_IN",
];
let cache;
const data = () => (cache ??= generateFraudDataset());
const parse = (d) =>
  d.csv
    .trimEnd()
    .split("\n")
    .slice(1)
    .map((line) => {
      const r = line.split(",");
      return {
        id: r[0],
        at: Date.parse(r[1]),
        from: r[2],
        to: r[3],
        owner: r[4],
        targetOwner: r[5],
        amount: BigInt(r[6]),
        before: BigInt(r[7]),
        created: Date.parse(r[8]),
        label: r[10],
        scenario: r[11],
      };
    });
const groups = (rows, key) => {
  const m = new Map();
  for (const r of rows) {
    const k = key(r);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(r);
  }
  return [...m.values()];
};
const named = (name) => {
  const rows = parse(data()),
    selected = rows.filter((r) => r.scenario === name);
  assert.ok(selected.length > 0, `missing ${name}`);
  return { rows, selected };
};
function isRoundTrip(forward, back) {
  return (
    forward.from === back.to &&
    forward.to === back.from &&
    back.at > forward.at &&
    back.at - forward.at < HOUR &&
    forward.amount === back.amount
  );
}
function medianTwice(history) {
  const sorted = history
      .map((r) => r.amount)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    n = sorted.length;
  return n % 2 ? sorted[(n - 1) / 2] * 2n : sorted[n / 2 - 1] + sorted[n / 2];
}
function noRuleHits(row, all) {
  const history = all.filter((r) => r.from === row.from && r.at < row.at),
    last30 = history.filter((r) => r.at >= row.at - 30 * DAY);
  assert.ok(
    all.filter(
      (r) => r.from === row.from && r.at >= row.at - 600000 && r.at <= row.at,
    ).length <= 5,
    "R1",
  );
  assert.ok(last30.length >= 5, "adequate warmup");
  assert.ok(row.amount * 2n <= 5n * medianTwice(last30), "R2");
  assert.ok(row.at - row.created >= DAY, "R3");
  assert.ok(
    !all.some(
      (r) =>
        r.from === row.to &&
        r.to === row.from &&
        r.at >= row.at - HOUR &&
        r.at < row.at,
    ),
    "R4",
  );
  const recent = all.filter(
    (r) => r.from === row.from && r.at >= row.at - HOUR && r.at <= row.at,
  );
  const newTargets = new Set(
    recent
      .filter(
        (r) =>
          !all.some(
            (h) =>
              h.from === r.from &&
              h.to === r.to &&
              h.at >= r.at - 30 * DAY &&
              h.at < r.at,
          ),
      )
      .map((r) => r.to),
  );
  assert.ok(newTargets.size < 5, "R5");
  assert.ok(row.before < 1000000n || row.amount * 10n < row.before * 9n, "R6");
}

test("TC-126-02: ATO has six outgoing, five new recipients and a real drain", () => {
  const { rows, selected } = named("ATO_DRAIN");
  for (const outgoing of groups(selected, (r) => r.from)) {
    assert.ok(outgoing.length >= 6);
    assert.ok(outgoing.at(-1).at - outgoing[0].at < 600000);
    assert.ok(new Set(outgoing.map((r) => r.to)).size >= 5);
    assert.ok(
      outgoing.every(
        (r) =>
          r.owner !== r.targetOwner &&
          !rows.some(
            (h) =>
              h.from === r.from &&
              h.to === r.to &&
              h.at < outgoing[0].at &&
              h.at >= r.at - 30 * DAY,
          ),
      ),
    );
    assert.ok(
      outgoing.some(
        (r) => r.before >= 1000000n && r.amount * 10n >= r.before * 9n,
      ),
    );
  }
});

test("TC-126-02: mule is funded by incoming money before six outgoing", () => {
  const { rows, selected } = named("MULE_FANOUT");
  const sources = new Set(selected.map((r) => r.from));
  for (const mule of new Set(
    selected.filter((r) => sources.has(r.to)).map((r) => r.to),
  )) {
    const incoming = selected.filter((r) => r.to === mule),
      outgoing = selected.filter((r) => r.from === mule);
    assert.ok(outgoing.length >= 6);
    assert.ok(outgoing.at(-1).at - outgoing[0].at < 600000);
    assert.ok(new Set(outgoing.map((r) => r.to)).size >= 5);
    assert.ok(
      outgoing.every(
        (r) =>
          r.owner !== r.targetOwner &&
          !rows.some(
            (h) =>
              h.from === mule &&
              h.to === r.to &&
              h.at < outgoing[0].at &&
              h.at >= r.at - 30 * DAY,
          ),
      ),
    );
    assert.ok(incoming.every((r) => r.at < outgoing[0].at));
    assert.equal(
      outgoing[0].before,
      incoming.reduce((s, r) => s + r.amount, 0n),
    );
    assert.equal(
      outgoing.reduce((s, r) => s + r.amount, 0n),
      outgoing[0].before,
    );
    assert.equal(
      data().simulation.accounts.find((a) => a.accountId === mule)
        .openingBalance,
      "0",
    );
    assert.ok(
      !data().simulation.credits.some(
        (c) =>
          c.accountId === mule && Date.parse(c.occurredAt) < outgoing[0].at,
      ),
    );
  }
  assert.ok(selected.some((r) => sources.has(r.to)));
});

test("TC-126-02: velocity contains six actual small outgoing in ten minutes", () => {
  const { selected } = named("VELOCITY_BURST");
  for (const g of groups(selected, (r) => r.from)) {
    assert.ok(g.length >= 6 && g.at(-1).at - g[0].at < 600000);
    assert.ok(g.every((r) => r.amount >= 50000n && r.amount <= 500000n));
  }
});

test("TC-126-02: bust-out is new, large, funded after opening and drains", () => {
  const { rows, selected } = named("BUST_OUT");
  const start = Date.parse(data().simulation.startAt);
  for (const r of selected) {
    assert.ok(r.created > start && r.created < r.at && r.at - r.created < DAY);
    assert.ok(r.amount > 10000000n && r.amount * 10n >= r.before * 9n);
    assert.ok(!rows.some((h) => h.from === r.from && h.at < r.created));
    assert.equal(
      data().simulation.accounts.find((a) => a.accountId === r.from)
        .openingBalance,
      "0",
    );
  }
});

test("TC-126-02: round-trip has an actual strictly later return of equal money", () => {
  const { selected } = named("ROUND_TRIP");
  assert.equal(selected.length % 2, 0);
  assert.ok(selected.every((r) => r.owner !== r.targetOwner));
  for (let i = 0; i < selected.length; i += 2)
    assert.ok(isRoundTrip(selected[i], selected[i + 1]));
  assert.equal(
    isRoundTrip(selected[0], { ...selected[1], at: selected[0].at }),
    false,
  );
});

for (const scenario of ["SLOW_DRIP", "STRUCTURING", "FAN_IN"]) {
  test(`TC-126-03: ${scenario} has its intended shape and no v1 source rule trigger`, () => {
    const { rows, selected } = named(scenario);
    const bySource = new Map();
    for (const r of rows) {
      if (!bySource.has(r.from)) bySource.set(r.from, []);
      bySource.get(r.from).push(r);
    }
    for (const r of selected) {
      // Histories only for this source and its reverse candidates; other accounts cannot affect these predicates.
      const related = [
        ...bySource.get(r.from),
        ...rows.filter((h) => h.from === r.to && h.to === r.from),
      ];
      noRuleHits(r, related);
    }
    if (scenario === "SLOW_DRIP")
      for (const g of groups(selected, (r) => r.from)) {
        assert.ok(
          new Set(g.map((r) => Math.floor((r.at + 7 * HOUR) / DAY))).size >= 7,
        );
        assert.equal(
          new Set(g.map((r) => Math.floor((r.at + 7 * HOUR) / DAY))).size,
          g.length,
        );
        assert.equal(new Set(g.map((r) => r.to)).size, 1);
        assert.ok(g.every((r) => r.amount >= 50000n && r.amount <= 200000n));
      }
    if (scenario === "STRUCTURING")
      for (const g of groups(selected, (r) => r.from)) {
        assert.ok(
          rows.some(
            (r) => r.from === g[0].from && r.to === g[0].to && r.at < g[0].at,
          ),
        );
        assert.ok(
          g.length >= 6 &&
            new Set(g.map((r) => Math.floor((r.at + 7 * HOUR) / DAY))).size >=
              3,
        );
        assert.ok(g.every((r) => r.amount >= 9500000n && r.amount <= 9900000n));
        for (let i = 1; i < g.length; i++)
          assert.ok(g[i].at - g[i - 1].at >= 2 * HOUR);
      }
    if (scenario === "FAN_IN")
      for (const g of groups(selected, (r) => r.to)) {
        assert.ok(new Set(g.map((r) => r.from)).size >= 6);
        assert.equal(new Set(g.map((r) => r.from)).size, g.length);
        for (const r of g)
          assert.ok(
            g.some(
              (anchor) =>
                anchor.at <= r.at &&
                r.at - anchor.at <= HOUR &&
                new Set(
                  g
                    .filter(
                      (h) => h.at >= anchor.at && h.at <= anchor.at + HOUR,
                    )
                    .map((h) => h.from),
                ).size >= 6,
            ),
          );
      }
  });
}

test("TC-126-09: history median keeps a half dong exactly", () => {
  assert.equal(
    medianTwice([
      { amount: 1n },
      { amount: 2n },
      { amount: 3n },
      { amount: 4n },
      { amount: 5n },
      { amount: 6n },
    ]),
    7n,
  );
  assert.equal(17n * 2n <= 5n * 7n, true);
  assert.equal(18n * 2n <= 5n * 7n, false);
});

test("TC-126-05/06/07: emitted fraud prevalence, labels, IDs and independently replayed totals", () => {
  const d = data(),
    report = inspectDataset(d.csv, d.simulation),
    rows = parse(d);
  for (const name of fraudNames)
    assert.ok(report.scenarioCounts[name] > 0, name);
  assert.ok(report.fraudRate >= 0.008 && report.fraudRate <= 0.012);
  assert.deepEqual(d.stats, report);
  assert.ok(
    rows
      .filter((r) => fraudNames.includes(r.scenario))
      .every((r) => r.label === "1"),
  );
  assert.equal(d.simulation.customers.length, 2000);
  const sourceScenarios = new Map();
  for (const r of rows.filter((r) => fraudNames.includes(r.scenario))) {
    assert.ok(
      !sourceScenarios.has(r.from) ||
        sourceScenarios.get(r.from) === r.scenario,
    );
    sourceScenarios.set(r.from, r.scenario);
  }
});

test("TC-126-04: rent has small prior history and genuinely monthly payments", () => {
  const { rows, selected } = named("HN_RENT");
  assert.ok(selected.length >= 2);
  for (const g of groups(selected, (r) => r.from)) {
    assert.equal(new Set(g.map((r) => r.to)).size, 1);
    for (let i = 0; i < g.length; i++) {
      const r = g[i],
        history = rows.filter(
          (h) => h.from === r.from && h.at < r.at && h.at >= r.at - 30 * DAY,
        );
      assert.ok(history.length >= 5);
      assert.ok(r.amount * 2n > 5n * medianTwice(history));
      assert.ok(r.amount >= 5000000n && r.amount <= 15000000n);
      if (i)
        assert.ok(
          g[i].at - g[i - 1].at >= 28 * DAY &&
            g[i].at - g[i - 1].at <= 31 * DAY,
        );
    }
  }
});
test("TC-126-04: self transfer uses two distinct real accounts with the same owner", () => {
  const { selected } = named("HN_SELF_TRANSFER");
  for (const r of selected) {
    assert.notEqual(r.from, r.to);
    assert.equal(r.owner, r.targetOwner);
    assert.ok(r.before >= 1000000n && r.amount * 10n >= r.before * 9n);
    assert.equal(
      data().simulation.accounts.find((a) => a.accountId === r.to).customerId,
      r.owner,
    );
  }
});
test("TC-126-04: new salary customer is funded before a large same-day transfer", () => {
  const { rows, selected } = named("HN_NEW_SALARY"),
    simulation = data().simulation;
  for (const r of selected) {
    assert.ok(
      r.created > Date.parse(simulation.startAt) && r.at - r.created < DAY,
    );
    assert.ok(r.amount > 10000000n);
    assert.ok(
      simulation.credits.some(
        (c) =>
          c.accountId === r.from &&
          c.kind === "salary" &&
          Date.parse(c.occurredAt) >= r.created &&
          Date.parse(c.occurredAt) < r.at,
      ),
    );
    assert.ok(
      !rows.some(
        (h) => (h.from === r.from || h.to === r.from) && h.at < r.created,
      ),
    );
    assert.equal(
      Date.parse(
        simulation.customers.find((c) => c.customerId === r.owner).createdAt,
      ),
      r.created,
    );
  }
});
test("TC-126-04: group meal pays five new friends in one sitting", () => {
  const { rows, selected } = named("HN_GROUP_MEAL");
  for (const g of groups(selected, (r) => r.from)) {
    assert.ok(
      new Set(g.map((r) => r.to)).size >= 5 && g.at(-1).at - g[0].at <= HOUR,
    );
    assert.ok(
      g.every(
        (r) =>
          r.owner !== r.targetOwner &&
          r.amount >= 50000n &&
          r.amount <= 500000n,
      ),
    );
    assert.ok(
      g.every(
        (r) =>
          !rows.some(
            (h) =>
              h.from === r.from &&
              h.to === r.to &&
              h.at < g[0].at &&
              h.at >= r.at - 30 * DAY,
          ),
      ),
    );
  }
});
test("TC-126-04: borrow and repay has a later equal return on the same Vietnamese day", () => {
  const { selected } = named("HN_BORROW_REPAY");
  for (let i = 0; i < selected.length; i += 2) {
    assert.ok(isRoundTrip(selected[i], selected[i + 1]));
    assert.equal(
      Math.floor((selected[i].at + 7 * HOUR) / DAY),
      Math.floor((selected[i + 1].at + 7 * HOUR) / DAY),
    );
  }
  assert.equal(
    isRoundTrip(selected[0], { ...selected[1], at: selected[0].at }),
    false,
  );
});

test("TC-126-05: all fraud and hard-negative labels, seeds and minimum supported configuration", () => {
  for (const options of [
    {},
    { seed: "dbs-fraud-v2" },
    { seed: "dbs-fraud-edge" },
    { customers: 1000, days: 30 },
  ]) {
    const d = Object.keys(options).length
        ? generateFraudDataset(options)
        : data(),
      r = inspectDataset(d.csv, d.simulation);
    assert.ok(
      r.fraudRate >= 0.008 && r.fraudRate <= 0.012,
      JSON.stringify(options),
    );
    for (const n of [
      ...fraudNames,
      "HN_RENT",
      "HN_SELF_TRANSFER",
      "HN_NEW_SALARY",
      "HN_GROUP_MEAL",
      "HN_BORROW_REPAY",
    ])
      assert.ok(r.scenarioCounts[n] > 0, n);
    assert.ok(
      parse(d)
        .filter((r) => r.scenario.startsWith("HN_"))
        .every((r) => r.label === "0"),
    );
  }
});

test("TC-126-05: insufficient cohort rejects rather than silently dropping episodes", () => {
  assert.throws(() =>
    planScenarios({ seed: "capacity", customers: 1, days: 30, budget: 100 }),
  );
});

test("TC-126-01/10/12: real CLI artifacts reproduce across output paths and timezones", () => {
  const dir = mkdtempSync(join(tmpdir(), "dbs126-"));
  const generator = fileURLToPath(
    new URL("./generate-fraud.mjs", import.meta.url),
  );
  const inspector = fileURLToPath(
    new URL("./inspect-fraud.mjs", import.meta.url),
  );
  const outputs = ["a", "b", "c"].map((n) => join(dir, `${n}.csv`));
  const summaries = [];
  for (let i = 0; i < 3; i++) {
    const result = spawnSync(
      process.execPath,
      [
        generator,
        "--customers",
        "1000",
        "--days",
        "30",
        "--seed",
        i === 2 ? "changed" : "dbs-reproduce",
        "--output",
        outputs[i],
      ],
      {
        encoding: "utf8",
        env: { ...process.env, TZ: i === 0 ? "UTC" : "Asia/Ho_Chi_Minh" },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.ok(existsSync(outputs[i]), "CLI must create CSV");
    summaries.push(JSON.parse(result.stdout));
  }
  for (const suffix of ["", ".simulation.json", ".stats.json"]) {
    assert.equal(
      readFileSync(outputs[0] + suffix, "utf8"),
      readFileSync(outputs[1] + suffix, "utf8"),
    );
    assert.notEqual(
      readFileSync(outputs[0] + suffix, "utf8"),
      readFileSync(outputs[2] + suffix, "utf8"),
    );
  }
  assert.equal(
    summaries[0].sha256,
    createHash("sha256").update(readFileSync(outputs[0])).digest("hex"),
  );
  assert.deepEqual(
    summaries[0],
    JSON.parse(readFileSync(outputs[0] + ".stats.json", "utf8")),
  );
  const inspected = spawnSync(
    process.execPath,
    [
      inspector,
      "--csv",
      outputs[0],
      "--simulation",
      outputs[0] + ".simulation.json",
    ],
    { encoding: "utf8" },
  );
  assert.equal(inspected.status, 0, inspected.stderr);
  assert.deepEqual(JSON.parse(inspected.stdout), summaries[0]);
  const broken = readFileSync(outputs[0], "utf8").split("\n"),
    row = broken[1].split(",");
  row[7] = String(BigInt(row[7]) - 1n);
  broken[1] = row.join(",");
  writeFileSync(join(dir, "broken.csv"), broken.join("\n"));
  const rejected = spawnSync(
    process.execPath,
    [
      inspector,
      "--csv",
      join(dir, "broken.csv"),
      "--simulation",
      outputs[0] + ".simulation.json",
    ],
    { encoding: "utf8" },
  );
  assert.equal(rejected.status, 1);
  assert.equal(rejected.stdout, "");
  for (const args of [
    [],
    ["--csv"],
    ["--csv", outputs[0], "--csv", outputs[0]],
    ["--unknown", "x"],
  ]) {
    assert.equal(
      spawnSync(process.execPath, [inspector, ...args], { encoding: "utf8" })
        .status,
      1,
    );
  }
});

test("TC-126-11: invalid input rejects without modifying sentinel or creating sidecars", () => {
  const dir = mkdtempSync(join(tmpdir(), "dbs126-invalid-")),
    output = join(dir, "sentinel.csv");
  writeFileSync(output, "unchanged");
  const script = fileURLToPath(
    new URL("./generate-fraud.mjs", import.meta.url),
  );
  const bad = [
    ["--customers", "999"],
    ["--customers", "100001"],
    ["--customers", "1.5"],
    ["--customers", "NaN"],
    ["--days", "29"],
    ["--days", "91"],
    ["--days", "30.5"],
    ["--days", "NaN"],
    ["--seed", ""],
    ["--seed", "x".repeat(129)],
    ["--unknown", "x"],
    ["--days"],
    ["--seed", "a", "--seed", "b"],
  ];
  for (const args of bad) {
    const result = spawnSync(
      process.execPath,
      [script, "--output", output, ...args],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 1, JSON.stringify(args));
    assert.equal(result.stdout, "");
    assert.equal(readFileSync(output, "utf8"), "unchanged");
    assert.equal(existsSync(output + ".stats.json"), false);
    assert.equal(existsSync(output + ".simulation.json"), false);
  }
  const outDir = join(dir, "directory");
  mkdirSync(outDir);
  const io = spawnSync(
    process.execPath,
    [script, "--customers", "1000", "--days", "30", "--output", outDir],
    { encoding: "utf8" },
  );
  assert.equal(io.status, 1);
  assert.equal(io.stdout, "");
});

test("TC-126-11/12: API options, seed boundaries and hostile CSV characters", () => {
  for (const options of [
    { seed: "" },
    { seed: null },
    { seed: 42 },
    { customers: 999 },
    { days: 29 },
    { days: 91 },
    { customers: 100001 },
  ])
    assert.throws(() => generateFraudDataset(options));
  for (const seed of ["x".repeat(128), "comma,\nformula=1"]) {
    const d = generateFraudDataset({ seed, customers: 1000, days: 30 });
    assert.ok(d.stats.transactions > 0);
    assert.ok(!d.csv.includes(seed));
  }
});

test("TC-126-01/12: identical memory artifacts without wall clock or unseeded randomness", () => {
  const first = generateFraudDataset({ customers: 1000, days: 30 }),
    now = Date.now,
    random = Math.random;
  try {
    Date.now = () => {
      throw new Error("wall clock forbidden");
    };
    Math.random = () => {
      throw new Error("unseeded random forbidden");
    };
    assert.deepEqual(
      generateFraudDataset({ customers: 1000, days: 30 }),
      first,
    );
  } finally {
    Date.now = now;
    Math.random = random;
  }
  const check = spawnSync(
    "git",
    [
      "check-ignore",
      "load-tests/results/fraud-mixed.csv",
      "load-tests/results/fraud-mixed.csv.simulation.json",
      "load-tests/results/fraud-mixed.csv.stats.json",
    ],
    {
      encoding: "utf8",
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
    },
  );
  assert.equal(check.status, 0, check.stderr);
  assert.equal(check.stdout.trim().split("\n").length, 3);
});

test("TC-126-12: ignore checks work from the backend CI working directory", () => {
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const child = spawnSync(
    process.execPath,
    [
      "--test",
      "--test-name-pattern=identical memory",
      fileURLToPath(import.meta.url),
    ],
    {
      encoding: "utf8",
      env: childEnv,
      cwd: fileURLToPath(new URL("../../backend/", import.meta.url)),
    },
  );
  assert.equal(child.status, 0, child.stdout + child.stderr);
  assert.match(child.stdout, /tests 1\b/);
});

// ---------------------------------------------------------------------------------------------
// ML M1: structured laundering shapes. `structured` is off by default and must change nothing then.
// ---------------------------------------------------------------------------------------------
const MINUTE = 60000;
const structuredNames = ["LAYERING_CYCLE", "SMURF_GATHER", "PASS_THROUGH"];
let structuredCache;
const structuredData = () =>
  (structuredCache ??= generateFraudDataset({
    seed: "dbs-ml-test",
    customers: 2000,
    days: 60,
    structured: true,
  }));
/** Rows of one scenario split into episodes: accounts that touch each other belong together. */
function components(rows) {
  const parent = new Map();
  const find = (x) => {
    while (parent.get(x) !== x) {
      parent.set(x, parent.get(parent.get(x)));
      x = parent.get(x);
    }
    return x;
  };
  for (const r of rows)
    for (const a of [r.from, r.to]) if (!parent.has(a)) parent.set(a, a);
  for (const r of rows) parent.set(find(r.from), find(r.to));
  return groups(rows, (r) => find(r.from)).map((g) =>
    g.sort((a, b) => a.at - b.at),
  );
}
const structuredRows = (name) => {
  const rows = parse(structuredData()).filter((r) => r.scenario === name);
  assert.ok(rows.length > 0, `missing ${name}`);
  return rows;
};

test("ML-M1-01: the default output of the older seeds is unchanged, byte for byte", () => {
  // Pinned before ML M1: the tune set of the earlier reports (docs/components/risk/07-tuning-rules.md)
  // and every test of the generator rely on the same seed giving the same file.
  assert.equal(
    data().stats.sha256,
    "b0887ad0d613ee823d5d2c5dda9e09ffb8a9bcad8c98efba515eff62f8e25807",
  );
  assert.equal(
    generateFraudDataset({ structured: false }).stats.sha256,
    data().stats.sha256,
  );
  const split = generateSplitDataset();
  assert.equal(
    createHash("sha256").update(split.tune.csv).digest("hex"),
    "c387b43605d8a9be05dd8288490130295c6d8928c66fb2c16d2f9cbae36f1b01",
  );
  const names = new Set(parse(data()).map((r) => r.scenario));
  for (const name of [...structuredNames, "HN_FAMILY_LOOP"])
    assert.ok(!names.has(name), `${name} must not exist unless asked for`);
});

test("ML-M1-02: structured adds the four shapes, labels them and keeps fraud near 1%", () => {
  const d = structuredData(),
    counts = d.stats.scenarioCounts;
  for (const name of structuredNames) assert.ok(counts[name] > 0, name);
  assert.ok(counts.HN_FAMILY_LOOP > 0);
  assert.ok(d.stats.fraudRate >= 0.008 && d.stats.fraudRate <= 0.012);
  for (const r of parse(d)) {
    if (structuredNames.includes(r.scenario)) assert.equal(r.label, "1");
    if (r.scenario === "HN_FAMILY_LOOP") assert.equal(r.label, "0");
  }
  // The five older scenarios the rules aim at stay present and sizeable.
  for (const name of [
    "ATO_DRAIN",
    "MULE_FANOUT",
    "VELOCITY_BURST",
    "BUST_OUT",
    "ROUND_TRIP",
  ])
    assert.ok(counts[name] >= 30, name);
  assert.equal(d.simulation.structured, true);
});

test("ML-M1-03: structured is deterministic, differs from the plain output and is validated", () => {
  const again = generateFraudDataset({
    seed: "dbs-ml-test",
    customers: 2000,
    days: 60,
    structured: true,
  });
  assert.equal(again.stats.sha256, structuredData().stats.sha256);
  assert.notEqual(
    structuredData().stats.sha256,
    generateFraudDataset({ seed: "dbs-ml-test", customers: 2000, days: 60 })
      .stats.sha256,
  );
  for (const bad of ["true", 1, null])
    assert.throws(
      () => generateFraudDataset({ structured: bad }),
      /structured/,
    );
});

test("ML-M1-04: LAYERING_CYCLE is a closed ring of 3–5 customers, in time order, within 48 hours, losing at most 3% a step", () => {
  const episodes = components(structuredRows("LAYERING_CYCLE"));
  assert.ok(episodes.length >= 10);
  for (const legs of episodes) {
    const size = legs.length;
    assert.ok(size >= 3 && size <= 5, `ring of ${size}`);
    assert.equal(new Set(legs.map((r) => r.from)).size, size);
    assert.equal(new Set(legs.map((r) => r.owner)).size, size);
    for (let i = 0; i < size; i++) {
      assert.equal(legs[i].to, legs[(i + 1) % size].from, "ring is closed");
      assert.notEqual(legs[i].owner, legs[i].targetOwner);
      if (i > 0) {
        assert.ok(legs[i].at > legs[i - 1].at, "each leg is strictly later");
        // 97–100% of the leg before: 100 × amount ≥ 97 × previous, and never more.
        assert.ok(legs[i].amount <= legs[i - 1].amount);
        assert.ok(legs[i].amount * 100n >= legs[i - 1].amount * 97n);
      }
    }
    const span = legs[size - 1].at - legs[0].at;
    assert.ok(span >= 60 * MINUTE && span <= 48 * HOUR, `span ${span}`);
  }
});

test("ML-M1-05: SMURF_GATHER splits to 5–15 mules that all forward to one account within 24 hours", () => {
  const episodes = components(structuredRows("SMURF_GATHER"));
  assert.ok(episodes.length >= 2);
  for (const legs of episodes) {
    const source = groups(legs, (r) => r.from).find((g) => g.length >= 5);
    assert.ok(source, "one account splits");
    const mules = source.length;
    assert.ok(mules >= 5 && mules <= 15, `${mules} mules`);
    assert.equal(legs.length, 2 * mules);
    const gather = new Set(
      legs.filter((r) => !source.includes(r)).map((r) => r.to),
    );
    assert.equal(gather.size, 1, "every mule pays the same account");
    assert.equal(new Set(source.map((r) => r.to)).size, mules);
    const sent = source.reduce((s, r) => s + r.amount, 0n);
    assert.ok(source.every((r) => r.amount <= sent / 2n));
    for (const leg of source) {
      const forward = legs.find((r) => r.from === leg.to);
      assert.ok(forward, "the mule forwards");
      const wait = forward.at - leg.at;
      assert.ok(wait > 0 && wait <= 24 * HOUR, `forwarded after ${wait}`);
      assert.ok(forward.amount <= leg.amount);
      assert.ok(forward.amount * 100n >= leg.amount * 97n);
      assert.notEqual(forward.owner, forward.targetOwner);
    }
    const spread = source[source.length - 1].at - source[0].at;
    assert.ok(spread <= 24 * HOUR);
  }
});

test("ML-M1-06: PASS_THROUGH forwards within 1% of what it received, 10 minutes to 6 hours later", () => {
  const rows = structuredRows("PASS_THROUGH"),
    inbound = groups(rows, (r) => r.to),
    outbound = groups(rows, (r) => r.from);
  let relays = 0;
  for (const into of inbound) {
    const account = into[0].to,
      out = outbound.find((g) => g[0].from === account);
    if (into.length !== 1 || !out || out.length !== 1) continue; // a shared sink, not a relay
    relays++;
    const [received] = into,
      [sent] = out,
      wait = sent.at - received.at;
    assert.ok(wait >= 10 * MINUTE && wait <= 6 * HOUR, `waited ${wait}`);
    const gap =
      sent.amount > received.amount
        ? sent.amount - received.amount
        : received.amount - sent.amount;
    assert.ok(gap * 100n <= received.amount, "within 1%");
    assert.ok(
      sent.amount <= received.amount,
      "never pays out more than it got",
    );
    assert.notEqual(received.owner, sent.targetOwner);
  }
  assert.ok(relays >= 10);
});

test("ML-M1-07: HN_FAMILY_LOOP comes back at least a day later with a different amount, and is legitimate", () => {
  const pairs = components(structuredRows("HN_FAMILY_LOOP"));
  assert.ok(pairs.length >= 2);
  for (const [there, back, ...rest] of pairs) {
    assert.equal(rest.length, 0);
    assert.equal(there.from, back.to);
    assert.equal(there.to, back.from);
    assert.ok(back.at - there.at >= DAY, "a day apart at least");
    const gap = there.amount - back.amount;
    assert.ok(gap > 0n && gap * 100n >= there.amount * 3n, "3–10% smaller");
    assert.equal(there.label, "0");
    assert.equal(back.label, "0");
    assert.notEqual(there.owner, there.targetOwner);
  }
});

test("ML-M1-08: no structured leg is a transfer between two accounts of one customer", () => {
  const rows = parse(structuredData()).filter(
    (r) =>
      structuredNames.includes(r.scenario) || r.scenario === "HN_FAMILY_LOOP",
  );
  assert.ok(rows.length > 0);
  for (const r of rows) assert.notEqual(r.owner, r.targetOwner);
});

test("ML-M1-09: the CLI takes --structured as a flag and rejects it twice or with a value", () => {
  const dir = mkdtempSync(join(tmpdir(), "dbsml1-")),
    script = fileURLToPath(new URL("./generate-fraud.mjs", import.meta.url)),
    out = join(dir, "s.csv");
  const run = (...args) =>
    spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  const ok = run(
    "--seed",
    "dbs-ml-cli",
    "--structured",
    "--customers",
    "1000",
    "--days",
    "30",
    "--output",
    out,
  );
  assert.equal(ok.status, 0, ok.stderr);
  const stats = JSON.parse(ok.stdout);
  assert.ok(stats.scenarioCounts.LAYERING_CYCLE > 0);
  assert.equal(
    createHash("sha256").update(readFileSync(out)).digest("hex"),
    stats.sha256,
  );
  assert.equal(run("--structured", "--structured", "--output", out).status, 1);
  assert.equal(run("--structured", "yes", "--output", out).status, 1);
});
