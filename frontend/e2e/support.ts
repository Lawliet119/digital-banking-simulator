import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { sampleCardQr } from '../dev/id-card-qr';

export type Role = 'customer' | 'operator' | 'auditor' | 'admin';

/** A fresh subject per test, so nothing from an earlier run matters. */
export const freshSub = (role: Role) => `e2e-${role}-${randomUUID().slice(0, 8)}`;

/** A token from the dev server, the same one the sign-in screen gets. */
export async function tokenFor(
  request: APIRequestContext,
  role: Role,
  sub: string,
  kind?: 'maker' | 'checker',
) {
  const staff = kind ? `&kind=${kind}` : '';
  const response = await request.get(`/__dev-auth/token?role=${role}&sub=${sub}${staff}`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { token: string }).token;
}

/** Calls the API through the dev server's proxy with a bearer token. */
export function asUser(request: APIRequestContext, token: string) {
  const headers = { Authorization: `Bearer ${token}` };
  return {
    get: (path: string) => request.get(path, { headers }),
    post: (path: string, data: unknown, extra: Record<string, string> = {}) =>
      request.post(path, { headers: { ...headers, ...extra }, data }),
  };
}

export interface Customer {
  sub: string;
  fullName: string;
  accountId: string;
  accountNumber: string;
}

/** The transaction PIN (ADR-18) every made-up customer here signs up with. */
export const E2E_PIN = '482915';

/** The sign-up body for a made-up person: a new ID card QR (random number), a phone and the PIN. */
export function signUpBody(fullName: string) {
  return {
    idCardQr: sampleCardQr({ fullName, dateOfBirth: '1990-06-15', gender: 'FEMALE' }),
    phoneNumber: '0912345678',
    transactionPin: E2E_PIN,
  };
}

/** Presses "Chuyển" on the confirm step and types the PIN in the dialog; the sixth digit sends it. */
export async function confirmWithPin(page: Page, pin: string = E2E_PIN) {
  await page.getByRole('button', { name: 'Chuyển', exact: true }).click();
  await page.getByTestId('confirm-pin').fill(pin);
}

/** A customer with a profile and one CHECKING account, made through the API. */
export async function customerWithAccount(
  request: APIRequestContext,
  fullName: string,
): Promise<Customer> {
  const sub = freshSub('customer');
  const api = asUser(request, await tokenFor(request, 'customer', sub));
  expect((await api.post('/v1/customers/me', signUpBody(fullName))).status()).toBe(200);
  const opened = await api.post('/v1/accounts', { type: 'CHECKING' });
  expect(opened.status()).toBe(201);
  const body = (await opened.json()) as { id: string; accountNumber: string };
  return { sub, fullName, accountId: body.id, accountNumber: body.accountNumber };
}

/** The fewest notes that add up to an amount that is a multiple of 1.000. */
function cashCountOf(amount: string) {
  let left = BigInt(amount);
  return [500000n, 200000n, 100000n, 50000n, 20000n, 10000n, 5000n, 2000n, 1000n]
    .flatMap(note => {
      const count = left / note;
      left %= note;
      return count > 0n ? [`${note}:${count}`] : [];
    })
    .join(',');
}

/** A counter cash-in below the approval threshold: a fresh maker starts `counter-deposit` (ADR-25). */
export async function deposit(
  request: APIRequestContext,
  account: Pick<Customer, 'accountNumber'>,
  amount: string,
) {
  const token = await tokenFor(request, 'operator', freshSub('operator'), 'maker');
  const api = asUser(request, token);
  const slip = await request.post('/v1/workflow-files', {
    headers: { Authorization: `Bearer ${token}` },
    multipart: {
      file: {
        name: 'giay-nop-tien.pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from('%PDF-1.4\ne2e\n%%EOF'),
      },
    },
  });
  expect(slip.status()).toBe(201);
  const { id: depositSlip } = (await slip.json()) as { id: string };
  const response = await api.post(
    '/v1/workflows/counter-deposit/start',
    {
      input: {
        accountNumber: account.accountNumber,
        amount,
        cashCount: cashCountOf(amount),
        payerName: 'Người nộp e2e',
        payerIdNumber: '000000000000',
        depositSlip,
      },
    },
    { 'Idempotency-Key': randomUUID() },
  );
  expect(response.status()).toBe(202);
  expect(((await response.json()) as { status: string }).status).toBe('COMPLETED');
}

/** Signs in through the sign-in screen. */
export async function signIn(page: Page, role: Role, sub: string) {
  const labels = {
    customer: 'Khách hàng',
    operator: 'Nhân viên',
    auditor: 'Kiểm toán viên',
    admin: 'Quản trị viên',
  };
  await page.goto('/login');
  await page.getByLabel(labels[role]).check();
  await page.getByLabel('Mã người dùng (sub)').fill(sub);
  await page.getByRole('button', { name: 'Đăng nhập' }).click();
  await expect(page).not.toHaveURL(/\/login$/);
}

/** An operator of this kind: the token request registers them in `staff_directory`. */
export async function staffMember(request: APIRequestContext, kind: 'maker' | 'checker') {
  const sub = freshSub('operator');
  const api = asUser(request, await tokenFor(request, 'operator', sub, kind));
  const me = await api.get('/v1/identity/me');
  expect(me.status()).toBe(200);
  const { userId } = (await me.json()) as { userId: string };
  return { sub, api, userId, email: `${sub}@dbs.local` };
}

/**
 * Locks the account for review the way the product does (ADR-26): a fresh maker starts `fraud-review` and
 * names a fresh checker, who can then make the lock permanent or lift it.
 */
export async function reviewLock(
  request: APIRequestContext,
  account: Pick<Customer, 'accountNumber'>,
) {
  const maker = await staffMember(request, 'maker');
  const checker = await staffMember(request, 'checker');
  const started = await maker.api.post(
    '/v1/workflows/fraud-review/start',
    { input: { accountNumber: account.accountNumber, checker: checker.userId, reason: 'other' } },
    { 'Idempotency-Key': randomUUID() },
  );
  expect(started.status()).toBe(202);
  const { instanceId, status } = (await started.json()) as { instanceId: string; status: string };
  expect(status).toBe('WAITING');
  // The lock revoked the sessions issued up to this second: a sign-in in the next second passes.
  await new Promise(resolve => setTimeout(resolve, 1100));
  const decide = async (decision: 'approved' | 'rejected') => {
    const list = await checker.api.get('/v1/workflow-tasks?status=open');
    expect(list.status()).toBe(200);
    const task = ((await list.json()) as { id: string; instanceId: string }[]).find(
      item => item.instanceId === instanceId,
    );
    expect(task).toBeDefined();
    const res = await checker.api.post(`/v1/workflow-tasks/${task?.id}/decide`, {
      decision,
      note: 'Đã kiểm tra (e2e)',
    });
    expect(res.status()).toBe(200);
  };
  return { maker, checker, confirm: () => decide('approved'), release: () => decide('rejected') };
}

/** ADR-27: the code of the newest mail to this customer; `AUTH_MODE=local` writes mails to files. */
export async function mailedCode(sub: string): Promise<string> {
  const directory = process.env.DBS_MAIL_DIR ?? '../backend/.local-mail';
  const read = async () => {
    const names = (await readdir(directory).catch(() => [] as string[])).sort().reverse();
    for (const name of names) {
      const mail = await readFile(join(directory, name), 'utf8');
      if (mail.startsWith(`To: ${sub}@local.test\n`)) return mail.match(/\b\d{6}\b/)?.[0];
    }
    return undefined;
  };
  await expect.poll(read).toBeDefined();
  return (await read()) as string;
}

/** A decided step keeps its page: read only, beside the progress of the run. */
export async function expectSent(page: Page) {
  await expect(page.getByRole('link', { name: 'Về My Tasks' })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Tiến độ' })).toBeVisible();
}
