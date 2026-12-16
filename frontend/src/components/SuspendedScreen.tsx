import { useNavigate } from 'react-router';
import { useAuth } from '../auth/AuthProvider';
import { useAccounts } from '../features/customer/queries';
import { ACCOUNT_STATUS, ACCOUNT_TYPE } from '../features/customer/labels';
import { groupAccountNumber } from '../lib/account-number';
import { Icon } from './Icon';
import { Money, Tag } from './ui';

/**
 * ML M10: a customer with a locked account sees only this, over an empty app: no menu, no page (rendered by `Layout` and by
 * `RequireRole`, so screens outside the layout such as `/onboarding` are covered too). The one
 * button signs out and goes back to the sign-in screen. Never says why the account was locked.
 * BL-473: the dialog also lists the customer's accounts and balances, read only (no link, no button); the
 * server keeps `GET /v1/accounts` open to a suspended customer. If that read fails the list is left out.
 */
export function SuspendedScreen() {
  const { signOut, suspended } = useAuth();
  const underReview = suspended === 'UNDER_REVIEW';
  const navigate = useNavigate();
  const onBack = () => void signOut().then(() => navigate('/login'));
  const accounts = useAccounts();
  return (
    <div className="pin-backdrop">
      <div
        className="pin-modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="suspended-title"
        data-testid="suspended"
      >
        <div className="center">
          <span className="tile out">
            <Icon name="lock" />
          </span>
          <h2 id="suspended-title">
            {underReview ? 'Tài khoản đang được xem xét' : 'Tài khoản đã bị khóa'}
          </h2>
          <p>
            {underReview && 'Tài khoản của bạn đang bị tạm khóa để phục vụ điều tra. '}
            Vui lòng liên hệ tổng đài <b>1900 0000</b> hoặc quầy giao dịch gần nhất.
          </p>
        </div>
        {accounts.data && accounts.data.length > 0 && (
          <ul className="items" data-testid="suspended-accounts">
            {accounts.data.map(account => (
              <li key={account.id} className="item" data-testid="suspended-account">
                <span className="grow">
                  <b>{ACCOUNT_TYPE[account.type]}</b>
                  <br />
                  <span className="mono muted">{groupAccountNumber(account.accountNumber)}</span>
                </span>
                <span className="col num">
                  <b data-testid="suspended-balance">
                    <Money amount={account.balance} />
                  </b>
                  <Tag tone={account.status === 'ACTIVE' ? 'ok' : 'bad'}>
                    {ACCOUNT_STATUS[account.status]}
                  </Tag>
                </span>
              </li>
            ))}
          </ul>
        )}
        <button type="button" className="grow" autoFocus onClick={onBack}>
          Quay lại
        </button>
      </div>
    </div>
  );
}
