import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import {
  asUser,
  customerWithAccount,
  deposit,
  E2E_PIN,
  freshSub,
  signIn,
  tokenFor,
} from './support';

test('ADR-17: the operator makes a donation account; customers see it under Quỹ, read only', async ({
  page,
  browser,
  request,
}) => {
  const fundName = `Quỹ Thử ${randomUUID().slice(0, 4).replace(/[0-9]/g, 'A')}`;
  const fund = await customerWithAccount(request, fundName);
  const donor = await customerWithAccount(request, 'Nguyễn Văn Ủng Hộ');
  await deposit(request, donor.accountId, '1000000');

  // The operator turns it on, with a reason.
  await signIn(page, 'operator', freshSub('operator'));
  await page.getByLabel('Tên khách, số tài khoản hoặc mã tài khoản').fill(fund.accountNumber);
  await page.getByRole('button', { name: 'Tìm' }).click();
  const row = page.getByTestId('operator-account-row');
  await expect(row).toHaveCount(1);
  await row.getByTestId('donation-toggle').click();
  const panel = page.getByTestId('donation-panel');
  await expect(panel.getByRole('button', { name: 'Xác nhận bật' })).toBeDisabled();
  await panel.getByLabel('Lý do').fill('Quỹ báo trước buổi kêu gọi');
  await panel.getByRole('button', { name: 'Xác nhận bật' }).click();
  await expect(row.getByTestId('donation-account')).toHaveText('Nhận ủng hộ');

  // A donation, through the API like any transfer.
  const api = asUser(request, await tokenFor(request, 'customer', donor.sub));
  const sent = await api.post(
    '/v1/transfers',
    {
      fromAccountId: donor.accountId,
      toAccountId: fund.accountId,
      amount: '200000',
      transactionPin: E2E_PIN,
    },
    { 'Idempotency-Key': randomUUID() },
  );
  expect(sent.status()).toBe(201);
  // A second one with a message and the name hidden.
  const hidden = await api.post(
    '/v1/transfers',
    {
      fromAccountId: donor.accountId,
      toAccountId: fund.accountId,
      amount: '50000',
      transactionPin: E2E_PIN,
      message: 'Chúc quỹ đủ sức',
      showName: false,
    },
    { 'Idempotency-Key': randomUUID() },
  );
  expect(hidden.status()).toBe(201);

  // The donor sees the fund under Quỹ, with no donate button, and opens it (own browser session).
  const customer = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  page = await customer.newPage();
  await signIn(page, 'customer', donor.sub);
  await page.getByRole('link', { name: 'Quỹ' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Quỹ');
  const card = page.getByTestId('fund-row').filter({ hasText: fundName });
  await expect(card).toHaveCount(1);
  await expect(card.getByTestId('fund-total')).toContainText('250.000');
  await expect(page.getByRole('button', { name: /ủng hộ/i })).toHaveCount(0);
  await card.click();
  await expect(page.getByTestId('fund-recent')).toContainText('Nguyễn ••• Hộ');
  await expect(page.getByTestId('fund-recent')).not.toContainText('Văn');
  await expect(page.getByTestId('fund-recent')).toContainText('Người ủng hộ ẩn danh');
  await expect(page.getByTestId('fund-recent')).toContainText('“Chúc quỹ đủ sức”');
  // The worker credits the fund about a second after the donor was debited.
  await expect(page.getByTestId('fund-balance')).toContainText('250.000', { timeout: 15000 });

  // Looking the number up for a transfer says it is a donation account.
  await page.goto('/transfer');
  await page.getByLabel('Số tài khoản nhận').fill(fund.accountNumber);
  await page.getByRole('button', { name: 'Kiểm tra' }).click();
  await expect(page.getByTestId('donation-account')).toHaveText('Tài khoản nhận ủng hộ');
  // Every transfer has a note field; only a donation account also asks whether to show the (masked) name.
  await page.getByLabel('Số tiền (đồng)').fill('10000');
  await page.getByLabel('Nội dung chuyển khoản').fill('Thêm một chút');
  await expect(page.getByText('Hiện tên tôi ở trang của quỹ, đã che:')).toContainText(
    'Nguyễn ••• Hộ',
  );
  await page.getByRole('checkbox').uncheck();
  await page.getByRole('button', { name: 'Tiếp tục' }).click();
  await expect(page.getByTestId('confirm-message')).toHaveText('Thêm một chút');
  await expect(page.getByTestId('confirm-display-name')).toHaveText('Người ủng hộ ẩn danh');
  await customer.close();
});
