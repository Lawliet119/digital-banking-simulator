import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { call, type Schemas } from '../../api/client';
import { ApiProblem } from '../../api/problem';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { Icon } from '../../components/Icon';
import { Tag } from '../../components/ui';
import { FLAG_LOCK_REASON } from './flag-lock';
import { LockReasonFields } from './LockReasonFields';
import { lockBody, type LockReason } from './lock-reason';
import {
  defaultLockSelection,
  flagsClosedBy,
  lockRing,
  ringLockTargets,
  selectedTargets,
  type RingLockResult,
} from './ring-lock';

type Mode = 'idle' | 'lock' | 'dismiss' | 'unlock';

/**
 * What the staff conclude on one graph alert (the ring), ML M10:
 * - "Khóa đường dây": the form lists every customer account of the ring from the lock preview (BL-469), each
 *   with a box (a donation fund starts unticked) and the flags a lock closes; the ticked accounts are locked for
 *   `CONFIRMED_FRAUD`, one after the other through `POST /v1/operator/accounts/{id}/lock` (the server closes
 *   their open flags as fraud), then the alert becomes REVIEWED once every ticked account is locked;
 * - "Bỏ qua đường dây": the alert becomes DISMISSED and the server closes its open flags as false positives.
 * - "Mở khóa đường dây" (BL-474, on a REVIEWED alert): each LOCKED account of the ring is unlocked through
 *   `POST /v1/operator/accounts/{id}/unlock`, then, only if every unlock succeeded,
 *   `POST /v1/operator/graph-alerts/{id}/reopen` reopens the alert and the flags its fraud locks closed.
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
  const [reason, setReason] = useState<LockReason | ''>(FLAG_LOCK_REASON);
  const [note, setNote] = useState('');
  const [result, setResult] = useState<RingLockResult | null>(null);
  const [selected, setSelected] = useState<Set<string> | null>(null);

  const preview = useQuery({
    queryKey: ['operator', 'graph-alerts', alert.id, 'lock-preview'],
    enabled: mode === 'lock',
    queryFn: () =>
      call(
        api.GET('/v1/operator/graph-alerts/{alertId}/lock-preview', {
          params: { path: { alertId: alert.id } },
        }),
      ),
  });
  const accounts = preview.data?.accounts ?? [];
  const chosen = selected ?? defaultLockSelection(accounts);
  const chosenTargets = selectedTargets(accounts, chosen);
  // Only a CONFIRMED_FRAUD lock closes flags (FraudLockListener).
  const closing = reason === 'CONFIRMED_FRAUD' ? flagsClosedBy(accounts, chosen) : 0;

  function toggle(accountId: string, on: boolean): void {
    const next = new Set(chosen);
    if (on) next.add(accountId);
    else next.delete(accountId);
    setSelected(next);
  }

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
      const outcome = await lockRing(chosenTargets, accountId =>
        call(
          api.POST('/v1/operator/accounts/{id}/lock', {
            params: { path: { id: accountId } },
            body: lockBody(reason as LockReason, note),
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

  const lockedTargets = targets.filter(target => target.status === 'LOCKED');
  const [reopened, setReopened] = useState<{ unlocked: number; flags: number } | null>(null);
  const [awaiting, setAwaiting] = useState<number | null>(null);
  const unlock = useMutation({
    mutationFn: async () => {
      let pending = 0;
      const outcome = await lockRing(lockedTargets, async accountId => {
        const answer = await call(
          api.POST('/v1/operator/accounts/{id}/unlock', {
            params: { path: { id: accountId } },
            body: { reason: 'OPERATOR_UNLOCK' },
          }),
        );
        // Maker-checker: a fraud lock is lifted by a second operator; the ring reopens after that.
        if ('approvalId' in answer) pending += 1;
      });
      setAwaiting(pending > 0 ? pending : null);
      if (outcome.failed.length > 0 || pending > 0) return { outcome, flags: null };
      const done = await call(
        api.POST('/v1/operator/graph-alerts/{alertId}/reopen', {
          params: { path: { alertId: alert.id } },
        }),
      );
      return { outcome, flags: done.reopenedFlagTransferIds.length };
    },
    onSuccess: ({ outcome, flags }) => {
      setResult(outcome.failed.length > 0 ? outcome : null);
      if (outcome.failed.length === 0 && flags === null) setMode('idle');
      if (flags !== null) {
        setReopened({ unlocked: outcome.locked.length, flags });
        setMode('idle');
      }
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
              setSelected(null);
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
        {alert.status === 'REVIEWED' && mode === 'idle' && (
          <button
            type="button"
            className="secondary"
            onClick={() => {
              setResult(null);
              setReopened(null);
              setMode('unlock');
            }}
          >
            <Icon name="lock" /> Mở khóa đường dây ({lockedTargets.length})
          </button>
        )}
      </div>

      {awaiting !== null && mode === 'idle' && (
        <p role="status" className="notice" data-testid="ring-unlock-pending">
          Đã gửi {awaiting} yêu cầu mở khóa, chờ nhân viên khác duyệt
        </p>
      )}

      {reopened && mode === 'idle' && (
        <p role="status" className="notice" data-testid="ring-reopened">
          Đã mở khóa {reopened.unlocked} tài khoản · Mở lại {reopened.flags} cờ
        </p>
      )}

      {mode === 'unlock' && (
        <form
          className="panel"
          aria-label="Mở khóa đường dây"
          onSubmit={event => {
            event.preventDefault();
            unlock.mutate();
          }}
        >
          <h2>Mở khóa {lockedTargets.length} tài khoản</h2>
          <ul className="items" data-testid="ring-unlock-accounts">
            {lockedTargets.map(target => (
              <li key={target.accountId} className="item">
                <span className="grow">
                  {target.ownerName ?? '–'} ·{' '}
                  <span className="mono">{target.accountNumber ?? target.accountId}</span>
                </span>
              </li>
            ))}
          </ul>
          {result && result.failed.length > 0 && (
            <div role="alert" className="error">
              Đã mở {result.locked.length} / {result.locked.length + result.failed.length}. Chưa mở
              được:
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
          <ErrorBanner error={unlock.error} />
          <div className="row">
            <button type="submit" className="grow" disabled={unlock.isPending}>
              {unlock.isPending ? 'Đang mở khóa…' : 'Xác nhận mở khóa'}
            </button>
            <button type="button" className="secondary" onClick={() => setMode('idle')}>
              Hủy
            </button>
          </div>
        </form>
      )}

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
            if (reason && chosenTargets.length > 0) lock.mutate();
          }}
        >
          <h2>Khóa {chosenTargets.length} tài khoản</h2>
          <ErrorBanner error={preview.error} />
          {preview.isPending ? (
            <p className="muted">Đang tải…</p>
          ) : (
            <ul className="items" data-testid="ring-lock-accounts">
              {accounts.map(account => (
                <li key={account.accountId} className="item col top">
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={chosen.has(account.accountId)}
                      onChange={event => toggle(account.accountId, event.target.checked)}
                      data-testid={`ring-lock-pick-${account.accountId}`}
                    />
                    <span>{account.ownerName ?? '–'}</span>
                  </label>
                  <div className="row">
                    <span className="mono muted grow">
                      {account.accountNumber ?? account.accountId}
                    </span>
                    {account.fund && <Tag tone="info">Quỹ</Tag>}
                    {account.status === 'LOCKED' && <Tag tone="bad">Đã khóa</Tag>}
                  </div>
                  <span className="muted" data-testid={`ring-lock-flags-${account.accountId}`}>
                    Cờ gửi {account.sentOpenFlags} · Cờ nhận {account.receivedOpenFlags}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <p data-testid="ring-lock-total">
            Cờ sẽ đóng: <b>{closing}</b>
          </p>
          <LockReasonFields
            id="ring"
            reason={reason}
            note={note}
            onReason={setReason}
            onNote={setNote}
          />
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
              disabled={
                !reason || chosenTargets.length === 0 || preview.isPending || lock.isPending
              }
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
