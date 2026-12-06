import { expect, test } from '@playwright/test';
import { freshSub, signIn } from './support';

/**
 * ML M10: the flag detail shows ONE score, three reasons and the score of each mark. The detail response is
 * replaced here so each case controls it exactly. A real flagged transfer through the worker is in demo.spec.ts.
 */
const TRANSFER_ID = '5e3a0cbf-4f6d-4c79-8a21-8d9f1e3c4a66';
const URL = `**/v1/operator/fraud-flags/${TRANSFER_ID}`;

const TOP = [
  { label: 'Tỉ lệ tiền vào so với tiền ra của người gửi trong 24 giờ', contribution: 1.8 },
  { label: 'Chênh lệch so với số tiền lệnh trước', contribution: -0.9 },
  { label: 'Thời gian kể từ lệnh trước của người gửi', contribution: 0.45 },
];

const FLAG = {
  transferId: TRANSFER_ID,
  fromAccountId: '8b3609fb-96a7-434b-a7ba-2ba171955e6d',
  toAccountId: 'bf9c3419-51ff-4e55-b03c-3296f0419c03',
  amount: '20000000',
  fromAccountNumber: '100000000006',
  fromOwnerName: 'Lê Hoàng An',
  toAccountNumber: '100000000007',
  toOwnerName: 'Phạm Thanh Bình',
  score: 78,
  riskLevel: 'MEDIUM',
  reviewStatus: 'OPEN',
  ruleSetVersion: 7,
  source: 'MODEL',
  createdAt: '2026-11-20T02:30:00.000000Z',
  decidedAt: '2026-11-20T02:30:00.000000Z',
  topFeatures: TOP,
  marks: [
    { hours: 0, state: 'DONE', score: 78, level: 'MEDIUM', scoredAt: '2026-11-20T02:30:00.000Z' },
    { hours: 24, state: 'PENDING', score: null, level: null, scoredAt: null },
    { hours: 168, state: 'PENDING', score: null, level: null, scoredAt: null },
  ],
  caseState: 'OPEN',
  relatedGraphAlerts: [],
  recentTransactions: [],
};

const serve = (page: import('@playwright/test').Page, body: unknown) =>
  page.route(URL, route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }),
  );

test('BL-042: the screen shows the score the server sent, with three reasons and one row per mark', async ({
  page,
}) => {
  await serve(page, FLAG);
  await signIn(page, 'operator', freshSub('operator'));
  await page.goto(`/operator/fraud-flags/${TRANSFER_ID}`);

  await expect(page.getByTestId('flag-score')).toHaveText('78');
  await expect(page.getByTestId('flag-source').first()).toHaveText('Model');
  await expect(page.getByTestId('flag-model').getByTestId('flag-model-feature')).toHaveCount(3);
  const rows = page.getByTestId('flag-assessments').getByTestId('flag-assessment');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText('78 điểm');
  await expect(rows.nth(1)).toContainText('Chưa đến mốc');
  await expect(rows.nth(2)).toContainText('Chưa đến mốc');
  await expect(page.getByTestId('flag-case-state')).toHaveText('Hồ sơ đang theo dõi');
  await expect(page.getByTestId('flag-assessments')).not.toContainText('%');
  await expect(page.getByTestId('flag-hit')).toHaveCount(0);
});

test('ML M10: a later mark shows its own score and level, and the dossier closes after 7 days', async ({
  page,
}) => {
  await serve(page, {
    ...FLAG,
    marks: [
      { hours: 0, state: 'DONE', score: 78, level: 'MEDIUM', scoredAt: '2026-11-20T02:30:00.000Z' },
      { hours: 24, state: 'DONE', score: 83, level: 'HIGH', scoredAt: '2026-11-21T02:30:00.000Z' },
      { hours: 168, state: 'DONE', score: 91, level: 'HIGH', scoredAt: '2026-11-27T02:30:00.000Z' },
    ],
    caseState: 'CLOSED_AFTER_7_DAYS',
  });
  await signIn(page, 'operator', freshSub('operator'));
  await page.goto(`/operator/fraud-flags/${TRANSFER_ID}`);

  const rows = page.getByTestId('flag-assessments').getByTestId('flag-assessment');
  await expect(rows.nth(1)).toContainText('83 điểm');
  await expect(rows.nth(1)).toContainText('Cao');
  await expect(rows.nth(2)).toContainText('91 điểm');
  await expect(page.getByTestId('flag-case-state')).toHaveText('Hồ sơ đã đóng · sau 7 ngày');
});

test('ML M10: after a review the marks that were not reached say the dossier closed', async ({
  page,
}) => {
  await serve(page, {
    ...FLAG,
    reviewStatus: 'FALSE_POSITIVE',
    caseState: 'CLOSED_REVIEWED',
    marks: [
      FLAG.marks[0],
      { ...FLAG.marks[1], state: 'CLOSED' },
      { ...FLAG.marks[2], state: 'CLOSED' },
    ],
  });
  await signIn(page, 'operator', freshSub('operator'));
  await page.goto(`/operator/fraud-flags/${TRANSFER_ID}`);

  const rows = page.getByTestId('flag-assessments').getByTestId('flag-assessment');
  await expect(rows.nth(0)).toContainText('78 điểm');
  await expect(rows.nth(1)).toContainText('Hồ sơ đã đóng');
  await expect(rows.nth(2)).toContainText('Hồ sơ đã đóng');
});

test('ML M10: a flag of an older rule set has no marks and shows the score it was opened with', async ({
  page,
}) => {
  await serve(page, {
    ...FLAG,
    score: 65,
    ruleSetVersion: 2,
    source: 'RULES',
    topFeatures: [],
    marks: [],
  });
  await signIn(page, 'operator', freshSub('operator'));
  await page.goto(`/operator/fraud-flags/${TRANSFER_ID}`);

  await expect(page.getByTestId('flag-score')).toHaveText('65');
  await expect(page.getByTestId('flag-assessments').getByTestId('flag-assessment')).toHaveCount(1);
  await expect(page.getByTestId('flag-model')).toHaveCount(0);
});
