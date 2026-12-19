import { expect, test, type Page } from '@playwright/test';
import { freshSub, signIn, staffMember } from './support';

/**
 * TC-M10-P2-20 (ADR-26): a graph alert is concluded from its page, "Đã xem xét" or "Bỏ qua đường dây". Its
 * "Tài khoản" tab lets a maker start the review lock of one account; nothing locks the whole ring or unlocks. The alert and its graph are served here, since no graph
 * worker runs in this job.
 */
const ALERT_ID = '900001';
const ACCOUNT_ID = '8b3609fb-96a7-434b-a7ba-2ba171955e6d';

async function mockRing(page: Page, status: 'OPEN' | 'REVIEWED') {
  const item = {
    id: ALERT_ID,
    pattern: 'LAYERING_CYCLE',
    accounts: [ACCOUNT_ID],
    transferIds: [],
    detectedAt: '2026-12-06T01:00:00.000Z',
    status,
    reviewedBy: null,
    reviewNote: null,
    reviewedAt: null,
  };
  const reviews: unknown[] = [];
  const json = (body: unknown) => ({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
  await page.route('**/v1/operator/graph-alerts?**', route =>
    route.fulfill(json({ items: [item], counts: { open: 1, reviewed: 0, dismissed: 0 } })),
  );
  await page.route(`**/v1/operator/graph-alerts/${ALERT_ID}`, route =>
    route.fulfill(
      json({
        alert: item,
        nodes: [
          {
            accountId: ACCOUNT_ID,
            accountNumber: '100000000006',
            ownerName: 'Trần ••• Vòng',
            role: 'CYCLE_MEMBER',
            inDegree: 1,
            outDegree: 1,
            hasOpenFlag: true,
            status: status === 'OPEN' ? 'ACTIVE' : 'LOCKED',
          },
        ],
        edges: [],
        linkedFlags: [],
        delayedScores: [],
      }),
    ),
  );
  await page.route(`**/v1/operator/graph-alerts/${ALERT_ID}/review`, route => {
    reviews.push(route.request().postDataJSON());
    return route.fulfill(
      json({ alertId: ALERT_ID, status: 'REVIEWED', reviewedAt: item.detectedAt }),
    );
  });
  return reviews;
}

async function open(page: Page) {
  await signIn(page, 'operator', freshSub('operator'));
  await page.goto(`/operator/graph-alerts?alertId=${ALERT_ID}`);
  return page.getByTestId('ring-actions');
}

for (const [label, confirm, status] of [
  ['Đã xem xét', 'Xác nhận đã xem xét', 'REVIEWED'],
  ['Bỏ qua đường dây', 'Xác nhận bỏ qua', 'DISMISSED'],
] as const) {
  test(`TC-M10-P2-20 "${label}" concludes the alert as ${status}, only after the confirmation`, async ({
    page,
  }) => {
    const reviews = await mockRing(page, 'OPEN');
    const actions = await open(page);
    await actions.getByRole('button', { name: label, exact: true }).click();
    expect(reviews).toEqual([]);
    await actions.getByRole('button', { name: confirm }).click();
    await expect.poll(() => reviews).toEqual([{ status }]);
  });
}

test('TC-M10-P2-21 an open ring has no button that locks accounts', async ({ page }) => {
  await mockRing(page, 'OPEN');
  const actions = await open(page);
  await expect(actions.getByRole('button')).toHaveText(['Đã xem xét', 'Bỏ qua đường dây']);
});

test('TC-M10-P3-20 a reviewed ring has no button at all, so nothing unlocks it', async ({
  page,
}) => {
  await mockRing(page, 'REVIEWED');
  const actions = await open(page);
  await expect(actions.getByRole('link', { name: 'Cờ của đường dây →' })).toBeVisible();
  await expect(actions.getByRole('button')).toHaveCount(0);
});

test('TC-LA-20 a maker opens the review lock of a ring account from the alert', async ({
  page,
  request,
}) => {
  await mockRing(page, 'OPEN');
  const maker = await staffMember(request, 'maker');
  await signIn(page, 'operator', maker.sub);
  await page.goto(`/operator/graph-alerts?alertId=${ALERT_ID}`);
  await page.getByTestId('graph-tab-accounts').click();
  const row = page.getByTestId('ring-account');
  await expect(row).toContainText('100000000006');
  await row.getByRole('button', { name: 'Khóa xem xét' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Số tài khoản')).toHaveValue('100000000006');
  await expect(dialog.getByLabel('Lý do')).toHaveValue('aml');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('TC-LA-21 the accounts of a ring carry no lock button for an operator who is not a maker', async ({
  page,
}) => {
  await mockRing(page, 'OPEN');
  await open(page);
  await page.getByTestId('graph-tab-accounts').click();
  await expect(page.getByTestId('ring-account')).toContainText('Hoạt động');
  await expect(page.getByRole('button', { name: 'Khóa xem xét' })).toHaveCount(0);
});
