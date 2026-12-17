/** What the incremental reconciliation carries from run to run, in the memory of one worker. */
export interface Checkpoint {
  /** The last ledger line folded in. */
  readonly mark: string;
  /** When the whole ledger was last read. */
  readonly fullAtMs: number;
  readonly accounts: ReadonlyMap<string, AccountSums>;
}

export interface AccountSums {
  readonly debit: bigint;
  readonly credit: bigint;
  /** The latest day (Vietnam) with a DEBIT line, `YYYY-MM-DD`, and the sum of that day. */
  readonly day: string | null;
  readonly dayTotal: bigint;
}

/** One row of `RECONCILIATION_FOLD_SQL`. */
export interface FoldRow {
  accountId: string;
  debit: string;
  credit: string;
  day: string | null;
  dayTotal: string | null;
}

export function foldRows(
  accounts: ReadonlyMap<string, AccountSums>,
  rows: readonly FoldRow[],
): Map<string, AccountSums> {
  const next = new Map(accounts);
  for (const row of rows) {
    const old = next.get(row.accountId) ?? { debit: 0n, credit: 0n, day: null, dayTotal: 0n };
    let { day, dayTotal } = old;
    if (row.day !== null && (day === null || row.day > day)) {
      day = row.day;
      dayTotal = BigInt(row.dayTotal ?? '0');
    } else if (row.day !== null && row.day === day) {
      dayTotal += BigInt(row.dayTotal ?? '0');
    }
    next.set(row.accountId, {
      debit: old.debit + BigInt(row.debit),
      credit: old.credit + BigInt(row.credit),
      day,
      dayTotal,
    });
  }
  return next;
}

/** Parameters $1..$6 of `RECONCILIATION_INCREMENTAL_SQL`. */
export function incrementalParams(checkpoint: Checkpoint): unknown[] {
  const rows = [...checkpoint.accounts];
  return [
    checkpoint.mark,
    rows.map(([id]) => id),
    rows.map(([, s]) => String(s.debit)),
    rows.map(([, s]) => String(s.credit)),
    rows.map(([, s]) => s.day),
    rows.map(([, s]) => String(s.dayTotal)),
  ];
}
