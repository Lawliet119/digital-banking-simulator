import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { cleanPin, isPin, PIN_LENGTH } from '../lib/transaction-pin';
import { Icon } from './Icon';

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', 'del'] as const;

interface PinModalProps {
  /** Shown under the title, e.g. `500.000 ₫ · Lê Minh Quân`. */
  summary: ReactNode;
  pin: string;
  onPinChange: (pin: string) => void;
  /** Called once with the six digits, as soon as the last one is typed. */
  onComplete: (pin: string) => void;
  onCancel: () => void;
  /** A refusal or a lock: shown in the fixed message slot. */
  message?: string;
  /** Lost connection: the keypad gives way to a single retry. */
  lost?: boolean;
  onRetry?: () => void;
  locked?: boolean;
  busy?: boolean;
  /** Changes on each wrong PIN so the dots shake again. */
  errorSeq?: number;
  /** The same keypad asks for the emailed code (ADR-27). */
  title?: string;
  inputLabel?: string;
  testId?: string;
  /** Under the keypad, e.g. the resend button. */
  footer?: ReactNode;
}

/**
 * Centred transaction-PIN dialog (ADR-18). A visually hidden numeric input keeps the physical
 * keyboard, paste and screen readers working; the dots and the keypad only mirror it.
 */
export function PinModal({
  summary,
  pin,
  onPinChange,
  onComplete,
  onCancel,
  message,
  lost,
  onRetry,
  locked,
  busy,
  errorSeq = 0,
  title = 'Nhập mã PIN giao dịch',
  inputLabel = 'Mã PIN giao dịch',
  testId = 'confirm-pin',
  footer,
}: PinModalProps) {
  const input = useRef<HTMLInputElement>(null);
  const off = Boolean(locked || busy);

  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
    };
  }, []);

  useEffect(() => {
    if (!off && !lost) input.current?.focus();
  }, [off, lost, errorSeq]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onCancel();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onCancel]);

  function change(next: string) {
    if (off) return;
    const value = cleanPin(next);
    onPinChange(value);
    if (isPin(value)) onComplete(value);
  }

  function press(key: string) {
    if (key === 'del') change(pin.slice(0, -1));
    else change(pin + key);
  }

  return createPortal(
    <div
      className="pin-backdrop"
      onMouseDown={event => {
        if (event.target === event.currentTarget && !busy) onCancel();
      }}
    >
      <div className="pin-modal" role="dialog" aria-modal="true" aria-label={title}>
        <div className="center">
          <span className="tile info pin-lock">
            <Icon name="lock" size={20} />
          </span>
          <h2>{title}</h2>
          <div className="pin-summary">{summary}</div>
        </div>
        <input
          ref={input}
          className="pin-capture"
          type="password"
          inputMode="numeric"
          autoComplete="off"
          maxLength={PIN_LENGTH}
          value={pin}
          disabled={off}
          aria-label={inputLabel}
          data-testid={testId}
          onChange={event => change(event.target.value)}
        />
        <div
          key={errorSeq}
          className={`pin-dots${message && !locked && !lost ? ' wrong' : ''}`}
          aria-hidden="true"
        >
          {Array.from({ length: PIN_LENGTH }, (_, i) => (
            <i key={i} className={i < pin.length ? 'on' : undefined} />
          ))}
        </div>
        <div className="pin-slot">
          {busy ? (
            <div className="pin-busy" role="status">
              <span className="spin" aria-hidden="true" />
              Đang chuyển…
            </div>
          ) : message ? (
            <div role="alert" className="error" data-testid="pin-error">
              <p>{message}</p>
            </div>
          ) : null}
        </div>
        {lost ? (
          <button type="button" className="pin-retry" onClick={onRetry}>
            Thử lại
          </button>
        ) : (
          <div className="pin-keypad">
            {KEYS.map(key =>
              key === '' ? (
                <span key="gap" />
              ) : (
                <button
                  key={key}
                  type="button"
                  className="pin-key secondary"
                  disabled={off}
                  aria-label={key === 'del' ? 'Xóa' : key}
                  onMouseDown={event => event.preventDefault()}
                  onClick={() => press(key)}
                >
                  {key === 'del' ? '⌫' : key}
                </button>
              ),
            )}
          </div>
        )}
        {footer}
        <button type="button" className="secondary pin-cancel" disabled={busy} onClick={onCancel}>
          Hủy
        </button>
      </div>
    </div>,
    document.body,
  );
}
