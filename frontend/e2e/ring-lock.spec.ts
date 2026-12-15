import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { asUser, customerWithAccount, freshSub, signIn, tokenFor, type Customer } from './support';

/**
 * TC-M10-P2-20 (BL-469): "Khóa đường dây" opens with every account of the ring ticked but a donation fund, shows
 * the flags a lock closes, and locks only the ticked accounts. The three accounts are real (made through the API,
 * locked by the real endpoint); the graph alert, its graph and its lock preview are served here, since no graph
 * worker runs in this job.
 */
const ALERT_ID = '900001';

function alertItem() {
  return {
    id: ALERT_ID,
    pattern: 'LAYERING_CYCLE',
    accounts: [] as string[],
    transferIds: [],
    detectedAt: '2026-12-06T01:00:00.000Z',
    status: 'OPEN',
    reviewedBy: null,
    reviewNote: null,
    reviewedAt: null,
  };
}

async function mockRing(page: Page, ring: Customer[], fundIndex: number) {
  const item = { ...alertItem(), accounts: ring.map(c => c.accountId) };
  const reviews: unknown[] = [];
  await page.route('**/v1/operator/graph-alerts?**', route =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ items: [item], counts: { open: 1, reviewed: 0, dismissed: 0 } }),
    }),
  );
  await page.route(`**/v1/operator/graph-alerts/${ALERT_ID}`, route =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        alert: item,
        nodes: ring.map(c => ({
          accountId: c.accountId,
          accountNumber: c.accountNumber,
          ownerName: c.fullName,
          role: 'CYCLE_MEMBER',
          inDegree: 1,
          outDegree: 1,
          hasOpenFlag: true,
          status: 'ACTIVE',
        })),
        edges: [],
        linkedFlags: [],
        delayedScores: [],
      }),
    }),
  );
  await page.route(`**/v1/operator/graph-alerts/${ALERT_ID}/lock-preview`, route =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        alertId: ALERT_ID,
        accounts: ring.map((c, i) => ({
          accountId: c.accountId,
          accountNumber: c.accountNumber,
          ownerName: c.fullName,
          status: 'ACTIVE',
          fund: i === fundIndex,
          sentOpenFlags: 1,
          receivedOpenFlags: 1,
          // A ring of three: flag i goes from account i to account i + 1.
          openFlagTransferIds: [`flag-${i}`, `flag-${(i + 2) % 3}`].sort(),
        })),
      }),
    }),
  );
  await page.route(`**/v1/operator/graph-alerts/${ALERT_ID}/review`, route => {
    reviews.push(route.request().postDataJSON());
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ alertId: ALERT_ID, status: 'REVIEWED', reviewedAt: item.detectedAt }),
    });
  });
  return reviews;
}

async function statusOf(request: APIRequestContext, c: Customer): Promise<string> {
  const api = asUser(request, await tokenFor(request, 'operator', freshSub('operator')));
  const res = await api.get(`/v1/operator/accounts?q=${c.accountNumber}`);
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { items: { id: string; status: string }[] };
  return body.items.find(a => a.id === c.accountId)?.status ?? '?';
}

test('TC-M10-P2-20 ring lock: a fund starts unticked, an unticked account stays ACTIVE, the total counts each flag once', async ({
  page,
  request,
}) => {
  const a = await customerWithAccount(request, 'Trần Thị Vòng');
  const fund = await customerWithAccount(request, 'Lê Văn Quỹ');
  const c = await customerWithAccount(request, 'Phạm Thị Nhận');
  const ring = [a, fund, c];
  const reviews = await mockRing(page, ring, 1);
  await signIn(page, 'operator', freshSub('operator'));
  await page.goto(`/operator/graph-alerts?alertId=${ALERT_ID}`);
  await page.getByRole('button', { name: /Khóa đường dây/ }).click();

  const pick = (c: Customer) => page.getByTestId(`ring-lock-pick-${c.accountId}`);
  await expect(pick(a)).toBeChecked();
  await expect(pick(fund)).not.toBeChecked();
  await expect(pick(c)).toBeChecked();
  // Accounts 0 and 2 share flag-2: three flags, not four.
  await expect(page.getByTestId('ring-lock-total')).toHaveText('Cờ sẽ đóng: 3');

  // Untick account 2 too: only account 0 is locked.
  await pick(c).uncheck();
  await expect(page.getByTestId('ring-lock-total')).toHaveText('Cờ sẽ đóng: 2');
  await expect(page.getByRole('heading', { name: 'Khóa 1 tài khoản' })).toBeVisible();
  await page.getByRole('button', { name: 'Xác nhận khóa' }).click();
  await expect(page.getByRole('status')).toContainText('Đã khóa 1 tài khoản.');

  expect(await statusOf(request, a)).toBe('LOCKED');
  expect(await statusOf(request, fund)).toBe('ACTIVE');
  expect(await statusOf(request, c)).toBe('ACTIVE');
  expect(reviews).toEqual([{ status: 'REVIEWED' }]);
});

test('TC-M10-P3-20 ring unlock: a REVIEWED fraud ring files one unlock request per account and reopens nothing before approval', async ({
  page,
  request,
}) => {
  const a = await customerWithAccount(request, 'Đặng Mở Khóa');
  const b = await customerWithAccount(request, 'Quách Mở Khóa');
  const operatorApi = asUser(request, await tokenFor(request, 'operator', freshSub('operator')));
  for (const c of [a, b]) {
    const res = await operatorApi.post(`/v1/operator/accounts/${c.accountId}/lock`, {
      reason: 'CONFIRMED_FRAUD',
    });
    expect(res.status()).toBe(200);
  }
  const item = { ...alertItem(), accounts: [a.accountId, b.accountId], status: 'REVIEWED' };
  const reopens: string[] = [];
  await page.route('**/v1/operator/graph-alerts?**', route =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ items: [item], counts: { open: 0, reviewed: 1, dismissed: 0 } }),
    }),
  );
  await page.route(`**/v1/operator/graph-alerts/${ALERT_ID}`, route =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        alert: item,
        nodes: [a, b].map(c => ({
          accountId: c.accountId,
          accountNumber: c.accountNumber,
          ownerName: c.fullName,
          role: 'CYCLE_MEMBER',
          inDegree: 1,
          outDegree: 1,
          hasOpenFlag: false,
          status: 'LOCKED',
        })),
        edges: [],
        linkedFlags: [],
        delayedScores: [],
      }),
    }),
  );
  await page.route(`**/v1/operator/graph-alerts/${ALERT_ID}/reopen`, route => {
    reopens.push(route.request().method());
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        alertId: ALERT_ID,
        status: 'OPEN',
        reopenedFlagTransferIds: ['f1', 'f2', 'f3'],
        reopenedAt: item.detectedAt,
      }),
    });
  });
  await signIn(page, 'operator', freshSub('operator'));
  await page.goto(`/operator/graph-alerts?alertId=${ALERT_ID}`);
  await page.getByRole('button', { name: /Mở khóa đường dây/ }).click();
  await expect(page.getByRole('heading', { name: 'Mở khóa 2 tài khoản' })).toBeVisible();
  await page.getByRole('button', { name: 'Xác nhận mở khóa' }).click();
  // Maker-checker: a CONFIRMED_FRAUD lock is lifted by a second operator, so nothing reopens yet.
  await expect(page.getByTestId('ring-unlock-pending')).toHaveText(
    'Đã gửi 2 yêu cầu mở khóa, chờ nhân viên khác duyệt',
  );
  expect(await statusOf(request, a)).toBe('LOCKED');
  expect(await statusOf(request, b)).toBe('LOCKED');
  expect(reopens).toEqual([]);
});
