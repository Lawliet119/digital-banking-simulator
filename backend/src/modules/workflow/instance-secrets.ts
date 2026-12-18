import { Inject, Injectable, Optional } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { EntityManager } from 'typeorm';
import { piiConfig } from '@config/pii.config';
import { DEVELOPMENT_PII_ENCRYPTION_KEY } from '@config/validation.schema';
import { createPiiCipher, type PiiCipher } from '@common/pii';
import type { StartField } from './graph/graph.types';

type Values = Record<string, string>;

const VISIBLE_DIGITS = 4;

/** A citizen id as everyone but its checker sees it, and as it is stored on the instance. */
function mask(value: string): string {
  return '•'.repeat(Math.max(0, value.length - VISIBLE_DIGITS)) + value.slice(-VISIBLE_DIGITS);
}

/** Splits validated input into what the instance row may hold and what must be sealed. */
export function splitSecrets(
  fields: StartField[],
  input: Values,
): { stored: Values; secrets: Values } {
  const stored: Values = { ...input };
  const secrets: Values = {};
  for (const field of fields) {
    if (field.type !== 'id_number') continue;
    if (!Object.prototype.hasOwnProperty.call(input, field.key)) continue;
    secrets[field.key] = input[field.key];
    stored[field.key] = mask(input[field.key]);
  }
  return { stored, secrets };
}

/**
 * The values of a run that are kept out of `workflow_instances.input` (ADR-25): citizen ids, sealed like the
 * PII of a customer (ADR-23) and bound to their instance. The engine, the audit and the events only ever
 * see the masked value on the instance.
 */
@Injectable()
export class InstanceSecrets {
  private readonly cipher: PiiCipher;

  constructor(
    // Optional for the same reason as in CustomerProfileService: a harness without the config group
    // gets the public development key, a deployed environment never does.
    @Optional()
    @Inject(piiConfig.KEY)
    pii?: ConfigType<typeof piiConfig>,
  ) {
    const deployed = ['staging', 'production'].includes(process.env.NODE_ENV ?? '');
    this.cipher = createPiiCipher(
      pii ?? { encryptionKey: deployed ? undefined : DEVELOPMENT_PII_ENCRYPTION_KEY },
    );
  }

  /** Seals values bound to `owner` (an instance, or a task for what a step filled). */
  seal(owner: string, values: Values): Promise<{ dek: Buffer; data: Buffer }> {
    return this.cipher.seal(owner, values);
  }

  unseal(owner: string, sealed: { dek: Buffer; data: Buffer }): Promise<Values> {
    return this.cipher.open<Values>(owner, sealed);
  }

  async save(manager: EntityManager, instanceId: string, secrets: Values): Promise<void> {
    if (Object.keys(secrets).length === 0) return;
    const sealed = await this.seal(instanceId, secrets);
    await manager.query(
      `INSERT INTO workflow_instance_secrets (instance_id, dek, data) VALUES ($1, $2, $3)`,
      [instanceId, sealed.dek, sealed.data],
    );
  }

  async open(manager: EntityManager, instanceId: string): Promise<Values> {
    const rows = await manager.query<{ dek: Buffer; data: Buffer }[]>(
      `SELECT dek, data FROM workflow_instance_secrets WHERE instance_id = $1`,
      [instanceId],
    );
    if (!rows[0]) return {};
    return this.unseal(instanceId, rows[0]);
  }
}
