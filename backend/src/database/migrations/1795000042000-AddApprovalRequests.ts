import type { MigrationInterface, QueryRunner } from 'typeorm';

const refuse = (message: string) => Object.assign(new Error(message), { code: '55000' });

/**
 * Maker-checker (four eyes) for the operator actions that move money or lift a fraud lock: a deposit
 * above `DEPOSIT_APPROVAL_THRESHOLD`, and the unlock of an account locked for an investigation code
 * (`CONFIRMED_FRAUD`, `SUSPICIOUS_ACTIVITY`, `COMPLIANCE_HOLD`), and a new risk configuration version
 * (`RISK_CONFIG`, filed by an admin, decided by another admin; `payload` is the validated configuration,
 * `risk_rule_version` the version it became). The maker files a request; another
 * operator approves (the action runs in the same transaction) or rejects it.
 *
 * The database itself refuses what the service must never do:
 * - `approval_requests_four_eyes`: the checker is never the maker;
 * - `approval_requests_decision_shape`: PENDING has no checker and no decision time; a decision has both;
 * - `approval_requests_one_pending_unlock`: at most one PENDING unlock per account, so two makers
 *   cannot queue the same unlock twice (several deposits to one account may wait at once);
 * - `approval_requests_amount_shape`: a deposit carries a positive amount, an unlock none.
 *
 * Only the decision columns may change, once (trigger `approval_requests_decide_once`): the row is the
 * evidence of who asked and who agreed. No DELETE privilege for anyone at run time. `reason` (required
 * for an unlock, absent for a deposit) is the maker's note as the operator typed it: it stays on the staff side (like `fraud_flags.review_note`),
 * never in audit metadata, events or customer answers.
 */
export class AddApprovalRequests1795000042000 implements MigrationInterface {
  name = 'AddApprovalRequests1795000042000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(`CREATE TABLE public.approval_requests (
      id uuid NOT NULL DEFAULT gen_random_uuid(),
      kind text NOT NULL,
      account_id uuid,
      amount bigint,
      payload jsonb,
      risk_rule_version integer,
      reason text,
      status text NOT NULL DEFAULT 'PENDING',
      maker_user_id uuid NOT NULL,
      checker_user_id uuid,
      decided_at timestamptz,
      transfer_id uuid,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      CONSTRAINT approval_requests_pkey PRIMARY KEY (id),
      CONSTRAINT approval_requests_account_id_fkey FOREIGN KEY (account_id)
        REFERENCES public.accounts (id) ON DELETE RESTRICT,
      CONSTRAINT approval_requests_maker_fkey FOREIGN KEY (maker_user_id)
        REFERENCES public.users (id) ON DELETE RESTRICT,
      CONSTRAINT approval_requests_checker_fkey FOREIGN KEY (checker_user_id)
        REFERENCES public.users (id) ON DELETE RESTRICT,
      CONSTRAINT approval_requests_transfer_fkey FOREIGN KEY (transfer_id)
        REFERENCES public.transfers (id) ON DELETE RESTRICT,
      CONSTRAINT approval_requests_kind_check CHECK (kind IN ('DEPOSIT', 'UNLOCK', 'RISK_CONFIG')),
      CONSTRAINT approval_requests_status_check CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
      CONSTRAINT approval_requests_reason_check CHECK (
        reason IS NULL
        OR (char_length(reason) BETWEEN 1 AND 200 AND reason = btrim(reason) AND reason !~ '[[:cntrl:]]')
      ),
      CONSTRAINT approval_requests_unlock_has_reason CHECK (kind <> 'UNLOCK' OR reason IS NOT NULL),
      CONSTRAINT approval_requests_amount_shape CHECK (
        (kind = 'DEPOSIT' AND amount > 0) OR (kind <> 'DEPOSIT' AND amount IS NULL)
      ),
      CONSTRAINT approval_requests_target_shape CHECK (
        (kind = 'RISK_CONFIG' AND account_id IS NULL AND payload IS NOT NULL AND reason IS NULL)
        OR (kind <> 'RISK_CONFIG' AND account_id IS NOT NULL AND payload IS NULL)
      ),
      CONSTRAINT approval_requests_version_shape CHECK (
        risk_rule_version IS NULL OR (kind = 'RISK_CONFIG' AND status = 'APPROVED')
      ),
      CONSTRAINT approval_requests_four_eyes CHECK (
        checker_user_id IS NULL OR checker_user_id <> maker_user_id
      ),
      CONSTRAINT approval_requests_decision_shape CHECK (
        (status = 'PENDING') = (checker_user_id IS NULL AND decided_at IS NULL)
      ),
      CONSTRAINT approval_requests_transfer_shape CHECK (
        transfer_id IS NULL OR (kind = 'DEPOSIT' AND status = 'APPROVED')
      )
    )`);
    await queryRunner.query(`CREATE UNIQUE INDEX approval_requests_one_pending_unlock
      ON public.approval_requests (account_id) WHERE status = 'PENDING' AND kind = 'UNLOCK'`);
    await queryRunner.query(`CREATE INDEX approval_requests_pending_idx
      ON public.approval_requests (created_at) WHERE status = 'PENDING'`);

    // A decision is written once; nothing else of the row ever changes.
    await queryRunner.query(`CREATE FUNCTION public.approval_requests_decide_once() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.status <> 'PENDING'
          OR NEW.id <> OLD.id OR NEW.kind <> OLD.kind OR NEW.account_id IS DISTINCT FROM OLD.account_id
          OR NEW.payload IS DISTINCT FROM OLD.payload
          OR NEW.amount IS DISTINCT FROM OLD.amount OR NEW.reason IS DISTINCT FROM OLD.reason
          OR NEW.maker_user_id <> OLD.maker_user_id OR NEW.created_at <> OLD.created_at THEN
          RAISE EXCEPTION 'approval request % is decided once', OLD.id USING ERRCODE = '42501';
        END IF;
        RETURN NEW;
      END;
      $$`);
    await queryRunner.query(`CREATE TRIGGER approval_requests_decide_once
      BEFORE UPDATE ON public.approval_requests
      FOR EACH ROW EXECUTE FUNCTION public.approval_requests_decide_once()`);
    await queryRunner.query(`CREATE TRIGGER approval_requests_no_delete
      BEFORE DELETE ON public.approval_requests
      FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation()`);
    await queryRunner.query(`CREATE TRIGGER approval_requests_no_truncate
      BEFORE TRUNCATE ON public.approval_requests
      FOR EACH STATEMENT EXECUTE FUNCTION public.forbid_mutation()`);

    await queryRunner.query(`DO $$
      BEGIN
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_api') THEN
          GRANT SELECT, INSERT ON public.approval_requests TO dbs_api;
          GRANT UPDATE (status, checker_user_id, decided_at, transfer_id, risk_rule_version)
            ON public.approval_requests TO dbs_api;
        END IF;
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_readonly') THEN
          GRANT SELECT (id, kind, account_id, amount, status, maker_user_id, checker_user_id,
                        decided_at, transfer_id, risk_rule_version, created_at)
            ON public.approval_requests TO dbs_readonly;
        END IF;
      END $$`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    const [{ n }] = (await queryRunner.query(
      'SELECT count(*)::int AS n FROM public.approval_requests',
    )) as { n: number }[];
    if (n > 0) {
      throw refuse(`Refusing to drop approval_requests: ${n} requests are evidence of four-eyes`);
    }
    await queryRunner.query('DROP TABLE public.approval_requests');
    await queryRunner.query('DROP FUNCTION public.approval_requests_decide_once()');
  }
}
