import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The daily debit trigger (BL-418) locked the paying account with `FOR UPDATE`, which waits for the
 * `FOR KEY SHARE` every donation in flight holds on a fund (the foreign key of its INSERT INTO
 * transfers). Under a steady stream of donations a payout of that fund never got the lock (ADR-17).
 * `FOR NO KEY UPDATE` still excludes every other writer of the row, so the counter stays exact.
 *
 * `CREATE OR REPLACE` keeps the owner, the revoked grants and the trigger; it takes no table lock.
 * Only the lock clause differs from AddDailyDebitCounter1795000012000.
 */
const functionSql = (lock: 'UPDATE' | 'NO KEY UPDATE') => `
CREATE OR REPLACE FUNCTION public.add_daily_debit() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
      BEGIN
        -- Lock the accounts in id order, as lockForUpdate does: two bulk inserts that touch the
        -- same accounts must not deadlock on the order the planner happens to pick.
        PERFORM 1 FROM public.accounts a
          WHERE a.type <> 'SYSTEM'
            AND a.id IN (SELECT n.account_id FROM new_rows n WHERE n.direction = 'DEBIT')
          ORDER BY a.id FOR ${lock};
        WITH per_day AS (
          SELECT n.account_id, (n.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS d,
                 sum(n.amount) AS total
          FROM new_rows n WHERE n.direction = 'DEBIT' GROUP BY 1, 2),
        latest AS (
          SELECT DISTINCT ON (account_id) account_id, d, total FROM per_day
          ORDER BY account_id, d DESC)
        UPDATE public.accounts a
           SET sent_today = CASE WHEN a.sent_day = l.d THEN a.sent_today + l.total ELSE l.total END,
               sent_day = l.d
          FROM latest l
         WHERE a.id = l.account_id AND a.type <> 'SYSTEM'
           AND (a.sent_day IS NULL OR a.sent_day <= l.d);
        RETURN NULL;
      END;
      $$`;

export class DailyDebitNoKeyLock1795000034000 implements MigrationInterface {
  name = 'DailyDebitNoKeyLock1795000034000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(functionSql('NO KEY UPDATE'));
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(functionSql('UPDATE'));
  }
}
