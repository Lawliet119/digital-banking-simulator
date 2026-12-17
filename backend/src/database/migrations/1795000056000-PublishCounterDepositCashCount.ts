import type { MigrationInterface, QueryRunner } from 'typeorm';
import { publishSeedVersion, unpublishSeedVersion } from '../seeds/workflow-seed-versions';
import { COUNTER_DEPOSIT_CASH_GRAPH } from '../seeds/workflow-seed.graphs';

/**
 * A new published `counter-deposit` (ADR-25) that asks for the notes counted at the counter. Runs
 * already waiting for a checker stay on the version they started with.
 */
export class PublishCounterDepositCashCount1795000056000 implements MigrationInterface {
  name = 'PublishCounterDepositCashCount1795000056000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await publishSeedVersion(queryRunner, 'counter-deposit', COUNTER_DEPOSIT_CASH_GRAPH);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await unpublishSeedVersion(queryRunner, 'counter-deposit', COUNTER_DEPOSIT_CASH_GRAPH);
  }
}
