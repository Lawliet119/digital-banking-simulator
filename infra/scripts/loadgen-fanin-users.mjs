#!/usr/bin/env node
// Kế hoạch tài khoản nóng, chặng 0c: người dùng Cognito TẠM cho bài k6 `fan-in` (quỹ, điểm cứu trợ, N người gửi).
//
//   COGNITO_USER_POOL_ID=<id> COGNITO_CLIENT_ID=<dbs-app> node infra/scripts/loadgen-fanin-users.mjs create <N> <tokens-file>
//   COGNITO_USER_POOL_ID=<id> node infra/scripts/loadgen-fanin-users.mjs delete
//
// create: tạo (hoặc dùng lại) N + 2 người dùng nhóm `customer`, email `load-fanin-…@loadtest.dbs.invalid` (đuôi .invalid,
// không bao giờ gửi được thư; --message-action SUPPRESS), một mật khẩu ngẫu nhiên chung cho lượt này, rồi lấy access
// token (USER_PASSWORD_AUTH như loadgen-tokens.mjs) và token nhân viên vận hành từ secret demo. File token quyền 0600,
// dạng { operator, users: { <nhãn>: <token> } } cho `LOAD_FANIN_TOKENS_FILE` của load-tests/prepare-fan-in.cjs.
// Mật khẩu tạm đi qua argv của aws cli (chỉ trên máy chạy, người dùng bị xóa cuối phiên); không in ra, không ghi file.
//
// delete: chỉ xóa người dùng có email đúng tiền tố và đuôi trên, rồi kiểm pool còn đúng EXPECT_REMAINING người
// (mặc định 7: sáu tài khoản demo và một tài khoản của chủ dự án). Lệch thì thoát 1 và không xóa thêm gì.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync, chmodSync } from "node:fs";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { readSecret, login, expOf } from "./loadgen-tokens.mjs";

const run = promisify(execFile);
const require = createRequire(import.meta.url);
const REGION = "ap-southeast-1";
export const PREFIX = "load-fanin-";
export const DOMAIN = "loadtest.dbs.invalid";
export const emailOf = (label) => `${label}@${DOMAIN}`;
export const isTemp = (email) =>
  typeof email === "string" && email.startsWith(PREFIX) && email.endsWith(`@${DOMAIN}`);

/** The same labels as prepare-fan-in.cjs: fund, relief point, then the senders. */
export function labels(senders) {
  const { plannedParties } = require("../../load-tests/prepare-fan-in.cjs");
  return plannedParties(senders).map((p) => p.sub);
}

/** Users of a ListUsers answer that `delete` may remove: the temp prefix and domain only. */
export function deletable(users) {
  return users
    .map((u) => ({
      username: u.Username,
      email: (u.Attributes || []).find((a) => a.Name === "email")?.Value,
    }))
    .filter((u) => isTemp(u.email));
}

/** A password Cognito accepts (upper, lower, digit, symbol, >= 12) that is never reused across runs. */
export function tempPassword() {
  return `Lf-${randomBytes(18).toString("base64url")}9aZ!`;
}

const THROTTLED = /TooManyRequests|Throttling|LimitExceeded/;
async function aws(args, attempt = 0) {
  try {
    const { stdout } = await run(
      "aws",
      ["cognito-idp", ...args, "--region", REGION, "--output", "json"],
      { windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
    );
    return stdout ? JSON.parse(stdout) : {};
  } catch (error) {
    const text = String(error.stderr || error.message);
    if (THROTTLED.test(text) && attempt < 6) {
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
      return aws(args, attempt + 1);
    }
    // aws cli does not echo the password back in its errors; keep only the error code line.
    throw new Error(text.split(/\r?\n/).find((l) => l.includes("error")) || "aws cli failed");
  }
}

async function inBatches(items, size, work) {
  const out = [];
  for (let i = 0; i < items.length; i += size)
    out.push(...(await Promise.all(items.slice(i, i + size).map(work))));
  return out;
}

async function createUsers(poolId, clientId, senders, out) {
  const password = tempPassword();
  const names = labels(senders);
  const tokens = await inBatches(names, 6, async (label) => {
    const email = emailOf(label);
    try {
      await aws([
        "admin-create-user", "--user-pool-id", poolId, "--username", email, "--message-action", "SUPPRESS",
        "--user-attributes", `Name=email,Value=${email}`, "Name=email_verified,Value=true",
      ]);
    } catch (error) {
      if (!/UsernameExists/.test(error.message)) throw error;
    }
    await aws(["admin-set-user-password", "--user-pool-id", poolId, "--username", email, "--password", password, "--permanent"]);
    await aws(["admin-add-user-to-group", "--user-pool-id", poolId, "--username", email, "--group-name", "customer"]);
    return [label, await login({ clientId, email, password })];
  });
  const operator = readSecret().users?.operator;
  if (!operator?.email || !operator?.password) throw new Error("demo-accounts has no operator");
  const file = { operator: await login({ clientId, email: operator.email, password: operator.password }), users: Object.fromEntries(tokens) };
  writeFileSync(out, JSON.stringify(file), { mode: 0o600 });
  chmodSync(out, 0o600);
  const minutes = Math.floor((Math.min(...Object.values(file.users).map(expOf), expOf(file.operator)) * 1000 - Date.now()) / 60000);
  console.log(`Wrote ${out}: operator + ${names.length} temp customers, shortest token valid for about ${minutes} minutes`);
}

async function listUsers(poolId, filter) {
  const args = ["list-users", "--user-pool-id", poolId];
  if (filter) args.push("--filter", filter);
  return (await aws(args)).Users || [];
}

async function deleteUsers(poolId, expectRemaining) {
  const temp = deletable(await listUsers(poolId, `email ^= "${PREFIX}"`));
  await inBatches(temp, 6, (u) => aws(["admin-delete-user", "--user-pool-id", poolId, "--username", u.username]));
  const left = await listUsers(poolId);
  console.log(`Deleted ${temp.length} temp users; ${left.length} users remain`);
  if (deletable(left).length) throw new Error("temp users remain");
  if (left.length !== expectRemaining)
    throw new Error(`expected ${expectRemaining} users to remain, found ${left.length}; check the pool by hand`);
}

async function main(argv) {
  const poolId = process.env.COGNITO_USER_POOL_ID;
  const [command, ...rest] = argv;
  try {
    if (!poolId) throw new Error("COGNITO_USER_POOL_ID is required");
    if (command === "create" && rest.length === 2) {
      const senders = Number(rest[0]);
      if (!Number.isInteger(senders) || senders < 1 || senders > 2000) throw new Error("N must be 1..2000");
      if (!process.env.COGNITO_CLIENT_ID) throw new Error("COGNITO_CLIENT_ID is required");
      await createUsers(poolId, process.env.COGNITO_CLIENT_ID, senders, rest[1]);
      return 0;
    }
    if (command === "delete" && rest.length === 0) {
      await deleteUsers(poolId, Number(process.env.EXPECT_REMAINING || 7));
      return 0;
    }
    console.error("Usage: loadgen-fanin-users.mjs create <N> <tokens-file> | delete");
    return 2;
  } catch (error) {
    console.error(`loadgen-fanin-users ${command} failed: ${error.message}`);
    return 1;
  }
}

if (process.argv[1]?.endsWith("loadgen-fanin-users.mjs")) {
  process.exitCode = await main(process.argv.slice(2));
}
