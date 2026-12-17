import { useMutation } from '@tanstack/react-query';
import { call } from '../../api/client';
import { useApi } from '../../auth/AuthProvider';

const MISSING = 'Chưa có';

/**
 * A customer's ID number on a staff screen: the last four digits. The button asks the server for the
 * whole number, which writes an audit row (`pii.id_number.reveal`) first; it is held only here. A
 * customer who signed up before the number was kept has none to show.
 */
export function RevealIdNumber({ accountId, last4 }: { accountId: string; last4: string | null }) {
  const api = useApi();
  const reveal = useMutation({
    mutationFn: () =>
      call(
        api.GET('/v1/operator/accounts/{id}/id-number', { params: { path: { id: accountId } } }),
      ),
  });
  if (!last4) return <span data-testid="id-number">{MISSING}</span>;
  return (
    <span>
      <span className="mono" data-testid="id-number">
        {reveal.data ? (reveal.data.idNumber ?? MISSING) : `•••• ${last4}`}
      </span>
      {!reveal.data && (
        <>
          {' '}
          <button
            type="button"
            className="chip"
            data-testid="reveal-id-button"
            aria-label="Hiện đầy đủ số CCCD"
            disabled={reveal.isPending}
            onClick={() => reveal.mutate()}
          >
            Hiện đầy đủ
          </button>
        </>
      )}
      {reveal.isError && (
        <span role="alert" className="error">
          {' '}
          Không xem được.
        </span>
      )}
    </span>
  );
}
