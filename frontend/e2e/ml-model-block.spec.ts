import { expect, test } from '@playwright/test';
import { freshSub, signIn } from './support';

/**
 * ML M5: the flag detail shows what the shadow model said, and only when the API says so. The detail
 * response is replaced here so each case controls `ml` exactly. A real flagged transfer through the
 * worker is in demo.spec.ts.
 */
const TRANSFER_ID = '5e3a0cbf-4f6d-4c79-8a21-8d9f1e3c4a66';
const URL = `**/v1/operator/fraud-flags/${TRANSFER_ID}`;

const FLAG = {
  transferId: TRANSFER_ID,
  fromAccountId: '8b3609fb-96a7-434b-a7ba-2ba171955e6d',
  toAccountId: 'bf9c3419-51ff-4e55-b03c-3296f0419c03',
  amount: '20000000',
  fromAccountNumber: '100000000006',
  fromOwnerName: 'Lê Hoàng An',
  toAccountNumber: '100000000007',
  toOwnerName: 'Phạm Thanh Bình',
  score: 65,
  riskLevel: 'MEDIUM',
  reviewStatus: 'OPEN',
  ruleSetVersion: 3,
  source: 'RULES',
  createdAt: '2026-11-20T02:30:00.000000Z',
  decidedAt: '2026-11-20T02:30:00.000000Z',
  hits: [{ ruleId: 'R3', weight: 35, explanation: 'Tài khoản mới chuyển số tiền lớn' }],
  delayedMl: null,
  marks: [],
  caseState: null,
  relatedGraphAlerts: [],
  recentTransactions: [],
};

const ML_HIGH = {
  modelId: 'lgbm-v1-20261202',
  probability: 0.0213,
  threshold: 0.0054,
  topFeatures: [
    { label: 'Tỉ lệ tiền vào so với tiền ra của người gửi trong 24 giờ', contribution: 1.8 },
    { label: 'Chênh lệch so với số tiền lệnh trước', contribution: -0.9 },
    { label: 'Thời gian kể từ lệnh trước của người gửi', contribution: 0.45 },
  ],
};

test('ML M5: the detail shows the model block with three effects and a plain verdict', async ({
  page,
}) => {
  await page.route(URL, route =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ...FLAG, ml: ML_HIGH }),
    }),
  );
  await signIn(page, 'operator', freshSub('operator'));
  await page.goto(`/operator/fraud-flags/${TRANSFER_ID}`);

  const panel = page.getByTestId('flag-model');
  await expect(panel).toContainText('Model t=0 (tham khảo)');
  await expect(panel.getByTestId('flag-model-output')).toHaveText('0,021 / 0,0054');
  await expect(panel.getByTestId('flag-model-verdict')).toHaveText('Vượt ngưỡng');
  const features = panel.getByTestId('flag-model-feature');
  await expect(features).toHaveCount(3);
  await expect(features.nth(0)).toContainText('+1,8');
  await expect(features.nth(1)).toContainText('−0,9');
  await expect(features.nth(2)).toContainText('+0,5');
  // The model is never added to the rules' score.
  await expect(page.getByTestId('flag-score')).toHaveText('65');
});

test('ML M5: with no model result the block is not on the page', async ({ page }) => {
  await page.route(URL, route =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ...FLAG, ml: null }),
    }),
  );
  await signIn(page, 'operator', freshSub('operator'));
  await page.goto(`/operator/fraud-flags/${TRANSFER_ID}`);
  await expect(page.getByTestId('flag-score')).toHaveText('65');
  await expect(page.getByTestId('flag-hit')).toHaveCount(1);
  await expect(page.getByTestId('flag-model')).toHaveCount(0);
});

test('ML M5: an output below the threshold says the model would not flag', async ({ page }) => {
  await page.route(URL, route =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ...FLAG,
        ml: {
          ...ML_HIGH,
          probability: 0.0001,
          topFeatures: [{ label: 'Số tiền chuyển', contribution: -0.2 }],
        },
      }),
    }),
  );
  await signIn(page, 'operator', freshSub('operator'));
  await page.goto(`/operator/fraud-flags/${TRANSFER_ID}`);
  const panel = page.getByTestId('flag-model');
  await expect(panel.getByTestId('flag-model-output')).toHaveText('0,00010 / 0,0054');
  await expect(panel.getByTestId('flag-model-verdict')).toHaveText('Dưới ngưỡng');
  await expect(panel.getByTestId('flag-model-feature')).toHaveCount(1);
});

test('ML M7: a flag opened by the 24-hour model says where it came from, shows its reasons and no rule hits', async ({
  page,
}) => {
  await page.route(URL, route =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ...FLAG,
        score: 30,
        source: 'DELAYED_ML_V2',
        hits: [],
        ml: null,
        delayedMl: {
          modelId: 'lgbm-v2-20261203',
          probability: 0.91,
          threshold: 0.105,
          wouldFlag: true,
          flagOutcome: 'OPENED',
          topFeatures: ML_HIGH.topFeatures,
          scoredAt: '2026-11-21T02:30:00.000Z',
        },
      }),
    }),
  );
  await signIn(page, 'operator', freshSub('operator'));
  await page.goto(`/operator/fraud-flags/${TRANSFER_ID}`);

  await expect(page.getByTestId('flag-source').first()).toHaveText('Cờ ML sau giao dịch (t+24h)');
  await expect(page.getByTestId('flag-hit')).toHaveCount(0);
  const panel = page.getByTestId('flag-delayed-ml');
  await expect(panel.getByTestId('flag-delayed-outcome')).toHaveText('Mở cờ mới');
  await expect(panel.getByTestId('flag-model-feature')).toHaveCount(3);
  // Two assessments, each with its own threshold: the rules at t=0 did not flag, the model at t+24h did.
  const rows = page.getByTestId('flag-assessments').getByTestId('flag-assessment');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('t=0');
  await expect(rows.nth(0)).toContainText('Không mở cờ');
  await expect(rows.nth(1)).toContainText('t+24h');
  await expect(rows.nth(1)).toContainText('0,910 / 0,105');
  await expect(rows.nth(1)).toContainText('Mở cờ mới');
  await expect(page.getByTestId('flag-assessments')).not.toContainText('%');
});

test('ML M7: a flag of the rules stays an instant flag, and the 24-hour result confirms it', async ({
  page,
}) => {
  await page.route(URL, route =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ...FLAG,
        ml: null,
        delayedMl: {
          modelId: 'lgbm-v2-20261203',
          probability: 0.5,
          threshold: 0.105,
          wouldFlag: true,
          flagOutcome: 'CONFIRMED',
          topFeatures: ML_HIGH.topFeatures,
          scoredAt: '2026-11-21T02:30:00.000Z',
        },
      }),
    }),
  );
  await signIn(page, 'operator', freshSub('operator'));
  await page.goto(`/operator/fraud-flags/${TRANSFER_ID}`);

  await expect(page.getByTestId('flag-source').first()).toHaveText('Cờ tức thì (luật, t=0)');
  await expect(page.getByTestId('flag-hit')).toHaveCount(1);
  await expect(page.getByTestId('flag-delayed-outcome')).toHaveText('Xác nhận cờ luật');
});
