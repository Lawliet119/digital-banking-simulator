/**
 * SQL condition: the transfer takes money from, or brings money to, the account. Both arguments are
 * SQL expressions (a column or a `$n` placeholder), never values. `ledger` owns the `transfers` table,
 * so another module that filters by account puts this condition in its own query.
 */
export function transferInvolvesAccountSql(transferId: string, accountId: string): string {
  return `EXISTS (SELECT 1 FROM transfers t WHERE t.id = ${transferId}::uuid AND ${accountId}::uuid IN (t.from_account_id, t.to_account_id))`;
}
