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
    // BL-456: postflight is strictly read-only even when run locally with a privileged DB user.
    await client.query("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY");
    return await work(client);
  } finally {
    await client.end();
  }
}
async function snapshot(fixture) {
  return withDb(async (client) => {
    const counts = (
      await client.query(
        `SELECT (SELECT count(*)::int FROM transfers) AS transfers,
                (SELECT count(*)::int FROM ledger_entries) AS entries,
                now()::text AS at`,
      )
    ).rows[0];
    const ids = fixture.customers.map((c) => c.accountId);
    const accounts = (
      await client.query(
        `WITH spent AS (
           SELECT account_id, COALESCE(sum(amount), 0) AS total
           FROM ledger_entries
           WHERE account_id = ANY($1::uuid[]) AND direction = 'DEBIT'
             AND created_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Ho_Chi_Minh') AT TIME ZONE 'Asia/Ho_Chi_Minh')
           GROUP BY account_id
         )
         SELECT a.id, a.balance::text, u.cognito_sub AS sub, a.status,
                COALESCE(s.total, 0)::text AS spent
         FROM accounts a
         JOIN customers c ON c.id = a.customer_id
         JOIN users u ON u.id = c.user_id
         LEFT JOIN spent s ON s.account_id = a.id
         WHERE a.id = ANY($1::uuid[])`,
        [ids],
      )
    ).rows;
    const byId = new Map(accounts.map((a) => [a.id, a]));
    for (const c of fixture.customers) {
      const a = byId.get(c.accountId);
      if (!a || a.sub !== c.sub || a.status !== "ACTIVE")
        throw new Error("DATABASE_URL does not match active fixture owners");
    }
    let merchantBalance = null;
    if (fixture.merchant) {
      const m = (
        await client.query(
          `SELECT a.balance::text AS balance, a.status, u.cognito_sub AS sub
           FROM accounts a JOIN customers c ON c.id = a.customer_id JOIN users u ON u.id = c.user_id
           WHERE a.id = $1`,
          [fixture.merchant.accountId],
        )
      ).rows[0];
      if (!m || m.sub !== fixture.merchant.sub || m.status !== "ACTIVE")
        throw new Error("DATABASE_URL does not match active merchant owner");
      merchantBalance = m.balance;
    }
    return { ...counts, accounts, ...(merchantBalance !== null ? { merchantBalance } : {}) };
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

/**
 * P0-F (§3.4): every 201 COMPLETED seen by k6 must exist as a COMPLETED transfer with 2 ledger entries
 * (or 1 DEBIT + 1 unsettled pending_credits row for deferred credit). Timeouts that committed on the
 * server appear as `committedNotSeen >= 0`.
 */
function assertTransferCount({ dbCount, clientCreated, badRows }) {
  const failures = [];
  if (!Number.isInteger(dbCount) || dbCount < clientCreated)
    failures.push(`201 transfers missing from DB (db=${dbCount}, client=${clientCreated})`);
  if (badRows !== 0) failures.push(`${badRows} COMPLETED transfers lack expected ledger rows`);
  if (failures.length) throw new Error(`Transfer count reconciliation failed: ${failures.join("; ")}`);
  return { dbCount, clientCreated, committedNotSeen: dbCount - clientCreated, badRows };
}

async function verifyTransferCount(runId, clientCreated) {
  const row = await withDb(async (client) => {
    return (
      await client.query(
        `WITH run AS (
           SELECT t.id, t.status
           FROM idempotency_keys k JOIN transfers t ON t.id = k.transfer_id
           WHERE starts_with(k.idem_key, $1)
             AND NOT starts_with(k.idem_key, $2)
             AND t.type = 'TRANSFER'
             AND t.status = 'COMPLETED'
         )
         SELECT
           count(*)::int AS "dbCount",
           count(*) FILTER (
             WHERE (SELECT count(*) FROM ledger_entries l WHERE l.transfer_id = run.id) <>
                   CASE WHEN EXISTS (SELECT 1 FROM pending_credits p WHERE p.transfer_id = run.id AND p.settled_at IS NULL)
                        THEN 1 ELSE 2 END
           )::int AS "badRows"
         FROM run`,
        [`${runId}:`, `${runId}:inj:`],
      )
    ).rows[0];
  }, 120000);
  const result = assertTransferCount({
    dbCount: row.dbCount,
    badRows: row.badRows,
    clientCreated: Number(clientCreated) || 0,
  });
  console.log(JSON.stringify({ transferCountReconciliation: "PASS", ...result }));
  return result;
}

/** P0-F (KB-04 §4): merchant balance delta matches sum of COMPLETED transfers into merchant for this run. */
function assertMerchantBalance({ beforeBalance, afterBalance, inSum }) {
  if (BigInt(afterBalance) - BigInt(beforeBalance) !== BigInt(inSum)) {
    throw new Error(
      `Merchant balance mismatch: delta=${BigInt(afterBalance) - BigInt(beforeBalance)} vs inSum=${inSum}`,
    );
  }
  return { beforeBalance, afterBalance, inSum };
}

async function verifyMerchantBalance(before, fixture, runId) {
  if (!fixture.merchant || before.merchantBalance === undefined) return null;
  const row = await withDb(async (client) => {
    return (
      await client.query(
        `SELECT
           (SELECT balance::text FROM accounts WHERE id = $2) AS "afterBalance",
           COALESCE((
             SELECT sum(t.amount)
             FROM idempotency_keys k JOIN transfers t ON t.id = k.transfer_id
             WHERE starts_with(k.idem_key, $1) AND t.to_account_id = $2 AND t.status = 'COMPLETED'
           ), 0)::text AS "inSum"`,
        [`${runId}:`, fixture.merchant.accountId],
      )
    ).rows[0];
  }, 120000);
  const result = assertMerchantBalance({
    beforeBalance: before.merchantBalance,
    afterBalance: row.afterBalance,
    inSum: row.inSum,
  });
  console.log(JSON.stringify({ merchantReconciliation: "PASS", ...result }));
  return result;
}

/**
 * P0-2 (ADR-17): wait for the worker to settle `pending_credits`, then reconcile. Returns how many rows were
 * still waiting when the wait began, how many remain and how long the drain took, so the report can say whether the
 * fund only "received fast" and piled up debt or kept up.
 */
async function waitPendingCredits({ timeoutMs = 120000, pollMs = 2000, queryPending } = {}) {
  const started = Date.now();
  const deadline = started + timeoutMs;
  const readCount =
    queryPending ||
    (() =>
      withDb(async (client) => {
        const r = await client.query(
          "SELECT count(*)::int AS n FROM pending_credits WHERE settled_at IS NULL",
        );
        return r.rows[0].n;
      }));
  const pendingAtStop = await readCount();
  let pending = pendingAtStop;
  while (pending > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollMs));
    pending = await readCount();
  }
  return { pendingAtStop, pending, settled: pending === 0, drainMs: Date.now() - started };
}

/** P0-2: a fund still owed credits after the wait is a failure, with the number left, not a reconciliation on half-settled data. */
function assertSettled(wait) {
  if (!wait.settled)
    throw new Error(
      `pending_credits not settled after ${wait.drainMs} ms: ${wait.pending} rows left (${wait.pendingAtStop} at stop)`,
    );
  return wait;
}

/** P0-3: settle lag of the fund's credits (settled_at - created_at), and credits written per second over their span. */
function settleLagFrom(row) {
  const rows = Number(row.rows);
  const seconds = Number(row.spanSeconds);
  return {
    rows,
    lagSeconds: { p50: Number(row.p50), p95: Number(row.p95), max: Number(row.max) },
    settledPerSecond: seconds > 0 ? Math.round((rows / seconds) * 10) / 10 : rows,
  };
}

async function measureSettleLag(fundAccountId, sinceIso) {
  const row = await withDb(async (client) => {
    return (
      await client.query(
        `SELECT count(*)::int AS rows,
                COALESCE(percentile_cont(0.5) WITHIN GROUP (ORDER BY lag), 0)::float AS p50,
                COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY lag), 0)::float AS p95,
                COALESCE(max(lag), 0)::float AS max,
                COALESCE(EXTRACT(EPOCH FROM (max(settled_at) - min(created_at))), 0)::float AS "spanSeconds"
           FROM (SELECT EXTRACT(EPOCH FROM (settled_at - created_at)) AS lag, settled_at, created_at
                   FROM pending_credits
                  WHERE account_id = $1 AND created_at >= $2::timestamptz AND settled_at IS NOT NULL) s`,
        [fundAccountId, sinceIso],
      )
    ).rows[0];
  });
  return settleLagFrom(row);
}

module.exports = {
  withDb,
  snapshot,
  verifyDuplicate,
  assertDuplicateCounts,
  snapshotFanIn,
  verifyFanIn,
  assertFanIn,
  assertTransferCount,
  verifyTransferCount,
  assertMerchantBalance,
  verifyMerchantBalance,
  waitPendingCredits,
  assertSettled,
  settleLagFrom,
  measureSettleLag,
};
