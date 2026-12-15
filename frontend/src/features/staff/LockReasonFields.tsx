import { LOCK_REASONS, LOCK_REASON_LABEL, isLockReason, type LockReason } from './lock-reason';

/** The reason list and the optional note of a lock form (BL-472). */
export function LockReasonFields({
  id,
  reason,
  note,
  onReason,
  onNote,
}: {
  id: string;
  reason: LockReason | '';
  note: string;
  onReason: (reason: LockReason | '') => void;
  onNote: (note: string) => void;
}) {
  return (
    <>
      <div className="field">
        <label htmlFor={`${id}-reason`}>Lý do</label>
        <select
          id={`${id}-reason`}
          value={reason}
          onChange={event => onReason(isLockReason(event.target.value) ? event.target.value : '')}
        >
          <option value="">–</option>
          {LOCK_REASONS.map(code => (
            <option key={code} value={code}>
              {LOCK_REASON_LABEL[code]}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor={`${id}-note`}>Ghi chú</label>
        <textarea
          id={`${id}-note`}
          rows={2}
          maxLength={200}
          value={note}
          onChange={event => onNote(event.target.value)}
        />
      </div>
    </>
  );
}
