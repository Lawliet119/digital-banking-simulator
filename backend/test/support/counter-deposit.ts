import { randomUUID } from 'node:crypto';
import request from 'supertest';

type Query = (sql: string, args?: unknown[]) => Promise<unknown>;

/** What the published `counter-deposit` form asks about the money besides the account and the amount. */
export const PAYER = {
  payerName: 'Lê Văn Nộp',
  payerIdNumber: '079203004567',
  fundsSource: 'savings',
};

/** Makes the operator with this `cognito_sub` a maker: the only kind that may start `counter-deposit`. */
export async function registerMaker(query: Query, sub: string): Promise<{ id: string }> {
  await query('INSERT INTO users (cognito_sub) VALUES ($1) ON CONFLICT (cognito_sub) DO NOTHING', [
    sub,
  ]);
  const [{ id }] = (await query('SELECT id FROM users WHERE cognito_sub = $1', [sub])) as {
    id: string;
  }[];
  await query(
    `INSERT INTO staff_directory (user_id, email, role, kind) VALUES ($1, $2, 'operator', 'maker')
     ON CONFLICT DO NOTHING`,
    [id, `${sub}@dbs.local`],
  );
  return { id };
}

export async function accountNumberOf(query: Query, accountId: string): Promise<string> {
  const [{ account_number: number }] = (await query(
    'SELECT account_number FROM accounts WHERE id = $1',
    [accountId],
  )) as { account_number: string }[];
  return number;
}

/**
 * `POST /v1/workflows/counter-deposit/start`: how an operator puts money into an account over HTTP.
 * Below the approval threshold the 202 already says COMPLETED (or FAILED); assert the body's `status`.
 */
export function startCounterDeposit(
  url: string,
  token: string | undefined,
  accountNumber: string,
  amount: string,
  options: { key?: string; headers?: Record<string, string> } = {},
): request.Test {
  const req = request(url)
    .post('/v1/workflows/counter-deposit/start')
    .set('Idempotency-Key', options.key ?? randomUUID());
  if (token !== undefined) req.set('Authorization', `Bearer ${token}`);
  if (options.headers) req.set(options.headers);
  return req.send({ input: { accountNumber, amount, ...PAYER } });
}
