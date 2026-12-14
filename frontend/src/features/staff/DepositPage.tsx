import { useState, type FormEvent } from 'react';
import { call, callWithMeta, type Schemas } from '../../api/client';
import { ApiProblem, describeError } from '../../api/problem';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { Field } from '../../components/Field';
import { Icon } from '../../components/Icon';
import { initials, PageHead, Steps, Tag } from '../../components/ui';
import { accountNumberError, cleanAccountNumber, isAccountNumber } from '../../lib/account-number';
import { beginAttempt, endAttempt, isDefinite, settleAttempt } from '../../lib/idempotency';
import { formatVnd, isPositive, parseVndInput } from '../../lib/money';
import { ACCOUNT_STATUS, ACCOUNT_TYPE } from '../customer/labels';
import { RevealName } from './RevealName';

const FORM = 'deposit';
const PRESETS = ['500000', '1000000', '5000000', '10000000'];
const STEP_LABELS = ['Tìm tài khoản', 'Nhập số tiền', 'Hoàn tất'];
const RECENT_MAX = 5;

type Target = Schemas['OperatorAccountDto'];

interface Done {
  /** The transfer, or the approval request when the deposit waits for a second operator (202). */
  transferId: string;
  pending: boolean;
  amount: string;
  ownerName: string;
  accountNumber: string;
}

/**
 * `/operator/deposit`: cash in at the counter. The account is found by its number through the
 * operator search; the deposit carries an `Idempotency-Key` with the same retry rule as a
 * transfer: after an unknown outcome only the same request can be sent again.
 */
export function DepositPage() {
  const api = useApi();
  const [number, setNumber] = useState('');
  const [target, setTarget] = useState<Target | undefined>();
  const [findError, setFindError] = useState<unknown>();
  const [amountText, setAmountText] = useState('');
  const [sending, setSending] = useState(false);
  const [unknown, setUnknown] = useState<unknown>();
  const [refused, setRefused] = useState<unknown>();
  const [done, setDone] = useState<Done | undefined>();
  const [recent, setRecent] = useState<Done[]>([]);

  const amount = parseVndInput(amountText);
  const amountError =
    amountText && (amount === null || !isPositive(amount)) ? 'Số tiền không hợp lệ' : undefined;
  const locked = unknown !== undefined; // an attempt may have gone through: nothing may change

  async function find(event: FormEvent) {
    event.preventDefault();
    setTarget(undefined);
    setFindError(undefined);
    try {
      const page = await call(
        api.GET('/v1/operator/accounts', { params: { query: { q: number } } }),
      );
      const match = page.items.find(item => item.accountNumber === number);
      if (match) setTarget(match);
      else setFindError(new ApiProblem(404, 'ACCOUNT_NOT_FOUND', undefined, undefined));
    } catch (error) {
      setFindError(error);
    }
  }

  function changeAmount(text: string) {
    setAmountText(text);
    setDone(undefined);
    endAttempt(FORM); // a different amount is a different deposit
  }

  async function send() {
    if (!target || !amount) return;
    const key = beginAttempt(FORM);
    setSending(true);
    setRefused(undefined);
    let status: number | undefined;
    try {
      const { data } = await callWithMeta(
        api.POST('/v1/operator/deposits', {
          params: { header: { 'Idempotency-Key': key } },
          body: { toAccountId: target.id, amount },
        }),
      );
      status = 201;
      setUnknown(undefined);
      const pending = 'approvalId' in data;
      const made = {
        transferId: pending ? data.approvalId : data.transferId,
        pending,
        amount,
        ownerName: target.ownerName,
        accountNumber: target.accountNumber,
      };
      setDone(made);
      setRecent(list => [made, ...list].slice(0, RECENT_MAX));
      setAmountText('');
    } catch (error) {
      status = error instanceof ApiProblem ? error.status : undefined;
      if (isDefinite(status)) {
        setUnknown(undefined);
        setRefused(error);
      } else {
        setUnknown(error);
      }
    } finally {
      settleAttempt(FORM, status);
      setSending(false);
    }
  }

  function again(sameCustomer: boolean) {
    setDone(undefined);
    setUnknown(undefined);
    setRefused(undefined);
    setAmountText('');
    endAttempt(FORM);
    if (!sameCustomer) {
      setTarget(undefined);
      setNumber('');
    }
  }

  const stepAt = done ? 3 : target ? 2 : 1;

  return (
    <>
      <PageHead title="Nạp tiền tại quầy" />
      <Steps at={stepAt} labels={STEP_LABELS} name="Các bước nạp tiền" />
      <div className="split">
        {done ? (
          <section role="status" className="panel col" data-testid="deposit-done">
            <div className="center">
              <span className={done.pending ? 'tile info' : 'tile in'}>
                <Icon name={done.pending ? 'shield' : 'check'} />
              </span>
              <h2>
                {done.pending ? 'Chờ duyệt' : 'Đã nạp'} {formatVnd(done.amount)}
              </h2>
            </div>
            <dl className="facts">
              <dt>Người nhận</dt>
              <dd>{done.ownerName}</dd>
              <dt>Số tài khoản</dt>
              <dd className="mono">{done.accountNumber}</dd>
              <dt>{done.pending ? 'Mã yêu cầu' : 'Mã giao dịch'}</dt>
              <dd className="mono" data-testid={done.pending ? 'deposit-pending' : undefined}>
                {done.transferId}
              </dd>
            </dl>
            <div className="row">
              <button type="button" onClick={() => again(false)}>
                Nạp cho khách khác
              </button>
              <button type="button" className="secondary" onClick={() => again(true)}>
                Nạp thêm cho khách này
              </button>
            </div>
          </section>
        ) : (
          <section className="panel col">
            <form className="row bottom" onSubmit={event => void find(event)}>
              <Field
                label="Số tài khoản"
                value={number}
                onChange={event => {
                  setNumber(cleanAccountNumber(event.target.value));
                  setTarget(undefined);
                }}
                error={accountNumberError(number)}
                inputMode="numeric"
                maxLength={20}
                disabled={locked}
                autoComplete="off"
              />
              <button
                type="submit"
                className="secondary"
                disabled={locked || !isAccountNumber(number)}
              >
                Tìm
              </button>
            </form>
            <ErrorBanner error={findError} />
            {target && (
              <>
                <div className="choice">
                  <span className="tile info">{initials(target.ownerName)}</span>
                  <div className="grow">
                    <b data-testid="deposit-owner">
                      <RevealName accountId={target.id} masked={target.ownerName} />
                    </b>
                    <div className="muted">
                      {ACCOUNT_TYPE[target.type]} ·{' '}
                      <span className="mono">{target.accountNumber}</span>
                    </div>
                  </div>
                  <Tag tone={target.status === 'ACTIVE' ? 'ok' : 'bad'}>
                    {ACCOUNT_STATUS[target.status]}
                  </Tag>
                </div>
                <div className="amount-field">
                  <Field
                    label="Số tiền (đồng)"
                    value={amountText}
                    onChange={event => changeAmount(event.target.value)}
                    error={amountError}
                    hint={amount && isPositive(amount) ? formatVnd(amount) : undefined}
                    inputMode="numeric"
                    disabled={locked}
                    autoComplete="off"
                  />
                </div>
                <div className="row" role="group" aria-label="Số tiền chọn nhanh">
                  {PRESETS.map(preset => (
                    <button
                      key={preset}
                      type="button"
                      className="chip"
                      disabled={locked}
                      aria-pressed={amount === preset}
                      onClick={() => changeAmount(formatVnd(preset).replace(' ₫', ''))}
                    >
                      {formatVnd(preset)}
                    </button>
                  ))}
                </div>
                {unknown !== undefined && (
                  <div role="alert" className="error">
                    <p>{describeError(unknown)}</p>
                    <p>Chưa chắc đã nạp. Bấm Nạp tiền lần nữa, tiền không bị nạp hai lần.</p>
                  </div>
                )}
                <ErrorBanner error={refused} />
                <button
                  type="button"
                  disabled={sending || !amount || Boolean(amountError)}
                  onClick={() => void send()}
                >
                  {sending ? 'Đang nạp…' : 'Nạp tiền'}
                </button>
              </>
            )}
          </section>
        )}
        <div className="col">
          {target && !done && (
            <section className="panel">
              <h2>Tóm tắt</h2>
              <dl className="facts">
                <dt>Người nhận</dt>
                <dd>
                  <RevealName accountId={target.id} masked={target.ownerName} />
                </dd>
                <dt>Số tài khoản</dt>
                <dd className="mono">{target.accountNumber}</dd>
                <dt>Số tiền</dt>
                <dd>{amount && isPositive(amount) ? formatVnd(amount) : '—'}</dd>
              </dl>
            </section>
          )}
          {recent.length > 0 && (
            <section className="panel">
              <h2>Nạp gần đây</h2>
              <ul className="items">
                {recent.map(item => (
                  <li key={item.transferId} className="item">
                    <span className="tile in">{initials(item.ownerName)}</span>
                    <div className="grow">
                      <b>{item.ownerName}</b>
                      <div className="muted mono">{item.accountNumber}</div>
                    </div>
                    {item.pending && <Tag tone="warn">Chờ duyệt</Tag>}
                    <b className="money-in">{formatVnd(item.amount)}</b>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </div>
    </>
  );
}
