// Load test without Cognito (creating thousands of users costs money): the load box signs the access tokens itself
// with its own RS256 key and publishes the public half at <issuer>/.well-known/jwks.json; the api of the temporary load
// stack is started with COGNITO_ISSUER=<issuer>. Run from backend/ with the ts-node registers, as prepare is:
//   keys              new key pair in AUTH_KEY_DIR (private.pem never leaves this machine; jwks.json is published)
//   tokens <dir>      pop-tokens.json (LOAD_POP_TOKENS_FILE) and fanin-tokens.json (LOAD_FANIN_TOKENS_FILE)
// Env: AUTH_KEY_DIR, LOAD_TOKEN_ISSUER, LOAD_TOKEN_CLIENT_ID, LOAD_TOKEN_TTL_SECONDS (default 12 h),
// LOAD_POP_CLEAN (8000), LOAD_POP_AGENTS (0), LOAD_FANIN_SENDERS (0: the donors are the population).
const { createPrivateKey } = require("node:crypto");
const { readFileSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");
const { generateDevKeys, signDevToken } = require("../backend/src/scripts/dev-auth.ts");
const population = require("./prepare-population.cjs");
const fanIn = require("./prepare-fan-in.cjs");

/** The one staff account that deposits at the counter: infra/scripts/load-maker.js registers it as a maker. */
const OPERATOR_SUB = "load-operator";

const count = (name, fallback, max = 20000) => {
  const n = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(n) || n < 0 || n > max) throw new Error(`${name} must be 0..${max}`);
  return n;
};

async function writeTokens(outDir, keyDir) {
  const issuer = process.env.LOAD_TOKEN_ISSUER || "";
  // The api appends /.well-known/jwks.json and compares `iss` letter for letter.
  if (!/^https:\/\/[^\s?#]*[^\s/?#]$/.test(issuer))
    throw new Error("LOAD_TOKEN_ISSUER must be an https URL without a trailing slash");
  const clientId = process.env.LOAD_TOKEN_CLIENT_ID || "";
  if (!clientId) throw new Error("LOAD_TOKEN_CLIENT_ID is required (the COGNITO_CLIENT_ID of the api)");
  const ttl = count("LOAD_TOKEN_TTL_SECONDS", 43200, 86400) || 43200;
  const key = createPrivateKey(readFileSync(join(keyDir, "private.pem"), "utf8"));
  const [{ kid }] = JSON.parse(readFileSync(join(keyDir, "jwks.json"), "utf8")).keys;
  const iat = Math.floor(Date.now() / 1000);
  const mint = (role, sub) => signDevToken(key, kid, { role, sub, iat, exp: iat + ttl, issuer, clientId });

  const operator = await mint("operator", OPERATOR_SUB);
  const pop = { operator, staff: [], users: {} };
  for (const sub of population.staffSubs()) pop.staff.push(await mint("operator", sub));
  for (const p of population.plannedParties(count("LOAD_POP_CLEAN", 8000), count("LOAD_POP_AGENTS", 0)))
    pop.users[p.sub] = await mint("customer", p.sub);
  const fund = { operator, users: {} };
  for (const p of fanIn.plannedParties(count("LOAD_FANIN_SENDERS", 0))) fund.users[p.sub] = await mint("customer", p.sub);

  for (const [name, content] of [["pop-tokens.json", pop], ["fanin-tokens.json", fund]])
    writeFileSync(join(outDir, name), JSON.stringify(content), { mode: 0o600 });
  // Counts only: a token is never printed.
  console.log(`self-signed tokens: ${Object.keys(pop.users).length} population, ${Object.keys(fund.users).length} fan-in, ttl ${ttl}s`);
}

async function main([command, outDir]) {
  const keyDir = resolve(process.env.AUTH_KEY_DIR || ".auth-local");
  if (command === "keys") {
    const { jwksPath, kid } = await generateDevKeys({ dir: keyDir, force: true });
    console.log(`key pair written; public key set: ${jwksPath} (kid ${kid})`);
  } else if (command === "tokens" && outDir) await writeTokens(resolve(outDir), keyDir);
  else throw new Error("usage: self-signed-tokens.cjs keys | tokens <out dir>");
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
