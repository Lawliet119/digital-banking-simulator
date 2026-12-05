import { expect, test, type Page } from '@playwright/test';
import { freshSub, signIn } from './support';

/**
 * TC-FLAG-LOCK-20..: the buttons "Khóa tài khoản gửi" / "Khóa tài khoản nhận" on the flag detail open the
 * lock box with the reason `CONFIRMED_FRAUD` filled in; nothing is locked until the staff confirm, and
 * reviewing a flag never locks. The API is replaced here so each case controls the two accounts exactly.
 */
const TRANSFER_ID = '5e3a0cbf-4f6d-4c79-8a21-8d9f1e3c4a66';
const FROM_ID = '8b3609fb-96a7-434b-a7ba-2ba171955e6d';
const TO_ID = 'bf9c3419-51ff-4e55-b03c-3296f0419c03';
const DETAIL = `**/v1/operator/fraud-flags/${TRANSFER_ID}`;

const FLAG = {
  transferId: TRANSFER_ID,
  fromAccountId: FROM_ID,
  toAccountId: TO_ID,
  amount: '20000000',
  fromAccountNumber: '100000000006',
  fromOwnerName: 'Lê Hoàng An',
  toAccountNumber: '100000000007',
  toOwnerName: 'Phạm Thanh Bình',
  fromAccountStatus: 'ACTIVE',
  toAccountStatus: 'ACTIVE',
  sameOwner: false,
  score: 65,
  riskLevel: 'MEDIUM',
  reviewStatus: 'OPEN',
  ruleSetVersion: 3,
  source: 'RULES',
  createdAt: '2026-11-20T02:30:00.000000Z',
  decidedAt: '2026-11-20T02:30:00.000000Z',
  hits: [{ ruleId: 'R3', weight: 35, explanation: 'Tài khoản mới chuyển số tiền lớn' }],
  ml: null,
  delayedMl: null,
  marks: [],
  caseState: null,
  relatedGraphAlerts: [],
  recentTransactions: [],
};

/** Serves the detail from `state.flag`, and records every lock, unlock and review call. */
async function mockApi(page: Page, state: { flag: Record<string, unknown> }) {
  const calls: { url: string; body: unknown }[] = [];
  let detailGets = 0;
  await page.route(DETAIL, route => {
    detailGets += 1;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(state.flag),
    });
  });
  await page.route(`**/v1/operator/fraud-flags/${TRANSFER_ID}/review`, route => {
    calls.push({ url: route.request().url(), body: route.request().postDataJSON() });
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ transferId: TRANSFER_ID, reviewStatus: 'CONFIRMED_FRAUD' }),
    });
  });
  await page.route('**/v1/operator/accounts/*/lock', route => {
    calls.push({ url: route.request().url(), body: route.request().postDataJSON() });
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: FROM_ID,
        type: 'CHECKING',
        status: 'LOCKED',
        updatedAt: '2026-12-05T00:00:00.000Z',
      }),
    });
  });
  return { calls, detailGets: () => detailGets };
}

async function open(page: Page) {
  await signIn(page, 'operator', freshSub('operator'));
  await page.goto(`/operator/fraud-flags/${TRANSFER_ID}`);
  await expect(page.getByTestId('flag-score')).toHaveText('65');
}

test('TC-FLAG-LOCK-20: two active accounts of two customers show both buttons, nothing is locked yet', async ({
  page,
}) => {
  const api = await mockApi(page, { flag: FLAG });
  await open(page);
  await expect(page.getByRole('button', { name: 'Khóa tài khoản gửi' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Khóa tài khoản nhận' })).toBeVisible();
  await expect(page.getByTestId('lock-panel')).toHaveCount(0);
  expect(api.calls).toEqual([]);
});

test('TC-FLAG-LOCK-21: the sender button opens the lock box with CONFIRMED_FRAUD and sends nothing by itself', async ({
  page,
}) => {
  const api = await mockApi(page, { flag: FLAG });
  await open(page);
  await page.getByRole('button', { name: 'Khóa tài khoản gửi' }).click();
  const panel = page.getByTestId('lock-panel');
  await expect(panel).toContainText('100000000006');
  await expect(panel.getByLabel('Lý do (bắt buộc)')).toHaveValue('CONFIRMED_FRAUD');
  await expect(panel.getByRole('button', { name: 'Xác nhận khóa' })).toBeEnabled();
  expect(api.calls).toEqual([]);
  await panel.getByRole('button', { name: 'Hủy' }).click();
  await expect(panel).toHaveCount(0);
  expect(api.calls).toEqual([]);
});

test('TC-FLAG-LOCK-22: confirming locks that account with the reason, then the page is read again', async ({
  page,
}) => {
  const state = { flag: { ...FLAG } as Record<string, unknown> };
  const api = await mockApi(page, state);
  await open(page);
  const before = api.detailGets();
  await page.getByRole('button', { name: 'Khóa tài khoản nhận' }).click();
  const panel = page.getByTestId('lock-panel');
  await expect(panel).toContainText('100000000007');
  state.flag = { ...FLAG, toAccountStatus: 'LOCKED' };
  await panel.getByRole('button', { name: 'Xác nhận khóa' }).click();
  await expect(panel).toHaveCount(0);
  expect(api.calls).toHaveLength(1);
  expect(api.calls[0]?.url).toContain(`/v1/operator/accounts/${TO_ID}/lock`);
  expect(api.calls[0]?.body).toEqual({ reason: 'CONFIRMED_FRAUD' });
  await expect.poll(() => api.detailGets()).toBeGreaterThan(before);
  // The refreshed page shows the state, not a button.
  await expect(page.getByTestId('flag-to-locked')).toHaveText('Bị khóa');
  await expect(page.getByRole('button', { name: 'Khóa tài khoản nhận' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Khóa tài khoản gửi' })).toBeVisible();
});

test('TC-FLAG-LOCK-23: reviewing a flag as fraud never calls the lock endpoint', async ({
  page,
}) => {
  const api = await mockApi(page, { flag: FLAG });
  await open(page);
  await page.getByRole('radio').first().check();
  await page.getByRole('button', { name: 'Gửi review' }).click();
  await expect.poll(() => api.calls.length).toBe(1);
  expect(api.calls[0]?.url).toContain('/review');
  expect(api.calls.filter(call => call.url.includes('/lock'))).toEqual([]);
});

test('TC-FLAG-LOCK-24: a locked account shows its state instead of a button', async ({ page }) => {
  await mockApi(page, { flag: { ...FLAG, fromAccountStatus: 'LOCKED' } });
  await open(page);
  await expect(page.getByTestId('flag-from-locked')).toHaveText('Bị khóa');
  await expect(page.getByRole('button', { name: 'Khóa tài khoản gửi' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Khóa tài khoản nhận' })).toBeVisible();
});

test('TC-FLAG-LOCK-25: the same owner on both sides, or an account with no status, hides that button', async ({
  page,
}) => {
  await mockApi(page, { flag: { ...FLAG, sameOwner: true } });
  await open(page);
  await expect(page.getByRole('button', { name: 'Khóa tài khoản gửi' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Khóa tài khoản nhận' })).toHaveCount(0);
  await page.unroute(DETAIL);
  await page.route(DETAIL, route =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ...FLAG, fromAccountStatus: null }),
    }),
  );
  await page.reload();
  await expect(page.getByTestId('flag-score')).toHaveText('65');
  await expect(page.getByRole('button', { name: 'Khóa tài khoản gửi' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Khóa tài khoản nhận' })).toBeVisible();
});

test('TC-FLAG-LOCK-26: a refused lock (403) shows a short error and keeps the box open', async ({
  page,
}) => {
  await mockApi(page, { flag: FLAG });
  await page.route('**/v1/operator/accounts/*/lock', route =>
    route.fulfill({
      status: 403,
      contentType: 'application/problem+json',
      body: JSON.stringify({
        type: 'about:blank',
        title: 'Forbidden',
        status: 403,
        detail: 'x',
        errorCode: 'FORBIDDEN',
        correlationId: '11111111-1111-4111-8111-111111111111',
      }),
    }),
  );
  await open(page);
  await page.getByRole('button', { name: 'Khóa tài khoản gửi' }).click();
  await page.getByTestId('lock-panel').getByRole('button', { name: 'Xác nhận khóa' }).click();
  await expect(page.getByTestId('lock-panel').getByRole('alert')).toContainText(
    'Bạn không có quyền',
  );
  await expect(page.getByTestId('lock-panel')).toBeVisible();
});
