/**
 * BL-472: the five lock reason codes the staff pick from. The first three are investigation codes: the
 * server suspends the customer's whole app for them; the other two freeze the account only. The customer
 * never sees which (BR-13).
 */
export const LOCK_REASONS = [
  'CONFIRMED_FRAUD',
  'SUSPICIOUS_ACTIVITY',
  'COMPLIANCE_HOLD',
  'CUSTOMER_REQUEST',
  'OPERATOR_LOCK',
] as const;

export type LockReason = (typeof LOCK_REASONS)[number];

export const LOCK_REASON_LABEL: Record<LockReason, string> = {
  CONFIRMED_FRAUD: 'Gian lận đã xác nhận',
  SUSPICIOUS_ACTIVITY: 'Nghi ngờ gian lận',
  COMPLIANCE_HOLD: 'Giữ theo tuân thủ',
  CUSTOMER_REQUEST: 'Khách yêu cầu',
  OPERATOR_LOCK: 'Lý do khác',
};

export function isLockReason(value: string): value is LockReason {
  return (LOCK_REASONS as readonly string[]).includes(value);
}

/** The lock body: the code, and the note only when the staff wrote one. */
export function lockBody(reason: LockReason, note: string): { reason: LockReason; note?: string } {
  const trimmed = note.trim();
  return trimmed ? { reason, note: trimmed } : { reason };
}
