import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ADR-17: deferred credit for a "donation" account (a charity fund that thousands of people pay
 * into at once). Measured on 2026-11-29 (load test 10, fan-in): every transfer locks BOTH account
 * rows, so all donations queue on the fund row; one account took about 75 transfers/s before
 * collapsing, and the queue held the connection pool so ordinary traffic failed with it.
 *
 * For an account with `deferred_credit = true` a transfer locks only the sender, debits it, writes
 * the transfer as COMPLETED and adds a row to `pending_credits`. A worker job credits the fund in
 * batches through `settle_pending_credits()`: one lock of the fund row per batch instead of one
 * per transfer. Between the two, the CREDIT line of the transfer does not exist yet; the
 * invariants count the unsettled rows as the money in flight (invariants.sql, reconciliation).
 *
 * What this migration adds:
 *   1. `accounts.deferred_credit`, false for every existing row (no rewrite: constant default).
 *      Never on a SYSTEM account (CHECK); the operator endpoint further limits it to CHECKING.
 *   2. `pending_credits`: one row per deferred transfer. The composite foreign key points at the
 *      same UNIQUE key as a CREDIT ledger line (`transfers_ledger_to_key`), so a pending row can only
 *      exist for a COMPLETED transfer, with its own amount and its own destination.
 *      Insert-only except one change: `settled_at` from NULL to a time (trigger). No DELETE yet:
 *      retention of settled rows is a backlog item.
 *   3. A partial index on the unsettled rows, in settlement order.
 *   4. `settle_pending_credits(account, limit)`, SECURITY DEFINER: locks the account row, takes the
 *      oldest unsettled rows, writes their CREDIT lines with a running `balance_after` in that
 *      order, adds the sum to the balance and marks the rows settled, all in one statement. The
 *      worker gets EXECUTE on it, not INSERT on `ledger_entries` or UPDATE on `accounts`.
 *   5. Grants (guarded: the roles exist only once DBS-119 has run): `dbs_api` INSERT on the pending
 *      table and UPDATE of the new column (the operator toggle); `dbs_worker` SELECT on the pending
 *      table (which accounts to settle, reconciliation) and EXECUTE on the function.
 */
export class AddDeferredCredit1795000018000 implements MigrationInterface {
  name = 'AddDeferredCredit1795000018000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(`ALTER TABLE public.accounts
      ADD COLUMN deferred_credit boolean NOT NULL DEFAULT false,
      ADD CONSTRAINT accounts_deferred_credit_not_system CHECK (NOT deferred_credit OR type <> 'SYSTEM')`);

    await queryRunner.query(`CREATE TABLE public.pending_credits (
        transfer_id     uuid        NOT NULL,
        account_id      uuid        NOT NULL,
        amount          bigint      NOT NULL,
        created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
        settled_at      timestamptz,
        transfer_status text GENERATED ALWAYS AS ('COMPLETED') STORED,
        CONSTRAINT pending_credits_pkey PRIMARY KEY (transfer_id),
        CONSTRAINT pending_credits_amount_check CHECK (amount > 0),
        CONSTRAINT pending_credits_transfer_fkey
          FOREIGN KEY (transfer_id, amount, transfer_status, account_id)
          REFERENCES public.transfers (id, amount, status, to_account_id) ON DELETE RESTRICT
      )`);
    await queryRunner.query(`CREATE INDEX pending_credits_unsettled_idx
      ON public.pending_credits (account_id, created_at, transfer_id) WHERE settled_at IS NULL`);

    await queryRunner.query(`CREATE FUNCTION public.pending_credits_guard() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          RAISE EXCEPTION 'pending_credits rows cannot be deleted' USING ERRCODE = '55000';
        END IF;
        IF OLD.settled_at IS NOT NULL OR NEW.settled_at IS NULL
           OR NEW.transfer_id <> OLD.transfer_id OR NEW.account_id <> OLD.account_id
           OR NEW.amount <> OLD.amount OR NEW.created_at <> OLD.created_at THEN
          RAISE EXCEPTION 'pending_credits only allows settled_at to go from NULL to a time'
            USING ERRCODE = '55000';
        END IF;
        RETURN NEW;
      END $$`);
    await queryRunner.query(`CREATE TRIGGER pending_credits_guard
      BEFORE UPDATE OR DELETE ON public.pending_credits
      FOR EACH ROW EXECUTE FUNCTION public.pending_credits_guard()`);

    // One statement while the account row is locked: the running balance is computed in the same
    // order as the ledger ids are assigned (ORDER BY in the INSERT's SELECT), so the history of the
    // account (created_at, id) shows balance_after rising line by line. clock_timestamp(): see
    // AccountsService.applyBalanceChange. The advisory lock is a try-lock: a second caller for the
    // same account returns 0 at once instead of waiting behind the first.
    await queryRunner.query(`CREATE FUNCTION public.settle_pending_credits(p_account uuid, p_limit integer)
      RETURNS TABLE (settled_count integer, settled_amount bigint, balance_after bigint)
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
      #variable_conflict use_column
      DECLARE
        v_balance bigint;
        v_count   integer;
        v_sum     bigint;
      BEGIN
        IF p_limit IS NULL OR p_limit < 1 OR p_limit > 20000 THEN
          RAISE EXCEPTION 'settle_pending_credits limit must be 1..20000' USING ERRCODE = '22023';
        END IF;
        IF NOT pg_try_advisory_xact_lock(hashtextextended('settle_pending_credits:' || p_account::text, 0)) THEN
          RETURN QUERY SELECT 0, 0::bigint, NULL::bigint;
          RETURN;
        END IF;
        -- FOR NO KEY UPDATE, not FOR UPDATE: enough to change the balance and to exclude every other
        -- writer of the row, but it does not conflict with the FOR KEY SHARE that a donation's
        -- INSERT INTO transfers takes on this row for its foreign key. A settlement therefore never
        -- makes donors wait.
        SELECT a.balance INTO v_balance FROM public.accounts a WHERE a.id = p_account FOR NO KEY UPDATE;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'account % does not exist', p_account USING ERRCODE = '23503';
        END IF;
        WITH batch AS (
          SELECT p.transfer_id, p.amount, p.created_at
          FROM public.pending_credits p
          WHERE p.account_id = p_account AND p.settled_at IS NULL
          ORDER BY p.created_at, p.transfer_id
          LIMIT p_limit
          FOR UPDATE
        ), numbered AS (
          SELECT b.transfer_id, b.amount, b.created_at,
                 v_balance + sum(b.amount) OVER (ORDER BY b.created_at, b.transfer_id) AS after
          FROM batch b
        ), credited AS (
          INSERT INTO public.ledger_entries (transfer_id, account_id, direction, amount, balance_after)
          SELECT n.transfer_id, p_account, 'CREDIT', n.amount, n.after
          FROM numbered n
          ORDER BY n.created_at, n.transfer_id
          RETURNING transfer_id, amount
        ), settled AS (
          UPDATE public.pending_credits p SET settled_at = clock_timestamp()
          FROM credited c WHERE p.transfer_id = c.transfer_id
          RETURNING p.amount
        )
        SELECT count(*)::integer, COALESCE(sum(s.amount), 0)::bigint INTO v_count, v_sum FROM settled s;
        IF v_count > 0 THEN
          UPDATE public.accounts SET balance = balance + v_sum, updated_at = clock_timestamp()
          WHERE id = p_account;
        END IF;
        RETURN QUERY SELECT v_count, v_sum, v_balance + v_sum;
      END $$`);
    await queryRunner.query(
      'REVOKE ALL ON FUNCTION public.settle_pending_credits(uuid, integer) FROM PUBLIC',
    );
    await queryRunner.query('REVOKE ALL ON FUNCTION public.pending_credits_guard() FROM PUBLIC');

    await queryRunner.query(`DO $$
      BEGIN
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_api') THEN
          GRANT INSERT ON public.pending_credits TO dbs_api;
          GRANT UPDATE (deferred_credit) ON public.accounts TO dbs_api;
        END IF;
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_worker') THEN
          GRANT SELECT ON public.pending_credits TO dbs_worker;
          GRANT EXECUTE ON FUNCTION public.settle_pending_credits(uuid, integer) TO dbs_worker;
        END IF;
      END $$`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    // Dropping the table would lose which COMPLETED transfers still lack their CREDIT line.
    const [{ unsettled }] = (await queryRunner.query(
      'SELECT count(*)::int AS unsettled FROM public.pending_credits WHERE settled_at IS NULL',
    )) as { unsettled: number }[];
    if (unsettled > 0) {
      throw new Error(
        `Refusing to revert AddDeferredCredit: ${unsettled} pending credits are not settled yet`,
      );
    }
    await queryRunner.query('DROP FUNCTION public.settle_pending_credits(uuid, integer)');
    await queryRunner.query('DROP TABLE public.pending_credits');
    await queryRunner.query('DROP FUNCTION public.pending_credits_guard()');
    await queryRunner.query(`ALTER TABLE public.accounts
      DROP CONSTRAINT accounts_deferred_credit_not_system,
      DROP COLUMN deferred_credit`);
  }
}
