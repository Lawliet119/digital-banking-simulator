import { expect, test } from '@playwright/test';
import { freshSub, signIn } from './support';

test('BL-235: the admin creates a new rule-set version from the one in force and sees it listed; other thresholds are refused', async ({
  page,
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
  await page.getByRole('button', { name: 'Lưu phiên bản mới' }).click();
  await expect(page.getByRole('alert').first()).toBeVisible();
  await expect(page).toHaveURL(/\/admin\/risk-config\/new$/);

  // The configuration in force, saved again, is a new version.
  await editor.fill(JSON.stringify(config, null, 2));
  await page.getByRole('button', { name: 'Lưu phiên bản mới' }).click();

  await expect(page).toHaveURL(/\/admin\/risk-config$/);
  await expect(current).toHaveText(String(before + 1));
  await expect(page.getByRole('button', { name: `Phiên bản ${before + 1}` })).toBeVisible();
});
