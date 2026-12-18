import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { call, callWithMeta } from '../../api/client';
import { ApiProblem } from '../../api/problem';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { Field } from '../../components/Field';
import { formatDateTime } from '../../lib/dates';
import { beginAttempt, settleAttempt } from '../../lib/idempotency';
import { FileInput } from '../workflow/FileInput';
import { optionLabel } from '../workflow/labels';
import { keys } from './queries';

const REASONS = [
  'WRONG_RECIPIENT',
  'NOT_RECEIVED',
  'WRONG_AMOUNT',
  'SCAM_SUSPECTED',
  'OTHER',
] as const;

/**
 * The request about a transfer, on its receipt (ADR-28): the button, the short form, and where it stands.
 * The server answers 404 to anyone but the sender, and then nothing is shown.
 */
export function Dispute({ transferId }: { transferId: string }) {
  const api = useApi();
  const queries = useQueryClient();
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState('');
  const [description, setDescription] = useState('');
  const [attachment, setAttachment] = useState('');
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<unknown>();
  const dispute = useQuery({
    queryKey: keys.dispute(transferId),
    retry: false,
    queryFn: () =>
      call(api.GET('/v1/transfers/{id}/dispute', { params: { path: { id: transferId } } })),
  });
  const attempt = `dispute:${transferId}`;

  if (dispute.error) {
    const hidden = dispute.error instanceof ApiProblem && dispute.error.status === 404;
    return hidden ? null : <ErrorBanner error={dispute.error} />;
  }
  const data = dispute.data;
  if (!data) return null;

  async function submit(event: FormEvent) {
    event.preventDefault();
    const idempotencyKey = beginAttempt(attempt);
    setSending(true);
    setError(undefined);
    try {
      const { data: opened } = await callWithMeta(
        api.POST('/v1/transfers/{id}/dispute', {
          params: { path: { id: transferId }, header: { 'Idempotency-Key': idempotencyKey } },
          body: {
            reason: reason as (typeof REASONS)[number],
            description: description.trim(),
            attachment: attachment || undefined,
          },
        }),
      );
      settleAttempt(attempt, 202);
      queries.setQueryData(keys.dispute(transferId), opened);
      setAsking(false);
    } catch (caught) {
      settleAttempt(attempt, caught instanceof ApiProblem ? caught.status : undefined);
      setError(caught);
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="col" data-testid="dispute">
      {data.status !== 'NONE' && (
        <dl className="facts">
          <dt>Tra soát</dt>
          <dd data-testid="dispute-status">
            {data.status === 'OPEN' ? 'Đang tra soát' : 'Đã trả lời'}
          </dd>
          {data.reason && (
            <>
              <dt>Lý do</dt>
              <dd>{optionLabel(data.reason)}</dd>
            </>
          )}
          {data.reply && (
            <>
              <dt>Trả lời</dt>
              <dd data-testid="dispute-reply">{data.reply}</dd>
            </>
          )}
          {data.answeredAt && (
            <>
              <dt>Trả lời lúc</dt>
              <dd>{formatDateTime(data.answeredAt)}</dd>
            </>
          )}
        </dl>
      )}
      {data.canOpen && !asking && (
        <button type="button" className="secondary" onClick={() => setAsking(true)}>
          Tra soát
        </button>
      )}
      {data.canOpen && asking && (
        <form className="col" onSubmit={event => void submit(event)}>
          <div className="field">
            <label htmlFor="dispute-reason">Lý do</label>
            <select
              id="dispute-reason"
              value={reason}
              required
              onChange={event => setReason(event.target.value)}
            >
              <option value="">Chọn</option>
              {REASONS.map(value => (
                <option key={value} value={value}>
                  {optionLabel(value)}
                </option>
              ))}
            </select>
          </div>
          <Field
            label="Mô tả"
            value={description}
            required
            maxLength={200}
            autoComplete="off"
            onChange={event => setDescription(event.target.value)}
          />
          <FileInput
            label="Tệp đính kèm"
            path="/v1/dispute-files"
            onChange={setAttachment}
            onBusy={setUploading}
          />
          <ErrorBanner error={error} />
          <div className="row">
            <button type="submit" disabled={sending || uploading || !reason || !description.trim()}>
              Gửi
            </button>
            <button type="button" className="secondary" onClick={() => setAsking(false)}>
              Hủy
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
