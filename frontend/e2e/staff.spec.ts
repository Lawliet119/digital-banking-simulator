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

test('stage F: the operator finds an account by number, locks it with a reason, then unlocks it', async ({
  page,
  request,
}) => {
  const owner = await customerWithAccount(request, 'Ngô Bị Khóa');
  await signIn(page, 'operator', freshSub('operator'));
  await expect(page).toHaveURL(/\/operator\/accounts$/);
  await page.getByLabel('Tên khách, số tài khoản hoặc mã tài khoản').fill(owner.accountNumber);
  await page.getByRole('button', { name: 'Tìm' }).click();

  const row = page.getByTestId('operator-account-row');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('Ngô Bị Khóa');
  await expect(row.getByTestId('account-status')).toHaveText('Hoạt động');
  await row.getByRole('button', { name: 'Khóa' }).click();
  const panel = page.getByTestId('lock-panel');
  await expect(panel.getByRole('button', { name: 'Xác nhận khóa' })).toBeDisabled();
  await panel.getByLabel('Lý do').selectOption('CUSTOMER_REQUEST');
  await panel.getByLabel('Ghi chú').fill('Khách báo mất điện thoại');
  await panel.getByRole('button', { name: 'Xác nhận khóa' }).click();
  await expect(row.getByTestId('account-status')).toHaveText('Bị khóa');

  await row.getByRole('button', { name: 'Mở khóa' }).click();
  await panel.getByLabel('Lý do').fill('Khách đã xác minh');
  await panel.getByRole('button', { name: 'Xác nhận mở khóa' }).click();
  await expect(row.getByTestId('account-status')).toHaveText('Hoạt động');
});

test('stage F: the operator deposits at the counter and the customer sees the money', async ({
  page,
  request,
}) => {
  const owner = await customerWithAccount(request, 'Bùi Nhận Nạp');
  await signIn(page, 'operator', freshSub('operator'));
  await page.getByRole('link', { name: 'Nạp tiền' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Nạp tiền tại quầy');
  await page.getByLabel('Số tài khoản', { exact: true }).fill(owner.accountNumber);
  await page.getByRole('button', { name: 'Tìm' }).click();
  await expect(page.getByTestId('deposit-owner')).toHaveText('Bùi Nhận Nạp');
  await page.getByLabel('Số tiền (đồng)').fill('3.000.000');
  await page.getByRole('button', { name: 'Nạp tiền' }).click();
  await expect(page.getByTestId('deposit-done')).toContainText('3.000.000 ₫');

  const customer = asUser(request, await tokenFor(request, 'customer', owner.sub));
  const accounts = (await (await customer.get('/v1/accounts')).json()) as { balance: string }[];
  expect(accounts.map(account => account.balance)).toEqual(['3000000']);
});

test('stage F: the auditor pastes the correlation id of a transfer and sees its audit rows', async ({
  page,
  request,
}) => {
  const sender = await customerWithAccount(request, 'Kiểm Gửi');
  const receiver = await customerWithAccount(request, 'Kiểm Nhận');
  await deposit(request, sender.accountId, '200000');
  const customer = asUser(request, await tokenFor(request, 'customer', sender.sub));
  const sent = await customer.post(
    '/v1/transfers',
    {
      fromAccountId: sender.accountId,
      toAccountId: receiver.accountId,
      amount: '50000',
      transactionPin: E2E_PIN,
    },
    { 'Idempotency-Key': crypto.randomUUID() },
  );
  expect(sent.status()).toBe(201);
  const correlationId = sent.headers()['x-correlation-id'] ?? '';
  expect(correlationId).not.toBe('');

  await signIn(page, 'auditor', freshSub('auditor'));
  await expect(page).toHaveURL(/\/audit$/);
  await page.getByLabel('Mã truy vết (correlationId)').fill(correlationId);
  await page.getByRole('button', { name: 'Tra cứu' }).click();
  const rows = page.getByTestId('audit-row');
  await expect(rows.first()).toBeVisible();
  await expect(rows.filter({ hasText: 'Chuyển tiền' }).first()).toBeVisible();
  // Read-only: the auditor's screen has no button that changes anything (filter chips are toggles).
  await expect(
    page
      .getByRole('button', { name: /Khóa|Nạp|Chuyển|Lưu|Gửi/ })
      .and(page.locator(':not([aria-pressed])')),
  ).toHaveCount(0);
});

test('the auditor opens on the last hour, copies a full trace code, and filters by code, actor, account and outcome', async ({
  page,
  context,
  request,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const sender = await customerWithAccount(request, 'Soát Gửi');
  const receiver = await customerWithAccount(request, 'Soát Nhận');
  await deposit(request, sender.accountId, '200000');
  const customer = asUser(request, await tokenFor(request, 'customer', sender.sub));
  const send = (amount: string) =>
    customer.post(
      '/v1/transfers',
      {
        fromAccountId: sender.accountId,
        toAccountId: receiver.accountId,
        amount,
        transactionPin: E2E_PIN,
      },
      { 'Idempotency-Key': crypto.randomUUID() },
    );
  const sent = await send('50000');
  expect(sent.status()).toBe(201);
  expect((await send('900000')).status()).toBe(422); // not enough money: a REJECTED record
  const correlationId = sent.headers()['x-correlation-id'] ?? '';

  await signIn(page, 'auditor', freshSub('auditor'));
  const rows = page.getByTestId('audit-row');
  await expect(rows.first()).toBeVisible(); // nothing was pressed

  await page.getByLabel('Số tài khoản').fill(receiver.accountNumber);
  await page.getByRole('combobox', { name: 'Hành động' }).selectOption({ label: 'Chuyển tiền' });
  await page.getByRole('button', { name: 'Tra cứu' }).click();
  await expect(rows).toHaveCount(2);
  await page.getByRole('combobox', { name: 'Kết quả' }).selectOption({ label: 'Thành công' });
  await page.getByRole('button', { name: 'Tra cứu' }).click();
  await expect(rows).toHaveCount(1);

  await rows.first().getByRole('button', { name: 'Sao chép mã truy vết' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(correlationId);

  await rows
    .first()
    .getByRole('button', { name: /^Khách hàng · / })
    .click();
  await expect(page.getByRole('combobox', { name: 'Người thực hiện' })).toHaveValue(
    /^[0-9a-f-]{36}$/,
  );
  await expect(rows).toHaveCount(1);

  await rows
    .first()
    .getByRole('button', { name: `${correlationId.slice(0, 8)}…` })
    .click();
  await expect(page.getByLabel('Mã truy vết (correlationId)')).toHaveValue(correlationId);
  await expect(page.locator('tr[data-action="transfer"]').first()).toBeVisible();
});

test('stage F: the admin sees the version in force and the freeze warning on the new-version form', async ({
  page,
}) => {
  await signIn(page, 'admin', freshSub('admin'));
  await expect(page).toHaveURL(/\/admin\/risk-config$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Cấu hình chấm điểm');
  await page.getByRole('link', { name: 'Tạo phiên bản mới' }).click();
  await expect(page.getByTestId('freeze-warning')).toContainText('đóng băng cấu hình');
  await page.getByLabel('Cấu hình (JSON)').fill('[1, 2]');
  await page.getByRole('button', { name: 'Lưu phiên bản mới' }).click();
  await expect(page.getByRole('alert')).toHaveText('Cấu hình phải là một object JSON.');
  await page.getByLabel('Cấu hình (JSON)').fill('{"notARule": true}');
  await page.getByRole('button', { name: 'Lưu phiên bản mới' }).click();
  // The server, not the screen, decides what a valid configuration is.
  await expect(page.getByRole('alert').first()).toBeVisible();
  await expect(page).toHaveURL(/\/admin\/risk-config\/new$/);
});

test('stage F: the fraud flag list loads for an operator and is blocked for a customer', async ({
  page,
  request,
}) => {
  await signIn(page, 'operator', freshSub('operator'));
  await page.getByRole('link', { name: 'Cờ gian lận' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Cờ gian lận');
  await expect(
    page.getByText('Không có cờ nào.').or(page.getByTestId('flag-row').first()),
  ).toBeVisible();

  const customer = await customerWithAccount(request, 'Tò Mò');
  const api = asUser(request, await tokenFor(request, 'customer', customer.sub));
  expect((await api.get('/v1/operator/fraud-flags')).status()).toBe(403);
  expect((await api.get('/v1/operator/graph-alerts')).status()).toBe(403);
  expect((await api.get('/v1/admin/risk-config/ml-models')).status()).toBe(403);
});

test('ML M10: admin views the bundled models and the one in use (read-only), operator views graph alerts', async ({
  page,
}) => {
  await signIn(page, 'admin', freshSub('admin'));
  await expect(page.getByTestId('risk-config-model-marks')).toBeVisible();
  await page.getByRole('link', { name: 'Mô hình ML' }).click();
  await expect(page).toHaveURL(/\/admin\/ml-models$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Mô hình ML rủi ro');
  await expect(page.getByTestId('active-model-id')).toContainText('lgbm-v5-20261205-s20261206');
  const card = page.getByTestId('ml-model-card').filter({
    has: page.getByTestId('ml-model-id').filter({ hasText: 'lgbm-v5-20261205-s20261206' }),
  });
  await expect(card.getByTestId('ml-model-active')).toBeVisible();
  // The one-time holdout of this model (dbs-ml-v5) has not been run yet (BL-462): no holdout block.
  await expect(card.getByTestId('ml-model-holdout')).toHaveCount(0);
  // Read-only: no switch/activate button on the ML models screen.
  await expect(page.getByRole('button', { name: /Chuyển|Kích hoạt|Bật|Đổi/ })).toHaveCount(0);

  await page.getByRole('button', { name: 'Đăng xuất' }).click();
  await signIn(page, 'operator', freshSub('operator'));
  await page.getByRole('link', { name: 'Cảnh báo đồ thị' }).click();
  await expect(page).toHaveURL(/\/operator\/graph-alerts$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Cảnh báo đồ thị');
  await expect(
    page.getByText('Không có cảnh báo').or(page.getByTestId('graph-alert-row').first()),
  ).toBeVisible();
});

test('flag queue filters: the boxes send their values, a bad value is refused in the page, clearing resets', async ({
  page,
}) => {
  const seen: URLSearchParams[] = [];
  await page.route('**/v1/operator/fraud-flags/summary', route =>
    route.fulfill({ json: { open: 7, confirmedFraud: 2, falsePositive: 3 } }),
  );
  await page.route('**/v1/operator/graph-alerts?**', route =>
    route.fulfill({
      json: { items: [], nextCursor: null, counts: { open: 4, reviewed: 0, dismissed: 0 } },
    }),
  );
  await page.route('**/v1/operator/fraud-flags?**', route => {
    seen.push(new URL(route.request().url()).searchParams);
    return route.fulfill({ json: { items: [], nextCursor: null } });
  });
  await signIn(page, 'operator', freshSub('operator'));
  await page.goto('/operator/fraud-flags');
  await expect(page.getByText('Không có cờ nào.')).toBeVisible();
  expect([...(seen[0]?.keys() ?? [])].sort()).toEqual(['limit', 'review_status']);

  await page.getByLabel('Từ ngày').fill('2026-12-01');
  await page.getByLabel('Đến ngày').fill('2026-12-05');
  await page.getByLabel('Nguồn').selectOption('DELAYED_ML_V3');
  await page.getByLabel('Từ số tiền').fill('1.000.000');
  await page.getByLabel('Đến số tiền').fill('50000000');
  await page.getByLabel('Tài khoản hoặc tên').fill('1000 0000 0006');
  // Nothing is sent until the filter is applied.
  expect(seen).toHaveLength(1);
  const request = page.waitForRequest(r => r.url().includes('min_amount='));
  await page.getByRole('button', { name: 'Lọc', exact: true }).click();
  const query = new URL((await request).url()).searchParams;
  expect(Object.fromEntries(query)).toMatchObject({
    from: '2026-12-01',
    to: '2026-12-05',
    source: 'DELAYED_ML_V3',
    min_amount: '1000000',
    max_amount: '50000000',
    q: '100000000006',
    review_status: 'OPEN',
  });
  // The four counts are the ones of the whole system, not of the filter.
  await expect(page.getByTestId('count-open')).toHaveText('7');
  await expect(page.getByTestId('count-graph-open')).toHaveText('4');

  // A wrong value is refused in the page and nothing more is sent.
  const sent = seen.length;
  await page.getByLabel('Từ số tiền').fill('1,5');
  await page.getByRole('button', { name: 'Lọc', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('Số tiền không hợp lệ.');
  await page.getByLabel('Từ số tiền').fill('60000000');
  await page.getByRole('button', { name: 'Lọc', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('không được lớn hơn');
  await page.getByLabel('Từ số tiền').fill('');
  await page.getByLabel('Đến ngày').fill('2026-11-30');
  await page.getByRole('button', { name: 'Lọc', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Từ ngày');
  expect(seen).toHaveLength(sent);

  // Clearing empties every box and goes back to the plain list.
  await page.getByRole('button', { name: 'Xóa lọc' }).click();
  await expect(page.getByLabel('Tài khoản hoặc tên')).toHaveValue('');
  await expect(page.getByLabel('Nguồn')).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Xóa lọc' })).toHaveCount(0);
  await expect
    .poll(() => [...(seen[seen.length - 1]?.keys() ?? [])].sort())
    .toEqual(['limit', 'review_status']);
});
