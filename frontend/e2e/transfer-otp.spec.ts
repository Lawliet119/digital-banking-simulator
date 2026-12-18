import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import {
  asUser,
  confirmWithPin,
  customerWithAccount,
  deposit,
  E2E_PIN,
  mailedCode,
  signIn,
  tokenFor,
} from './support';

test('ADR-27: a transfer above ten million asks for the emailed code after the PIN', async ({
  page,
  request,
}) => {
  const sender = await customerWithAccount(request, 'Nguyễn Gửi Lớn');
  const receiver = await customerWithAccount(request, 'Trần Thị Nhận');
  await deposit(request, sender, '20000000');

  await signIn(page, 'customer', sender.sub);
  await page.getByRole('link', { name: 'Chuyển tiền', exact: true }).click();
  await page.getByLabel('Số tài khoản nhận').fill(receiver.accountNumber);
  await page.getByRole('button', { name: 'Kiểm tra' }).click();
  await expect(page.getByTestId('recipient')).toBeVisible();
  await page.getByLabel('Số tiền (đồng)').fill('12000000');
  await page.getByRole('button', { name: 'Tiếp tục' }).click();
  await confirmWithPin(page);

  const dialog = page.getByRole('dialog', { name: 'Nhập mã OTP' });
  await expect(dialog).toContainText(`${sender.sub[0]}***@local.test`);
  await expect(dialog.getByRole('button', { name: /Gửi lại mã \(\d+s\)/ })).toBeDisabled();
  if (process.env.DBS_SHOTS) await page.screenshot({ path: `${process.env.DBS_SHOTS}/otp.png` });

  const code = await mailedCode(sender.sub);
  await page.getByTestId('confirm-otp').fill(code === '000000' ? '111111' : '000000');
  await expect(dialog.getByTestId('pin-error')).toContainText('Bạn còn 4 lần thử');
  await expect(dialog.locator('.pin-dots')).toHaveCount(1);
  if (process.env.DBS_SHOTS) {
    await page.screenshot({ path: `${process.env.DBS_SHOTS}/otp-wrong.png` });
  }

  await page.getByTestId('confirm-otp').fill(code);
  await expect(page).toHaveURL(/\/transfers\/[0-9a-f-]{36}$/);
  await expect(page.locator('main')).toContainText('12.000.000');
});

test('ADR-27: splitting a large sum does not avoid the code', async ({ page, request }) => {
  const sender = await customerWithAccount(request, 'Nguyễn Chia Nhỏ');
  const receiver = await customerWithAccount(request, 'Trần Thị Nhận');
  await deposit(request, sender, '30000000');
  const api = asUser(request, await tokenFor(request, 'customer', sender.sub));
  for (let i = 0; i < 2; i++) {
    const sent = await api.post(
      '/v1/transfers',
      {
        fromAccountId: sender.accountId,
        toAccountId: receiver.accountId,
        amount: '9000000',
        transactionPin: E2E_PIN,
      },
      { 'Idempotency-Key': randomUUID() },
    );
    expect(sent.status()).toBe(201);
  }

  await signIn(page, 'customer', sender.sub);
  await page.getByRole('link', { name: 'Chuyển tiền', exact: true }).click();
  await page.getByLabel('Số tài khoản nhận').fill(receiver.accountNumber);
  await page.getByRole('button', { name: 'Kiểm tra' }).click();
  await expect(page.getByTestId('recipient')).toBeVisible();
  await page.getByLabel('Số tiền (đồng)').fill('5000000');
  await page.getByRole('button', { name: 'Tiếp tục' }).click();
  await confirmWithPin(page);

  await expect(page.getByRole('dialog', { name: 'Nhập mã OTP' })).toBeVisible();
  await page.getByTestId('confirm-otp').fill(await mailedCode(sender.sub));
  await expect(page).toHaveURL(/\/transfers\/[0-9a-f-]{36}$/);
});
