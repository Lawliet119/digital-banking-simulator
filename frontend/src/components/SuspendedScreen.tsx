import { useNavigate } from 'react-router';
import { useAuth } from '../auth/AuthProvider';
import { Icon } from './Icon';

/**
 * ML M10: a customer with a locked account sees only this, over an empty app: no menu, no page (rendered by `Layout` and by
 * `RequireRole`, so screens outside the layout such as `/onboarding` are covered too). The one
 * button signs out and goes back to the sign-in screen. Never says why the account was locked.
 */
export function SuspendedScreen() {
  const { signOut } = useAuth();
  const navigate = useNavigate();
  const onBack = () => void signOut().then(() => navigate('/login'));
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
          <h2 id="suspended-title">Tài khoản đang bị tạm khóa</h2>
          <p>
            Tài khoản của bạn đang bị tạm khóa để phục vụ điều tra. Vui lòng liên hệ tổng đài{' '}
            <b>1900 0000</b> hoặc quầy giao dịch gần nhất.
          </p>
        </div>
        <button type="button" className="grow" autoFocus onClick={onBack}>
          Quay lại
        </button>
      </div>
    </div>
  );
}
