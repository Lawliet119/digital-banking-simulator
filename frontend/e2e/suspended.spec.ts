import { expect, test, type APIRequestContext } from '@playwright/test';
import {
  asUser,
  customerWithAccount,
  deposit,
  freshSub,
  signIn,
  tokenFor,
  type Customer,
} from './support';

/**
 * TC-M10-P7-20 (BL-472): what the customer's app does depends on the reason code of the lock. An
 * investigation code suspends the whole app; a lock at the customer's request freezes the account only.
 * The suspension screen never says which reason.
 */
async function lock(request: APIRequestContext, owner: Customer, reason: string) {
  const api = asUser(request, await tokenFor(request, 'operator', freshSub('operator')));
  const res = await api.post(`/v1/operator/accounts/${owner.accountId}/lock`, {
    reason,
    note: 'Ghi chú nội bộ 4417',
  });
  expect(res.status()).toBe(200);
  // The lock revoked the sessions issued up to this second: a sign-in in the next second passes.
  await new Promise(resolve => setTimeout(resolve, 1100));
}

test('TC-M10-P7-20 a CONFIRMED_FRAUD lock suspends the app, a CUSTOMER_REQUEST lock leaves it open with the account LOCKED', async ({
  page,
  request,
}) => {
  const fraud = await customerWithAccount(request, 'Phan Bị Điều Tra');
  await lock(request, fraud, 'CONFIRMED_FRAUD');
  await signIn(page, 'customer', fraud.sub);
  const screen = page.getByTestId('suspended');
  await expect(screen).toBeVisible();
  await expect(screen).not.toContainText(/CONFIRMED|gian lận|4417/i);
  await screen.getByRole('button', { name: 'Quay lại' }).click();
  await expect(page).toHaveURL(/\/login$/);

  const asked = await customerWithAccount(request, 'Hà Tự Khóa');
  await lock(request, asked, 'CUSTOMER_REQUEST');
  await signIn(page, 'customer', asked.sub);
  await expect(page.getByTestId('account-row')).toHaveCount(1);
  await expect(page.getByTestId('suspended')).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText(/CUSTOMER_REQUEST|Khách yêu cầu|4417/);
});

test('TC-M10-P4-20 a suspended customer sees the suspension dialog on every customer URL, with their accounts and balances read only', async ({
  page,
  request,
}) => {
  const owner = await customerWithAccount(request, 'Lục Chỉ Xem');
  await deposit(request, owner.accountId, '750000');
  await lock(request, owner, 'CONFIRMED_FRAUD');
  await signIn(page, 'customer', owner.sub);
  for (const url of [
    '/accounts',
    `/accounts/${owner.accountId}`,
    '/transfer',
    '/funds',
    '/notifications',
    '/profile',
    '/onboarding',
  ]) {
    await page.goto(url);
    const screen = page.getByTestId('suspended');
    await expect(screen, url).toBeVisible();
    await expect(screen.getByTestId('suspended-account'), url).toHaveCount(1);
    await expect(screen.getByTestId('suspended-balance'), url).toContainText('750.000');
    // Read only: the dialog has one button (sign out) and no link; nothing of the app shows behind it.
    await expect(screen.getByRole('button'), url).toHaveCount(1);
    await expect(screen.getByRole('link'), url).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Chuyển tiền' }), url).toHaveCount(0);
  }
});
