import { expect, test } from '@playwright/test';
import { freshSub, signIn } from './support';

test('BL-235: the admin files a new rule-set version, a second admin approves it, then it is listed; other thresholds are refused', async ({
  page,
  browser,
}) => {
  await signIn(page, 'admin', freshSub('admin'));
  const current = page.getByTestId('latest-version');
  await expect(current).toHaveText(/^\d+$/);
  const before = Number(await current.textContent());

  await page.getByRole('link', { name: 'Tạo phiên bản mới' }).click();
  const editor = page.getByLabel('Cấu hình (JSON)');
  const config = JSON.parse(await editor.inputValue()) as {
    model: { marks: { threshold: number }[] };
  };
  // ML M10: the thresholds belong to the model file; the worker could not score with others, so they are refused.
  const first = config.model.marks[0];
  if (!first) throw new Error('the version in force has no marks');
  const shifted = structuredClone(config);
  for (const mark of shifted.model.marks) mark.threshold = first.threshold * 1.01;
  await editor.fill(JSON.stringify(shifted, null, 2));
  await page.getByRole('button', { name: 'Gửi duyệt' }).click();
  await expect(page.getByRole('alert').first()).toBeVisible();
  await expect(page).toHaveURL(/\/admin\/risk-config\/new$/);

  // The configuration in force, filed again, waits for a second admin (maker-checker): no new version yet.
  await editor.fill(JSON.stringify(config, null, 2));
  await page.getByRole('button', { name: 'Gửi duyệt' }).click();
  await expect(page).toHaveURL(/\/admin\/risk-config\/approvals$/);
  // Earlier runs leave other pending requests: this admin's own is the one marked "Bạn đã gửi".
  const row = page.getByTestId('risk-approval-row').filter({ hasText: 'Bạn đã gửi' });
  const approvalId = await row.getAttribute('data-approval-id');
  expect(approvalId).toBeTruthy();
  await expect(row.getByTestId('risk-approval-status')).toHaveText('Chờ duyệt');
  await expect(row.getByTestId('risk-approval-mine')).toBeVisible();
  await expect(row.getByRole('button', { name: 'Duyệt' })).toHaveCount(0);

  // Another admin approves it: that is the moment the version exists.
  const second = await (await browser.newContext()).newPage();
  await signIn(second, 'admin', freshSub('admin'));
  await second.getByRole('link', { name: 'Chờ duyệt' }).click();
  const pending = second.locator(`[data-approval-id="${approvalId}"]`);
  await pending.getByRole('button', { name: 'Duyệt' }).click();
  await expect(pending.getByTestId('risk-approval-status')).toHaveText('Đã duyệt');
  await second.getByRole('link', { name: 'Quay lại' }).click();
  await expect(second.getByTestId('latest-version')).toHaveText(String(before + 1));
  await expect(second.getByRole('button', { name: `Phiên bản ${before + 1}` })).toBeVisible();
  await second.context().close();
});
