/** A customer account number: exactly 12 digits (BR-03). */
const ACCOUNT_NUMBER = /^\d{12}$/;

/** What a person typed or pasted → digits only: "1000 0000 0044" and "1000.0000.0044" both work. */
export function cleanAccountNumber(text: string): string {
  return text.replace(/\D/g, '');
}

export function isAccountNumber(value: string): boolean {
  return ACCOUNT_NUMBER.test(value);
}

/** The warning under the field while the number is not yet 12 digits; nothing while it is empty. */
export function accountNumberError(value: string): string | undefined {
  if (!value || isAccountNumber(value)) return undefined;
  return `Số tài khoản gồm 12 chữ số (đang có ${value.length}).`;
}

/** "100000000044" → "1000 0000 0044", easier to read aloud and compare; anything else as is. */
export function groupAccountNumber(value: string | null | undefined): string {
  if (!value) return '';
  return isAccountNumber(value) ? value.replace(/(\d{4})(?=\d)/g, '$1 ') : value;
}
