import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { call, type Schemas } from '../../api/client';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { Icon } from '../../components/Icon';
import { FLAG_LOCK_REASON } from './flag-lock';
import { lockRing, ringLockTargets, type RingLockResult } from './ring-lock';

/**
 * Locks every ACTIVE account of one graph alert (the ring) with one reason, one account after the
 * other through `POST /v1/operator/accounts/{id}/lock`: each lock is its own audit line, as from the
 * accounts screen. Opens with the code `CONFIRMED_FRAUD`; nothing is sent before "Xác nhận khóa".
 * Also links to the flag queue filtered on this alert.
 */
export function RingLockPanel({
  alertId,
  nodes,
  onChanged,
}: {
  alertId: string;
  nodes: readonly Schemas['GraphNodeDto'][];
  /** Called once the locks ran (some may have failed): refresh the graph so the statuses show. */
  onChanged: () => unknown;
}) {
  const api = useApi();
  const targets = ringLockTargets(nodes);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState(FLAG_LOCK_REASON);
  const [result, setResult] = useState<RingLockResult | null>(null);
  const run = useMutation({
    mutationFn: () =>
      lockRing(targets, accountId =>
        call(
          api.POST('/v1/operator/accounts/{id}/lock', {
            params: { path: { id: accountId } },
            body: { reason: reason.trim() },
          }),
        ),
      ),
    onSuccess: async outcome => {
      setResult(outcome);
      await onChanged();
      if (outcome.failed.length === 0) setOpen(false);
    },
  });

  return (
    <div className="col" data-testid="ring-lock">
      <div className="row">
        <Link
          to={`/operator/fraud-flags?graph_alert=${encodeURIComponent(alertId)}`}
          className="chip"
        >
          Cờ của đường dây →
        </Link>
        {targets.length > 0 && !open && (
          <button
            type="button"
            className="danger"
            onClick={() => {
              setResult(null);
              setOpen(true);
            }}
          >
            <Icon name="lock" /> Khóa đường dây ({targets.length})
          </button>
        )}
      </div>

      {result && !open && result.failed.length === 0 && (
        <p role="status" className="notice">
          Đã khóa {result.locked.length} tài khoản.
        </p>
      )}

      {open && (
        <form
          className="panel"
          aria-label="Khóa đường dây"
          onSubmit={event => {
            event.preventDefault();
            if (reason.trim() && targets.length > 0) run.mutate();
          }}
        >
          <h2>Khóa {targets.length} tài khoản</h2>
          <ul className="items">
            {targets.map(target => (
              <li key={target.accountId} className="item">
                {target.ownerName ?? '–'} ·{' '}
                <span className="mono">{target.accountNumber ?? target.accountId}</span>
              </li>
            ))}
          </ul>
          <div className="field">
            <label htmlFor="ring-reason">Lý do (bắt buộc)</label>
            <textarea
              id="ring-reason"
              rows={2}
              maxLength={200}
              value={reason}
              onChange={event => setReason(event.target.value)}
            />
          </div>
          <p className="warning">Khách sẽ bị đăng xuất ngay.</p>
          {result && result.failed.length > 0 && (
            <div role="alert" className="error">
              Đã khóa {result.locked.length} / {result.locked.length + result.failed.length}. Chưa
              khóa được:
              <ul>
                {result.failed.map(({ target }) => (
                  <li key={target.accountId}>
                    {target.ownerName ?? '–'} ·{' '}
                    <span className="mono">{target.accountNumber ?? target.accountId}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <ErrorBanner error={run.error} />
          <div className="row">
            <button
              type="submit"
              className="danger grow"
              disabled={!reason.trim() || targets.length === 0 || run.isPending}
            >
              {run.isPending ? 'Đang khóa…' : 'Xác nhận khóa'}
            </button>
            <button type="button" className="secondary" onClick={() => setOpen(false)}>
              Hủy
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
