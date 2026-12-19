import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useState } from 'react';
import { Icon } from '../../components/Icon';
import type { LockSeed } from '../../lib/lock-prefill';
import { useStaffMe } from '../workflow/useStaffMe';
import { LockDialog } from './LockDialog';

/**
 * "Khóa xem xét" (ADR-26): starts `fraud-review` from the screen the maker is on, with what that screen knows
 * filled in. Only a maker may start that workflow, and only an ACTIVE account can be taken for review, so for
 * anyone and anything else there is no button.
 */
export function ReviewLockButton({
  accountNumber,
  status,
  ...known
}: {
  accountNumber: string | null;
  status: 'ACTIVE' | 'LOCKED' | null;
} & Omit<LockSeed, 'accountNumber'>) {
  const me = useStaffMe();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const close = useCallback(
    (sent: boolean) => {
      setOpen(false);
      // Only now: the refreshed screen drops the button of a locked account, and the dialog with it.
      if (sent)
        for (const key of ['operator', 'workflow'])
          void queryClient.invalidateQueries({ queryKey: [key] });
    },
    [queryClient],
  );
  if (me.data?.kind !== 'maker' || status !== 'ACTIVE' || !accountNumber) return null;
  return (
    <>
      <button type="button" className="chip" onClick={() => setOpen(true)}>
        <Icon name="lock" size={16} /> Khóa xem xét
      </button>
      {open && <LockDialog seed={{ accountNumber, ...known }} onClose={close} />}
    </>
  );
}
