import type { EntityManager } from 'typeorm';

/**
 * The id of an account number, on the caller's transaction; `undefined` when there is none. Other
 * modules ask here instead of reading `accounts`. The caller decides whether the reader may know.
 */
export async function accountIdByNumber(
  manager: EntityManager,
  accountNumber: string,
): Promise<string | undefined> {
  const rows = await manager.query<{ id: string }[]>(
    'SELECT id FROM accounts WHERE account_number = $1',
    [accountNumber],
  );
  return rows[0]?.id;
}
