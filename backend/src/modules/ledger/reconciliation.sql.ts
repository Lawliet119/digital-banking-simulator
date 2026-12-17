/**
 * The statements of the reconciliation job. Both checks answer the same columns, from one read-only MVCC snapshot,
 * and share every rule; they differ only in where the sums come from:
 *
 * - `RECONCILIATION_CHECK_SQL` reads the whole ledger.
 * - `RECONCILIATION_INCREMENTAL_SQL` takes the sums up to ledger line $1 as given (the checkpoint, $2..$6, built by
 *   `RECONCILIATION_FOLD_SQL`) and reads only the lines after it; balances, daily counters and the money in flight are
 *   still compared for every account, so a balance changed by hand is found at once. What it cannot see is a change to
 *   a line already folded, or a completed transfer with no line at all: the next full run sees those.
 *
 * The four ledger invariants (`DBS-117` DoD #2, #3) and the daily counter (BL-421):
 * 1. Total DEBIT equals total CREDIT across `public.ledger_entries`.
 * 2. Every row in `public.accounts` has `balance = SUM(CREDIT) - SUM(DEBIT)`.
 * 3. `SUM(accounts.balance) = 0`.
 * 4. Every `COMPLETED` transfer in `public.v_transfer_facts` has exactly 1 matching `DEBIT` and
 *    1 matching `CREDIT` in `public.ledger_entries`.
 * 5. The daily debit counter of every non-SYSTEM account (`accounts.sent_day`, `sent_today`,
 *    kept by the trigger of BL-418) equals the latest Vietnam day with a `DEBIT` line and that day's
 *    sum: the same rule as check 6 (`daily_debit_totals`) of `invariants.sql`, written in one pass.
 *
 * ADR-17: a transfer into a deferred-credit account has its DEBIT line at once and its CREDIT line
 * when the settlement job runs; the unsettled `pending_credits` rows are the money in flight. So
 * check 1 is "DEBIT - CREDIT = in flight", check 3 "sum of balances = -in flight", and check 4
 * expects no CREDIT line (instead of one) exactly for the transfers with an unsettled row.
 *
 * Uses `public.v_transfer_facts` (never `public.transfers`) so the least-privilege `dbs_worker`
 * role (`database-design.md` §8.1) can execute it without `SELECT` on `transfers`.
 */

const VIETNAM_DAY = `(created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date`;

interface Sources {
  /** CTEs in front of the shared ones. */
  readonly prelude: string;
  /** Rows `(account_id, debit_amount, credit_amount)`. */
  readonly entryByAccount: string;
  /** Rows `(account_id, day, total)` of the DEBIT lines. */
  readonly debitByDay: string;
  /** FROM clause giving `t`, the completed transfers to check. */
  readonly transfersFrom: string;
}

const checkSql = (from: Sources): string => `
WITH
  unsettled AS (
    SELECT transfer_id, amount
    FROM public.pending_credits
    WHERE settled_at IS NULL
  ),
  in_flight AS (
    SELECT COALESCE(SUM(amount::numeric), 0) AS amount FROM unsettled
  ),${from.prelude}
  entry_by_account AS (${from.entryByAccount}
  ),
  entry_totals AS (
    SELECT
      COALESCE(SUM(debit_amount), 0) AS debit,
      COALESCE(SUM(credit_amount), 0) AS credit
    FROM entry_by_account
  ),
  balance_sum AS (
    SELECT COALESCE(SUM(balance::numeric), 0) AS total_balance
    FROM public.accounts
  ),
  debit_by_day AS (${from.debitByDay}
  ),
  latest_debit_day AS (
    SELECT DISTINCT ON (account_id) account_id, day, total
    FROM debit_by_day
    ORDER BY account_id, day DESC
  ),
  counter_diffs AS (
    SELECT 1
    FROM public.accounts a
    LEFT JOIN latest_debit_day l ON l.account_id = a.id
    WHERE a.type <> 'SYSTEM'
      AND (
        a.sent_day IS DISTINCT FROM l.day
        OR a.sent_today::numeric <> COALESCE(l.total, 0)
      )
    LIMIT 1
  ),
  account_diffs AS (
    SELECT
      a.id AS account_id,
      a.balance::text AS balance,
      COALESCE(e.credit_amount - e.debit_amount, 0)::text AS ledger_balance
    FROM public.accounts a
    LEFT JOIN entry_by_account e ON e.account_id = a.id
    WHERE a.balance::numeric <> COALESCE(e.credit_amount - e.debit_amount, 0)
    ORDER BY a.id ASC
  ),
  -- Counted per transfer first, then compared with the money in flight by set operations: a join with it could be
  -- planned as one pass over the unsettled rows per transfer (more than 60 s under load).
  transfer_lines AS (
    SELECT
      t.id,
      COUNT(e.id) AS lines,
      COUNT(e.id) FILTER (
        WHERE e.direction = 'DEBIT' AND e.amount = t.amount AND e.account_id = t.from_account_id
      ) AS debits,
      COUNT(e.id) FILTER (
        WHERE e.direction = 'CREDIT' AND e.amount = t.amount AND e.account_id = t.to_account_id
      ) AS credits
    FROM ${from.transfersFrom}
    LEFT JOIN public.ledger_entries e ON e.transfer_id = t.id
    WHERE t.status = 'COMPLETED'
    GROUP BY t.id, t.amount, t.from_account_id, t.to_account_id
  ),
  invalid_completed_transfers AS (
    -- One matching DEBIT, at most one matching CREDIT, and no other line.
    (SELECT id FROM transfer_lines WHERE debits <> 1 OR credits > 1 OR lines <> debits + credits)
    UNION ALL
    -- Not credited, yet not in flight.
    (SELECT id FROM transfer_lines WHERE credits = 0 EXCEPT SELECT transfer_id FROM unsettled)
    UNION ALL
    -- Credited, yet still in flight.
    (SELECT id FROM transfer_lines WHERE credits = 1 INTERSECT SELECT transfer_id FROM unsettled)
  )
SELECT
  et.debit::text AS total_debit,
  et.credit::text AS total_credit,
  bs.total_balance::text AS total_balance,
  (et.debit - et.credit = fl.amount) AS debit_equals_credit,
  (bs.total_balance = -fl.amount) AS total_balance_is_zero,
  NOT EXISTS (SELECT 1 FROM invalid_completed_transfers) AS completed_pairs_valid,
  NOT EXISTS (SELECT 1 FROM counter_diffs) AS daily_counters_valid,
  COALESCE(
    (
      SELECT jsonb_agg(
        jsonb_build_object(
          'accountId', d.account_id::text,
          'balance', d.balance,
          'ledgerBalance', d.ledger_balance
        )
        ORDER BY d.account_id ASC
      )
      FROM account_diffs d
    ),
    '[]'::jsonb
  ) AS mismatched_details
FROM entry_totals et
CROSS JOIN balance_sum bs
CROSS JOIN in_flight fl
`;

const SUMS = `
      COALESCE(SUM(amount::numeric) FILTER (WHERE direction = 'DEBIT'), 0) AS debit_amount,
      COALESCE(SUM(amount::numeric) FILTER (WHERE direction = 'CREDIT'), 0) AS credit_amount`;

export const RECONCILIATION_CHECK_SQL = checkSql({
  prelude: '',
  entryByAccount: `
    SELECT account_id,${SUMS}
    FROM public.ledger_entries
    GROUP BY account_id`,
  // BL-421: one pass over the DEBIT lines (a day and its sum per account), then the latest day only.
  debitByDay: `
    SELECT account_id, ${VIETNAM_DAY} AS day, SUM(amount::numeric) AS total
    FROM public.ledger_entries
    WHERE direction = 'DEBIT'
    GROUP BY account_id, day`,
  transfersFrom: 'public.v_transfer_facts t',
});

export const RECONCILIATION_INCREMENTAL_SQL = checkSql({
  prelude: `
  base AS (
    SELECT * FROM unnest($2::uuid[], $3::numeric[], $4::numeric[], $5::date[], $6::numeric[])
      AS b(account_id, debit_amount, credit_amount, day, day_total)
  ),
  tail AS (
    SELECT transfer_id, account_id, direction, amount, created_at
    FROM public.ledger_entries
    WHERE id > $1::bigint
  ),`,
  entryByAccount: `
    SELECT account_id, SUM(debit_amount) AS debit_amount, SUM(credit_amount) AS credit_amount
    FROM (
      SELECT account_id, debit_amount, credit_amount FROM base
      UNION ALL
      SELECT account_id,${SUMS}
      FROM tail
      GROUP BY account_id
    ) parts
    GROUP BY account_id`,
  debitByDay: `
    SELECT account_id, day, SUM(total) AS total
    FROM (
      SELECT account_id, day, day_total AS total FROM base WHERE day IS NOT NULL
      UNION ALL
      SELECT account_id, ${VIETNAM_DAY}, amount::numeric FROM tail WHERE direction = 'DEBIT'
    ) parts
    GROUP BY account_id, day`,
  // A settlement writes a CREDIT line, so a transfer credited since the checkpoint is checked again.
  transfersFrom:
    '(SELECT DISTINCT transfer_id FROM tail) n JOIN public.v_transfer_facts t ON t.id = n.transfer_id',
});

/**
 * The newest ledger line old enough to be folded: $2 seconds back, so a transaction still open cannot commit a line
 * below it (and if one ever does, the next run sees a difference and reads the whole ledger before reporting).
 */
export const RECONCILIATION_MARK_SQL = `
SELECT COALESCE(MAX(id), $1::bigint)::text AS mark
FROM public.ledger_entries
WHERE id > $1::bigint AND created_at <= clock_timestamp() - make_interval(secs => $2::float8)
`;

/** The sums per account of the lines `($1, $2]`: DEBIT, CREDIT, and the latest day with a DEBIT and its sum. */
export const RECONCILIATION_FOLD_SQL = `
WITH by_day AS (
  SELECT
    account_id,
    ${VIETNAM_DAY} AS day,
    SUM(amount::numeric) FILTER (WHERE direction = 'DEBIT') AS debit,
    SUM(amount::numeric) FILTER (WHERE direction = 'CREDIT') AS credit
  FROM public.ledger_entries
  WHERE id > $1::bigint AND id <= $2::bigint
  GROUP BY account_id, day
)
SELECT
  account_id AS "accountId",
  COALESCE(SUM(debit), 0)::text AS debit,
  COALESCE(SUM(credit), 0)::text AS credit,
  (MAX(day) FILTER (WHERE debit IS NOT NULL))::text AS day,
  ((array_agg(debit ORDER BY day DESC) FILTER (WHERE debit IS NOT NULL))[1])::text AS "dayTotal"
FROM by_day
GROUP BY account_id
`;
