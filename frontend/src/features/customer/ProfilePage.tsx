import { useNavigate } from 'react-router';
import { useAuth } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { initials, PageHead, Tag } from '../../components/ui';
import { formatDay, formatPhoneNumber, GENDER_LABEL, maskIdNumber } from '../../lib/id-card';
import { useAccounts, useProfile } from './queries';

/** `/profile`: who the customer is, as read from their ID card at sign-up. Read-only. */
export function ProfilePage() {
  const { me, signOut } = useAuth();
  const navigate = useNavigate();
  const profile = useProfile();
  const accounts = useAccounts();
  const data = profile.data;

  return (
    <>
      <PageHead title="Hồ sơ của tôi" sub="Thông tin lấy từ CCCD khi bạn mở tài khoản" />
      <ErrorBanner error={profile.error} />
      {data && (
        <div className="split">
          <section className="panel col" data-testid="profile">
            <div className="row nowrap">
              <span className="avatar">{initials(data.fullName)}</span>
              <div className="grow">
                <h2 data-testid="profile-name">{data.fullName}</h2>
                {data.verifiedAt ? (
                  <Tag tone="ok">Đã xác minh CCCD</Tag>
                ) : (
                  <Tag tone="warn">Chưa xác minh CCCD</Tag>
                )}
              </div>
            </div>
            <dl className="facts">
              <dt>Ngày sinh</dt>
              <dd>{data.dateOfBirth ? formatDay(data.dateOfBirth) : '—'}</dd>
              <dt>Giới tính</dt>
              <dd>{data.gender ? GENDER_LABEL[data.gender] : '—'}</dd>
              <dt>Nơi thường trú</dt>
              <dd>{data.permanentAddress ?? '—'}</dd>
              <dt>Số CCCD</dt>
              <dd className="mono" data-testid="profile-id-number">
                {data.idNumberLast4 ? maskIdNumber(data.idNumberLast4) : '—'}
              </dd>
              <dt>Ngày cấp</dt>
              <dd>{data.idIssuedOn ? formatDay(data.idIssuedOn) : '—'}</dd>
            </dl>
          </section>
          <section className="panel col">
            <h2>Đăng nhập và liên hệ</h2>
            <dl className="facts">
              <dt>Email</dt>
              <dd>{me?.label ?? '—'}</dd>
              <dt>Số điện thoại</dt>
              <dd className="mono">
                {data.phoneNumber ? formatPhoneNumber(data.phoneNumber) : '—'}
              </dd>
              <dt>Khách hàng từ</dt>
              <dd>{formatDay(data.createdAt.slice(0, 10))}</dd>
              <dt>Tài khoản đang có</dt>
              <dd>{accounts.data ? accounts.data.length : '…'}</dd>
            </dl>
            <p className="muted">
              Họ tên và thông tin CCCD không đổi được trên ứng dụng. Số điện thoại chưa được xác
              minh bằng tin nhắn.
            </p>
            <div className="row">
              <button
                type="button"
                className="secondary"
                onClick={() => void signOut().then(() => navigate('/login'))}
              >
                Đăng xuất
              </button>
            </div>
          </section>
        </div>
      )}
    </>
  );
}
