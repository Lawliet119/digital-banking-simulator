/**
 * A customer's name as another customer may see it: the first and the last word, the rest hidden
 * ("Nguyễn ••• Anh"). Used wherever a customer sees someone else's name (recipient lookup, recent
 * recipients, notifications, fund pages), so a walk through account numbers never yields full names.
 * Staff screens keep the full name: they verify the person at the counter.
 */
/** Staff screens: a missing owner (the SYSTEM account) stays `null`, a name is masked. */
export function maskedOwner(fullName: string | null | undefined): string | null {
  return fullName ? maskName(fullName) : null;
}

export function maskName(fullName: string | null | undefined, empty = 'Người ủng hộ'): string {
  const words = (fullName ?? '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return empty;
  if (words.length === 1) return `${words[0]} •••`;
  return `${words[0]} ••• ${words[words.length - 1]}`;
}
