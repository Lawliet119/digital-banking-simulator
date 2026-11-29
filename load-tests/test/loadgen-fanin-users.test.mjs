import test from "node:test";
import assert from "node:assert/strict";
import {
  labels,
  emailOf,
  isTemp,
  deletable,
  tempPassword,
  PREFIX,
} from "../../infra/scripts/loadgen-fanin-users.mjs";

test("temp users: same labels as prepare-fan-in, .invalid emails", () => {
  const names = labels(3);
  assert.deepEqual(names, [
    "load-fanin-fund",
    "load-fanin-relief",
    "load-fanin-sender-0001",
    "load-fanin-sender-0002",
    "load-fanin-sender-0003",
  ]);
  for (const n of names) {
    assert(isTemp(emailOf(n)));
    assert.match(emailOf(n), /\.invalid$/);
  }
});

test("delete only ever selects the temp prefix and domain", () => {
  const user = (username, email) => ({
    Username: username,
    Attributes: email ? [{ Name: "email", Value: email }] : [],
  });
  const pool = [
    user("u1", "operator.demo@dbs.invalid"),
    user("u2", "customer1.demo@dbs.invalid"),
    user("u3", "someone@gmail.com"),
    user("u4", emailOf("load-fanin-fund")),
    user("u5", emailOf("load-fanin-sender-0001")),
    user("u6", `${PREFIX}sender-0002@gmail.com`), // right prefix, wrong domain: kept
    user("u7", "load-fanin-fund.demo@dbs.invalid"), // wrong domain: kept
    user("u8", null),
  ];
  assert.deepEqual(
    deletable(pool).map((u) => u.username),
    ["u4", "u5"],
  );
});

test("tempPassword meets the Cognito policy and differs per call", () => {
  const a = tempPassword();
  const b = tempPassword();
  assert.notEqual(a, b);
  for (const p of [a, b]) {
    assert(p.length >= 12);
    assert.match(p, /[A-Z]/);
    assert.match(p, /[a-z]/);
    assert.match(p, /[0-9]/);
    assert.match(p, /[^A-Za-z0-9]/);
  }
});
