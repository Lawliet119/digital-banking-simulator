/** The notes a counter counts, largest first; the same list the server accepts. */
export const NOTES = [
  '500000',
  '200000',
  '100000',
  '50000',
  '20000',
  '10000',
  '5000',
  '2000',
  '1000',
] as const;

export interface CashLine {
  note: string;
  /** How many notes, as typed; empty when there are none. */
  count: string;
  subtotal: bigint;
}

/** One line per note from a count written `500000:10,100000:2`. */
export function cashLines(value: string): CashLine[] {
  const counts = new Map(value.split(',').map(part => part.split(':') as [string, string]));
  return NOTES.map(note => {
    const count = counts.get(note) ?? '';
    return { note, count, subtotal: BigInt(note) * BigInt(count || '0') };
  });
}

export function cashTotal(value: string): bigint {
  return cashLines(value).reduce((sum, line) => sum + line.subtotal, 0n);
}

/** The count with one row changed. What is not a digit is dropped; no notes leaves the row out. */
export function setNotes(value: string, note: string, typed: string): string {
  const next = typed.replace(/\D/g, '').replace(/^0+/, '').slice(0, 12);
  return cashLines(value)
    .map(line => (line.note === note ? { ...line, count: next } : line))
    .filter(line => line.count !== '')
    .map(line => `${line.note}:${line.count}`)
    .join(',');
}
