import { randomUUID } from 'node:crypto';
import { parsePositiveMoney } from '@common/money';
import { TransactionService } from '@database/transaction.service';
import { DepositService } from '@modules/ledger';
import type { DepositApp } from './deposit-app';

const OPERATOR_SUB = 'fixture-operator';

interface FixtureDepositOptions {
  /** `cognito_sub` of the operator the deposit is posted as; its users row is made when missing. */
  operatorSub?: string;
  correlationId?: string;
}

export interface FixtureDeposit {
  transferId: string;
  correlationId: string;
  operatorId: string;
  /** `null` when the money moved; `ACCOUNT_NOT_ACTIVE` when a REJECTED transfer was stored instead. */
  errorCode: string | null;
}

/**
 * Posts a counter deposit in process, through the same `DepositService.postForWorkflow` the workflow's
 * `deposit` action calls (double entry, audit, outbox). For tests that need money in an account and are
 * not about how an operator puts it there; no HTTP request is made.
 */
export async function postFixtureDeposit(
  app: Pick<DepositApp, 'app'>,
  accountId: string,
  amount: string,
  options: FixtureDepositOptions = {},
): Promise<FixtureDeposit> {
  const sub = options.operatorSub ?? OPERATOR_SUB;
  const correlationId = options.correlationId ?? randomUUID();
  const deposits = app.app.get(DepositService, { strict: false });
  return app.app.get(TransactionService, { strict: false }).run(async manager => {
    await manager.query(
      'INSERT INTO users (cognito_sub) VALUES ($1) ON CONFLICT (cognito_sub) DO NOTHING',
      [sub],
    );
    const [{ id: operatorId }] = await manager.query<{ id: string }[]>(
      'SELECT id FROM users WHERE cognito_sub = $1',
      [sub],
    );
    const done = await deposits.postForWorkflow(manager, {
      actor: operatorId,
      instanceId: randomUUID(),
      nodeId: 'fixture',
      toId: accountId.toLowerCase(),
      amount: parsePositiveMoney(amount),
      correlationId,
    });
    if (!done.transferId) throw new Error(`Fixture deposit refused: ${done.errorCode}`);
    return { transferId: done.transferId, correlationId, operatorId, errorCode: done.errorCode };
  });
}

/** Puts `amount` into an ACTIVE customer account; fails the test if the money did not move. */
export async function fundAccount(
  app: Pick<DepositApp, 'app'>,
  accountId: string,
  amount: string,
  options: FixtureDepositOptions = {},
): Promise<FixtureDeposit> {
  const done = await postFixtureDeposit(app, accountId, amount, options);
  if (done.errorCode) throw new Error(`Fixture deposit rejected: ${done.errorCode}`);
  return done;
}
