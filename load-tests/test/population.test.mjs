import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  CONTACTS_PER_CUSTOMER,
  ZIPF_S,
  j2Customer,
  planPopulation,
  recipientOf,
  rng,
  validatePlan,
  zipfCustomer,
  zipfRank,
  zipfTopShare,
} from "../lib/population.js";
import { assertTokensOutliveRun, validateFixture } from "../lib/config.js";

const require = createRequire(import.meta.url);
const {
  atoReservedCount,
  customersFile,
  loadFixture,
  planFile,
  plannedParties,
  splitPopulationFixture,
  staffSubs,
} = require("../prepare-population.cjs");

// P0-A: the plan of a load population is drawn once from a seed; k6 only reads it.

test("rng: the same seed gives the same numbers, another seed does not", () => {
  const a = rng("dbs-load-v2");
  const b = rng("dbs-load-v2");
  const first = Array.from({ length: 20 }, () => a());
  assert.deepEqual(first, Array.from({ length: 20 }, () => b()));
  assert.notDeepEqual(first, Array.from({ length: 20 }, rng("another")));
  assert(first.every((u) => u >= 0 && u < 1));
});

test("planPopulation: deterministic per seed, valid for 8.000 customers", () => {
  const plan = planPopulation({ seed: "s1", clean: 8000 });
  assert.deepEqual(plan, planPopulation({ seed: "s1", clean: 8000 }));
  assert.notDeepEqual(plan.perm, planPopulation({ seed: "s2", clean: 8000 }).perm);
  validatePlan(plan, 8000);
  assert.equal(plan.zipfS, ZIPF_S);
});

test("planPopulation: every customer has 4 distinct contacts, never itself", () => {
  const plan = planPopulation({ seed: "s1", clean: 300 });
  for (let i = 0; i < 300; i += 1) {
    assert.equal(plan.contacts[i].length, CONTACTS_PER_CUSTOMER);
    assert.equal(new Set(plan.contacts[i]).size, CONTACTS_PER_CUSTOMER);
    assert(!plan.contacts[i].includes(i));
  }
  // The n-th transfer of a customer goes to its contacts in turn.
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5].map((n) => recipientOf(plan, 7, n)),
    [...plan.contacts[7], plan.contacts[7][0], plan.contacts[7][1]],
  );
});

test("J2 rotation: session k uses perm[k mod P], so a customer repeats only after P sessions (spacing of §1.4)", () => {
  const plan = planPopulation({ seed: "s1", clean: 8000 });
  const seen = new Set(Array.from({ length: 8000 }, (_, k) => j2Customer(plan, k)));
  assert.equal(seen.size, 8000);
  assert.equal(j2Customer(plan, 8000 + 5), j2Customer(plan, 5));
});

test("Zipf: with s = 1,1 the top 20 % hold about 89 % of 8.000 customers' views (the spec's '70 %' is wrong)", () => {
  const plan = planPopulation({ seed: "s1", clean: 8000 });
  const share = zipfTopShare(plan.cdf);
  assert(share > 0.88 && share < 0.9, String(share));
  // Drawn views follow the table: customers of the top 20 % ranks get about that share.
  const random = rng("views");
  const top = new Set(plan.rank.slice(0, 1600));
  let hits = 0;
  const draws = 20000;
  for (let i = 0; i < draws; i += 1) if (top.has(zipfCustomer(plan, random()))) hits += 1;
  assert(Math.abs(hits / draws - share) < 0.02, `${hits / draws} vs ${share}`);
  assert.equal(zipfRank(plan.cdf, 0), 0);
  assert(zipfRank(plan.cdf, 0.9999999) > 7000);
});

test("planPopulation rejects a population too small for 4 contacts", () => {
  assert.throws(() => planPopulation({ seed: "s", clean: 5 }), /at least/);
});

test("validatePlan rejects a broken permutation, a self contact and a wrong size", () => {
  const plan = planPopulation({ seed: "s1", clean: 50 });
  assert.throws(() => validatePlan({ ...plan, perm: plan.perm.map(() => 0) }, 50), /perm is not a permutation/);
  assert.throws(() => validatePlan({ ...plan, contacts: plan.contacts.map((c, i) => (i === 3 ? [3, ...c.slice(1)] : c)) }, 50), /self/);
  assert.throws(() => validatePlan(plan, 51), /size/);
});

test("plannedParties: clean customers, agents, one merchant, all distinct", () => {
  const parties = plannedParties(60, 12);
  assert.equal(parties.length, 73);
  assert.equal(new Set(parties.map((p) => p.sub)).size, 73);
  assert.deepEqual([parties[0].role, parties[60].role, parties[72].role], ["clean", "agent", "merchant"]);
  assert(parties.every((p) => p.sub.startsWith("load-pop-")));
  assert.equal(staffSubs().length, 3);
});

// person() loads the made-up ID cards from backend TypeScript: run it the way run.cjs runs prepare (ts-node registers).
test("person: distinct ID numbers and phones across clean customers, agents and the merchant", () => {
  const backend = join(import.meta.dirname, "../../backend");
  const r = spawnSync(
    process.execPath,
    [
      "-r",
      join(backend, "node_modules/ts-node/register"),
      "-r",
      join(backend, "node_modules/tsconfig-paths/register"),
      "-e",
      `const { person } = require(${JSON.stringify(join(import.meta.dirname, "../prepare-population.cjs"))});
       const all = [];
       for (let i = 0; i < 8000; i += 1) all.push(person("clean", i));
       for (let i = 0; i < 200; i += 1) all.push(person("agent", i));
       all.push(person("merchant", 0));
       console.log(JSON.stringify(all));`,
    ],
    { cwd: backend, encoding: "utf8", windowsHide: true, timeout: 180000, maxBuffer: 64 * 1024 * 1024 },
  );
  assert.equal(r.status, 0, r.stderr);
  const cards = JSON.parse(r.stdout.trim().split(/\r?\n/).pop());
  assert.equal(cards.length, 8201);
  assert.equal(new Set(cards.map((c) => c.idCardQr.split("|")[0])).size, 8201);
  assert.equal(new Set(cards.map((c) => c.phoneNumber)).size, 8201);
  for (const c of cards) {
    const [id, , name] = c.idCardQr.split("|");
    assert.match(id, /^\d{12}$/);
    assert.doesNotMatch(name, /\d/);
    assert.match(c.phoneNumber, /^09\d{8}$/);
    assert.equal(c.transactionPin, "482915");
  }
});

const BASE = "http://127.0.0.1:3000";
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
const jwt = (sub) => `${b64({ alg: "RS256" })}.${b64({ sub, exp: 9999999999 })}.sig`;
const uuid = (i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
const populationFixture = (clean = 60) => {
  const customers = Array.from({ length: clean }, (_, i) => ({
    accountId: uuid(i + 1),
    accountNumber: String(1000000 + i),
    sub: `load-pop-clean-${i}`,
    token: jwt(`load-pop-clean-${i}`),
  }));
  return {
    baseUrl: BASE,
    customers,
    staff: [jwt("staff-1"), jwt("staff-2"), jwt("staff-3")],
    operator: jwt("op-1"),
    population: planPopulation({ seed: "s", clean }),
  };
};

test("validateFixture accepts a population fixture and keeps rejecting a bad one", () => {
  const good = populationFixture();
  assert.equal(validateFixture(good, BASE), good);
  assert.throws(() => validateFixture({ ...good, baseUrl: "http://other:3000" }, BASE), /target mismatch/);
  assert.throws(() => validateFixture({ ...good, customers: good.customers.slice(1) }, BASE), /customers/);
  assert.throws(
    () => validateFixture({ ...good, customers: [{ ...good.customers[0], token: "nope" }, ...good.customers.slice(1)] }, BASE),
    /account\/token/,
  );
  assert.throws(() => validateFixture({ ...good, staff: ["a"] }, BASE), /staff/);
});

test("splitPopulationFixture: a small main file plus customers and one plan row per customer", () => {
  const fixture = populationFixture(60);
  const { main, customers, plan } = splitPopulationFixture(fixture);
  assert.equal(customers.length, 60);
  assert.equal(plan.length, 60);
  assert.deepEqual(Object.keys(main.population).sort(), ["clean", "seed", "version", "zipfS"]);
  assert.equal(main.customers, undefined);
  assert(JSON.stringify(main).length < 2000, "main file must stay small: every VU parses it");
  plan.forEach((row, i) => {
    assert.equal(row.perm, fixture.population.perm[i]);
    assert.deepEqual(row.contacts, fixture.population.contacts[i]);
  });
});

test("loadFixture reassembles a split population fixture and assertTokensOutliveRun checks staff/operator too", () => {
  const dir = mkdtempSync(join(tmpdir(), "dbs-pop-"));
  try {
    const mainPath = join(dir, "fixture.json");
    const fixture = populationFixture(20);
    const parts = splitPopulationFixture(fixture);
    writeFileSync(mainPath, JSON.stringify(parts.main));
    writeFileSync(customersFile(mainPath), JSON.stringify(parts.customers));
    writeFileSync(planFile(mainPath), JSON.stringify(parts.plan));
    const loaded = loadFixture(mainPath);
    assert.equal(loaded.customers.length, 20);
    assert.deepEqual(loaded.population.perm, fixture.population.perm);
    assert.equal(validateFixture(loaded, BASE), loaded);
    assertTokensOutliveRun(loaded, 3600, 1_700_000_000_000);
    const expiringStaff = { ...loaded, staff: [jwt("s1"), `${b64({ alg: "RS256" })}.${b64({ sub: "s2", exp: 100 })}.sig`, jwt("s3")] };
    assert.throws(() => assertTokensOutliveRun(expiringStaff, 60, 1_700_000_000_000), /expires/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("atoReservedCount reserves deferred ATO_DRAIN agents when population has agents", () => {
  assert.equal(atoReservedCount(0), 0);
  assert.equal(atoReservedCount(5), 0);
  assert.equal(atoReservedCount(12), 3);
  assert.equal(atoReservedCount(200), 10);
});

test("depositNeeded: resume skips a party that already holds exactly its deposit, and nothing else", () => {
  const { depositNeeded } = require("../prepare-population.cjs");
  assert.equal(depositNeeded("0", "50000000", false), true);
  assert.equal(depositNeeded("0", "0", false), false);
  assert.throws(() => depositNeeded("50000000", "50000000", false), /use a fresh load database/);
  assert.equal(depositNeeded("50000000", "50000000", true), false);
  assert.throws(() => depositNeeded("49000000", "50000000", true), /use a fresh load database/);
  assert.throws(() => depositNeeded("1000", "0", true), /use a fresh load database/);
});
