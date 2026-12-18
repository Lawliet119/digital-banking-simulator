/** Why a customer disputes a transfer (ADR-28): the choices the customer app sends. */
export const DISPUTE_REASONS = [
  'WRONG_RECIPIENT',
  'NOT_RECEIVED',
  'WRONG_AMOUNT',
  'SCAM_SUSPECTED',
  'OTHER',
] as const;
