import { useQuery } from '@tanstack/react-query';
import { NavLink, Outlet, useNavigate } from 'react-router';
import { call } from '../api/client';
import { ROLE_LABELS, type Role } from '../auth/auth-source';
import { useApi, useAuth } from '../auth/AuthProvider';
import { POLL_INTERVAL_MS } from '../lib/polling';
import { Icon, type IconName } from './Icon';
import { Brand } from './ui';

interface Link {
  to: string;
  label: string;
  icon: IconName;
  badge?: 'unread';
}

/** The links of each role. A role a person does not have shows no link. */
const LINKS: Record<Role, Link[]> = {
  customer: [
    { to: '/accounts', label: 'Tổng quan', icon: 'home' },
    { to: '/transfer', label: 'Chuyển tiền', icon: 'send' },
    { to: '/funds', label: 'Quỹ', icon: 'heart' },
    { to: '/notifications', label: 'Thông báo', icon: 'bell', badge: 'unread' },
    { to: '/profile', label: 'Hồ sơ', icon: 'user' },
  ],
  operator: [
    { to: '/operator/accounts', label: 'Tìm tài khoản', icon: 'search' },
    { to: '/operator/deposit', label: 'Nạp tiền', icon: 'plus' },
    { to: '/operator/fraud-flags', label: 'Cờ gian lận', icon: 'flag' },
    { to: '/operator/graph-alerts', label: 'Cảnh báo đồ thị', icon: 'network' },
  ],
  auditor: [{ to: '/audit', label: 'Nhật ký kiểm toán', icon: 'list' }],
  admin: [
    { to: '/admin/risk-config', label: 'Cấu hình chấm điểm', icon: 'sliders' },
    { to: '/admin/ml-models', label: 'Mô hình ML', icon: 'cpu' },
  ],
};

/** Unread notices of the customer, asked as often as the notification list. */
function UnreadBadge() {
  const api = useApi();
  const unread = useQuery({
    queryKey: ['customer', 'unread'],
    refetchInterval: POLL_INTERVAL_MS,
    queryFn: async () =>
      (await call(api.GET('/v1/notifications', { params: { query: { limit: 1 } } }))).unreadCount,
  });
  if (!unread.data) return null;
  return (
    <span className="tag warn" aria-label={`${unread.data} chưa đọc`}>
      {unread.data > 99 ? '99+' : unread.data}
    </span>
  );
}

/**
 * ML M10: a customer with a locked account sees only this, over an empty app: no menu, no page. The one
 * button signs out and goes back to the sign-in screen. Never says why the account was locked.
 */
function SuspendedScreen({ onBack }: { onBack: () => void }) {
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

export function Layout() {
  const { me, signOut, suspended } = useAuth();
  const navigate = useNavigate();
  if (suspended) {
    return <SuspendedScreen onBack={() => void signOut().then(() => navigate('/login'))} />;
  }
  return (
    <div className="app">
      <aside className="side">
        <Brand sub={me?.roles.map(role => ROLE_LABELS[role]).join(', ')} />
        {me && (
          <nav aria-label="Chức năng">
            {me.roles.flatMap(role =>
              LINKS[role].map(link => (
                <NavLink key={link.to} to={link.to} className="nav-link">
                  <Icon name={link.icon} size={19} />
                  <span className="grow">{link.label}</span>
                  {link.badge && <UnreadBadge />}
                </NavLink>
              )),
            )}
          </nav>
        )}
        <span className="grow" />
        {me && (
          <div className="card">
            <div
              className="mono"
              data-testid="who"
              title={me.roles.map(role => ROLE_LABELS[role]).join(', ')}
              style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}
            >
              {me.label}
            </div>
            <button
              type="button"
              className="link"
              onClick={() => void signOut().then(() => navigate('/login'))}
            >
              Đăng xuất
            </button>
          </div>
        )}
      </aside>
      <main>
        <Outlet />
      </main>
    </div>
  );
}
