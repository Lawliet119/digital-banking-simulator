import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import {
  asUser,
  customerWithAccount,
  deposit,
  E2E_PIN,
  signIn,
  tokenFor,
  type Customer,
} from './support';

/**
 * TC-DS-50 (ADR-28), a request about a transfer on the real stack: the customer presses "Tra soát", a maker
 * investigates, a checker concludes, the maker answers, and the customer reads the reply.
 */
async function newPage(browser: Browser): Promise<Page> {
  return (await browser.newContext()).newPage();
}

/**
 * The steps go to the staff with the least open work, then by email. This one is new (no work) and sorts
 * before every other, those of earlier runs included, so the test knows whom the request goes to.
 */
async function first(request: APIRequestContext, kind: 'maker' | 'checker') {
  const sub = `0-${1e13 - Date.now()}-${randomUUID().slice(0, 4)}`;
  const api = asUser(request, await tokenFor(request, 'operator', sub, kind));
  expect((await api.get('/v1/identity/me')).status()).toBe(200);
  return sub;
}

async function send(request: APIRequestContext, from: Customer, to: Customer, amount: string) {
  const api = asUser(request, await tokenFor(request, 'customer', from.sub));
  const res = await api.post(
    '/v1/transfers',
    { fromAccountId: from.accountId, toAccountId: to.accountId, amount, transactionPin: E2E_PIN },
    { 'Idempotency-Key': randomUUID() },
  );
  expect(res.status()).toBe(201);
  return ((await res.json()) as { transferId: string }).transferId;
}

async function openTask(page: Page, title: string) {
  await page.goto('/workflow/tasks');
  await page.getByTestId('task-row').filter({ hasText: title }).click();
}

test('TC-DS-50 the customer asks, staff investigate and conclude, the customer reads the reply', async ({
  browser,
  request,
}) => {
  test.slow(); // several tokens, each from a fresh CLI process
  const sender = await customerWithAccount(request, 'Nguyễn Gửi');
  const receiver = await customerWithAccount(request, 'Trần Thị Nhận');
  await deposit(request, sender, '1000000');
  const transferId = await send(request, sender, receiver, '50000');
  const maker = await first(request, 'maker');
  const checker = await first(request, 'checker');

  const app = await newPage(browser);
  await signIn(app, 'customer', sender.sub);
  await app.goto(`/transfers/${transferId}`);
  await app.getByRole('button', { name: 'Tra soát' }).click();
  await app.getByLabel('Lý do').selectOption({ label: 'Chuyển nhầm người nhận' });
  await app.getByLabel('Mô tả').fill('Chuyển nhầm sang tài khoản khác');
  await app.getByLabel('Tệp đính kèm').setInputFiles({
    name: 'sao-ke.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.4\ne2e\n%%EOF'),
  });
  await app.getByRole('button', { name: 'Gửi', exact: true }).click();
  await expect(app.getByTestId('dispute-status')).toHaveText('Đang tra soát');
  await expect(app.getByRole('button', { name: 'Tra soát' })).toHaveCount(0);

  const desk = await newPage(browser);
  await signIn(desk, 'operator', maker);
  await openTask(desk, 'Điều tra');
  await expect(desk.getByTestId('task-recipient')).toContainText('Trần ••• Nhận');
  await expect(desk.getByRole('button', { name: 'Từ chối' })).toHaveCount(0);
  await desk.getByLabel('Kết quả điều tra').fill('Đúng là chuyển nhầm');
  await desk.getByLabel('Đề xuất xử lý').fill('Liên hệ người nhận');
  await desk.getByRole('button', { name: 'Hoàn tất', exact: true }).click();
  await expect(desk).toHaveURL(/\/workflow\/tasks$/);
  await openTask(desk, 'Liên hệ người nhận');
  await desk.getByLabel('Phản hồi của người nhận').selectOption({ label: 'Đồng ý hoàn trả' });
  await desk.getByRole('button', { name: 'Hoàn tất', exact: true }).click();
  await expect(desk).toHaveURL(/\/workflow\/tasks$/);

  const review = await newPage(browser);
  await signIn(review, 'operator', checker);
  await openTask(review, 'Kết luận');
  await expect(review.getByText('Đúng là chuyển nhầm')).toBeVisible();
  await review.getByLabel('Ghi chú').fill('Đồng ý với đề xuất');
  await review.getByRole('button', { name: 'Đồng ý', exact: true }).click();
  await expect(review).toHaveURL(/\/workflow\/tasks$/);

  await openTask(desk, 'Trả lời khách');
  await desk.getByLabel('Nội dung trả lời khách').fill('Người nhận đồng ý hoàn trả');
  await desk.getByRole('button', { name: 'Gửi trả lời' }).click();
  await expect(desk).toHaveURL(/\/workflow\/tasks$/);

  await app.reload();
  await expect(app.getByTestId('dispute-status')).toHaveText('Đã trả lời');
  await expect(app.getByTestId('dispute-reply')).toHaveText('Người nhận đồng ý hoàn trả');
  await expect(app.getByTestId('dispute')).not.toContainText('Đúng là chuyển nhầm');
});
