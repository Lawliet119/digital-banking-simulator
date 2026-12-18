import type { MigrationInterface, QueryRunner } from 'typeorm';
import { publishSeedVersion, unpublishSeedVersion } from '../seeds/workflow-seed-versions';
import { DISPUTE_ONE_STEP_GRAPH } from '../seeds/workflow-seed.graphs';

/**
 * A new published `dispute` (ADR-28): the maker investigates and records the recipient's answer in one
 * step. Requests already waiting stay on the version they started with.
 */
export class PublishDisputeOneStep1795000060000 implements MigrationInterface {
  name = 'PublishDisputeOneStep1795000060000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await publishSeedVersion(queryRunner, 'dispute', DISPUTE_ONE_STEP_GRAPH);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await unpublishSeedVersion(queryRunner, 'dispute', DISPUTE_ONE_STEP_GRAPH);
  }
}
