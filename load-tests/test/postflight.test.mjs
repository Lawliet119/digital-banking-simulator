import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { populationRequiredBudget, requireBudget } from "../lib/config.js";

const require = createRequire(import.meta.url);
const {
  assertMerchantBalance,
  assertTransferCount,
  waitPendingCredits,
  assertSettled,
  settleLagFrom,
} = require("../postflight.cjs");

test("P0-F populationRequiredBudget scales conservatively and fits 50M clean deposit", () => {
  assert.equal(populationRequiredBudget(1), 9000000n);
  assert.equal(populationRequiredBudget(5), 9000000n);
  assert.equal(populationRequiredBudget(10), 15000000n);
  requireBudget({ balance: "50000000", spent: "0" }, 10, 200000000n, populationRequiredBudget(10));
  assert.throws(
    () => requireBudget({ balance: "8000000", spent: "0" }, 1, 200000000n, populationRequiredBudget(1)),
    /Insufficient/,
  );
});

test("P0-F assertTransferCount verifies 201 count matches DB and catches missing or malformed rows", () => {
  assert.deepEqual(assertTransferCount({ dbCount: 42, clientCreated: 42, badRows: 0 }), {
    dbCount: 42,
    clientCreated: 42,
    committedNotSeen: 0,
    badRows: 0,
  });
  assert.deepEqual(assertTransferCount({ dbCount: 43, clientCreated: 42, badRows: 0 }), {
    dbCount: 43,
    clientCreated: 42,
    committedNotSeen: 1,
    badRows: 0,
  });
  assert.throws(() => assertTransferCount({ dbCount: 41, clientCreated: 42, badRows: 0 }), /missing/);
  assert.throws(() => assertTransferCount({ dbCount: 42, clientCreated: 42, badRows: 1 }), /ledger rows/);
});

test("P0-F assertMerchantBalance checks exact VND delta", () => {
  assert.deepEqual(
    assertMerchantBalance({ beforeBalance: "0", afterBalance: "1500000", inSum: "1500000" }),
    { beforeBalance: "0", afterBalance: "1500000", inSum: "1500000" },
  );
  assert.throws(
    () => assertMerchantBalance({ beforeBalance: "0", afterBalance: "1499999", inSum: "1500000" }),
    /mismatch/,
  );
});

test("P0-F waitPendingCredits polls until 0 or returns unsettled after timeout", async () => {
  const counts = [3, 1, 0];
  let i = 0;
  const ok = await waitPendingCredits({
    timeoutMs: 500,
    pollMs: 5,
    queryPending: async () => counts[Math.min(i++, counts.length - 1)],
  });
  assert.equal(ok.pendingAtStop, 3);
  assert.equal(ok.pending, 0);
  assert.equal(ok.settled, true);
  assert(ok.drainMs >= 0);
  assert.equal(assertSettled(ok), ok);

  const stuck = await waitPendingCredits({
    timeoutMs: 20,
    pollMs: 5,
    queryPending: async () => 5,
  });
  assert.equal(stuck.pendingAtStop, 5);
  assert.equal(stuck.pending, 5);
  assert.equal(stuck.settled, false);
  // P0-2: left-over rows fail the run with the count, instead of reconciling half-settled data.
  assert.throws(() => assertSettled(stuck), /5 rows left \(5 at stop\)/);
});

test("P0-3 settleLagFrom reports lag percentiles and credits written per second", () => {
  assert.deepEqual(
    settleLagFrom({ rows: 1200, p50: 0.4, p95: 1.1, max: 2.5, spanSeconds: 600 }),
    { rows: 1200, lagSeconds: { p50: 0.4, p95: 1.1, max: 2.5 }, settledPerSecond: 2 },
  );
  // No rows: no division by zero.
  assert.equal(settleLagFrom({ rows: 0, p50: 0, p95: 0, max: 0, spanSeconds: 0 }).settledPerSecond, 0);
});
