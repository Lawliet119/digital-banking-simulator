const { readFileSync } = require("node:fs");
const { Client } = require("../backend/node_modules/pg");

async function withDb(work, queryTimeout = 15000) {
  const ssl = process.env.DATABASE_SSL === "true";
  if (["staging", "production"].includes(process.env.NODE_ENV) && !ssl)
    throw new Error("TLS required");
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 5000,
    query_timeout: queryTimeout,
    ssl: ssl
      ? {
          rejectUnauthorized: true,
          ...(process.env.DATABASE_SSL_CA_PATH
            ? { ca: readFileSync(process.env.DATABASE_SSL_CA_PATH, "utf8") }
            : {}),
        }
      : undefined,
  });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}
async function snapshot(fixture) {
  return withDb(async (client) => {
    const counts = (
      await client.query(
        `SELECT (SELECT count(*)::int FROM transfers) AS transfers, (SELECT count(*)::int FROM ledger_entries) AS entries`,
      )
    ).rows[0];
    const accounts = (
      await client.query(
        `SELECT a.id, a.balance::text, u.cognito_sub AS sub, a.status,
      COALESCE((SELECT sum(l.amount) FROM ledger_entries l WHERE l.account_id=a.id AND l.direction='DEBIT'
       AND l.created_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Ho_Chi_Minh') AT TIME ZONE 'Asia/Ho_Chi_Minh')),0)::text AS spent
      FROM accounts a JOIN customers c ON c.id=a.customer_id JOIN users u ON u.id=c.user_id WHERE a.id=ANY($1::uuid[])`,
        [fixture.customers.map((c) => c.accountId)],
      )
    ).rows;
    for (const c of fixture.customers) {
      const a = accounts.find(
        (a) => a.id === c.accountId && a.sub === c.sub && a.status === "ACTIVE",
      );
      if (!a)
        throw new Error("DATABASE_URL does not match active fixture owners");
    }
    return { ...counts, accounts };
  });
}
function assertDuplicateCounts(delta, bursts) {
  if (
    !Number.isInteger(bursts) ||
    bursts < 1 ||
    delta.transfers !== bursts ||
    delta.entries !== bursts * 2 ||
    delta.keys !== bursts ||
    delta.badKeys !== 0
  )
    throw new Error("Duplicate cardinality failed");
}
async function verifyDuplicate(before, fixture, runId, bursts) {
  const after = await snapshot(fixture);
  const keys = await withDb(
    async (client) =>
      (
        await client.query(
          `SELECT count(*)::int AS keys,
    count(*) FILTER (WHERE k.response_code<>201 OR t.status<>'COMPLETED' OR t.id IS NULL OR
      (SELECT count(*) FROM ledger_entries l WHERE l.transfer_id=t.id)<>2)::int AS "badKeys"
    FROM idempotency_keys k LEFT JOIN transfers t ON t.id=k.transfer_id WHERE starts_with(k.idem_key,$1)`,
          [`${runId}:`],
        )
      ).rows[0],
  );
  const delta = {
    transfers: after.transfers - before.transfers,
    entries: after.entries - before.entries,
    ...keys,
  };
  assertDuplicateCounts(delta, bursts);
  console.log(
    JSON.stringify({ duplicateCardinality: "PASS", ...delta, bursts }),
  );
}
/** Balance of the fund before the run, and the sum of the donors' balances (for the budget check). */
async function snapshotFanIn(fixture) {
  const f = fixture.fanIn;
  return withDb(async (client) => {
    const rows = (
      await client.query(
        `SELECT a.id, a.balance::text, u.cognito_sub AS sub, a.status,
          COALESCE((SELECT sum(l.amount) FROM ledger_entries l WHERE l.account_id=a.id AND l.direction='DEBIT'
           AND l.created_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Ho_Chi_Minh') AT TIME ZONE 'Asia/Ho_Chi_Minh')),0)::text AS spent
         FROM accounts a JOIN customers c ON c.id=a.customer_id JOIN users u ON u.id=c.user_id WHERE a.id=ANY($1::uuid[])`,
        [[f.fund, f.relief, ...f.senders].map((c) => c.accountId)],
      )
    ).rows;
    for (const c of [f.fund, f.relief, ...f.senders]) {
      if (!rows.find((a) => a.id === c.accountId && a.sub === c.sub && a.status === "ACTIVE"))
        throw new Error("DATABASE_URL does not match active fan-in fixture owners");
    }
    const at = (await client.query("SELECT now()::text AS at")).rows[0].at;
    return { accounts: rows, fund: rows.find((a) => a.id === f.fund.accountId).balance, at };
  });
}

/**
 * "Tổng quỹ khớp từng đồng": the fund moved by exactly (donations − payments) of this run, every 201 the client saw is
 * a COMPLETED transfer in the database, and nothing else touched the fund: each COMPLETED transfer of the run that
 * touches the fund writes exactly one fund line, so the fund's lines since the snapshot equal inCount + outCount.
 * Requests that timed out on the client may still have committed: they show up as `committedNotSeen` (reported, not
 * an error).
 */
function assertFanIn(t) {
  const failures = [];
  if (BigInt(t.fundAfter) - BigInt(t.fundBefore) !== BigInt(t.inSum) - BigInt(t.outSum))
    failures.push("fund balance delta differs from donations minus payments");
  if (t.inCount < t.clientCompleted) failures.push("a 201 donation is missing from the database");
  if (t.fundLines !== t.inCount + t.outCount)
    failures.push("the fund has ledger lines that are not from this run");
  if (t.badDonations !== 0) failures.push("a donation is not COMPLETED with two ledger lines");
  if (failures.length) throw new Error(`Fan-in reconciliation failed: ${failures.join("; ")}`);
  return { ...t, committedNotSeen: t.inCount - t.clientCompleted };
}

async function verifyFanIn(before, fixture, runId, clientCompleted) {
  const fund = fixture.fanIn.fund.accountId;
  const totals = await withDb(async (client) => {
    const row = (
      await client.query(
        `WITH run AS (
           SELECT t.id, t.amount, t.status, t.from_account_id, t.to_account_id
           FROM idempotency_keys k JOIN transfers t ON t.id = k.transfer_id
           WHERE starts_with(k.idem_key, $1) AND (t.to_account_id = $2 OR t.from_account_id = $2))
         SELECT
           (SELECT count(*)::int FROM run WHERE to_account_id = $2 AND status = 'COMPLETED') AS "inCount",
           (SELECT COALESCE(sum(amount), 0)::text FROM run WHERE to_account_id = $2 AND status = 'COMPLETED') AS "inSum",
           (SELECT COALESCE(sum(amount), 0)::text FROM run WHERE from_account_id = $2 AND status = 'COMPLETED') AS "outSum",
           (SELECT count(*)::int FROM run WHERE from_account_id = $2 AND status = 'COMPLETED') AS "outCount",
           (SELECT count(*)::int FROM run r WHERE r.to_account_id = $2 AND (r.status <> 'COMPLETED'
              OR (SELECT count(*) FROM ledger_entries l WHERE l.transfer_id = r.id) <> 2)) AS "badDonations",
           (SELECT count(*)::int FROM ledger_entries l
              WHERE l.account_id = $2 AND l.created_at >= $3::timestamptz) AS "fundLines",
           (SELECT balance::text FROM accounts WHERE id = $2) AS "fundAfter"`,
        [`${runId}:`, fund, before.at],
      )
    ).rows[0];
    return row;
    // ~376k transfers of a full run: a scan of the run's idempotency keys, far above the 15 s of the other checks.
  }, 300000);
  const result = assertFanIn({
    ...totals,
    fundBefore: before.fund,
    clientCompleted: Number(clientCompleted) || 0,
  });
  console.log(JSON.stringify({ fanInReconciliation: "PASS", ...result }));
  return result;
}

module.exports = {
  snapshot,
  verifyDuplicate,
  assertDuplicateCounts,
  snapshotFanIn,
  verifyFanIn,
  assertFanIn,
};
