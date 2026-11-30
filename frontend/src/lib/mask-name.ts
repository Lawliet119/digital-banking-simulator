/**
 * The name a donation shows on the fund page (ADR-17), the same rule as the server's `maskName`:
 * the first and the last word, the rest hidden ("Nguyễn ••• Anh").
 */
export function maskName(fullName: string | null | undefined): string {
  const words = (fullName ?? '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return 'Người ủng hộ';
  if (words.length === 1) return `${words[0]} •••`;
  return `${words[0]} ••• ${words[words.length - 1]}`;
}

/** Shown instead when the donor unticks "Hiện tên tôi" (`showName: false`). */
export const ANONYMOUS_DONOR = 'Người ủng hộ ẩn danh';

/** The server's limit: 1..140 characters, counted like the database (code points). */
export const DONATION_MESSAGE_MAX = 140;
