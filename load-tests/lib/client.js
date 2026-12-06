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

const FANIN = __ENV.LOAD_SCENARIO === "fan-in";
const raw = JSON.parse(open(__ENV.LOAD_FIXTURE));
if (FANIN) validateFanIn(raw, Number(__ENV.LOAD_FANIN_MIN_SENDERS || 120));
// fan-in runs up to 2,710 VUs: the ~200 sender tokens live once in shared memory, not once per VU. Each access to an
// element decodes that one sender only. The VU keeps the fund and relief point (two tokens) in its own fixture.
const fanInSenders = FANIN
  ? new SharedArray("fanin-senders", () => JSON.parse(open(__ENV.LOAD_FIXTURE)).fanIn.senders)
  : [];
if (FANIN) raw.fanIn = { fund: raw.fanIn.fund, relief: raw.fanIn.relief };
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
export function params(customer, name, idempotencyKey) {
  return {
    headers: {
      Authorization: `Bearer ${customer.token}`,
      "Content-Type": "application/json",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    tags: { name },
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
  if (transfer) transferLatency.add(response.timings.duration);
  else if (operation) readLatency.add(response.timings.duration, { operation });
  return response;
}
// ADR-18: every transfer carries the customer's transaction PIN. The demo seed and prepare-fan-in sign
// customers up with the sample PIN; LOAD_TRANSACTION_PIN overrides it for a database made otherwise.
const PIN = __ENV.LOAD_TRANSACTION_PIN || "482915";
export function transferRequest(from, to, idem = key(), amount = AMOUNT) {
  return {
    method: "POST",
    url: `${fixture.baseUrl}/v1/transfers`,
    body: JSON.stringify({
      fromAccountId: from.accountId,
      toAccountId: to.accountId,
      amount,
      transactionPin: PIN,
    }),
    params: params(from, "POST /v1/transfers", idem),
  };
}
export function transfer(
  from,
  to,
  idem = key(),
  amount = AMOUNT,
  baseUrl = fixture.baseUrl,
) {
  const req = transferRequest(from, to, idem, amount);
  const response = record(
    http.post(`${baseUrl}/v1/transfers`, req.body, req.params),
    true,
  );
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
  const from = fanInSenders[exec.scenario.iterationInTest % fanInSenders.length];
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
