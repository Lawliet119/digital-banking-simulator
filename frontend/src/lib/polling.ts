/** Lists that change without the user acting (notifications, fraud flags) refresh this often. */
export const POLL_INTERVAL_MS = 10_000;

/** The "Quỹ" pages (ADR-17): the server caches 5 s, so asking more often gains nothing. */
export const FUNDS_POLL_MS = 5_000;
