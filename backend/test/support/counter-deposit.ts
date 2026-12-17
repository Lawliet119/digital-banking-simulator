import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { cashCountOf } from '../../src/common/money/cash-count';

type Query = (sql: string, args?: unknown[]) => Promise<unknown>;

/** A request that uploads its attachments first; used like the supertest request it wraps. */
export interface StartRequest extends PromiseLike<request.Response> {
  expect(status: number): Promise<request.Response>;
}

export async function uploadPdf(url: string, token: string | undefined): Promise<string> {
  const req = request(url)
    .post('/v1/workflow-files')
    .attach('file', Buffer.from('%PDF-1.4\ntest\n%%EOF'), 'chung-tu.pdf');
  if (token !== undefined) req.set('Authorization', `Bearer ${token}`);
  const res = await req;
  // A caller testing a bad token gets its answer from the start itself.
  return res.status === 201 ? (res.body as { id: string }).id : randomUUID();
}

/**
 * Sends a start whose form asks for documents: a fresh PDF is uploaded for each key, unless the input
 * already names a file for it.
 */
export function startWithFiles(
  url: string,
  token: string | undefined,
  keys: string[],
  send: (files: Record<string, string>) => request.Test,
): StartRequest {
  const run = async (): Promise<request.Response> => {
    const files: Record<string, string> = {};
    for (const key of keys) files[key] = await uploadPdf(url, token);
    return send(files);
  };
  return {
    then: (resolved, rejected) => run().then(resolved, rejected),
    expect: async status => {
      const res = await run();
      if (res.status !== status) {
        throw new Error(`expected ${status}, got ${res.status}: ${res.text}`);
      }
      return res;
    },
  };
}

/** What the published `counter-deposit` form asks about the money besides the account and the amount. */
export const PAYER = {
  payerName: 'Lê Văn Nộp',
  payerIdNumber: '079203004567',
  fundsSource: 'savings',
};

/**
 * The cash count a teller would send with an amount. An amount that is not a multiple of 1.000 cannot
 * be counted and is refused by the server, as at a real counter. An amount the form refuses anyway
 * gets a placeholder, so a test of that refusal sees only the amount's error.
 */
export function cashOf(amount: string): string {
  return /^[1-9][0-9]{0,17}$/.test(amount) ? cashCountOf(BigInt(amount)) : '1000:1';
}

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
  options: {
    key?: string;
    headers?: Record<string, string>;
    /** `false` sends the start alone, for a caller that is refused before any form is read. */
    attach?: boolean;
  } = {},
): StartRequest {
  const key = options.key ?? randomUUID();
  const documents = options.attach === false ? [] : ['depositSlip', 'fundsDocument'];
  return startWithFiles(url, token, documents, files => {
    const req = request(url)
      .post('/v1/workflows/counter-deposit/start')
      .set('Idempotency-Key', key);
    if (token !== undefined) req.set('Authorization', `Bearer ${token}`);
    if (options.headers) req.set(options.headers);
    return req.send({
      input: { accountNumber, amount, cashCount: cashOf(amount), ...PAYER, ...files },
    });
  });
}
