import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { freshSub, signIn, staffMember, tokenFor } from './support';

/**
 * TC-SF-50 (ADR-25), one form through the steps on the real stack: a maker starts a run, another maker fills
 * the field of their step in My Tasks, and the checker reads it and approves.
 */
async function newPage(browser: Browser): Promise<Page> {
  return (await browser.newContext()).newPage();
}

const position = { x: 0, y: 0 };
const graph = {
  nodes: [
    {
      id: 'start',
      type: 'start',
      label: 'Bắt đầu',
      position,
      config: {
        fields: [
          { key: 'subject', label: 'Nội dung hồ sơ', type: 'text', required: true },
          {
            key: 'filler',
            label: 'Người xử lý',
            type: 'staff',
            required: true,
            staffFilter: { role: 'operator', kind: 'maker' },
          },
          {
            key: 'approver',
            label: 'Người duyệt',
            type: 'staff',
            required: true,
            staffFilter: { role: 'operator', kind: 'checker' },
          },
          { key: 'result', label: 'Kết quả đối chiếu', type: 'text', required: true },
        ],
      },
    },
    {
      id: 'fill',
      type: 'human',
      label: 'Đối chiếu',
      position,
      config: { title: 'Đối chiếu', assignee: 'filler', fills: ['result'], requireNote: false },
    },
    {
      id: 'review',
      type: 'human',
      label: 'Duyệt',
      position,
      config: { title: 'Duyệt', assignee: 'approver', requireNote: false },
    },
    { id: 'done', type: 'end', label: 'Xong', position, config: { result: 'completed' } },
    { id: 'stop', type: 'end', label: 'Từ chối', position, config: { result: 'rejected' } },
  ],
  edges: [
    { id: 'e1', from: 'start', to: 'fill', label: 'next' },
    { id: 'e2', from: 'fill', to: 'review', label: 'approved' },
    { id: 'e3', from: 'fill', to: 'stop', label: 'rejected' },
    { id: 'e4', from: 'review', to: 'done', label: 'approved' },
    { id: 'e5', from: 'review', to: 'stop', label: 'rejected' },
  ],
};

/** An admin builds and publishes the workflow through the builder's API. */
async function publish(request: APIRequestContext, name: string) {
  const token = await tokenFor(request, 'admin', freshSub('admin'));
  const headers = { Authorization: `Bearer ${token}` };
  const created = await request.post('/v1/admin/workflows', {
    headers,
    data: {
      key: `shared-form-${randomUUID().slice(0, 8)}`,
      name,
      startRoles: ['operator'],
      startKind: 'maker',
    },
  });
  expect(created.status()).toBe(201);
  const { versionId } = (await created.json()) as { versionId: string };
  const version = `/v1/admin/workflow-versions/${versionId}`;
  expect((await request.put(version, { headers, data: { graph } })).status()).toBe(200);
  expect((await request.post(`${version}/publish`, { headers, data: {} })).status()).toBe(200);
}

async function openTask(page: Page, makerEmail: string) {
  await page.goto('/workflow/tasks');
  await page.getByTestId('task-row').filter({ hasText: makerEmail }).click();
}

test('TC-SF-50 a maker fills their step, the checker reads it and approves', async ({
  browser,
  request,
}) => {
  test.slow(); // four tokens, each from a fresh CLI process
  const name = `Đối chiếu hồ sơ ${randomUUID().slice(0, 8)}`;
  await publish(request, name);
  const maker = await staffMember(request, 'maker');
  const filler = await staffMember(request, 'maker');
  const checker = await staffMember(request, 'checker');

  const desk = await newPage(browser);
  await signIn(desk, 'operator', maker.sub);
  await desk.goto('/workflow/start');
  await desk.getByTestId('flow-card').filter({ hasText: name }).click();
  await desk.getByLabel('Nội dung hồ sơ').fill('Hồ sơ cần đối chiếu');
  // The field of a later step is not asked for at the start.
  await expect(desk.getByLabel('Kết quả đối chiếu')).toHaveCount(0);
  await desk.getByLabel('Người xử lý').selectOption({ label: filler.email });
  await desk.getByLabel('Người duyệt').selectOption({ label: checker.email });
  await desk.getByRole('button', { name: 'Bắt đầu' }).click();
  await expect(desk).toHaveURL(/\/workflow\/runs\/[0-9a-f-]{36}$/);
  const runId = desk.url().split('/').pop();

  const second = await newPage(browser);
  await signIn(second, 'operator', filler.sub);
  await openTask(second, maker.email);
  await expect(second.getByText('Hồ sơ cần đối chiếu')).toBeVisible();
  const complete = second.getByRole('button', { name: 'Hoàn tất', exact: true });
  await complete.click();
  await expect(second.getByText('Bắt buộc')).toBeVisible();
  await second.getByLabel('Kết quả đối chiếu').fill('Khớp sổ phụ');
  await complete.click();
  await expect(second).toHaveURL(/\/workflow\/tasks$/);

  const review = await newPage(browser);
  await signIn(review, 'operator', checker.sub);
  await openTask(review, maker.email);
  await expect(review.getByText('Khớp sổ phụ')).toBeVisible();
  await expect(review.getByLabel('Kết quả đối chiếu')).toHaveCount(0);
  await review.getByRole('button', { name: 'Duyệt', exact: true }).click();
  await expect(review).toHaveURL(/\/workflow\/tasks$/);

  const run = await maker.api.get(`/v1/workflow-instances/${runId}`);
  expect(((await run.json()) as { status: string }).status).toBe('COMPLETED');
});
