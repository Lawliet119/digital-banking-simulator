import { expect, test } from '@playwright/test';
import { freshSub, signIn } from './support';

test('BL-235: the admin creates a new rule-set version from the one in force and sees it listed', async ({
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
  // A real change inside the allowed range: the same open threshold for the three marks, a little higher.
  const first = config.model.marks[0];
  if (!first) throw new Error('the version in force has no marks');
  const next = first.threshold * 1.01;
  for (const mark of config.model.marks) mark.threshold = next;
  await editor.fill(JSON.stringify(config, null, 2));
  await page.getByRole('button', { name: 'Lưu phiên bản mới' }).click();

  await expect(page).toHaveURL(/\/admin\/risk-config$/);
  await expect(current).toHaveText(String(before + 1));
  await expect(page.getByRole('button', { name: `Phiên bản ${before + 1}` })).toBeVisible();
});
