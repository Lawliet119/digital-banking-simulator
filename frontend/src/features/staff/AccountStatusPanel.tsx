import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { call } from '../../api/client';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { Icon } from '../../components/Icon';

export interface StatusPanelAccount {
  id: string;
  status: 'ACTIVE' | 'LOCKED';
  ownerName: string | null;
  accountNumber: string | null;
}

/**
 * The box that locks or unlocks one account with a mandatory reason (UC-11). Shared by
 * `/operator/accounts` and the fraud flag detail, which opens it with `initialReason` set to the
 * code `CONFIRMED_FRAUD` (the staff still decide: nothing is sent before "Xác nhận khóa").
 * The reason goes to the audit log only; the customer is never told it (BR-13).
 */
export function AccountStatusPanel({
  account,
  initialReason = '',
  onChanged,
  onClose,
}: {
  account: StatusPanelAccount;
  initialReason?: string;
  /** Called after the server accepted the change, before the box closes: refresh what shows it. */
  onChanged: () => unknown;
  onClose: () => void;
}) {
  const api = useApi();
  const [reason, setReason] = useState(initialReason);
  const locking = account.status === 'ACTIVE';
  const change = useMutation({
    mutationFn: () =>
      call(
        locking
          ? api.POST('/v1/operator/accounts/{id}/lock', {
              params: { path: { id: account.id } },
              body: { reason: reason.trim() },
            })
          : api.POST('/v1/operator/accounts/{id}/unlock', {
              params: { path: { id: account.id } },
              body: { reason: reason.trim() },
            }),
      ),
    onSuccess: async () => {
      await onChanged();
      onClose();
    },
  });
  const title = locking ? 'Khóa tài khoản' : 'Mở khóa tài khoản';

  return (
    <form
      className="panel"
      data-testid="lock-panel"
      aria-label={title}
      onSubmit={event => {
        event.preventDefault();
        if (reason.trim()) change.mutate();
      }}
    >
      <div className="row nowrap">
        <span className={`tile ${locking ? 'out' : 'in'}`}>
          <Icon name="lock" />
        </span>
        <div>
          <h2>{title}</h2>
          <div className="muted">
            {account.ownerName} · <span className="mono">{account.accountNumber}</span>
          </div>
        </div>
      </div>
      <div className="field">
        <label htmlFor="reason">Lý do (bắt buộc)</label>
        <textarea
          id="reason"
          rows={3}
          maxLength={200}
          value={reason}
          onChange={event => setReason(event.target.value)}
        />
      </div>
      {locking && <p className="warning">Khách sẽ bị đăng xuất ngay.</p>}
      <ErrorBanner error={change.error} />
      <div className="row">
        <button
          type="submit"
          className={locking ? 'danger grow' : 'grow'}
          disabled={!reason.trim() || change.isPending}
        >
          {locking ? 'Xác nhận khóa' : 'Xác nhận mở khóa'}
        </button>
        <button type="button" className="secondary" onClick={onClose}>
          Hủy
        </button>
      </div>
    </form>
  );
}
