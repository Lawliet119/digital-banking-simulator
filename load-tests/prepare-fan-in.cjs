// Hot-account plan, stage 0b: add the fan-in parties to a load fixture, through the API only (no SQL on money):
// a fund (the one receiving account), a relief point the fund pays, and N donors with a funded CHECKING account.
// Run through backend's ts-node registers (run.cjs), like prepare.cjs, to reuse the made-up ID cards of the tests.
const { randomUUID } = require("node:crypto");
const { readFileSync, writeFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { counterDeposit } = require("./lib/counter-deposit.cjs");
/** Distinct, adult, digit-free made-up people: the ID number is unique through the serial. */
function person(index) {
  // Loaded here, not at the top: the pure helpers below stay usable without the ts-node registers.
  const {
    sampleIdCardQr,
    cardName,
    SAMPLE_TRANSACTION_PIN,
  } = require("../backend/src/common/id-card/id-card-sample.ts");
  const n = String(index).padStart(4, "0");
  return {
    idCardQr: sampleIdCardQr({
      fullName: cardName(`Nguoi Ung Ho ${n}`),
      dateOfBirth: "1990-01-15",
      gender: index % 2 ? "MALE" : "FEMALE",
      province: "001",
      serial: String(810000 + index),
    }),
    phoneNumber: `0988${String(index).padStart(6, "0")}`,
    // ADR-18: the same PIN the k6 transfers send (LOAD_TRANSACTION_PIN overrides both).
    transactionPin: process.env.LOAD_TRANSACTION_PIN || SAMPLE_TRANSACTION_PIN,
  };
}

/** The parties in order: fund (index 0), relief point (1), then the senders. */
function plannedParties(senders) {
  const parties = [
    { role: "fund", sub: "load-fanin-fund", index: 0 },
    { role: "relief", sub: "load-fanin-relief", index: 1 },
  ];
  for (let i = 0; i < senders; i += 1)
    parties.push({
      role: "sender",
      sub: `load-fanin-sender-${String(i + 1).padStart(4, "0")}`,
      index: i + 2,
    });
  return parties;
}

/** Each sender's deposit covers its share of the plan with room to spare; the fund only receives. */
function senderDeposit(transfers, senders, amount) {
  const share = BigInt(Math.ceil(transfers / senders)) * BigInt(amount);
  const wanted = share * 2n > 5000000n ? share * 2n : 5000000n;
  // The counter form counts notes: round up to a multiple of 1.000.
  return (((wanted + 999n) / 1000n) * 1000n).toString();
}

async function call(baseUrl, path, token, { method = "GET", body, key, file } = {}) {
  let form;
  if (file) {
    form = new FormData();
    form.append("file", new Blob([file.content], { type: file.type }), file.name);
  }
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(key ? { "Idempotency-Key": key } : {}),
    },
    body: form ?? (body ? JSON.stringify(body) : undefined),
    signal: AbortSignal.timeout(15000),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

async function onboard(baseUrl, operator, party, token, deposit) {
  const signUp = await call(baseUrl, "/v1/customers/me", token, {
    method: "POST",
    body: person(party.index),
  });
  // 201 new profile; 409 when the profile exists (a re-run on the same database).
  if (![200, 201, 409].includes(signUp.status))
    throw new Error(`Sign-up failed for ${party.role} (${signUp.status})`);
  let accounts = await call(baseUrl, "/v1/accounts", token);
  if (accounts.status !== 200) throw new Error("Cannot list accounts");
  let checking = (accounts.json || []).find((a) => a.type === "CHECKING");
  if (!checking) {
    const opened = await call(baseUrl, "/v1/accounts", token, {
      method: "POST",
      body: { type: "CHECKING" },
    });
    if (opened.status !== 201) throw new Error("Cannot open CHECKING");
    checking = opened.json;
  }
  if (BigInt(checking.balance ?? "0") !== 0n)
    throw new Error("Fan-in account already has money; use a fresh load database (BL-213)");
  if (deposit !== "0") {
    await counterDeposit(call, baseUrl, operator, checking, deposit, randomUUID());
  }
  // The fixture keeps the token's own subject: a Cognito sub on AWS, the label with local tokens (run.cjs checks it).
  const sub = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).sub;
  return { accountId: checking.id, sub, token };
}

/**
 * P0-1 (ADR-17): make the fund a donation account. Without the flag a run measures the old row-lock path
 * (it collapsed at about 75 a second on 2026-11-29). No `availableAt`: the fund both receives and pays out for the whole
 * run, which the `fanin_spend` phase needs. The account is read back; a fund that is not a donation account stops the seed.
 */
async function enableDonationAccount(baseUrl, operator, fund) {
  const reason = "Load test fan-in: donation account (ADR-17)";
  const enabled = await call(baseUrl, `/v1/operator/accounts/${fund.accountId}/deferred-credit/enable`, operator, {
    method: "POST",
    body: { reason },
  });
  if (enabled.status !== 200) throw new Error(`Cannot enable deferred credit on the fund (${enabled.status})`);
  const read = await call(baseUrl, `/v1/accounts/${fund.accountId}`, fund.token);
  if (read.status !== 200 || read.json?.donationAccount !== true)
    throw new Error("The fund is not a donation account after enable; the run would measure the old lock path");
}

async function inBatches(items, size, work) {
  const out = [];
  for (let i = 0; i < items.length; i += size)
    out.push(...(await Promise.all(items.slice(i, i + size).map(work))));
  return out;
}

async function prepareFanIn() {
  const { cleanUrl, fanInTransfers, AMOUNT } = await import("./lib/config.js");
  const baseUrl = cleanUrl(process.env.BASE_URL);
  const smoke = process.env.SMOKE === "1";
  // FANIN_DONORS=population: the donors are the population's clean customers (prepare-population ran first), so only
  // the fund and the relief point are made here.
  const populationDonors = process.env.FANIN_DONORS === "population";
  const senders = populationDonors ? 0 : Number(process.env.LOAD_FANIN_SENDERS || (smoke ? 20 : 200));
  if (!Number.isInteger(senders) || senders < (populationDonors ? 0 : 1) || senders > 2000)
    throw new Error("LOAD_FANIN_SENDERS must be 1..2000");
  const parties = plannedParties(senders);
  let tokens;
  if (process.env.LOAD_FANIN_TOKENS_FILE) {
    // Cloud: Cognito users made by infra/scripts/loadgen-fanin-users.mjs, { operator, users: { sub: token } }.
    tokens = JSON.parse(readFileSync(process.env.LOAD_FANIN_TOKENS_FILE, "utf8"));
  } else {
    if (!["test", "development"].includes(process.env.NODE_ENV))
      throw new Error("Local auth forbidden");
    const { mintDevToken } = require("../backend/src/scripts/dev-auth.ts");
    const { OPERATOR_SUB } = require("../backend/src/scripts/seed.ts");
    const dir = resolve(process.env.AUTH_KEY_DIR || ".auth-local");
    const exp = Math.floor(Date.now() / 1000) + 14400;
    tokens = {
      operator: await mintDevToken({ dir, exp, role: "operator", sub: OPERATOR_SUB }),
      users: {},
    };
    for (const p of parties)
      tokens.users[p.sub] = await mintDevToken({ dir, exp, role: "customer", sub: p.sub });
  }
  const deposit = senders ? senderDeposit(fanInTransfers(smoke), senders, AMOUNT) : "0";
  const ready = await inBatches(parties, 8, (p) => {
    const token = tokens.users[p.sub];
    if (!token) throw new Error(`No token for ${p.role}`);
    return onboard(baseUrl, tokens.operator, p, token, p.role === "sender" ? deposit : "0");
  });
  await enableDonationAccount(baseUrl, tokens.operator, ready[0]);
  const file = resolve(process.env.LOAD_FIXTURE);
  const fixture = JSON.parse(readFileSync(file, "utf8"));
  if (populationDonors && !fixture.population)
    throw new Error("FANIN_DONORS=population needs a population fixture: run prepare-population first");
  fixture.fanIn = {
    fund: ready[0],
    relief: ready[1],
    senders: ready.slice(2),
    ...(populationDonors ? { donors: "population" } : {}),
  };
  writeFileSync(file, JSON.stringify(fixture), { mode: 0o600 });
  console.log(
    `Fan-in seed complete: fund (donation account), relief point, ${populationDonors ? "population donors" : `${senders} senders with ${deposit} VND each`}; fixture stored privately`,
  );
}

if (require.main === module)
  prepareFanIn().catch((error) => {
    // Messages above never contain tokens; keep them, they say which step failed.
    console.error(`Fan-in seed failed: ${error.message}`);
    process.exitCode = 1;
  });
module.exports = { prepareFanIn, enableDonationAccount, plannedParties, senderDeposit, person, call, inBatches };
