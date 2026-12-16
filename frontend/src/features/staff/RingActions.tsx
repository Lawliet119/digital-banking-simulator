import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { call, type Schemas } from '../../api/client';
import { ApiProblem } from '../../api/problem';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';

const CONCLUSIONS = {
  REVIEWED: { label: 'Đã xem xét', confirm: 'Xác nhận đã xem xét', warning: null },
  DISMISSED: {
    label: 'Bỏ qua đường dây',
    confirm: 'Xác nhận bỏ qua',
    warning: 'Các cờ đang mở của đường dây sẽ thành Báo nhầm.',
  },
} as const;

type Conclusion = keyof typeof CONCLUSIONS;

/**
 * What the staff conclude on one graph alert: it was looked into (REVIEWED, the flags stay as they are) or
 * it is nothing (DISMISSED, the server closes its open flags as false positives). Nothing is sent before
 * the staff confirm. Accounts are not locked from here: that is the `fraud-review` workflow (ADR-26).
 */
export function RingActions({
  alert,
  onChanged,
}: {
  alert: Schemas['GraphAlertItemDto'];
  /** Called after anything was sent: refresh the alert, its graph and the flags. */
  onChanged: () => unknown;
}) {
  const api = useApi();
  const [confirming, setConfirming] = useState<Conclusion | null>(null);
  const conclude = useMutation({
    mutationFn: async (status: Conclusion) => {
      try {
        await call(
          api.POST('/v1/operator/graph-alerts/{alertId}/review', {
            params: { path: { alertId: alert.id } },
            body: { status },
          }),
        );
      } catch (error) {
        // Someone else concluded it first: the refresh shows what they decided.
        if (!(error instanceof ApiProblem && error.status === 409)) throw error;
      }
    },
    onSuccess: () => setConfirming(null),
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
        {open &&
          confirming === null &&
          (Object.keys(CONCLUSIONS) as Conclusion[]).map(status => (
            <button
              key={status}
              type="button"
              className="secondary"
              onClick={() => setConfirming(status)}
            >
              {CONCLUSIONS[status].label}
            </button>
          ))}
      </div>

      {confirming !== null && (
        <form
          className="panel"
          aria-label={CONCLUSIONS[confirming].label}
          onSubmit={event => {
            event.preventDefault();
            conclude.mutate(confirming);
          }}
        >
          <h2>{CONCLUSIONS[confirming].label}</h2>
          {CONCLUSIONS[confirming].warning && (
            <p className="warning">{CONCLUSIONS[confirming].warning}</p>
          )}
          <ErrorBanner error={conclude.error} />
          <div className="row">
            <button type="submit" className="grow" disabled={conclude.isPending}>
              {CONCLUSIONS[confirming].confirm}
            </button>
            <button type="button" className="secondary" onClick={() => setConfirming(null)}>
              Hủy
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
