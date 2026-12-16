import { Link } from 'react-router';
import { Icon } from '../../components/Icon';
import { useStaffMe } from '../workflow/useStaffMe';

/**
 * "Khóa xem xét" (ADR-26): opens the start form of `fraud-review` with the account filled in. Only a maker
 * may start that workflow, and only an ACTIVE account can be taken for review, so for anyone and anything
 * else there is no button.
 */
export function ReviewLockButton({
  accountNumber,
  status,
}: {
  accountNumber: string | null;
  status: 'ACTIVE' | 'LOCKED' | null;
}) {
  const me = useStaffMe();
  if (me.data?.kind !== 'maker' || status !== 'ACTIVE' || !accountNumber) return null;
  return (
    <Link
      className="chip"
      to={`/workflow/start/fraud-review?accountNumber=${encodeURIComponent(accountNumber)}`}
    >
      <Icon name="lock" size={16} /> Khóa xem xét
    </Link>
  );
}
