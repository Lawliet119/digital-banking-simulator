/**
 * A Vietnamese mobile number as typed (`0912 345 678`, `+84912345678`, `84912345678`) → E.164
 * (`+84912345678`), or null. Mobile prefixes after the 2018 renumbering: 03, 05, 07, 08, 09.
 * The number is stored as the customer gave it at sign-up; it is not verified (no SMS is sent).
 */
export function normalizePhoneNumber(text: string): string | null {
  const digits = text.replace(/[\s.()-]/g, '');
  const match = /^(?:\+84|84|0)([35789]\d{8})$/.exec(digits);
  return match ? `+84${match[1]}` : null;
}
