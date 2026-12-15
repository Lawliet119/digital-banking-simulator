import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { asUser, customerWithAccount, freshSub, signIn, tokenFor } from './support';

test('maker-checker: a deposit above the threshold waits; the maker cannot approve, another operator can', async ({
  page,
  request,
}) => {
  const owner = await customerWithAccount(request, 'Trịnh Chờ Duyệt');
  const maker = asUser(request, await tokenFor(request, 'operator', freshSub('operator')));
  const filed = await maker.post(
    '/v1/operator/deposits',
    { toAccountId: owner.accountId, amount: '150000000' },
    { 'Idempotency-Key': randomUUID() },
  );
  expect(filed.status()).toBe(202);
  const { approvalId } = (await filed.json()) as { approvalId: string };
  const self = await maker.post(`/v1/operator/approvals/${approvalId}/approve`, {});
  expect(self.status()).toBe(422);

  await signIn(page, 'operator', freshSub('operator'));
  await page.getByRole('link', { name: 'Chờ duyệt' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Chờ duyệt');
  const row = page.getByTestId('approval-row').filter({ hasText: owner.accountNumber });
  await expect(row).toContainText('150.000.000');
  await row.getByRole('button', { name: 'Duyệt' }).click();
  await expect(row.getByTestId('approval-status')).toHaveText('Đã duyệt');

  const customer = asUser(request, await tokenFor(request, 'customer', owner.sub));
  const accounts = (await (await customer.get('/v1/accounts')).json()) as { balance: string }[];
  expect(accounts.map(account => account.balance)).toEqual(['150000000']);
});

test('maker-checker: unlocking a fraud lock files a request instead of unlocking', async ({
  page,
  request,
}) => {
  const owner = await customerWithAccount(request, 'Lạc Khóa Gian');
  const operator = asUser(request, await tokenFor(request, 'operator', freshSub('operator')));
  const locked = await operator.post(`/v1/operator/accounts/${owner.accountId}/lock`, {
    reason: 'CONFIRMED_FRAUD',
  });
  expect(locked.status()).toBe(200);

  await signIn(page, 'operator', freshSub('operator'));
  await page.getByLabel('Tên khách, số tài khoản hoặc mã tài khoản').fill(owner.accountNumber);
  await page.getByRole('button', { name: 'Tìm' }).click();
  const row = page.getByTestId('operator-account-row');
  await row.getByRole('button', { name: 'Mở khóa' }).click();
  const panel = page.getByTestId('lock-panel');
  await panel.getByLabel('Lý do').fill('Khách đã xác minh');
  await panel.getByRole('button', { name: 'Xác nhận mở khóa' }).click();
  await expect(page.getByTestId('unlock-pending')).toBeVisible();
  await expect(row.getByTestId('account-status')).toHaveText('Bị khóa');
});

test('P3: staff screens show the masked name; "Hiện đầy đủ" shows the full name and is audited', async ({
  page,
  request,
}) => {
  const owner = await customerWithAccount(request, 'Vũ Thị Che Tên');
  const operatorSub = freshSub('operator');
  await signIn(page, 'operator', operatorSub);
  await page.getByLabel('Tên khách, số tài khoản hoặc mã tài khoản').fill(owner.accountNumber);
  await page.getByRole('button', { name: 'Tìm' }).click();
  const row = page.getByTestId('operator-account-row');
  await expect(row.getByTestId('owner-name')).toHaveText('Vũ ••• Tên');
  await expect(row).not.toContainText('Thị');
  await row.getByTestId('reveal-button').click();
  await expect(row.getByTestId('owner-name')).toHaveText('Vũ Thị Che Tên');
  await expect(row.getByTestId('reveal-button')).toHaveCount(0);

  const auditor = asUser(request, await tokenFor(request, 'auditor', freshSub('auditor')));
  const found = await auditor.get('/v1/audit/entries?action=pii.reveal&limit=5');
  expect(found.status()).toBe(200);
  expect(JSON.stringify(await found.json())).not.toContain('Che Tên');
});
