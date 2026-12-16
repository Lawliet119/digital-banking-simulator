import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { freshSub, signIn, staffMember } from './support';

/**
 * TC-FLAG-LOCK-20.. (ADR-26): each side of a flag offers a maker "Khóa xem xét", a link to the start form of
 * `fraud-review` with that account filled in; nothing is locked from this page, and reviewing a flag never
 * locks. The flag API is replaced here so each case controls the two accounts exactly.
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
  ruleSetVersion: 7,
  source: 'MODEL',
  createdAt: '2026-11-20T02:30:00.000000Z',
  decidedAt: '2026-11-20T02:30:00.000000Z',
  topFeatures: [],
  marks: [],
  caseState: 'OPEN',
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
  await page.route('**/v1/workflows/*/start', route => {
    calls.push({ url: route.request().url(), body: route.request().postDataJSON() });
    return route.abort();
  });
  return { calls, detailGets: () => detailGets };
}

async function open(page: Page, request: APIRequestContext) {
  const maker = await staffMember(request, 'maker');
  await signIn(page, 'operator', maker.sub);
  await page.goto(`/operator/fraud-flags/${TRANSFER_ID}`);
  await expect(page.getByTestId('flag-score')).toHaveText('65');
}

const lockLink = (page: Page, side: 'from' | 'to') =>
  page.getByTestId(`flag-lock-${side}`).getByRole('link', { name: 'Khóa xem xét' });

test('TC-FLAG-LOCK-20: two active accounts of two customers each link to the review lock of that account', async ({
  page,
  request,
}) => {
  const api = await mockApi(page, { flag: FLAG });
  await open(page, request);
  await expect(lockLink(page, 'from')).toHaveAttribute(
    'href',
    '/workflow/start/fraud-review?accountNumber=100000000006',
  );
  await expect(lockLink(page, 'to')).toHaveAttribute(
    'href',
    '/workflow/start/fraud-review?accountNumber=100000000007',
  );
  expect(api.calls).toEqual([]);
});

test('TC-FLAG-LOCK-21: following the link sends nothing by itself', async ({ page, request }) => {
  const api = await mockApi(page, { flag: FLAG });
  await open(page, request);
  await lockLink(page, 'from').click();
  await expect(page.getByLabel('Số tài khoản')).toHaveValue('100000000006');
  expect(api.calls).toEqual([]);
});

test('TC-FLAG-LOCK-22: an operator who is not a maker has no lock link', async ({ page }) => {
  await mockApi(page, { flag: FLAG });
  await signIn(page, 'operator', freshSub('operator'));
  await page.goto(`/operator/fraud-flags/${TRANSFER_ID}`);
  await expect(page.getByTestId('flag-score')).toHaveText('65');
  await expect(page.getByRole('link', { name: 'Khóa xem xét' })).toHaveCount(0);
});

test('TC-FLAG-LOCK-23: reviewing a flag as fraud starts no lock', async ({ page, request }) => {
  const api = await mockApi(page, { flag: FLAG });
  await open(page, request);
  await page.getByRole('radio').first().check();
  await page.getByRole('button', { name: 'Gửi review' }).click();
  await expect.poll(() => api.calls.length).toBe(1);
  expect(api.calls[0]?.url).toContain('/review');
  expect(api.calls.filter(call => call.url.includes('/start'))).toEqual([]);
});

test('TC-FLAG-LOCK-24: a locked account shows its state instead of a link', async ({
  page,
  request,
}) => {
  await mockApi(page, { flag: { ...FLAG, fromAccountStatus: 'LOCKED' } });
  await open(page, request);
  await expect(page.getByTestId('flag-from-locked')).toHaveText('Bị khóa');
  await expect(lockLink(page, 'to')).toBeVisible();
  await expect(lockLink(page, 'from')).toHaveCount(0);
});

test('TC-FLAG-LOCK-25: the same owner on both sides, or an account with no status, hides that link', async ({
  page,
  request,
}) => {
  await mockApi(page, { flag: { ...FLAG, sameOwner: true } });
  await open(page, request);
  await expect(lockLink(page, 'from')).toBeVisible();
  await expect(lockLink(page, 'to')).toHaveCount(0);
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
  await expect(lockLink(page, 'to')).toBeVisible();
  await expect(lockLink(page, 'from')).toHaveCount(0);
});
