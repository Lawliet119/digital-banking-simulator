import { expect, test } from '@playwright/test';
import { customerWithAccount, deposit, reviewLock, signIn } from './support';

/**
 * TC-M10-P7-20 (BL-472, ADR-26): a locked account suspends the whole app of its owner. The dialog says
 * whether the lock is still under review or stands, and never why.
 */
test('TC-M10-P7-20 the suspension dialog says under review until the checker makes the lock permanent', async ({
  page,
  request,
}) => {
  const owner = await customerWithAccount(request, 'Phan Bị Điều Tra');
  const lock = await reviewLock(request, owner);
  await signIn(page, 'customer', owner.sub);
  const screen = page.getByTestId('suspended');
  await expect(screen).toContainText('Tài khoản đang được xem xét');
  await expect(screen).not.toContainText(/CONFIRMED|UNDER_REVIEW|gian lận/i);
  await screen.getByRole('button', { name: 'Quay lại' }).click();
  await expect(page).toHaveURL(/\/login$/);

  await lock.confirm();
  await signIn(page, 'customer', owner.sub);
  await expect(screen).toContainText('Tài khoản đã bị khóa');
  await expect(screen).not.toContainText(/xem xét|điều tra|CONFIRMED|gian lận/i);
});

test('TC-M10-P4-20 a suspended customer sees the suspension dialog on every customer URL, with their accounts and balances read only', async ({
  page,
  request,
}) => {
  const owner = await customerWithAccount(request, 'Lục Chỉ Xem');
  await deposit(request, owner, '750000');
  await reviewLock(request, owner);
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
