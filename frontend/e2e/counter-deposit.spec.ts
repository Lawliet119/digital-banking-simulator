import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { asUser, customerWithAccount, freshSub, signIn, tokenFor, type Customer } from './support';

/** A staff member of this kind: the token request registers them in `staff_directory`. */
async function staff(request: APIRequestContext, kind: 'maker' | 'checker') {
  const sub = freshSub('operator');
  await tokenFor(request, 'operator', sub, kind);
  return { sub, email: `${sub}@dbs.local` };
}

async function balances(request: APIRequestContext, owner: Customer) {
  const api = asUser(request, await tokenFor(request, 'customer', owner.sub));
  const accounts = (await (await api.get('/v1/accounts')).json()) as { balance: string }[];
  return accounts.map(account => account.balance);
}

async function openForm(page: Page, accountNumber: string, amount: string) {
  await page.goto('/workflow/start');
  await page.getByTestId('flow-card').filter({ hasText: 'Nạp tiền' }).click();
  await expect(page).toHaveURL(/\/workflow\/start\/counter-deposit$/);
  await page.getByLabel('Số tài khoản').fill(accountNumber);
  await page.getByLabel('Số tiền (₫)').fill(amount);
  const notes = BigInt(amount.replace(/\./g, '')) / 500_000n;
  await page.getByLabel('Số tờ 500.000 ₫').fill(notes.toString());
  await page.getByLabel('Họ tên người nộp').fill('Đỗ Văn Nộp');
  await page.getByLabel('CCCD người nộp').fill('079203004567');
  await attach(page, 'Giấy nộp tiền có chữ ký', 'giay-nop-tien.pdf');
}

/** Picks a small PDF in a file field and waits for its upload to finish. */
async function attach(page: Page, label: string, name: string) {
  const uploaded = page.waitForResponse(
    res => res.url().endsWith('/v1/workflow-files') && res.status() === 201,
  );
  await page.getByLabel(label).setInputFiles({
    name,
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.4\ne2e\n%%EOF'),
  });
  await uploaded;
}

test('counter deposit: a maker pays in below the threshold through Start Flow', async ({
  page,
  request,
}) => {
  const owner = await customerWithAccount(request, 'Bùi Nhận Nạp');
  const maker = await staff(request, 'maker');
  await signIn(page, 'operator', maker.sub);
  await openForm(page, owner.accountNumber, '3.000.000');
  // A count that does not add up cannot be sent.
  await page.getByLabel('Số tờ 1.000 ₫').fill('1');
  await expect(page.getByTestId('cash-total')).toHaveText('3.001.000 ₫');
  await expect(page.getByRole('button', { name: 'Bắt đầu' })).toBeDisabled();
  await page.getByLabel('Số tờ 1.000 ₫').fill('');
  await page.getByRole('button', { name: 'Bắt đầu' }).click();
  await expect(page).toHaveURL(/\/workflow\/runs\/[0-9a-f-]{36}$/);
  await expect.poll(() => balances(request, owner)).toEqual(['3000000']);
});

test('counter deposit: above the threshold the money waits for the checker, who approves in My Tasks', async ({
  page,
  browser,
  request,
}) => {
  test.slow(); // two signed-in staff, each token from a fresh CLI process
  const owner = await customerWithAccount(request, 'Trịnh Chờ Duyệt');
  const maker = await staff(request, 'maker');
  const checker = await staff(request, 'checker');
  await signIn(page, 'operator', maker.sub);
  await openForm(page, owner.accountNumber, '150.000.000');
  await page.getByLabel('Nguồn tiền', { exact: true }).selectOption({ label: 'Tiền tiết kiệm' });
  await attach(page, 'Chứng từ nguồn tiền', 'sao-ke.pdf');
  await page.getByLabel('Người duyệt').selectOption({ label: checker.email });
  await page.getByRole('button', { name: 'Bắt đầu' }).click();
  await expect(page).toHaveURL(/\/workflow\/runs\/[0-9a-f-]{36}$/);
  expect(await balances(request, owner)).toEqual(['0']);

  const desk = await (await browser.newContext()).newPage();
  await signIn(desk, 'operator', checker.sub);
  await desk.goto('/workflow/tasks');
  await desk.getByTestId('task-row').filter({ hasText: maker.email }).click();
  await expect(desk.getByText(owner.accountNumber)).toBeVisible();
  await expect(desk.getByText('079203004567')).toBeVisible();
  await expect(desk.getByTestId('cash-total')).toHaveText('150.000.000 ₫');
  await expect(desk.getByTestId('cash-count').locator('input')).toHaveCount(0);
  await expect(desk.getByTestId('review-balance')).toBeVisible();
  const download = desk.waitForEvent('download');
  await desk.getByRole('button', { name: 'giay-nop-tien.pdf' }).click();
  expect((await download).suggestedFilename()).toBe('giay-nop-tien.pdf');
  await desk.getByRole('button', { name: 'Duyệt', exact: true }).click();
  await expect(desk).toHaveURL(/\/workflow\/tasks$/);
  await expect.poll(() => balances(request, owner)).toEqual(['150000000']);
});
