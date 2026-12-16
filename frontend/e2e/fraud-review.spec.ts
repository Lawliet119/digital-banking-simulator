import { expect, test, type Browser, type Page } from '@playwright/test';
import { customerWithAccount, signIn, staffMember, type Customer } from './support';

/**
 * TC-FR-40 (ADR-26), the whole loop on the real stack: a maker locks an account for review from the account
 * search, the checker named at the start lifts the lock once and makes it permanent the second time, and the
 * customer's app says which of the two it is.
 */
async function newPage(browser: Browser): Promise<Page> {
  return (await browser.newContext()).newPage();
}

async function startReview(page: Page, owner: Customer, checkerEmail: string) {
  await page.goto('/operator/accounts');
  await page.getByLabel('Tên khách, số tài khoản hoặc mã tài khoản').fill(owner.accountNumber);
  await page.getByRole('button', { name: 'Tìm' }).click();
  await page.getByRole('link', { name: 'Khóa xem xét' }).click();
  await expect(page).toHaveURL(/\/workflow\/start\/fraud-review\?accountNumber=\d{12}$/);
  await expect(page.getByLabel('Số tài khoản')).toHaveValue(owner.accountNumber);
  await page.getByLabel('Lý do').selectOption({ label: 'Khác' });
  await page.getByLabel('Người quyết định').selectOption({ label: checkerEmail });
  await page.getByRole('button', { name: 'Bắt đầu' }).click();
  await expect(page).toHaveURL(/\/workflow\/runs\/[0-9a-f-]{36}$/);
  // The lock revoked the sessions issued up to this second.
  await page.waitForTimeout(1100);
}

async function openTask(page: Page, owner: Customer, makerEmail: string) {
  await page.goto('/workflow/tasks');
  await page.getByTestId('task-row').filter({ hasText: makerEmail }).first().click();
  await expect(page.getByText(owner.accountNumber)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Khóa thật', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Bỏ khóa', exact: true })).toBeVisible();
}

async function decide(page: Page, label: 'Khóa thật' | 'Bỏ khóa') {
  const button = page.getByRole('button', { name: label, exact: true });
  if (label === 'Khóa thật') {
    // Making the lock permanent needs a note; lifting it does not.
    await expect(button).toBeDisabled();
    await page.getByLabel('Ghi chú').fill('Đã đối chiếu sao kê');
  }
  await button.click();
  await expect(page).toHaveURL(/\/workflow\/tasks$/);
}

test('TC-FR-40 maker locks for review, checker lifts it, then makes a second lock permanent', async ({
  browser,
  request,
}) => {
  test.slow();
  const owner = await customerWithAccount(request, 'Lý Bị Xem Xét');
  const maker = await staffMember(request, 'maker');
  const checker = await staffMember(request, 'checker');
  const desk = await newPage(browser);
  await signIn(desk, 'operator', maker.sub);
  const review = await newPage(browser);
  await signIn(review, 'operator', checker.sub);

  await startReview(desk, owner, checker.email);
  let customer = await newPage(browser);
  await signIn(customer, 'customer', owner.sub);
  const screen = () => customer.getByTestId('suspended');
  await expect(screen()).toContainText('Tài khoản đang được xem xét');

  await openTask(review, owner, maker.email);
  await decide(review, 'Bỏ khóa');
  await customer.context().close();
  customer = await newPage(browser);
  await signIn(customer, 'customer', owner.sub);
  await expect(customer.getByTestId('account-row')).toHaveCount(1);
  await expect(screen()).toHaveCount(0);

  await startReview(desk, owner, checker.email);
  await openTask(review, owner, maker.email);
  await decide(review, 'Khóa thật');
  await customer.context().close();
  customer = await newPage(browser);
  await signIn(customer, 'customer', owner.sub);
  await expect(screen()).toContainText('Tài khoản đã bị khóa');
  await expect(screen()).not.toContainText(/xem xét|điều tra|gian lận|CONFIRMED/i);

  // Nothing on the staff side offers to open it again, or to lock it again.
  await desk.goto('/operator/accounts');
  await desk.getByLabel('Tên khách, số tài khoản hoặc mã tài khoản').fill(owner.accountNumber);
  await desk.getByRole('button', { name: 'Tìm' }).click();
  const row = desk.getByTestId('operator-account-row');
  await expect(row.getByTestId('account-status')).toHaveText('Bị khóa');
  await expect(row.getByRole('button', { name: /khóa/i })).toHaveCount(0);
  await expect(row.getByRole('link', { name: /khóa/i })).toHaveCount(0);
});
