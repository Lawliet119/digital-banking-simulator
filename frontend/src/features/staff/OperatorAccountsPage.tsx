import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { call, type Schemas } from '../../api/client';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { Icon } from '../../components/Icon';
import { PageHead, Tag } from '../../components/ui';
import { formatDateTime, fromVietnamInput, vietnamInputValue } from '../../lib/dates';
import { ACCOUNT_STATUS, ACCOUNT_TYPE } from '../customer/labels';

type Account = Schemas['OperatorAccountDto'];

/**
 * `/operator/accounts`: find a customer's account by name, by 12-digit number (exact) or by
 * UUID; lock or unlock it with a mandatory reason. The reason goes to the audit log only; the
 * customer is never told it (BR-13).
 */
export function OperatorAccountsPage() {
  const api = useApi();
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [chosen, setChosen] = useState<
    { id: string; action: 'status' | 'donation' | 'window' } | undefined
  >();
  const results = useQuery({
    queryKey: ['operator', 'accounts', q],
    enabled: q.length > 0,
    queryFn: () => call(api.GET('/v1/operator/accounts', { params: { query: { q } } })),
  });
  const items = results.data?.items ?? [];
  const chosenAccount = items.find(account => account.id === chosen?.id);

  function search(event: FormEvent) {
    event.preventDefault();
    setChosen(undefined);
    setQ(text.trim());
  }

  return (
    <>
      <PageHead title="Tìm tài khoản" />
      <form className="panel" onSubmit={search}>
        <div className="row bottom">
          <div className="field">
            <label htmlFor="q">Tên khách, số tài khoản hoặc mã tài khoản</label>
            <input
              id="q"
              value={text}
              maxLength={100}
              onChange={event => setText(event.target.value)}
              autoComplete="off"
            />
          </div>
          <button type="submit" className="dark" disabled={!text.trim()}>
            <Icon name="search" size={18} /> Tìm
          </button>
        </div>
      </form>
      <ErrorBanner error={results.error} />
      {results.data && (
        <div className={chosenAccount ? 'split' : 'col'}>
          <section className="panel scroll">
            {items.length === 0 ? (
              <p className="empty">Không có kết quả.</p>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Chủ tài khoản</th>
                    <th>Số tài khoản</th>
                    <th>Loại</th>
                    <th>Trạng thái</th>
                    <th className="num">Thao tác</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map(account => (
                    <tr key={account.id} data-testid="operator-account-row">
                      <td>
                        <b>{account.ownerName}</b>
                      </td>
                      <td className="mono">{account.accountNumber}</td>
                      <td>{ACCOUNT_TYPE[account.type]}</td>
                      <td>
                        <Tag
                          tone={account.status === 'ACTIVE' ? 'ok' : 'bad'}
                          data-testid="account-status"
                        >
                          {ACCOUNT_STATUS[account.status]}
                        </Tag>{' '}
                        {account.donationAccount && (
                          <Tag tone="info" data-testid="donation-account">
                            Nhận ủng hộ
                          </Tag>
                        )}{' '}
                        {account.donationAccount && account.fundsOpenAt && (
                          <Tag tone="info" data-testid="fund-open-at">
                            Mở từ {formatDateTime(account.fundsOpenAt)}
                          </Tag>
                        )}{' '}
                        {account.donationAccount && account.fundsAvailableAt && (
                          <Tag tone="warn" data-testid="fund-available-at">
                            Chi từ {formatDateTime(account.fundsAvailableAt)}
                          </Tag>
                        )}
                      </td>
                      <td className="num">
                        <button
                          type="button"
                          className="chip"
                          aria-pressed={chosen?.id === account.id && chosen.action === 'status'}
                          onClick={() => setChosen({ id: account.id, action: 'status' })}
                        >
                          {account.status === 'ACTIVE' ? 'Khóa' : 'Mở khóa'}
                        </button>{' '}
                        {account.type === 'CHECKING' && (
                          <button
                            type="button"
                            className="chip"
                            data-testid="donation-toggle"
                            aria-pressed={chosen?.id === account.id && chosen.action === 'donation'}
                            onClick={() => setChosen({ id: account.id, action: 'donation' })}
                          >
                            {account.donationAccount ? 'Tắt nhận ủng hộ' : 'Nhận ủng hộ'}
                          </button>
                        )}{' '}
                        {account.donationAccount && (
                          <button
                            type="button"
                            className="chip"
                            data-testid="fund-window-edit"
                            aria-pressed={chosen?.id === account.id && chosen.action === 'window'}
                            onClick={() => setChosen({ id: account.id, action: 'window' })}
                          >
                            Đợt ủng hộ
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
          {chosenAccount && chosen?.action === 'status' && (
            <StatusPanel
              key={`${chosenAccount.id}-${chosenAccount.status}`}
              account={chosenAccount}
              q={q}
              onClose={() => setChosen(undefined)}
            />
          )}
          {chosenAccount && chosen?.action === 'donation' && (
            <DonationPanel
              key={`${chosenAccount.id}-${String(chosenAccount.donationAccount)}`}
              account={chosenAccount}
              q={q}
              onClose={() => setChosen(undefined)}
            />
          )}
          {chosenAccount && chosen?.action === 'window' && chosenAccount.donationAccount && (
            <DonationPanel
              key={`${chosenAccount.id}-window`}
              account={chosenAccount}
              q={q}
              windowOnly
              onClose={() => setChosen(undefined)}
            />
          )}
        </div>
      )}
    </>
  );
}

function StatusPanel({
  account,
  q,
  onClose,
}: {
  account: Account;
  q: string;
  onClose: () => void;
}) {
  const api = useApi();
  const queryClient = useQueryClient();
  const [reason, setReason] = useState('');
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
      await queryClient.invalidateQueries({ queryKey: ['operator', 'accounts', q] });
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

/**
 * ADR-17: turn a CHECKING account into a donation account (deferred credit) or back, with a
 * mandatory reason that only the audit log keeps (as a fingerprint). Nothing technical is shown:
 * the operator decides "this account will receive many donations at once", nothing more.
 */
function DonationPanel({
  account,
  q,
  windowOnly = false,
  onClose,
}: {
  account: Account;
  q: string;
  /** Change only the start and end of the drive of an account that already receives donations. */
  windowOnly?: boolean;
  onClose: () => void;
}) {
  const api = useApi();
  const queryClient = useQueryClient();
  const [reason, setReason] = useState('');
  const [from, setFrom] = useState(vietnamInputValue(account.fundsOpenAt));
  const [until, setUntil] = useState(vietnamInputValue(account.fundsAvailableAt));
  const enabling = windowOnly || !account.donationAccount;
  const availableAt = until ? fromVietnamInput(until) : null;
  const opensAt = from ? fromVietnamInput(from) : null;
  const fromInvalid = from !== '' && opensAt === null;
  const untilInvalid =
    until !== '' && (availableAt === null || (opensAt !== null && availableAt <= opensAt));
  const windowInvalid = enabling && (fromInvalid || untilInvalid);
  const change = useMutation({
    mutationFn: () =>
      call(
        enabling
          ? api.POST('/v1/operator/accounts/{id}/deferred-credit/enable', {
              params: { path: { id: account.id } },
              body: { reason: reason.trim(), opensAt, availableAt },
            })
          : api.POST('/v1/operator/accounts/{id}/deferred-credit/disable', {
              params: { path: { id: account.id } },
              body: { reason: reason.trim() },
            }),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['operator', 'accounts', q] });
      onClose();
    },
  });
  const title = windowOnly ? 'Đợt ủng hộ' : enabling ? 'Bật nhận ủng hộ' : 'Tắt nhận ủng hộ';

  return (
    <form
      className="panel"
      data-testid="donation-panel"
      aria-label={title}
      onSubmit={event => {
        event.preventDefault();
        if (reason.trim() && !windowInvalid) change.mutate();
      }}
    >
      <div className="row nowrap">
        <span className="tile in">
          <Icon name="heart" />
        </span>
        <div>
          <h2>{title}</h2>
          <div className="muted">
            {account.ownerName} · <span className="mono">{account.accountNumber}</span>
          </div>
        </div>
      </div>
      {!windowOnly && (
        <p className="notice">
          {enabling
            ? 'Tài khoản sẽ hiện trong mục "Quỹ" của khách và nhận được rất nhiều lệnh chuyển cùng lúc: tiền được cộng theo từng đợt, chậm khoảng 1 giây. Chủ tài khoản vẫn thấy một số dư như thường.'
            : 'Tài khoản rời mục "Quỹ" và nhận tiền như tài khoản thường. Tiền đang chờ vẫn được cộng đủ.'}
        </p>
      )}
      {enabling && (
        <>
          <div className="field">
            <label htmlFor="donation-from">Bắt đầu đợt ủng hộ (giờ Việt Nam)</label>
            <input
              id="donation-from"
              type="datetime-local"
              data-testid="donation-from"
              value={from}
              onChange={event => setFrom(event.target.value)}
              aria-invalid={fromInvalid}
            />
          </div>
          <div className="field">
            <label htmlFor="donation-until">Kết thúc đợt ủng hộ (giờ Việt Nam)</label>
            <input
              id="donation-until"
              type="datetime-local"
              data-testid="donation-until"
              value={until}
              onChange={event => setUntil(event.target.value)}
              aria-invalid={untilInvalid}
            />
            {from !== '' && until !== '' && untilInvalid && (
              <small className="field-error">Ngày kết thúc phải sau ngày bắt đầu.</small>
            )}
          </div>
        </>
      )}
      <div className="field">
        <label htmlFor="donation-reason">Lý do (bắt buộc)</label>
        <textarea
          id="donation-reason"
          rows={3}
          maxLength={200}
          value={reason}
          onChange={event => setReason(event.target.value)}
        />
      </div>
      <ErrorBanner error={change.error} />
      <div className="row">
        <button
          type="submit"
          className={enabling ? 'dark grow' : 'danger grow'}
          disabled={!reason.trim() || windowInvalid || change.isPending}
        >
          {windowOnly ? 'Lưu' : enabling ? 'Xác nhận bật' : 'Xác nhận tắt'}
        </button>
        <button type="button" className="secondary" onClick={onClose}>
          Hủy
        </button>
      </div>
    </form>
  );
}
