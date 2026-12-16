import { randomUUID } from 'node:crypto';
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

/** A counter cash-in below the approval threshold: a fresh maker starts `counter-deposit` (ADR-25). */
export async function deposit(
  request: APIRequestContext,
  account: Pick<Customer, 'accountNumber'>,
  amount: string,
) {
  const api = asUser(request, await tokenFor(request, 'operator', freshSub('operator'), 'maker'));
  const response = await api.post(
    '/v1/workflows/counter-deposit/start',
    { input: { accountNumber: account.accountNumber, amount } },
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
