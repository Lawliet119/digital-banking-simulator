import { createHmac, timingSafeEqual } from 'node:crypto';

/** Exactly six digits. */
export const PIN_PATTERN = /^\d{6}$/;

export const PIN_MAX_FAILED_ATTEMPTS = 5;
export const PIN_LOCK_MINUTES = 15;

/** Why a PIN may not be chosen; `undefined` when it is acceptable. */
export type WeakPinReason = 'FORMAT' | 'REPEATED' | 'SEQUENTIAL' | 'BIRTH_DATE';

/**
 * A PIN a person picks must not be the first thing a thief tries: all digits equal (`111111`), a run
 * going up or down by one (`123456`, `654321`), or the card holder's birth date as ddmmyy or yymmdd.
 * `dateOfBirth` is the `YYYY-MM-DD` read from the ID card in the same sign-up request.
 */
export function weakPinReason(pin: string, dateOfBirth?: string | null): WeakPinReason | undefined {
  if (!PIN_PATTERN.test(pin)) return 'FORMAT';
  const digits = [...pin].map(Number);
  if (digits.every(d => d === digits[0])) return 'REPEATED';
  const steps = digits.slice(1).map((d, i) => d - digits[i]);
  if (steps.every(s => s === 1) || steps.every(s => s === -1)) return 'SEQUENTIAL';
  if (dateOfBirth && /^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth)) {
    const [year, month, day] = dateOfBirth.split('-') as [string, string, string];
    const yy = year.slice(2);
    if (pin === `${day}${month}${yy}` || pin === `${yy}${month}${day}`) return 'BIRTH_DATE';
  }
  return undefined;
}

/**
 * Keyed hash of a PIN, stored in `customers.pin_hash`. A keyed HMAC, not a slow password hash: it
 * runs on every transfer and the api tasks are small (load tests, ADR-18). The key never sits in
 * the database, so a leaked table alone does not let anyone try all million PINs offline; with
 * the key leaked as well they can, and ADR-18 says so. The user id is part of the input so two
 * customers with the same PIN have different hashes.
 */
export function hashPin(pin: string, userId: string, key: string): Buffer {
  return createHmac('sha256', key).update(`transaction-pin:v1:${userId}:${pin}`).digest();
}

/** Constant-time comparison; false when the customer has no PIN. */
export function pinMatches(
  stored: Buffer | null,
  pin: string,
  userId: string,
  key: string,
): boolean {
  if (!stored) return false;
  const candidate = hashPin(pin, userId, key);
  return stored.length === candidate.length && timingSafeEqual(stored, candidate);
}
