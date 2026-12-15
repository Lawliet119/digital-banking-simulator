import http from "k6/http";
import { check } from "k6";
import { SharedArray } from "k6/data";
import exec from "k6/execution";
import { Counter, Rate, Trend } from "k6/metrics";
import {
  AMOUNT,
  fanInPlan,
  validateFanIn,
  validateFixture,
  validStatuses,
} from "./config.js";
import {
  hashPair,
  j2CustomerFromRows,
  logNormalAmount,
  recipientFromRows,
  zipfCustomerFromRows,
} from "./population.js";

const FANIN = __ENV.LOAD_SCENARIO === "fan-in";
const raw = JSON.parse(open(__ENV.LOAD_FIXTURE));
if (FANIN) validateFanIn(raw, Number(__ENV.LOAD_FANIN_MIN_SENDERS || 120));
// fan-in runs up to 2,710 VUs: the ~200 sender tokens live once in shared memory, not once per VU. Each access to an
// element decodes that one sender only. The VU keeps the fund and relief point (two tokens) in its own fixture.
const fanInSenders = FANIN
  ? new SharedArray("fanin-senders", () => JSON.parse(open(__ENV.LOAD_FIXTURE)).fanIn.senders)
  : [];
if (FANIN) raw.fanIn = { fund: raw.fanIn.fund, relief: raw.fanIn.relief, donors: raw.fanIn.donors };
// P0-A: a population fixture keeps its 8.000 customers and the plan rows in two files read once into shared memory
// (SharedArray), so a VU never parses them. `fixture.customers[i]` and `plan[i]` read one entry, and the 3-customer
// code below (read, write) keeps working on the clean customers.
export const plan = raw.population
  ? new SharedArray("plan", () => JSON.parse(open(`${__ENV.LOAD_FIXTURE}.plan.json`)))
  : [];
if (raw.population)
  raw.customers = new SharedArray("customers", () => JSON.parse(open(`${__ENV.LOAD_FIXTURE}.customers.json`)));
export const fixture = validateFixture(raw, __ENV.BASE_URL);
export const errors = new Rate("system_errors");
export const readLatency = new Trend("read_latency", true);
export const transferLatency = new Trend("transfer_latency", true);
export const journeyDuration = new Trend("journey_duration", true);
export const transfersCreated = new Counter("transfers_created");
export const busy503 = new Counter("http_503_by_reason");
export const bursts = new Counter("duplicate_bursts");
// fan-in: donations answered 201 COMPLETED; postflight checks every one of them is in the database (verifyFanIn).
export const faninCompleted = new Counter("fanin_completed");
// fan-in measures slow answers instead of cutting them at 2 s: a cut request may still commit (verifyFanIn counts them).
const TIMEOUT = FANIN ? "10s" : "2s";
const VALID_STATUSES = validStatuses(__ENV.LOAD_SCENARIO);
http.setResponseCallback(http.expectedStatuses(...VALID_STATUSES));

export function key(suffix = "") {
  return `${__ENV.LOAD_RUN_ID}:${exec.scenario.name}:${exec.scenario.iterationInTest}${suffix}`;
}
export function params(customer, name, idempotencyKey, extraTags = null) {
  const token = typeof customer === "string" ? customer : customer.token;
  return {
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    // A14: keep tag cardinality bounded (journey, step, plateau only; never customerId or transferId).
    tags: extraTags ? { name, ...extraTags } : { name },
    timeout: TIMEOUT,
    redirects: 0,
  };
}
export function json(response) {
  try {
    return response.json();
  } catch {
    return {};
  }
}
export function record(response, transfer = false, operation = "") {
  const validStatus = VALID_STATUSES.includes(response.status);
  errors.add(!validStatus);
  if (response.status === 503) {
    const h = response.headers || {};
    const reason = h["X-Busy-Reason"] || h["x-busy-reason"] || "unknown";
    busy503.add(1, { reason: String(reason) });
  }
  if (transfer) transferLatency.add(response.timings.duration);
  else if (operation) readLatency.add(response.timings.duration, { operation });
  return response;
}
// ADR-18: every transfer carries the customer's transaction PIN. The demo seed and prepare-fan-in sign
// customers up with the sample PIN; LOAD_TRANSACTION_PIN overrides it for a database made otherwise.
const PIN = __ENV.LOAD_TRANSACTION_PIN || "482915";
export function transferRequest(from, to, idem = key(), amount = AMOUNT, extraTags = null) {
  return {
    method: "POST",
    url: `${fixture.baseUrl}/v1/transfers`,
    body: JSON.stringify({
      fromAccountId: from.accountId,
      toAccountId: to.accountId,
      amount,
      transactionPin: PIN,
    }),
    params: params(from, "POST /v1/transfers", idem, extraTags),
  };
}
export function transfer(
  from,
  to,
  idem = key(),
  amount = AMOUNT,
  baseUrl = fixture.baseUrl,
  extraTags = null,
) {
  const req = transferRequest(from, to, idem, amount, extraTags);
  const response = record(
    http.post(`${baseUrl}/v1/transfers`, req.body, req.params),
    true,
  );
  if (response.status === 201 && json(response).status === "COMPLETED") {
    transfersCreated.add(1);
  }
  return response;
}
export function completed(response) {
  check(response, {
    "transfer201 COMPLETED": (r) =>
      r.status === 201 &&
      json(r).status === "COMPLETED" &&
      typeof json(r).transferId === "string",
  });
}
export function write() {
  const i = exec.scenario.iterationInTest % fixture.customers.length;
  completed(
    transfer(
      fixture.customers[i],
      fixture.customers[(i + 1) % fixture.customers.length],
    ),
  );
}
export function read() {
  const i = exec.scenario.iterationInTest;
  const customer = fixture.customers[i % fixture.customers.length];
  const operation = i % 2 ? "history" : "balance";
  const path = `/v1/accounts/${customer.accountId}${operation === "history" ? "/transactions?limit=20" : ""}`;
  const response = record(
    http.get(
      `${fixture.baseUrl}${path}`,
      params(
        customer,
        `GET /v1/accounts/:id${operation === "history" ? "/transactions" : ""}`,
      ),
    ),
    false,
    operation,
  );
  check(response, {
    "read200 expected shape": (r) =>
      r.status === 200 &&
      (operation === "history"
        ? Array.isArray(json(r).items)
        : typeof json(r).balance === "string"),
  });
}

/** fan-in: one donation from the next sender into the fund (1.000 đ, like every load scenario). */
export function donate() {
  const donors = fixture.fanIn.donors === "population" ? fixture.customers : fanInSenders;
  const from = donors[exec.scenario.iterationInTest % donors.length];
  const response = transfer(from, fixture.fanIn.fund);
  const ok =
    response.status === 201 &&
    json(response).status === "COMPLETED" &&
    typeof json(response).transferId === "string";
  if (ok) faninCompleted.add(1);
  check(response, { "donation201 COMPLETED": () => ok });
}

/** fan-in: the fund pays its relief point while donations pour in (takes the fund row lock). */
export function spend() {
  const amount = fanInPlan(__ENV.SMOKE === "1").spend.amount;
  completed(transfer(fixture.fanIn.fund, fixture.fanIn.relief, key(), amount));
}

/** fan-in: stand-in for the public fund page, the owner's latest 20 lines every 2 s. */
export function ownerRead() {
  const fund = fixture.fanIn.fund;
  const response = record(
    http.get(
      `${fixture.baseUrl}/v1/accounts/${fund.accountId}/transactions?limit=20`,
      params(fund, "GET /v1/accounts/:id/transactions"),
    ),
    false,
    "fund_history",
  );
  check(response, {
    "fund history200": (r) => r.status === 200 && Array.isArray(json(r).items),
  });
}

// ---------------------------------------------------------------------------
// P0-B (docs/plans/2026-12-05-load-scenarios-v2.md §1.2, §1.3, §3.1)
// Journeys J1 / J2 / J3, variant W, and KB-04 merchant hot-account on the population fixture.
// ---------------------------------------------------------------------------

/** Per-VU bounded cache of transaction page-2 cursors populated by J1 and reused by J3 when available. */
const vuCursors = new Map();
function rememberCursor(accountId, cursor) {
  if (!cursor) return;
  if (vuCursors.size >= 256 && !vuCursors.has(accountId)) {
    vuCursors.delete(vuCursors.keys().next().value);
  }
  vuCursors.set(accountId, cursor);
}

function popSeed() {
  return fixture.population?.seed || "dbs-load-v2";
}

function stepGet(customer, path, step, journey, operation) {
  const response = record(
    http.get(`${fixture.baseUrl}${path}`, params(customer, step, null, { journey, step })),
    false,
    operation,
  );
  return response;
}

/**
 * J2 scenario offset: multi-plateau runs (KB-02) give each plateau its own offset into `perm` so the
 * first transfers of plateau N+1 never collide with the last transfers of plateau N.
 */
function scenarioOffset(scenarioName) {
  const m = /_(\d+)$/.exec(scenarioName || "");
  if (!m) return 0;
  const rate = Number(m[1]);
  // Deterministic non-overlapping stride per plateau rate label.
  return (rate * 97) % Math.max(1, plan.length);
}

/** J1 (Xem tài khoản, 4 requests): accounts -> account detail -> transactions -> notifications. */
export function journey1() {
  const iter = exec.scenario.iterationInTest;
  const [u] = hashPair(popSeed(), `J1:${exec.scenario.name}`, iter);
  const idx = zipfCustomerFromRows(plan, u);
  const c = fixture.customers[idx];

  const r1 = stepGet(c, "/v1/accounts", "GET /v1/accounts", "J1", "accounts");
  check(r1, { "J1 accounts 200": (r) => r.status === 200 && Array.isArray(json(r)) });

  const r2 = stepGet(c, `/v1/accounts/${c.accountId}`, "GET /v1/accounts/{id}", "J1", "balance");
  check(r2, { "J1 detail 200": (r) => r.status === 200 && typeof json(r).balance === "string" });

  const r3 = stepGet(
    c,
    `/v1/accounts/${c.accountId}/transactions?limit=20`,
    "GET /v1/accounts/{id}/transactions",
    "J1",
    "history",
  );
  const r3Body = json(r3);
  check(r3, { "J1 history 200": (r) => r.status === 200 && Array.isArray(r3Body.items) });
  if (r3.status === 200 && r3Body.nextCursor) rememberCursor(c.accountId, r3Body.nextCursor);

  const r4 = stepGet(c, "/v1/notifications?limit=20", "GET /v1/notifications", "J1", "notifications");
  check(r4, { "J1 notifications 200": (r) => r.status === 200 && Array.isArray(json(r).items) });
}

/** J2 (Chuyển tiền, 7 requests): accounts -> detail -> lookup -> limits -> POST transfer -> GET transfer -> notifications. */
export function journey2() {
  const started = Date.now();
  const iter = exec.scenario.iterationInTest;
  const k = iter + scenarioOffset(exec.scenario.name);
  const P = plan.length;
  const fromIdx = j2CustomerFromRows(plan, k);
  const nth = Math.floor(k / P);
  const toIdx = recipientFromRows(plan, fromIdx, nth);
  const from = fixture.customers[fromIdx];
  const to = fixture.customers[toIdx];
  const amount = logNormalAmount(popSeed(), k);

  const r1 = stepGet(from, "/v1/accounts", "GET /v1/accounts", "J2", "accounts");
  check(r1, { "J2 accounts 200": (r) => r.status === 200 && Array.isArray(json(r)) });

  const r2 = stepGet(from, `/v1/accounts/${from.accountId}`, "GET /v1/accounts/{id}", "J2", "balance");
  check(r2, { "J2 detail 200": (r) => r.status === 200 && typeof json(r).balance === "string" });

  const r3 = stepGet(
    from,
    `/v1/accounts/lookup?accountNumber=${encodeURIComponent(to.accountNumber)}`,
    "GET /v1/accounts/lookup",
    "J2",
    "lookup",
  );
  check(r3, { "J2 lookup 200": (r) => r.status === 200 && json(r).accountId === to.accountId });

  const r4 = stepGet(from, `/v1/accounts/${from.accountId}/limits`, "GET /v1/accounts/{id}/limits", "J2", "limits");
  check(r4, { "J2 limits 200": (r) => r.status === 200 && typeof json(r).remainingToday === "string" });

  const r5 = transfer(from, to, key(), amount, fixture.baseUrl, { journey: "J2", step: "POST /v1/transfers" });
  const r5Body = json(r5);
  completed(r5);

  if (r5.status === 201 && typeof r5Body.transferId === "string") {
    const r6 = stepGet(
      from,
      `/v1/transfers/${r5Body.transferId}`,
      "GET /v1/transfers/{id}",
      "J2",
      "transfer_status",
    );
    check(r6, { "J2 transfer status 200": (r) => r.status === 200 && json(r).transferId === r5Body.transferId });
  }

  const r7 = stepGet(from, "/v1/notifications?limit=20", "GET /v1/notifications", "J2", "notifications");
  check(r7, { "J2 notifications 200": (r) => r.status === 200 && Array.isArray(json(r).items) });

  journeyDuration.add(Date.now() - started, { journey: "J2" });
}

/** J3 (Xem thống kê, 3 requests): accounts -> insights/summary -> transactions (page 2 cursor when cached). */
export function journey3() {
  const iter = exec.scenario.iterationInTest;
  const [u] = hashPair(popSeed(), `J3:${exec.scenario.name}`, iter);
  const idx = zipfCustomerFromRows(plan, u);
  const c = fixture.customers[idx];

  const r1 = stepGet(c, "/v1/accounts", "GET /v1/accounts", "J3", "accounts");
  check(r1, { "J3 accounts 200": (r) => r.status === 200 && Array.isArray(json(r)) });

  const r2 = stepGet(c, "/v1/insights/summary?days=30", "GET /v1/insights/summary", "J3", "insights");
  check(r2, { "J3 insights 200": (r) => r.status === 200 && typeof json(r).totalOut === "string" });

  const cursor = vuCursors.get(c.accountId);
  const txPath = cursor
    ? `/v1/accounts/${c.accountId}/transactions?limit=20&cursor=${encodeURIComponent(cursor)}`
    : `/v1/accounts/${c.accountId}/transactions?limit=20`;
  const r3 = stepGet(c, txPath, "GET /v1/accounts/{id}/transactions", "J3", "history");
  check(r3, { "J3 history 200": (r) => r.status === 200 && Array.isArray(json(r).items) });
}

/** Variant W read (KB-03): 80 % balance/history over population using Zipf (§1.2, §4 KB-03). */
export function wRead() {
  const iter = exec.scenario.iterationInTest;
  const [u] = hashPair(popSeed(), "W:read", iter);
  const idx = zipfCustomerFromRows(plan, u);
  const c = fixture.customers[idx];
  const operation = iter % 2 ? "history" : "balance";
  const path = `/v1/accounts/${c.accountId}${operation === "history" ? "/transactions?limit=20" : ""}`;
  const step = operation === "history" ? "GET /v1/accounts/{id}/transactions" : "GET /v1/accounts/{id}";
  const r = stepGet(c, path, step, "W", operation);
  check(r, {
    "W read 200": (res) =>
      res.status === 200 &&
      (operation === "history" ? Array.isArray(json(res).items) : typeof json(res).balance === "string"),
  });
}

/** Variant W write (KB-03): 20 % transfers rotating over population (333 s spacing at 24/s on 8.000 customers). */
export function wWrite() {
  const iter = exec.scenario.iterationInTest;
  const P = plan.length;
  const fromIdx = j2CustomerFromRows(plan, iter);
  const toIdx = recipientFromRows(plan, fromIdx, Math.floor(iter / P));
  const amount = logNormalAmount(popSeed(), iter);
  completed(
    transfer(fixture.customers[fromIdx], fixture.customers[toIdx], key(), amount, fixture.baseUrl, {
      journey: "W",
      step: "POST /v1/transfers",
    }),
  );
}

/** KB-04 hot-account: 20 transfers/s from rotating clean population into the single merchant M. */
export function hotMerchant() {
  const iter = exec.scenario.iterationInTest;
  const P = plan.length;
  // Start half a rotation away from J2 background so hot + background stay out of phase.
  const fromIdx = j2CustomerFromRows(plan, iter + Math.floor(P / 2));
  const amount = logNormalAmount(popSeed(), iter + 1_000_000);
  completed(
    transfer(fixture.customers[fromIdx], fixture.merchant, key(), amount, fixture.baseUrl, {
      journey: "HOT",
      step: "POST /v1/transfers",
    }),
  );
}

/** P0-D (KB-12 §4): staff polls OPEN fraud flags and opens 1 detail; NO review during KB-02. */
export function staffPollFlags() {
  const staff = fixture.staff || [];
  if (!staff.length) return;
  const token = staff[exec.scenario.iterationInTest % staff.length];
  const r1 = stepGet(token, "/v1/operator/fraud-flags?limit=50", "GET /v1/operator/fraud-flags", "OPS", "ops_flags");
  const body = json(r1);
  check(r1, { "OPS flags 200": (r) => r.status === 200 && Array.isArray(body.items) });
  if (r1.status === 200 && Array.isArray(body.items) && body.items.length > 0 && body.items[0].transferId) {
    const r2 = stepGet(
      token,
      `/v1/operator/fraud-flags/${body.items[0].transferId}`,
      "GET /v1/operator/fraud-flags/{id}",
      "OPS",
      "ops_flag_detail",
    );
    check(r2, { "OPS flag detail 200": (r) => r.status === 200 });
  }
}

/** P0-D (KB-12 §4): staff polls graph alerts every 30 s. */
export function staffPollGraphAlerts() {
  const staff = fixture.staff || [];
  if (!staff.length) return;
  const token = staff[exec.scenario.iterationInTest % staff.length];
  const r = stepGet(token, "/v1/operator/graph-alerts", "GET /v1/operator/graph-alerts", "OPS", "ops_graph_alerts");
  check(r, { "OPS graph alerts 200": (res) => res.status === 200 && Array.isArray(json(res).items) });
}
