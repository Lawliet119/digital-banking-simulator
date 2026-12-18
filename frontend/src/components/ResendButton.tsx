import { useEffect, useState } from 'react';

/** "Gửi lại mã", disabled while the server would not mail another one. Remount to restart. */
export function ResendButton({
  wait,
  disabled,
  onResend,
}: {
  wait: number;
  disabled?: boolean;
  onResend: () => void;
}) {
  const [left, setLeft] = useState(wait);
  useEffect(() => {
    if (left <= 0) return;
    const timer = setTimeout(() => setLeft(left - 1), 1000);
    return () => clearTimeout(timer);
  }, [left]);

  return (
    <button
      type="button"
      className="secondary pin-cancel"
      disabled={disabled || left > 0}
      onClick={onResend}
    >
      {left > 0 ? `Gửi lại mã (${left}s)` : 'Gửi lại mã'}
    </button>
  );
}
