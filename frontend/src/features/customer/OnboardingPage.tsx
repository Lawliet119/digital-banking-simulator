import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type ChangeEvent } from 'react';
import { Navigate, useNavigate } from 'react-router';
import { call } from '../../api/client';
import { useApi, useAuth } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { Field } from '../../components/Field';
import { Icon } from '../../components/Icon';
import {
  formatDay,
  GENDER_LABEL,
  maskIdNumber,
  normalizePhoneNumber,
  readIdCardQr,
  type IdCardPreview,
} from '../../lib/id-card';
import { readQrFromFile } from '../../lib/qr-image';
import { keys, useProfile } from './queries';

/**
 * `/onboarding`, the last step of sign-up: the customer gives an image of the QR on their ID card
 * (CCCD). The QR is read in the browser (the image never leaves it), the card is shown for a check,
 * and on confirmation the raw QR text goes to the api, which reads and checks it again and creates
 * the profile from it: name, birth date, sex, permanent address. Nothing about the person is typed.
 */
export function OnboardingPage() {
  const api = useApi();
  const { source } = useAuth();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const profile = useProfile();
  const [phone, setPhone] = useState('');
  const [card, setCard] = useState<IdCardPreview | undefined>();
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState<string | undefined>();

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
    mutationFn: (body: { idCardQr: string; phoneNumber: string }) =>
      call(api.POST('/v1/customers/me', { body })),
    onSuccess: data => {
      queryClient.setQueryData(keys.profile, data);
      void navigate('/accounts', { replace: true });
    },
  });

  if (profile.data) return <Navigate to="/accounts" replace />;

  const phoneNumber = normalizePhoneNumber(phone);
  const phoneError =
    phone && !phoneNumber
      ? 'Số di động Việt Nam gồm 10 chữ số, bắt đầu bằng 03, 05, 07, 08 hoặc 09.'
      : undefined;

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

  return (
    <section className="panel narrow col">
      <div>
        <h1>Xác minh danh tính</h1>
        <p className="muted">
          Bước cuối để mở tài khoản: dùng ảnh mã QR ở mặt trước CCCD gắn chip. Thông tin của bạn
          được điền tự động, bạn chỉ cần kiểm tra lại.
        </p>
      </div>

      {!card && (
        <label className="dropzone" aria-busy={reading}>
          <span className="tile info">
            <Icon name="shield" size={22} />
          </span>
          <b>{reading ? 'Đang đọc mã QR…' : 'Chọn ảnh mã QR trên CCCD'}</b>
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
      )}
      {readError && (
        <p role="alert" className="error">
          {readError}
        </p>
      )}

      {card && (
        <>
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
            inputMode="tel"
            autoComplete="tel-national"
            placeholder="0912 345 678"
            required
          />
          <ErrorBanner error={create.error} />
          <div className="row">
            <button
              type="button"
              disabled={create.isPending || !phoneNumber}
              onClick={() => create.mutate({ idCardQr: card.raw, phoneNumber: phone })}
            >
              {create.isPending ? 'Đang tạo hồ sơ…' : 'Thông tin đúng, tạo hồ sơ'}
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
          </div>
          <p className="muted">
            Họ tên này là tên người chuyển tiền cho bạn sẽ thấy. Không đổi được sau khi tạo.
          </p>
        </>
      )}
    </section>
  );
}
