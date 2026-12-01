/**
 * The transaction PIN (ADR-18): six digits the customer picks at sign-up and types again to confirm
 * every transfer. The rules below only give a quick message; the api applies the same ones again
 * (backend `modules/accounts/transaction-pin.ts`) and decides.
 */
export const PIN_LENGTH = 6;

/** Keeps digits only and at most six, for an input that must never hold anything else. */
export function cleanPin(text: string): string {
  return text.replace(/\D+/g, '').slice(0, PIN_LENGTH);
}

export function isPin(text: string): boolean {
  return /^\d{6}$/.test(text);
}

/** `ddmmyy` and `yymmdd` of a `YYYY-MM-DD` birth date. */
function birthForms(dateOfBirth: string | undefined): string[] {
  const match = dateOfBirth ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateOfBirth) : null;
  if (!match) return [];
  const [, year = '', month = '', day = ''] = match;
  const yy = year.slice(2);
  return [`${day}${month}${yy}`, `${yy}${month}${day}`];
}

/** A sentence saying why a PIN may not be chosen, or `undefined` when it is acceptable (or not typed yet). */
export function weakPinMessage(pin: string, dateOfBirth?: string): string | undefined {
  if (pin.length === 0) return undefined;
  if (!isPin(pin)) return `Mã PIN gồm đúng ${PIN_LENGTH} chữ số.`;
  const digits = [...pin].map(Number);
  if (digits.every(d => d === digits[0])) return 'Mã PIN không được gồm các số giống nhau.';
  const steps = digits.slice(1).map((d, i) => d - (digits[i] ?? 0));
  if (steps.every(s => s === 1) || steps.every(s => s === -1)) {
    return 'Mã PIN không được là dãy số liên tiếp.';
  }
  if (birthForms(dateOfBirth).includes(pin)) return 'Mã PIN không được là ngày sinh của bạn.';
  return undefined;
}
