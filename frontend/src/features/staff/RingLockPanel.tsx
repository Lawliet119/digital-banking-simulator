import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { call, type Schemas } from '../../api/client';
import { ApiProblem } from '../../api/problem';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { Icon } from '../../components/Icon';
import { Tag } from '../../components/ui';
import { FLAG_LOCK_REASON } from './flag-lock';
import { lockRing, ringLockTargets, type RingLockResult } from './ring-lock';

type Mode = 'idle' | 'lock' | 'dismiss';

/**
 * What the staff conclude on one graph alert (the ring), ML M10:
 * - "Khóa đường dây": every customer account of the ring is locked for `CONFIRMED_FRAUD`, one after the
 *   other through `POST /v1/operator/accounts/{id}/lock` (the server closes their open flags as fraud),
 *   then the alert becomes REVIEWED;
 * - "Bỏ qua đường dây": the alert becomes DISMISSED and the server closes its open flags as false positives.
 * Nothing is sent before the staff confirm. Also links to the flag queue filtered on this alert.
 */
export function RingLockPanel({
  alert,
  nodes,
  onChanged,
}: {
  alert: Schemas['GraphAlertItemDto'];
  nodes: readonly Schemas['GraphNodeDto'][];
  /** Called after anything was sent (even in part): refresh the alert, its graph and the flags. */
  onChanged: () => unknown;
}) {
  const api = useApi();
  const targets = ringLockTargets(nodes);
  const [mode, setMode] = useState<Mode>('idle');
  const [reason, setReason] = useState(FLAG_LOCK_REASON);
  const [result, setResult] = useState<RingLockResult | null>(null);

  /** Records the conclusion of the alert; one already concluded (409) is not an error here. */
  async function conclude(status: 'REVIEWED' | 'DISMISSED'): Promise<void> {
    try {
      await call(
        api.POST('/v1/operator/graph-alerts/{alertId}/review', {
          params: { path: { alertId: alert.id } },
          body: { status },
        }),
      );
    } catch (error) {
      if (!(error instanceof ApiProblem && error.status === 409)) throw error;
    }
  }

  const lock = useMutation({
    mutationFn: async () => {
      const outcome = await lockRing(targets, accountId =>
        call(
          api.POST('/v1/operator/accounts/{id}/lock', {
            params: { path: { id: accountId } },
            body: { reason: reason.trim() },
          }),
        ),
      );
      if (outcome.failed.length === 0) await conclude('REVIEWED');
      return outcome;
    },
    onSuccess: outcome => {
      setResult(outcome);
      if (outcome.failed.length === 0) setMode('idle');
    },
    onSettled: () => onChanged(),
  });

  const dismiss = useMutation({
    mutationFn: () => conclude('DISMISSED'),
    onSuccess: () => setMode('idle'),
    onSettled: () => onChanged(),
  });

  const open = alert.status === 'OPEN';

  return (
    <div className="col" data-testid="ring-actions">
      <div className="row">
        <Link
          to={`/operator/fraud-flags?graph_alert=${encodeURIComponent(alert.id)}`}
          className="chip"
        >
          Cờ của đường dây →
        </Link>
        {open && mode === 'idle' && targets.length > 0 && (
          <button
            type="button"
            className="danger"
            onClick={() => {
              setResult(null);
              setMode('lock');
            }}
          >
            <Icon name="lock" /> Khóa đường dây ({targets.length})
          </button>
        )}
        {open && mode === 'idle' && (
          <button type="button" className="secondary" onClick={() => setMode('dismiss')}>
            Bỏ qua đường dây
          </button>
        )}
      </div>

      {result && mode === 'idle' && result.failed.length === 0 && (
        <p role="status" className="notice">
          Đã khóa {result.locked.length} tài khoản.
        </p>
      )}

      {mode === 'lock' && (
        <form
          className="panel"
          aria-label="Khóa đường dây"
          onSubmit={event => {
            event.preventDefault();
            if (reason.trim() && targets.length > 0) lock.mutate();
          }}
        >
          <h2>Khóa {targets.length} tài khoản</h2>
          <ul className="items">
            {targets.map(target => (
              <li key={target.accountId} className="item row">
                <span className="grow">
                  {target.ownerName ?? '–'} ·{' '}
                  <span className="mono">{target.accountNumber ?? target.accountId}</span>
                </span>
                {target.status === 'LOCKED' && <Tag tone="bad">Đã khóa</Tag>}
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
          <ErrorBanner error={lock.error} />
          <div className="row">
            <button
              type="submit"
              className="danger grow"
              disabled={!reason.trim() || targets.length === 0 || lock.isPending}
            >
              {lock.isPending ? 'Đang khóa…' : 'Xác nhận khóa'}
            </button>
            <button type="button" className="secondary" onClick={() => setMode('idle')}>
              Hủy
            </button>
          </div>
        </form>
      )}

      {mode === 'dismiss' && (
        <form
          className="panel"
          aria-label="Bỏ qua đường dây"
          onSubmit={event => {
            event.preventDefault();
            dismiss.mutate();
          }}
        >
          <h2>Bỏ qua đường dây</h2>
          <p className="warning">Các cờ đang mở của đường dây sẽ thành Báo nhầm.</p>
          <ErrorBanner error={dismiss.error} />
          <div className="row">
            <button type="submit" className="grow" disabled={dismiss.isPending}>
              Xác nhận bỏ qua
            </button>
            <button type="button" className="secondary" onClick={() => setMode('idle')}>
              Hủy
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
