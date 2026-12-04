import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { call, type Schemas } from '../../api/client';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { Icon } from '../../components/Icon';
import { Money, PageHead, Tag, initials } from '../../components/ui';
import { formatDateTime, hasPassed } from '../../lib/dates';
import { groupAccountNumber } from '../../lib/account-number';
import { FUNDS_POLL_MS } from '../../lib/polling';

/**
 * `/funds` (ADR-17): the donation accounts, for every customer, to look at only. To donate, the
 * customer copies the number and uses "Chuyển tiền"; there is no donate button here on purpose.
 */
export function FundsPage() {
  const api = useApi();
  const funds = useQuery({
    queryKey: ['customer', 'funds'],
    refetchInterval: FUNDS_POLL_MS,
    queryFn: () => call(api.GET('/v1/funds')),
  });
  const items = funds.data?.items ?? [];

  return (
    <>
      <PageHead title="Quỹ" />
      <ErrorBanner error={funds.error} />
      {funds.isPending && <p aria-busy="true">Đang tải…</p>}
      {funds.isSuccess && items.length === 0 && (
        <p className="panel empty">Hiện chưa có quỹ nào nhận ủng hộ.</p>
      )}
      <div className="col">
        {items.map(fund => (
          <Link
            key={fund.id}
            to={`/funds/${fund.id}`}
            className="panel fund-card"
            data-testid="fund-row"
          >
            <div className="row between">
              <div className="row">
                <span className="tile in">{initials(fund.name)}</span>
                <div>
                  <b>{fund.name}</b>
                  <div className="muted mono">{groupAccountNumber(fund.accountNumber)}</div>
                  <FundWindow fund={fund} />
                </div>
              </div>
              <Icon name="arrow" size={18} />
            </div>
            <div className="row between">
              <div>
                <span className="eyebrow">Đã nhận</span>
                <div className="big" data-testid="fund-total">
                  <Money amount={fund.totalReceived} />
                </div>
              </div>
              <div className="num">
                <span className="eyebrow">Lượt ủng hộ</span>
                <div>
                  <b>{fund.donations.toLocaleString('vi-VN')}</b>
                </div>
                <div className="muted">
                  {fund.lastMinute.toLocaleString('vi-VN')} lượt trong 1 phút qua
                </div>
              </div>
            </div>
          </Link>
        ))}
      </div>
      {items.length > 0 && (
        <p className="muted">
          Muốn ủng hộ: sao chép số tài khoản của quỹ rồi dùng{' '}
          <Link to="/transfer">Chuyển tiền</Link>. Mục này chỉ để xem.{' '}
          <Tag tone="info">Cập nhật mỗi 5 giây</Tag>
        </p>
      )}
    </>
  );
}

/** The drive of a fund: not open yet, open, or over. Nothing when no time is set. */
export function FundWindow({
  fund: { opensAt, availableAt },
}: {
  fund: Pick<Schemas['FundSummaryDto'], 'opensAt' | 'availableAt'>;
}) {
  if (opensAt && !hasPassed(opensAt)) {
    return (
      <Tag tone="warn" data-testid="fund-window">
        Mở từ {formatDateTime(opensAt)}
      </Tag>
    );
  }
  if (!availableAt) return null;
  return hasPassed(availableAt) ? (
    <Tag tone="bad" data-testid="fund-window">
      Đã kết thúc {formatDateTime(availableAt)}
    </Tag>
  ) : (
    <Tag tone="info" data-testid="fund-window">
      Nhận đến {formatDateTime(availableAt)}
    </Tag>
  );
}
