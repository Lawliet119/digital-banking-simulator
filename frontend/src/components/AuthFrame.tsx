import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { Brand } from './ui';

/**
 * The two halves of the sign-in and sign-up screens: a greeting and a card drawing, then the form.
 * The drawing names nobody: the card shows a masked number and a generic label.
 */
export function AuthFrame({
  children,
  greeting = (
    <>
      Chào mừng
      <br />
      <span className="soft-text">quay lại.</span>
    </>
  ),
}: {
  children: ReactNode;
  greeting?: ReactNode;
}) {
  return (
    <div className="auth">
      <div className="auth-art">
        <Link to="/welcome" aria-label="Về trang chủ">
          <Brand />
        </Link>
        <h2>{greeting}</h2>
        <div className="balance-card" aria-hidden="true">
          <div className="row between">
            <span>Thanh toán</span>
            <span className="mono">•••• 0002</span>
          </div>
          <div className="big">48.000.000 ₫</div>
          <span>TÀI KHOẢN CHÍNH</span>
        </div>
      </div>
      <main>
        <div className="auth-form">{children}</div>
      </main>
    </div>
  );
}

const SIGN_UP_STEPS = ['Tài khoản', 'Mã email', 'CCCD', 'Kiểm tra'] as const;

/** Where the customer is in sign-up: 1 account, 2 email code, 3 ID card QR, 4 check the card. */
export function SignUpSteps({ at }: { at: 1 | 2 | 3 | 4 }) {
  return (
    <ol className="signup-steps" aria-label={`Bước ${at} trên ${SIGN_UP_STEPS.length}`}>
      {SIGN_UP_STEPS.map((label, index) => (
        <li
          key={label}
          className={index + 1 < at ? 'done' : index + 1 === at ? 'now' : undefined}
          aria-current={index + 1 === at ? 'step' : undefined}
        >
          {label}
        </li>
      ))}
    </ol>
  );
}

/** The greeting beside every sign-up step. */
export const SIGN_UP_GREETING = (
  <>
    Mở tài khoản
    <br />
    <span className="soft-text">trong vài phút.</span>
  </>
);
