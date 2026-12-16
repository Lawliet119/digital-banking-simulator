import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { NavLink, Outlet, useNavigate } from 'react-router';
import { call } from '../api/client';
import { ROLE_LABELS, type Role } from '../auth/auth-source';
import { useApi, useAuth } from '../auth/AuthProvider';
import { useStaffMe } from '../features/workflow/useStaffMe';
import { POLL_INTERVAL_MS } from '../lib/polling';
import { Icon, type IconName } from './Icon';
import { SuspendedScreen } from './SuspendedScreen';
import { Brand } from './ui';

interface Link {
  to: string;
  label: string;
  icon: IconName;
  badge?: 'unread' | 'tasks';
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
    { to: '/operator/approvals', label: 'Chờ duyệt', icon: 'check' },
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

/** Open tasks of the checker, asked as often as the task list. */
function TaskBadge() {
  const api = useApi();
  const open = useQuery({
    queryKey: ['workflow', 'tasks', 'open'],
    refetchInterval: POLL_INTERVAL_MS,
    queryFn: () => call(api.GET('/v1/workflow-tasks', { params: { query: { status: 'open' } } })),
  });
  const count = open.data?.length ?? 0;
  if (count === 0) return null;
  return (
    <span className="tag warn" aria-label={`${count} task đang chờ`}>
      {count > 99 ? '99+' : count}
    </span>
  );
}

/** The Workflow group: the pages a person can use, by role and (for an operator) maker or checker. */
function WorkflowGroup({ roles }: { roles: Role[] }) {
  const admin = roles.includes('admin');
  const operator = roles.includes('operator');
  const staff = useStaffMe(admin || operator);
  const [open, setOpen] = useState(true);
  if (!admin && !operator) return null;
  const kind = staff.data?.kind;
  const children: Link[] = [];
  if (admin || kind === 'maker')
    children.push({ to: '/workflow/start', label: 'Start Flow', icon: 'send' });
  if (admin) children.push({ to: '/workflow/builder', label: 'Workflow Builder', icon: 'sliders' });
  if (operator && kind === 'checker')
    children.push({ to: '/workflow/tasks', label: 'My Tasks', icon: 'check', badge: 'tasks' });
  if (children.length === 0) return null;
  return (
    <div className="nav-group">
      <button
        type="button"
        className="nav-link nav-group-head"
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
      >
        <Icon name="network" size={19} />
        <span className="grow">Workflow</span>
        <span className={open ? 'caret open' : 'caret'}>
          <Icon name="chevron-right" size={16} />
        </span>
      </button>
      {open &&
        children.map(link => (
          <NavLink key={link.to} to={link.to} className="nav-link nav-child">
            <Icon name={link.icon} size={17} />
            <span className="grow">{link.label}</span>
            {link.badge === 'tasks' && <TaskBadge />}
          </NavLink>
        ))}
    </div>
  );
}

export function Layout() {
  const { me, signOut, suspended } = useAuth();
  const navigate = useNavigate();
  if (suspended) return <SuspendedScreen />;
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
            <WorkflowGroup roles={me.roles} />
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
