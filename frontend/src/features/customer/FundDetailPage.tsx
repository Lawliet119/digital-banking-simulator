import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import { call, type Schemas } from '../../api/client';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { CopyButton, Money, PageHead, Signed, initials } from '../../components/ui';
import { groupAccountNumber } from '../../lib/account-number';
import { formatDateTime } from '../../lib/dates';
import { FundWindow } from './FundsPage';
import { FUNDS_POLL_MS } from '../../lib/polling';

type Minute = Schemas['FundMinuteDto'];

/** Bars of donations per minute; the current minute (still filling) is drawn dark. */
function MinuteChart({ minutes }: { minutes: Minute[] }) {
  const max = Math.max(1, ...minutes.map(m => m.donations));
  const width = 300 / Math.max(1, minutes.length);
  const total = minutes.reduce((sum, m) => sum + m.donations, 0);
  return (
    <svg
      viewBox="0 0 300 110"
      width="100%"
      height="130"
      preserveAspectRatio="none"
      role="img"
      aria-label={`Lượt ủng hộ mỗi phút trong 30 phút gần nhất, tổng ${total.toLocaleString('vi-VN')} lượt`}
    >
      {minutes.map((m, i) => {
        const h = Math.max(1, (m.donations / max) * 104);
        return (
          <rect
            key={m.minute}
            x={i * width + width * 0.15}
            y={110 - h}
            width={width * 0.7}
            height={h}
            rx={1.2}
            fill={i === minutes.length - 1 ? '#222c3f' : '#1fbde6'}
          />
        );
      })}
    </svg>
  );
}

/**
 * `/funds/:id` (ADR-17): one fund. Total, count, donations per minute, the 20 latest donations
 * with masked names, and what the fund paid out. Read only; the number can be copied.
 */
export function FundDetailPage() {
  const { id = '' } = useParams();
  const api = useApi();
  const fund = useQuery({
    queryKey: ['customer', 'funds', id],
    refetchInterval: FUNDS_POLL_MS,
    queryFn: () => call(api.GET('/v1/funds/{id}', { params: { path: { id } } })),
  });
  const data = fund.data;

  return (
    <>
      <Link to="/funds">‹ Quỹ</Link>
      <ErrorBanner error={fund.error} />
      {fund.isPending && <p aria-busy="true">Đang tải…</p>}
      {data && (
        <>
          <PageHead
            title={
              <span className="row">
                <span className="tile in">{initials(data.name)}</span>
                {data.name}
              </span>
            }
            sub={
              <span className="row">
                <span className="mono">{groupAccountNumber(data.accountNumber)}</span>
                <FundWindow availableAt={data.availableAt} />
              </span>
            }
          >
            <CopyButton text={data.accountNumber} label="Sao chép số tài khoản" />
          </PageHead>
          <div className="grid">
            <section className="panel">
              <span className="eyebrow">Tổng đã nhận</span>
              <div className="big" data-testid="fund-total">
                <Money amount={data.totalReceived} />
              </div>
            </section>
            <section className="panel">
              <span className="eyebrow">Lượt ủng hộ</span>
              <div className="big">{data.donations.toLocaleString('vi-VN')}</div>
              <span className="muted">
                {data.lastMinute.toLocaleString('vi-VN')} lượt trong 1 phút qua
              </span>
            </section>
            <section className="panel">
              <span className="eyebrow">Còn trong quỹ</span>
              <div className="big" data-testid="fund-balance">
                <Money amount={data.balance} />
              </div>
            </section>
          </div>
          <section className="panel">
            <h2>Lượt ủng hộ mỗi phút</h2>
            <MinuteChart minutes={data.perMinute} />
            <div className="row between muted">
              <span>30 phút trước</span>
              <span>Bây giờ</span>
            </div>
          </section>
          <div className="split">
            <section className="panel">
              <h2>20 lượt gần nhất</h2>
              {data.recent.length === 0 && <p className="empty">Chưa có lượt ủng hộ nào.</p>}
              <ul className="items compact" data-testid="fund-recent">
                {data.recent.map((r, i) => (
                  <li key={`${r.at}-${i}`} className="item">
                    <span className="tile in">{initials(r.donor)}</span>
                    <div className="grow">
                      <b>{r.donor}</b>
                      {r.message && <div className="fund-message">“{r.message}”</div>}
                      <div className="muted">{formatDateTime(r.at)}</div>
                    </div>
                    <Signed direction="CREDIT" amount={r.amount} />
                  </li>
                ))}
              </ul>
            </section>
            <section className="panel">
              <h2>Quỹ đã chi</h2>
              {data.payments.length === 0 && <p className="empty">Quỹ chưa chi khoản nào.</p>}
              <ul className="items compact">
                {data.payments.map((p, i) => (
                  <li key={`${p.at}-${i}`} className="item">
                    <span className="tile out">{initials(p.recipient)}</span>
                    <div className="grow">
                      <b>{p.recipient}</b>
                      <div className="muted">{formatDateTime(p.at)}</div>
                    </div>
                    <Signed direction="DEBIT" amount={p.amount} />
                  </li>
                ))}
              </ul>
            </section>
          </div>
          <p className="muted">
            Muốn ủng hộ: sao chép số tài khoản rồi dùng <Link to="/transfer">Chuyển tiền</Link>. Tên
            người ủng hộ đã được che.
          </p>
        </>
      )}
    </>
  );
}
