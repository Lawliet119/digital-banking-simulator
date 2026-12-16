import type { Schemas } from '../../api/client';

type Detail = Schemas['FraudDetailDto'];

export type FlagSide = 'from' | 'to';

/**
 * Which accounts of a flag the staff may lock from its page. Only an account that is ACTIVE has a button:
 * a locked one shows its state instead, and a status of `null` is an account that cannot be locked (the
 * SYSTEM account, or an id that is gone). When the sender and the receiver are the same customer the
 * receiver has no button: it is the same lock, and it is the sender's to make.
 */
export function lockableSides(
  flag: Pick<
    Detail,
    'fromAccountId' | 'toAccountId' | 'fromAccountStatus' | 'toAccountStatus' | 'sameOwner'
  >,
): FlagSide[] {
  const sides: FlagSide[] = [];
  if (flag.fromAccountId && flag.fromAccountStatus === 'ACTIVE') sides.push('from');
  if (flag.toAccountId && flag.toAccountStatus === 'ACTIVE' && !flag.sameOwner) sides.push('to');
  return sides;
}
