import { useMutation } from '@tanstack/react-query';
import { call } from '../../api/client';
import { useApi } from '../../auth/AuthProvider';

/**
 * A customer's name on a staff screen: masked ("Nguyễn ••• Anh"). The button asks the server for the full
 * name, which writes an audit row (`pii.reveal`) first; the name is held only in this component.
 */
export function RevealName({ accountId, masked }: { accountId: string; masked: string }) {
  const api = useApi();
  const reveal = useMutation({
    mutationFn: () =>
      call(
        api.GET('/v1/operator/accounts/{id}/owner-name', { params: { path: { id: accountId } } }),
      ),
  });
  return (
    <span data-testid="reveal-name">
      <span data-testid="owner-name">{reveal.data?.ownerName ?? masked}</span>
      {!reveal.data && (
        <>
          {' '}
          <button
            type="button"
            className="chip"
            data-testid="reveal-button"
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
