import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type ChangeEvent } from 'react';
import { Navigate, useNavigate } from 'react-router';
import { call, type Schemas } from '../../api/client';
import { useApi, useAuth } from '../../auth/AuthProvider';
import { AuthFrame, SIGN_UP_GREETING, SignUpSteps } from '../../components/AuthFrame';
import { ErrorBanner } from '../../components/ErrorBanner';
import { Field } from '../../components/Field';
import { Icon } from '../../components/Icon';
import { Tag } from '../../components/ui';
import {
  formatDay,
  GENDER_LABEL,
  maskIdNumber,
  normalizePhoneNumber,
  readIdCardQr,
  type IdCardPreview,
} from '../../lib/id-card';
import { readQrFromFile } from '../../lib/qr-image';
import { cleanPin, isPin, PIN_LENGTH, weakPinMessage } from '../../lib/transaction-pin';
import { JUST_CONFIRMED } from '../CloudLoginPage';
import { keys, useProfile } from './queries';

type Profile = Schemas['CustomerProfileDto'];

/** The first account opened for the customer when sign-up finishes, or null if that failed. */
interface Finished {
  profile: Profile;
  accountNumber: string | null;
}

/**
 * `/onboarding`, the last steps of sign-up, in the sign-up frame (no app menu): the customer gives
 * an image of the QR on their ID card (CCCD), checks the card read from it, and confirms. The QR is
 * read in the browser (the image never leaves it); the api reads and checks the raw text again and
 * creates the profile from it. A first CHECKING account is then opened, so the customer lands on
 * their accounts with a number to receive money. Every customer screen sends here until a profile
 * exists, and there is no way to skip: only signing out.
 */
export function OnboardingPage() {
  const api = useApi();
  const { me, source, signOut } = useAuth();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const profile = useProfile();
  const [phone, setPhone] = useState('');
  // ADR-18: the transaction PIN, picked here and typed again to confirm every transfer.
  const [pin, setPin] = useState('');
  const [showPin, setShowPin] = useState(false);
  const [card, setCard] = useState<IdCardPreview | undefined>();
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState<string | undefined>();
  const [finished, setFinished] = useState<Finished | undefined>();
  // Came straight from the email code in this tab, or back later to finish (then say so).
  const [returning] = useState(() => {
    const fresh = window.sessionStorage.getItem(JUST_CONFIRMED) !== null;
    window.sessionStorage.removeItem(JUST_CONFIRMED);
    return !fresh;
  });

  // The phone number typed at sign-up, when the sign-in kept one (Cognito); editable either way.
  useEffect(() => {
    if (source.kind !== 'cloud') return;
    let alive = true;
    void source.phoneNumber().then(number => {
      if (alive && number) setPhone(current => current || `0${number.replace(/^\+84/, '')}`);
    });
    return () => {
      alive = false;
    };
  }, [source]);

  const create = useMutation({
    mutationFn: async (body: {
      idCardQr: string;
      phoneNumber: string;
      transactionPin: string;
    }): Promise<Finished> => {
      const created = await call(api.POST('/v1/customers/me', { body }));
      // The first account; if this fails the accounts page still offers to open one.
      const account = await call(api.POST('/v1/accounts', { body: { type: 'CHECKING' } })).catch(
        () => null,
      );
      return { profile: created, accountNumber: account?.accountNumber ?? null };
    },
    onSuccess: setFinished,
  });

  // Already signed up (another tab, or a reload after the end): nothing left to do here.
  if (profile.data && !finished) return <Navigate to="/accounts" replace />;

  const phoneNumber = normalizePhoneNumber(phone);
  const phoneError =
    phone && !phoneNumber
      ? 'Số di động Việt Nam gồm 10 chữ số, bắt đầu bằng 03, 05, 07, 08 hoặc 09.'
      : undefined;

  const pinError = weakPinMessage(pin, card?.dateOfBirth);
  const pinReady = isPin(pin) && !pinError;

  async function choose(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setReading(true);
    setReadError(undefined);
    setCard(undefined);
    create.reset();
    try {
      const text = await readQrFromFile(file);
      if (text === null) {
        setReadError('Không tìm thấy mã QR trong ảnh. Hãy chụp rõ, đủ sáng và không bị lóa.');
        return;
      }
      const read = readIdCardQr(text);
      if (typeof read === 'string') setReadError(read);
      else setCard(read);
    } catch {
      setReadError('Không mở được ảnh này. Hãy dùng ảnh JPG hoặc PNG.');
    } finally {
      setReading(false);
    }
  }

  function enter() {
    if (!finished) return;
    queryClient.setQueryData(keys.profile, finished.profile);
    void queryClient.invalidateQueries({ queryKey: keys.accounts });
    void navigate('/accounts', { replace: true });
  }

  const footer = me && (
    <p className="row between muted signup-footer">
      <span className="mono" data-testid="who">
        {me.label}
      </span>
      <button
        type="button"
        className="link"
        onClick={() => void signOut().then(() => navigate('/login'))}
      >
        Đăng xuất
      </button>
    </p>
  );

  if (finished) {
    return (
      <AuthFrame greeting={SIGN_UP_GREETING}>
        <div className="col signup-done" data-testid="signup-done">
          <span className="done-check">
            <Icon name="check" size={30} />
          </span>
          <h1>Chào {finished.profile.fullName}</h1>
          <p className="muted">
            Hồ sơ của bạn đã được xác minh. <Tag tone="ok">Đã xác minh CCCD</Tag>
          </p>
          {finished.accountNumber && (
            <p className="muted">
              Tài khoản thanh toán{' '}
              <b className="mono" data-testid="opened-account">
                {finished.accountNumber.replace(/(\d{4})(?=\d)/g, '$1 ')}
              </b>{' '}
              đã được mở sẵn.
            </p>
          )}
          <button type="button" onClick={enter}>
            Vào trang tài khoản
          </button>
        </div>
      </AuthFrame>
    );
  }

  return (
    <AuthFrame greeting={SIGN_UP_GREETING}>
      <SignUpSteps at={card ? 4 : 3} />
      {!card ? (
        <>
          <h1>Xác minh danh tính</h1>
          {returning && (
            <p role="status" className="notice">
              Bạn chưa hoàn tất đăng ký. Còn một bước: xác minh CCCD.
            </p>
          )}
          <p className="muted">
            Dùng ảnh mã QR ở mặt trước CCCD gắn chip. Họ tên, ngày sinh, nơi thường trú được điền tự
            động.
          </p>
          <label className={`dropzone ${readError ? 'invalid' : ''}`} aria-busy={reading}>
            <span className="tile info">
              <Icon name="shield" size={22} />
            </span>
            <b>{reading ? 'Đang đọc mã QR…' : 'Chọn hoặc kéo thả ảnh mã QR'}</b>
            <span className="muted">
              JPG hoặc PNG. Ảnh chỉ được đọc trên máy của bạn, không gửi lên máy chủ.
            </span>
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp"
              aria-label="Ảnh mã QR trên CCCD"
              onChange={event => void choose(event)}
              disabled={reading}
            />
          </label>
          {readError && (
            <p role="alert" className="error">
              {readError}
            </p>
          )}
        </>
      ) : (
        <>
          <h1>Kiểm tra thông tin</h1>
          <p className="muted">
            Thông tin đọc từ CCCD của bạn. Họ tên này là tên người chuyển tiền cho bạn sẽ thấy,
            không đổi được sau khi tạo.
          </p>
          <div className="id-card" data-testid="id-preview">
            <div className="row between">
              <span className="eyebrow">Căn cước công dân</span>
              <span className="mono">{maskIdNumber(card.idNumber)}</span>
            </div>
            <div className="big" data-testid="id-name">
              {card.fullName.toLocaleUpperCase('vi-VN')}
            </div>
            <dl className="facts">
              <dt>Ngày sinh</dt>
              <dd>{formatDay(card.dateOfBirth)}</dd>
              <dt>Giới tính</dt>
              <dd>{GENDER_LABEL[card.gender]}</dd>
              <dt>Nơi thường trú</dt>
              <dd>{card.permanentAddress}</dd>
              <dt>Ngày cấp</dt>
              <dd>{formatDay(card.issuedOn)}</dd>
            </dl>
          </div>
          <Field
            label="Số điện thoại"
            type="tel"
            value={phone}
            onChange={event => setPhone(event.target.value)}
            error={phoneError}
            hint={source.kind === 'cloud' ? 'Đã nhập lúc mở tài khoản, sửa được.' : undefined}
            inputMode="tel"
            autoComplete="tel-national"
            placeholder="0912 345 678"
            required
          />
          <div className="field">
            <label htmlFor="transaction-pin">Mã PIN giao dịch</label>
            <div className="pin-input">
              <input
                id="transaction-pin"
                className="mono"
                type={showPin ? 'text' : 'password'}
                inputMode="numeric"
                autoComplete="new-password"
                maxLength={PIN_LENGTH}
                value={pin}
                aria-invalid={pinError ? true : undefined}
                aria-describedby="transaction-pin-hint"
                onChange={event => setPin(cleanPin(event.target.value))}
                required
              />
              <button
                type="button"
                className="link"
                aria-pressed={showPin}
                onClick={() => setShowPin(shown => !shown)}
              >
                {showPin ? 'Ẩn' : 'Hiện'}
              </button>
            </div>
            <small id="transaction-pin-hint" className={pinError ? 'field-error' : 'muted'}>
              {pinError ??
                `${PIN_LENGTH} chữ số. Bạn nhập mã này mỗi khi xác nhận một lệnh chuyển tiền. Khác mật khẩu đăng nhập.`}
            </small>
          </div>
          <ErrorBanner error={create.error} />
          <button
            type="button"
            disabled={create.isPending || !phoneNumber || !pinReady}
            onClick={() =>
              create.mutate({ idCardQr: card.raw, phoneNumber: phone, transactionPin: pin })
            }
          >
            {create.isPending ? 'Đang hoàn tất…' : 'Thông tin đúng, hoàn tất đăng ký'}
          </button>
          <button
            type="button"
            className="secondary"
            disabled={create.isPending}
            onClick={() => {
              setCard(undefined);
              create.reset();
            }}
          >
            Chọn ảnh khác
          </button>
        </>
      )}
      {footer}
    </AuthFrame>
  );
}
