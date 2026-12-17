import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createPublicKey, verify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const load = resolve(import.meta.dirname, "..");
const backend = resolve(load, "../backend");
const ISSUER = "https://dbs-dev-jwks-test.s3.ap-southeast-2.amazonaws.com";

// The script signs with backend TypeScript: run it the way loadgen runs prepare (ts-node registers).
function run(args, env) {
  return execFileSync(
    process.execPath,
    [
      "-r",
      join(backend, "node_modules/ts-node/register"),
      "-r",
      join(backend, "node_modules/tsconfig-paths/register"),
      join(load, "self-signed-tokens.cjs"),
      ...args,
    ],
    { cwd: backend, env: { ...process.env, TS_NODE_TRANSPILE_ONLY: "1", ...env }, encoding: "utf8", stdio: "pipe" },
  );
}
const part = (token, i) => JSON.parse(Buffer.from(token.split(".")[i], "base64url").toString());

test("self-signed load tokens: the two token files the prepare scripts read, signed by the published key", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dbs-self-sign-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    AUTH_KEY_DIR: join(dir, "keys"),
    LOAD_TOKEN_ISSUER: ISSUER,
    LOAD_TOKEN_CLIENT_ID: "abc123client",
    LOAD_POP_CLEAN: "3",
    LOAD_POP_AGENTS: "0",
  };
  run(["keys"], env);
  const out = run(["tokens", dir], env);
  assert.doesNotMatch(out, /eyJ/, "a token must never be printed");

  const pop = JSON.parse(readFileSync(join(dir, "pop-tokens.json"), "utf8"));
  const fanin = JSON.parse(readFileSync(join(dir, "fanin-tokens.json"), "utf8"));
  assert.equal(pop.staff.length, 3);
  assert.deepEqual(Object.keys(pop.users), [
    "load-pop-clean-00001",
    "load-pop-clean-00002",
    "load-pop-clean-00003",
    "load-pop-merchant",
  ]);
  assert.deepEqual(Object.keys(fanin.users), ["load-fanin-fund", "load-fanin-relief"]);
  assert.equal(fanin.operator, pop.operator);

  const { keys } = JSON.parse(readFileSync(join(dir, "keys", "jwks.json"), "utf8"));
  const publicKey = createPublicKey({ key: keys[0], format: "jwk" });
  const now = Math.floor(Date.now() / 1000);
  for (const [token, sub, group] of [
    [pop.operator, "load-operator", "operator"],
    [pop.staff[2], "load-pop-staff-3", "operator"],
    [pop.users["load-pop-clean-00002"], "load-pop-clean-00002", "customer"],
    [fanin.users["load-fanin-fund"], "load-fanin-fund", "customer"],
  ]) {
    const [header, payload, signature] = token.split(".");
    assert.equal(part(token, 0).kid, keys[0].kid);
    assert(verify("RSA-SHA256", Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, "base64url")));
    const claims = part(token, 1);
    assert.deepEqual(
      [claims.sub, claims.iss, claims.client_id, claims.token_use, claims["cognito:groups"]],
      [sub, ISSUER, "abc123client", "access", [group]],
    );
    assert(claims.exp - now > 11 * 3600, "the tokens must outlive preparation and a 30 minute run");
  }
});

test("self-signed load tokens need an https issuer and a client id", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dbs-self-sign-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { AUTH_KEY_DIR: join(dir, "keys"), LOAD_POP_CLEAN: "1", LOAD_TOKEN_CLIENT_ID: "abc" };
  run(["keys"], env);
  for (const LOAD_TOKEN_ISSUER of ["", "http://example.test", "https://example.test/"])
    assert.throws(() => run(["tokens", dir], { ...env, LOAD_TOKEN_ISSUER }), /LOAD_TOKEN_ISSUER/);
  assert.throws(() => run(["tokens", dir], { ...env, LOAD_TOKEN_ISSUER: ISSUER, LOAD_TOKEN_CLIENT_ID: "" }), /LOAD_TOKEN_CLIENT_ID/);
});
