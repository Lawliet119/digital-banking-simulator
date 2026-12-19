import type { Schemas } from '../api/client';

type Field = Schemas['StartFieldDto'];

/** What a staff screen already knows about the lock it offers. */
export interface LockSeed {
  accountNumber: string;
  reason?: 'aml' | 'fraud_flag';
  graphAlert?: string;
  fraudFlag?: string;
}

/**
 * The values the start form of `fraud-review` opens with. The fields come from the published version, so they
 * are found by type, and a reason it does not offer is left out together with the flag or alert that hangs on it.
 */
export function lockPrefill(fields: Field[], seed: LockSeed): Record<string, string> {
  const values: Record<string, string> = {};
  const account = fields.find(field => field.type === 'account_number');
  if (account) values[account.key] = seed.accountNumber;
  const reason = fields.find(
    field => field.type === 'select' && field.options?.includes(seed.reason ?? ''),
  );
  if (!reason || !seed.reason) return values;
  values[reason.key] = seed.reason;
  for (const field of fields) {
    if (field.type === 'graph_alert' && seed.graphAlert) values[field.key] = seed.graphAlert;
    if (field.type === 'fraud_flag' && seed.fraudFlag) values[field.key] = seed.fraudFlag;
  }
  return values;
}
