// P0-A (docs/plans/2026-12-05-load-scenarios-v2.md §5.2): a load population made through the API only (no SQL on money):
// N clean customers (sample ID card, sample PIN, a funded CHECKING account, a fixed address book of 4), `agents`
// fraud agents, one merchant. The plan (rotation, address books, Zipf table) is drawn here from LOAD_POP_SEED and stored
// in the fixture, so a re-run with the same seed makes the same plan. Run through backend's ts-node registers (run.cjs).
const { randomUUID } = require("node:crypto");
const { readFileSync, writeFileSync, mkdirSync, existsSync } = require("node:fs");
const { dirname, resolve } = require("node:path");
const { call, inBatches } = require("./prepare-fan-in.cjs");
const { counterDeposit } = require("./lib/counter-deposit.cjs");

const CLEAN_DEPOSIT = "50000000";
const AGENT_DEPOSIT = "20000000";
/** One ID card per party. Serial ranges differ from the demo seed (6xxxxx) and the fan-in donors (81xxxx). */
const SERIAL_BASE = { clean: 100000, agent: 200000, merchant: 300000 };
const PHONE_BASE = { clean: "0977", agent: "0966", merchant: "0955" };

function person(role, index) {
  const { sampleIdCardQr, cardName, SAMPLE_TRANSACTION_PIN } = require("../backend/src/common/id-card/id-card-sample.ts");
  const names = { clean: "Khach Tai", agent: "Tac Nhan", merchant: "Thuong Nhan" };
  return {
    idCardQr: sampleIdCardQr({
      fullName: cardName(`${names[role]} ${String(index).padStart(4, "0")}`),
      dateOfBirth: "1992-03-20",
      gender: index % 2 ? "MALE" : "FEMALE",
      province: "001",
      serial: String(SERIAL_BASE[role] + index),
    }),
    phoneNumber: `${PHONE_BASE[role]}${String(index).padStart(6, "0")}`,
    transactionPin: process.env.LOAD_TRANSACTION_PIN || SAMPLE_TRANSACTION_PIN,
  };
}

/** The parties in order: the clean customers, then the agents, then the merchant. */
function plannedParties(clean, agents) {
  const parties = [];
  for (let i = 0; i < clean; i += 1)
    parties.push({ role: "clean", index: i, sub: `load-pop-clean-${String(i + 1).padStart(5, "0")}` });
  for (let i = 0; i < agents; i += 1)
    parties.push({ role: "agent", index: i, sub: `load-pop-agent-${String(i + 1).padStart(4, "0")}` });
  parties.push({ role: "merchant", index: 0, sub: "load-pop-merchant" });
  return parties;
}
const STAFF = 3;
const staffSubs = () => Array.from({ length: STAFF }, (_, i) => `load-pop-staff-${i + 1}`);

/**
 * Whether the counter still has to pay this party in. Money already there means the database has been used (BL-213),
 * except with `LOAD_POP_RESUME=1`, which continues a seed that stopped part way (a trial with a few customers, a
 * network failure): a party holding exactly its own deposit has been paid and is left alone.
 */
function depositNeeded(balance, deposit, resume) {
  if (BigInt(balance) === 0n) return deposit !== "0";
  if (resume && deposit !== "0" && BigInt(balance) === BigInt(deposit)) return false;
  throw new Error("Account already has money; use a fresh load database (BL-213)");
}

async function onboard(baseUrl, operator, party, token) {
  const signUp = await call(baseUrl, "/v1/customers/me", token, { method: "POST", body: person(party.role, party.index) });
  if (![200, 201, 409].includes(signUp.status)) throw new Error(`Sign-up failed for ${party.sub} (${signUp.status})`);
  const accounts = await call(baseUrl, "/v1/accounts", token);
  if (accounts.status !== 200) throw new Error("Cannot list accounts");
  let checking = (accounts.json || []).find((a) => a.type === "CHECKING");
  if (!checking) {
    const opened = await call(baseUrl, "/v1/accounts", token, { method: "POST", body: { type: "CHECKING" } });
    if (opened.status !== 201) throw new Error("Cannot open CHECKING");
    checking = opened.json;
  }
  const deposit = party.role === "clean" ? CLEAN_DEPOSIT : party.role === "agent" ? AGENT_DEPOSIT : "0";
  if (depositNeeded(checking.balance ?? "0", deposit, process.env.LOAD_POP_RESUME === "1")) {
    await counterDeposit(call, baseUrl, operator, checking, deposit, randomUUID());
  }
  const sub = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).sub;
  return { accountId: checking.id, accountNumber: checking.accountNumber, sub, token };
}

/**
 * The fixture is three files so that a k6 VU never parses 8.000 tokens: the main file (small, read by every VU), the
 * customers and the plan rows (read once into SharedArrays by lib/client.js). Row i of the plan belongs to customer i.
 */
function splitPopulationFixture(fixture) {
  const { customers, population, ...rest } = fixture;
  return {
    main: { ...rest, population: { version: population.version, seed: population.seed, clean: population.clean, zipfS: population.zipfS } },
    customers,
    plan: population.perm.map((_, i) => ({ perm: population.perm[i], rank: population.rank[i], cdf: population.cdf[i], contacts: population.contacts[i] })),
  };
}
const customersFile = (main) => `${main}.customers.json`;
const planFile = (main) => `${main}.plan.json`;

/**
 * Node-side loader: reads the main fixture and, when it is a split population fixture, attaches `customers` and
 * `population` arrays from the sibling files so run.cjs / postflight.cjs see one complete object.
 */
function loadFixture(mainPath) {
  const main = JSON.parse(readFileSync(mainPath, "utf8"));
  if (!main.population) return main;
  const customers = Array.isArray(main.customers)
    ? main.customers
    : JSON.parse(readFileSync(customersFile(mainPath), "utf8"));
  let population = main.population;
  if (!Array.isArray(population.perm) && existsSync(planFile(mainPath))) {
    const rows = JSON.parse(readFileSync(planFile(mainPath), "utf8"));
    population = {
      ...population,
      perm: rows.map((r) => r.perm),
      rank: rows.map((r) => r.rank),
      cdf: rows.map((r) => r.cdf),
      contacts: rows.map((r) => r.contacts),
    };
  }
  return { ...main, customers, population };
}

/** Number of agents reserved for ATO_DRAIN: opened mid-run so account_age_hours stays near 0 (§5.2). */
function atoReservedCount(agents) {
  return agents >= 6 ? Math.min(10, Math.floor(agents / 4)) : 0;
}

async function preparePopulation() {
  const { cleanUrl } = await import("./lib/config.js");
  const { planPopulation, validatePlan, zipfTopShare } = await import("./lib/population.js");
  const baseUrl = cleanUrl(process.env.BASE_URL);
  const smoke = process.env.SMOKE === "1";
  const clean = Number(process.env.LOAD_POP_CLEAN || (smoke ? 60 : 8000));
  const agents = Number(process.env.LOAD_POP_AGENTS || (smoke ? 12 : 200));
  const seed = process.env.LOAD_POP_SEED || "dbs-load-v2";
  const concurrency = Number(process.env.LOAD_POP_CONCURRENCY || 25);
  if (!Number.isInteger(clean) || clean < 6 || clean > 20000) throw new Error("LOAD_POP_CLEAN must be 6..20000");
  if (!Number.isInteger(agents) || agents < 0 || agents > 2000) throw new Error("LOAD_POP_AGENTS must be 0..2000");
  const parties = plannedParties(clean, agents);
  let tokens;
  if (process.env.LOAD_POP_TOKENS_FILE) {
    // Cloud: Cognito users made by the loadgen script, { operator, staff: [token x3], users: { sub: token } }.
    tokens = JSON.parse(readFileSync(process.env.LOAD_POP_TOKENS_FILE, "utf8"));
  } else {
    if (!["test", "development"].includes(process.env.NODE_ENV)) throw new Error("Local auth forbidden");
    const { mintDevToken } = require("../backend/src/scripts/dev-auth.ts");
    const { OPERATOR_SUB } = require("../backend/src/scripts/seed.ts");
    const dir = resolve(process.env.AUTH_KEY_DIR || ".auth-local");
    const exp = Math.floor(Date.now() / 1000) + 14400;
    tokens = {
      operator: await mintDevToken({ dir, exp, role: "operator", sub: OPERATOR_SUB }),
      staff: [],
      users: {},
    };
    for (const sub of staffSubs()) tokens.staff.push(await mintDevToken({ dir, exp, role: "operator", sub }));
    for (const p of parties) tokens.users[p.sub] = await mintDevToken({ dir, exp, role: "customer", sub: p.sub });
  }
  if (!Array.isArray(tokens.staff) || tokens.staff.length !== STAFF) throw new Error(`Tokens need ${STAFF} staff`);
  const atoCount = atoReservedCount(agents);
  const activeAgentCount = agents - atoCount;
  const onboardParties = [
    ...parties.slice(0, clean),
    ...parties.slice(clean, clean + activeAgentCount),
    parties[clean + agents], // merchant
  ];
  const atoParties = parties.slice(clean + activeAgentCount, clean + agents);
  const ready = await inBatches(onboardParties, concurrency, (p) => {
    const token = tokens.users[p.sub];
    if (!token) throw new Error(`No token for ${p.sub}`);
    return onboard(baseUrl, tokens.operator, p, token);
  });
  const customers = ready.slice(0, clean);
  const activeAgents = ready.slice(clean, clean + activeAgentCount);
  const merchant = ready[clean + activeAgentCount];
  const atoAgents = atoParties.map((p) => {
    const token = tokens.users[p.sub];
    if (!token) throw new Error(`No token for ${p.sub}`);
    const sub = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).sub;
    return { sub, token, signup: person(p.role, p.index) };
  });
  const plan = validatePlan(planPopulation({ seed, clean }), clean);
  const fixture = {
    baseUrl,
    customers,
    agents: activeAgents,
    atoAgents,
    merchant,
    operator: tokens.operator,
    staff: tokens.staff,
    population: plan,
    manifest: {
      seed,
      clean,
      agents: activeAgentCount,
      atoAgents: atoCount,
      zipfTop20Share: Number(zipfTopShare(plan.cdf).toFixed(4)),
      cleanDeposit: CLEAN_DEPOSIT,
    },
  };
  const out = resolve(process.env.LOAD_FIXTURE);
  mkdirSync(dirname(out), { recursive: true });
  const parts = splitPopulationFixture(fixture);
  writeFileSync(out, JSON.stringify(parts.main), { mode: 0o600 });
  writeFileSync(customersFile(out), JSON.stringify(parts.customers), { mode: 0o600 });
  writeFileSync(planFile(out), JSON.stringify(parts.plan), { mode: 0o600 });
  console.log(
    `Population seed complete: ${clean} clean customers, ${activeAgentCount} active agents, ${atoCount} deferred ATO agents, 1 merchant; fixture stored privately`,
  );
}

if (require.main === module)
  preparePopulation().catch((error) => {
    console.error(`Population seed failed: ${error.message}`);
    process.exitCode = 1;
  });
module.exports = {
  preparePopulation,
  depositNeeded,
  plannedParties,
  person,
  staffSubs,
  splitPopulationFixture,
  loadFixture,
  atoReservedCount,
  customersFile,
  planFile,
  CLEAN_DEPOSIT,
  AGENT_DEPOSIT,
};
