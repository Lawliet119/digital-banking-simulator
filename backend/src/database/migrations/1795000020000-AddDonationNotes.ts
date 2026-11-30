import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ADR-17: what a donor chose to show on the fund's page under "Quỹ": a short message, and whether
 * the masked name ("Họ ••• Tên") appears or "Người ủng hộ ẩn danh" does. One row per donation, and
 * only when the donor chose something other than the default (no message, name shown), so most
 * donations write nothing here.
 *
 * A table of its own, not columns of `transfers` (append-only, under the composite ledger FKs) nor
 * of `pending_credits` (its settled rows are to be cleaned up, BL-450, and the message must stay).
 * The api inserts it in the transfer's transaction and reads it for the fund page; nothing updates
 * or deletes it (no such privilege). The message is never copied into events, notifications,
 * audit or logs.
 */
export class AddDonationNotes1795000020000 implements MigrationInterface {
  name = 'AddDonationNotes1795000020000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(`CREATE TABLE public.donation_notes (
      transfer_id uuid NOT NULL,
      message text NULL,
      show_name boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT donation_notes_pkey PRIMARY KEY (transfer_id),
      CONSTRAINT donation_notes_transfer_id_fkey FOREIGN KEY (transfer_id)
        REFERENCES public.transfers (id) ON DELETE RESTRICT,
      CONSTRAINT donation_notes_message_check CHECK (
        message IS NULL OR (
          char_length(message) BETWEEN 1 AND 140
          AND message = btrim(message)
          AND message !~ '[[:cntrl:]]'
        )
      ),
      CONSTRAINT donation_notes_not_default CHECK (message IS NOT NULL OR NOT show_name)
    )`);
    await queryRunner.query(`COMMENT ON TABLE public.donation_notes IS
      'ADR-17: message and name choice of a donation, shown on the fund page. Insert only.'`);

    await queryRunner.query(`DO $$
      BEGIN
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_api') THEN
          GRANT SELECT, INSERT ON public.donation_notes TO dbs_api;
        END IF;
      END $$`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    // Dropping the table would lose what donors wrote.
    const [{ notes }] = (await queryRunner.query(
      'SELECT count(*)::int AS notes FROM public.donation_notes',
    )) as { notes: number }[];
    if (notes > 0) {
      throw new Error(`Refusing to revert AddDonationNotes: ${notes} donation notes exist`);
    }
    await queryRunner.query('DROP TABLE public.donation_notes');
  }
}
