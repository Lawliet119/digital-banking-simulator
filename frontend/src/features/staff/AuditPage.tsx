import { useInfiniteQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { call, type Schemas } from '../../api/client';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { Icon } from '../../components/Icon';
import { CopyButton, PageHead, Tag } from '../../components/ui';
import { cleanAccountNumber } from '../../lib/account-number';
import {
  AUDIT_ACTION_LABEL,
  actionLabel,
  actorLabel,
  toFilters,
  type AuditForm,
  type AuditOutcome,
} from '../../lib/audit';
import { formatDateTime } from '../../lib/dates';
import { AUDIT_OUTCOME, AUDIT_TONE } from './labels';

const EMPTY_FORM: AuditForm = {
  correlation: '',
  account: '',
  actor: '',
  action: '',
  outcome: '',
  from: '',
  to: '',
};
const ACTION_CHIPS = [
  'transfer',
  'deposit',
  'account.lock',
  'fraud_flag.review',
  'graph_alert.review',
];
const OUTCOMES = Object.entries(AUDIT_OUTCOME) as [AuditOutcome, string][];
const HOUR_MS = 3_600_000;

/** `datetime-local` text for a moment, in Vietnam time (UTC+7). */
function vietnamLocal(at: number): string {
  return new Date(at + 7 * HOUR_MS).toISOString().slice(0, 16);
}

/** The quick time ranges have no end: the field has no seconds, so "now" would hide the last minute. */
const lastHours = (hours: number) => ({ from: vietnamLocal(Date.now() - hours * HOUR_MS), to: '' });

const RANGE_CHIPS: [string, () => { from: string; to: string }][] = [
  ['1 giờ qua', () => lastHours(1)],
  ['Hôm nay', () => ({ from: `${vietnamLocal(Date.now()).slice(0, 10)}T00:00`, to: '' })],
  ['7 ngày', () => lastHours(24 * 7)],
];

const startForm = (): AuditForm => ({ ...EMPTY_FORM, ...lastHours(1) });

/**
 * `/audit`: read-only search of the audit log, opening on the last hour.
 * There is no button that writes anything on this screen.
 */
export function AuditPage() {
  const api = useApi();
  const [form, setForm] = useState(startForm);
  // `run` makes every press of the button a new lookup, also with the same filters.
  const [lookup, setLookup] = useState(() => ({ filters: toFilters(form), run: 0 }));
  const [chosenId, setChosenId] = useState<string | undefined>();
  const entries = useInfiniteQuery({
    queryKey: ['auditor', 'entries', lookup],
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: { nextCursor: string | null }) => last.nextCursor ?? undefined,
    queryFn: ({ pageParam }): Promise<Schemas['AuditEntriesPageDto']> =>
      call(
        api.GET('/v1/audit/entries', {
          params: {
            query: { ...lookup.filters, limit: 50, ...(pageParam ? { cursor: pageParam } : {}) },
          },
        }),
      ),
  });

  function find(next: AuditForm) {
    setForm(next);
    setChosenId(undefined);
    setLookup(current => ({ filters: toFilters(next), run: current.run + 1 }));
  }

  function search(event: FormEvent) {
    event.preventDefault();
    find(form);
  }

  const set = (patch: Partial<AuditForm>) => setForm(current => ({ ...current, ...patch }));
  const items = entries.data?.pages.flatMap(page => page.entries) ?? [];
  const chosen = items.find(entry => entry.id === chosenId);
  const actors = new Map(form.actor ? [[form.actor, form.actor.slice(0, 8)]] : []);
  for (const entry of items) {
    if (entry.actorUserId)
      actors.set(entry.actorUserId, actorLabel(entry.actorRole, entry.actorUserId));
  }

  return (
    <>
      <PageHead title="Nhật ký kiểm toán" />
      <form className="panel col" onSubmit={search}>
        <div className="grid-form">
          <label>
            Mã truy vết
            <input
              aria-label="Mã truy vết (correlationId)"
              value={form.correlation}
              // One code is one request, whenever it was: the time range would only hide it.
              onChange={event => set({ correlation: event.target.value, from: '', to: '' })}
              autoComplete="off"
            />
          </label>
          <label>
            Số tài khoản
            <input
              value={form.account}
              onChange={event => set({ account: cleanAccountNumber(event.target.value) })}
              inputMode="numeric"
              pattern="\d{12}"
              autoComplete="off"
            />
          </label>
          <label>
            Người thực hiện
            <select value={form.actor} onChange={event => set({ actor: event.target.value })}>
              <option value="">Tất cả</option>
              {[...actors].map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Hành động
            <select value={form.action} onChange={event => set({ action: event.target.value })}>
              <option value="">Tất cả</option>
              {Object.entries(AUDIT_ACTION_LABEL).map(([action, label]) => (
                <option key={action} value={action}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Kết quả
            <select
              value={form.outcome}
              onChange={event => set({ outcome: event.target.value as AuditForm['outcome'] })}
            >
              <option value="">Tất cả</option>
              {OUTCOMES.map(([outcome, label]) => (
                <option key={outcome} value={outcome}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Từ
            <input
              type="datetime-local"
              value={form.from}
              onChange={event => set({ from: event.target.value })}
            />
          </label>
          <label>
            Đến
            <input
              type="datetime-local"
              value={form.to}
              onChange={event => set({ to: event.target.value })}
            />
          </label>
        </div>
        <div className="row between">
          <div className="row" role="group" aria-label="Hành động thường dùng">
            {ACTION_CHIPS.map(chip => (
              <button
                key={chip}
                type="button"
                className="chip"
                aria-pressed={form.action === chip}
                onClick={() => set({ action: form.action === chip ? '' : chip })}
              >
                {actionLabel(chip)}
              </button>
            ))}
          </div>
          <div className="row" role="group" aria-label="Khoảng thời gian">
            {RANGE_CHIPS.map(([label, range]) => (
              <button key={label} type="button" className="chip" onClick={() => set(range())}>
                {label}
              </button>
            ))}
          </div>
        </div>
        <div className="row">
          <button type="submit" className="dark">
            <Icon name="search" size={16} /> Tra cứu
          </button>
          <button type="button" className="secondary" onClick={() => find(startForm())}>
            Xóa lọc
          </button>
        </div>
      </form>
      <ErrorBanner error={entries.error} />
      {entries.isSuccess && items.length === 0 && <p className="panel empty">Không có bản ghi</p>}
      {items.length > 0 && (
        <div className={chosen ? 'split wide' : 'col'}>
          <section className="panel">
            <div className="scroll">
              <table className="compact">
                <thead>
                  <tr>
                    <th>Thời điểm</th>
                    <th>Mã truy vết</th>
                    <th>Hành động</th>
                    <th>Kết quả</th>
                    <th>Người thực hiện</th>
                    <th>Đối tượng</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map(entry => (
                    <tr
                      key={entry.id}
                      data-testid="audit-row"
                      data-action={entry.action}
                      className={entry.id === chosenId ? 'row-selected' : undefined}
                    >
                      <td>
                        <button
                          type="button"
                          className="link"
                          aria-pressed={entry.id === chosenId}
                          onClick={() => setChosenId(entry.id)}
                        >
                          {formatDateTime(entry.occurredAt)}
                        </button>
                      </td>
                      <td>
                        <span className="row nowrap trace">
                          <button
                            type="button"
                            className="link mono"
                            title={entry.correlationId}
                            onClick={() =>
                              find({ ...EMPTY_FORM, correlation: entry.correlationId })
                            }
                          >
                            {entry.correlationId.slice(0, 8)}…
                          </button>
                          <CopyButton
                            text={entry.correlationId}
                            label="Sao chép mã truy vết"
                            iconOnly
                          />
                        </span>
                      </td>
                      <td>{actionLabel(entry.action)}</td>
                      <td>
                        <Tag tone={AUDIT_TONE[entry.outcome]}>{AUDIT_OUTCOME[entry.outcome]}</Tag>
                      </td>
                      <td>
                        {entry.actorUserId ? (
                          <button
                            type="button"
                            className="link"
                            onClick={() => find({ ...form, actor: entry.actorUserId ?? '' })}
                          >
                            {actorLabel(entry.actorRole, entry.actorUserId)}
                          </button>
                        ) : (
                          actorLabel(entry.actorRole, null)
                        )}
                      </td>
                      <td className="mono">
                        {entry.target.type}:{entry.target.id.slice(0, 8)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {entries.hasNextPage && (
              <button
                type="button"
                className="secondary"
                disabled={entries.isFetchingNextPage}
                onClick={() => void entries.fetchNextPage()}
              >
                Xem thêm
              </button>
            )}
          </section>
          {chosen && (
            <section className="panel sticky" aria-label="Bản ghi đã chọn">
              <div className="row between">
                <h2>Bản ghi đã chọn</h2>
                <CopyButton text={JSON.stringify(chosen, null, 2)} label="Sao chép" />
              </div>
              <CopyButton
                key={chosen.id}
                text={chosen.correlationId}
                label="Sao chép mã truy vết"
              />
              <pre className="code" data-testid="audit-record">
                {JSON.stringify(chosen, null, 2)}
              </pre>
            </section>
          )}
        </div>
      )}
    </>
  );
}
