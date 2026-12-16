import type { MigrationInterface, QueryRunner } from 'typeorm';
import { publishSeedVersion, unpublishSeedVersion } from '../seeds/workflow-seed-versions';
import { COUNTER_DEPOSIT_DAILY_GRAPH } from '../seeds/workflow-seed.graphs';

/**
 * `counter-deposit` asks for a checker by what the account was credited today, not by the size of one
 * request (ADR-25). A new published version: runs already waiting stay on the version they started with.
 */
export class PublishCounterDepositDailyLimit1795000052000 implements MigrationInterface {
  name = 'PublishCounterDepositDailyLimit1795000052000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await publishSeedVersion(queryRunner, 'counter-deposit', COUNTER_DEPOSIT_DAILY_GRAPH);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await unpublishSeedVersion(queryRunner, 'counter-deposit', COUNTER_DEPOSIT_DAILY_GRAPH);
  }
}
