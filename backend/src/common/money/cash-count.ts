/** The notes a counter counts, largest first. */
const NOTES = [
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

const PART = /^([1-9][0-9]{0,6}):([1-9][0-9]{0,17})$/;
/** Nine notes, each with a count as long as money may be, fit inside this. */
const MAX_LENGTH = 250;

/**
 * The fewest notes that add up to an amount, for callers that have no hands to count with (seed, tests).
 * An amount that is not a multiple of 1.000 cannot be counted: the result falls short of it.
 */
export function cashCountOf(amount: bigint): string {
  let left = amount;
  const parts: string[] = [];
  for (const note of NOTES) {
    const count = left / BigInt(note);
    if (count > 0n) parts.push(`${note}:${count}`);
    left %= BigInt(note);
  }
  return parts.join(',');
}

/**
 * A cash count as the form sends it, `500000:10,100000:2`: how many notes of each value. Returns the one
 * canonical spelling (largest note first), so a retry of the same count is the same request, and its total.
 * `null` for anything else: an unknown or repeated note, or a number of notes that is not 1 or more.
 */
export function parseCashCount(raw: string): { value: string; total: bigint } | null {
  if (raw.length > MAX_LENGTH) return null;
  const counts = new Map<string, bigint>();
  for (const part of raw.split(',')) {
    const [, note, count] = PART.exec(part) ?? [];
    if (!note || !(NOTES as readonly string[]).includes(note) || counts.has(note)) return null;
    counts.set(note, BigInt(count));
  }
  const present = NOTES.filter(note => counts.has(note));
  return {
    value: present.map(note => `${note}:${counts.get(note)}`).join(','),
    total: present.reduce((sum, note) => sum + BigInt(note) * (counts.get(note) as bigint), 0n),
  };
}
