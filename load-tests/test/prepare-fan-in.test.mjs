import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fanInTransfers, AMOUNT } from "../lib/config.js";

const require = createRequire(import.meta.url);
const { plannedParties, senderDeposit } = require("../prepare-fan-in.cjs");

// person() loads the made-up ID cards from backend TypeScript: run it the way run.cjs runs prepare (ts-node registers).
function people(count) {
  const backend = join(import.meta.dirname, "../../backend");
  const r = spawnSync(
    process.execPath,
    [
      "-r",
      join(backend, "node_modules/ts-node/register"),
      "-r",
      join(backend, "node_modules/tsconfig-paths/register"),
      "-e",
      `const { person } = require(${JSON.stringify(join(import.meta.dirname, "../prepare-fan-in.cjs"))});
       console.log(JSON.stringify(Array.from({ length: ${count} }, (_, i) => person(i))));`,
    ],
    { cwd: backend, encoding: "utf8", windowsHide: true, timeout: 120000 },
  );
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split(/\r?\n/).pop());
}

test("plannedParties: fund, relief point, then numbered senders with distinct subs", () => {
  const parties = plannedParties(200);
  assert.equal(parties.length, 202);
  assert.deepEqual(parties.slice(0, 2).map((p) => p.role), ["fund", "relief"]);
  assert.equal(new Set(parties.map((p) => p.sub)).size, 202);
  assert.equal(parties[2].sub, "load-fanin-sender-0001");
  assert(parties.every((p) => p.sub.startsWith("load-fanin-")));
});

test("person: distinct ID numbers, adult, no digit in the card name, valid phone", () => {
  const cards = people(300);
  const ids = cards.map((c) => c.idCardQr.split("|")[0]);
  assert.equal(new Set(ids).size, 300);
  for (const c of cards) {
    const [id, , name, dob] = c.idCardQr.split("|");
    assert.match(id, /^\d{12}$/);
    assert.doesNotMatch(name, /\d/);
    assert.equal(dob, "15011990");
    assert.match(c.phoneNumber, /^09\d{8}$/);
  }
});

test("senderDeposit covers twice each sender's share of the plan, at least 5.000.000", () => {
  const full = BigInt(senderDeposit(fanInTransfers(), 200, AMOUNT));
  assert(full >= BigInt(Math.ceil(fanInTransfers() / 200)) * 1000n * 2n);
  assert(full <= 200000000n); // stays under the daily limit
  assert.equal(senderDeposit(fanInTransfers(true), 20, AMOUNT), "5000000");
});
