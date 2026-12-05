import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `graph_alerts` without the global lock (load test of 2026-12-04, report 10 §4.2, BL-457).
 *
 * Before: graph-sync took `pg_advisory_xact_lock('graph_alerts')` and inserted only
 * `WHERE NOT EXISTS (pattern, transfer_ids)`, which had no index. Every insert scanned the whole table
 * (185,389 rows at the end of the test) while holding the one lock every other alert waited for, so
 * the consumers timed out on the lock (`55P03`) and the `graph-events` queue grew past 100,000.
 *
 * After: two unique keys, filled by a BEFORE INSERT trigger so that every writer gets them, and the
 * consumer inserts with `ON CONFLICT DO NOTHING`. A conflicting insert waits only for the one
 * transaction that wrote the same key, never for the table.
 * - `transfer_ids_key`: SHA-256 of the sorted distinct transfer ids. The same alert found twice
 *   (redelivered event, two transfers of one pattern) is one row, as `consolidateGraphAlerts` already
 *   decides inside one event. A hash, not the array itself: a long SMURF_GATHER list would exceed the
 *   size of a btree entry.
 * - `accounts_key` + `window_day`: SHA-256 of the sorted distinct accounts and the UTC day of
 *   detection. Accounts that keep moving money in the same pattern raise one alert per day, not one
 *   per transfer. Operators still find the alert from a flag: the flag detail matches alerts by account
 *   as well as by transfer.
 *
 * Rows written before this migration keep NULL keys (the table is append-only, so no backfill) and
 * never conflict: deduplication starts with the first new alert.
 */
export class GraphAlertKeys1795000036000 implements MigrationInterface {
  name = 'GraphAlertKeys1795000036000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");

    await queryRunner.query(`ALTER TABLE public.graph_alerts
      ADD COLUMN transfer_ids_key bytea,
      ADD COLUMN accounts_key bytea,
      ADD COLUMN window_day date`);

    await queryRunner.query(`CREATE FUNCTION public.graph_alert_keys() RETURNS trigger
      LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
      BEGIN
        NEW.transfer_ids_key := sha256(convert_to(array_to_string(
          ARRAY(SELECT DISTINCT t::text FROM unnest(NEW.transfer_ids) t ORDER BY 1), ','), 'UTF8'));
        NEW.accounts_key := sha256(convert_to(array_to_string(
          ARRAY(SELECT DISTINCT a::text FROM unnest(NEW.accounts) a ORDER BY 1), ','), 'UTF8'));
        NEW.window_day := (NEW.detected_at AT TIME ZONE 'UTC')::date;
        RETURN NEW;
      END;
      $$`);
    await queryRunner.query(`CREATE TRIGGER graph_alerts_keys
      BEFORE INSERT ON public.graph_alerts
      FOR EACH ROW EXECUTE FUNCTION public.graph_alert_keys()`);

    await queryRunner.query(
      'CREATE UNIQUE INDEX graph_alerts_transfer_ids_key ON public.graph_alerts (pattern, transfer_ids_key)',
    );
    await queryRunner.query(
      'CREATE UNIQUE INDEX graph_alerts_accounts_day_key ON public.graph_alerts (pattern, accounts_key, window_day)',
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query('DROP INDEX public.graph_alerts_accounts_day_key');
    await queryRunner.query('DROP INDEX public.graph_alerts_transfer_ids_key');
    await queryRunner.query('DROP TRIGGER graph_alerts_keys ON public.graph_alerts');
    await queryRunner.query('DROP FUNCTION public.graph_alert_keys()');
    await queryRunner.query(`ALTER TABLE public.graph_alerts
      DROP COLUMN window_day,
      DROP COLUMN accounts_key,
      DROP COLUMN transfer_ids_key`);
  }
}
