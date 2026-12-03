import { expect, test } from '@playwright/test';
import QRCode from 'qrcode';
import { sampleCardQr } from '../dev/id-card-qr';
import { groupAccountNumber } from '../src/lib/account-number';
import { confirmWithPin, customerWithAccount, deposit, E2E_PIN, freshSub, signIn } from './support';

test('stage E: a new customer signs up with the ID card QR and lands on a first account with a zero balance', async ({
  page,
}) => {
  await signIn(page, 'customer', freshSub('customer'));
  await expect(page).toHaveURL(/\/onboarding$/);
  await expect(page.getByRole('link', { name: 'Chuyển tiền' })).toHaveCount(0);
  await page.goto('/transfer');
  await expect(page).toHaveURL(/\/onboarding$/);
  // Sign-up reads the person from the QR of their ID card: nothing about them is typed.
  const qr = sampleCardQr({
    fullName: 'Lê Thị Mới',
    dateOfBirth: '1999-12-01',
    gender: 'FEMALE',
    permanentAddress: 'Số 9 Đường Mẫu, Phường Mẫu, Huế',
  });
  await page.getByLabel('Ảnh mã QR trên CCCD').setInputFiles({
    name: 'cccd.png',
    mimeType: 'image/png',
    buffer: await QRCode.toBuffer(qr, { margin: 4, scale: 8 }),
  });
  const card = page.getByTestId('id-preview');
  await expect(card.getByTestId('id-name')).toHaveText('LÊ THỊ MỚI');
  await expect(card).toContainText('01/12/1999');
  await expect(card).toContainText('Số 9 Đường Mẫu, Phường Mẫu, Huế');
  await expect(card).toContainText(`•••• •••• ${qr.slice(8, 12)}`);
  await page.getByLabel('Số điện thoại').fill('0912 345 678');
  // The PIN is required, and a weak one is refused on the form before anything is sent.
  const finish = page.getByRole('button', { name: 'Thông tin đúng, hoàn tất đăng ký' });
  await expect(finish).toBeDisabled();
  await page.getByLabel('Mã PIN giao dịch').fill('111111');
  await expect(page.getByText('Mã PIN không được gồm các số giống nhau.')).toBeVisible();
  await expect(finish).toBeDisabled();
  await page.getByLabel('Mã PIN giao dịch').fill('011299'); // her birth date, yymmdd of 1999-12-01
  await expect(page.getByText('Mã PIN không được là ngày sinh của bạn.')).toBeVisible();
  await expect(finish).toBeDisabled();
  await page.getByLabel('Mã PIN giao dịch').fill(E2E_PIN);
  await expect(finish).toBeEnabled();
  await finish.click();

  // Sign-up ends on its own screen, with a first CHECKING account already opened.
  const done = page.getByTestId('signup-done');
  await expect(done.getByRole('heading', { level: 1 })).toHaveText('Chào Lê Thị Mới');
  await expect(done.getByTestId('opened-account')).toHaveText(/^\d{4} \d{4} \d{4}$/);
  const opened = (await done.getByTestId('opened-account').textContent())?.replace(/ /g, '');
  await done.getByRole('button', { name: 'Vào trang tài khoản' }).click();

  await expect(page).toHaveURL(/\/accounts$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Chào Lê Thị Mới');
  const row = page.getByTestId('account-row');
  await expect(row).toHaveCount(1);
  await expect(row.getByRole('link')).toHaveText(groupAccountNumber(opened ?? ''));
  await expect(row.getByTestId('balance')).toHaveText('0 ₫');

  await page.getByRole('link', { name: 'Hồ sơ' }).click();
  await expect(page.getByTestId('profile-name')).toHaveText('Lê Thị Mới');
  await expect(page.getByTestId('profile')).toContainText('Đã xác minh CCCD');
  await expect(page.getByTestId('profile')).toContainText('Số 9 Đường Mẫu, Phường Mẫu, Huế');
  await expect(page.getByTestId('profile-id-number')).toHaveText(`•••• •••• ${qr.slice(8, 12)}`);
  await expect(page.getByText('0912 345 678')).toBeVisible();
});

test('stage E: transfer by account number, confirm the name, see COMPLETED and the history', async ({
  page,
  request,
}) => {
  const sender = await customerWithAccount(request, 'Nguyễn Gửi');
  const receiver = await customerWithAccount(request, 'Trần Thị Nhận');
  await deposit(request, sender.accountId, '1000000');

  await signIn(page, 'customer', sender.sub);
  await expect(page.getByTestId('balance')).toHaveText('1.000.000 ₫');
  await page.getByRole('link', { name: 'Chuyển tiền' }).click();
  await page.getByLabel('Số tài khoản nhận').fill(receiver.accountNumber);
  await page.getByRole('button', { name: 'Kiểm tra' }).click();
  await expect(page.getByTestId('recipient')).toContainText('Trần Thị Nhận');
  await page.getByLabel('Số tiền (đồng)').fill('250.000');
  await page.getByRole('button', { name: 'Tiếp tục' }).click();

  await expect(page.getByTestId('recipient-name')).toHaveText('Trần Thị Nhận');
  await expect(page.getByTestId('confirm-amount')).toHaveText('250.000 ₫');
  await confirmWithPin(page);

  await expect(page).toHaveURL(/\/transfers\/[0-9a-f-]{36}$/);
  await expect(page.getByTestId('transfer-status')).toHaveText('Hoàn tất');
  await page.getByRole('link', { name: 'Về danh sách tài khoản' }).click();
  await expect(page.getByTestId('balance')).toHaveText('750.000 ₫');
  await page.getByRole('link', { name: sender.accountNumber }).click();
  const rows = page.getByTestId('history-row');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText(groupAccountNumber(receiver.accountNumber));
  await expect(rows.first()).toContainText('250.000 ₫');
});

test('stage E: a transfer above the balance shows the reason and moves no money', async ({
  page,
  request,
}) => {
  const sender = await customerWithAccount(request, 'Phạm Thiếu');
  const receiver = await customerWithAccount(request, 'Đỗ Nhận');
  await deposit(request, sender.accountId, '100000');

  await signIn(page, 'customer', sender.sub);
  await page.goto('/transfer');
  await page.getByLabel('Số tài khoản nhận').fill(receiver.accountNumber);
  await page.getByRole('button', { name: 'Kiểm tra' }).click();
  await expect(page.getByTestId('recipient')).toBeVisible();
  await page.getByLabel('Số tiền (đồng)').fill('500000');
  await page.getByRole('button', { name: 'Tiếp tục' }).click();
  await confirmWithPin(page);

  await expect(page.getByTestId('reject-reason')).toContainText('Số dư không đủ.');
  await page.getByRole('link', { name: 'Xem giao dịch bị từ chối' }).click();
  await expect(page.getByTestId('transfer-status')).toHaveText('Bị từ chối');
  await expect(page.getByTestId('transfer-reason')).toHaveText('Số dư không đủ.');
  await page.goto('/accounts');
  await expect(page.getByTestId('balance')).toHaveText('100.000 ₫');
});

test('stage E: an unknown account number is reported before any transfer', async ({
  page,
  request,
}) => {
  const sender = await customerWithAccount(request, 'Vũ Tra');
  await signIn(page, 'customer', sender.sub);
  await page.goto('/transfer');
  await page.getByLabel('Số tài khoản nhận').fill('999999999999');
  await page.getByRole('button', { name: 'Kiểm tra' }).click();
  await expect(page.getByRole('alert')).toContainText('Không tìm thấy tài khoản với số này.');
  await expect(page.getByRole('button', { name: 'Tiếp tục' })).toBeDisabled();
});

test('stage E: the answer is lost after "Chuyển"; pressing again sends the same key and moves money once', async ({
  page,
  request,
}) => {
  const sender = await customerWithAccount(request, 'Hoàng Mất Mạng');
  const receiver = await customerWithAccount(request, 'Lý Nhận Một Lần');
  await deposit(request, sender.accountId, '500000');
  const keys: string[] = [];
  let dropped = false;
  await page.route('**/v1/transfers', async route => {
    keys.push(route.request().headers()['idempotency-key'] ?? '');
    if (dropped) return route.continue();
    dropped = true;
    await route.fetch(); // the server receives it and moves the money…
    await route.abort('internetdisconnected'); // …but the answer never arrives
  });

  await signIn(page, 'customer', sender.sub);
  await page.goto('/transfer');
  await page.getByLabel('Số tài khoản nhận').fill(receiver.accountNumber);
  await page.getByRole('button', { name: 'Kiểm tra' }).click();
  await expect(page.getByTestId('recipient')).toBeVisible();
  await page.getByLabel('Số tiền (đồng)').fill('120000');
  await page.getByRole('button', { name: 'Tiếp tục' }).click();
  await confirmWithPin(page);
  await expect(page.getByRole('alert')).toContainText('Chưa chắc giao dịch đã được thực hiện');
  await expect(page.getByRole('button', { name: 'Quay lại' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Thử lại' }).click();

  await expect(page.getByTestId('transfer-status')).toHaveText('Hoàn tất');
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
  await page.goto('/accounts');
  await expect(page.getByTestId('balance')).toHaveText('380.000 ₫');
});

test("stage E: another customer's account and a made-up id are both just not found", async ({
  page,
  request,
}) => {
  const me = await customerWithAccount(request, 'Mai Một');
  const other = await customerWithAccount(request, 'Mai Hai');
  await signIn(page, 'customer', me.sub);
  await page.goto(`/accounts/${other.accountId}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Không tìm thấy');
  await page.goto('/accounts/00000000-0000-4000-8000-000000000999');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Không tìm thấy');
});

test('stage E: the notifications page loads for a customer', async ({ page, request }) => {
  const me = await customerWithAccount(request, 'Thông Báo');
  await signIn(page, 'customer', me.sub);
  await page.getByRole('link', { name: 'Thông báo' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Thông báo');
  // Notices are written by the worker; with only the api running the list is empty.
  await expect(
    page.getByText('Chưa có thông báo').or(page.getByTestId('notification').first()),
  ).toBeVisible();
});

test('stage E: a wrong PIN moves nothing and keeps the form; the right one sends it, with its note', async ({
  page,
  request,
}) => {
  const sender = await customerWithAccount(request, 'Phạm Nhập Sai');
  const receiver = await customerWithAccount(request, 'Đỗ Nhận Nội Dung');
  await deposit(request, sender.accountId, '300000');
  const keys: string[] = [];
  await page.route('**/v1/transfers', route => {
    keys.push(route.request().headers()['idempotency-key'] ?? '');
    return route.continue();
  });

  await signIn(page, 'customer', sender.sub);
  await page.goto('/transfer');
  await page.getByLabel('Số tài khoản nhận').fill(receiver.accountNumber);
  await page.getByRole('button', { name: 'Kiểm tra' }).click();
  await expect(page.getByTestId('recipient')).toBeVisible();
  await page.getByLabel('Số tiền (đồng)').fill('100000');
  await page.getByLabel('Nội dung chuyển khoản').fill('PHAM NHAP SAI chuyen tien an trua');
  await page.getByRole('button', { name: 'Tiếp tục' }).click();
  await expect(page.getByTestId('confirm-message')).toHaveText('PHAM NHAP SAI chuyen tien an trua');

  // The dialog sends on the sixth digit; a wrong PIN is refused, counts down, and the form stays.
  await confirmWithPin(page, '000111');
  await expect(page.getByTestId('pin-error')).toContainText('Bạn còn 4 lần thử');
  await expect(page.getByTestId('pin-error')).toContainText('Tiền chưa bị trừ');
  await expect(page.getByTestId('confirm-pin')).toHaveValue('');
  await expect(page.getByTestId('confirm-amount')).toHaveText('100.000 ₫');

  // The right PIN completes the SAME attempt: the key of the first press was never spent.
  await page.getByTestId('confirm-pin').fill(E2E_PIN);
  await expect(page.getByTestId('transfer-status')).toHaveText('Hoàn tất');
  await expect(page.getByTestId('transfer-note')).toHaveText('PHAM NHAP SAI chuyen tien an trua');
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);

  // The receiver sees the note in their history too.
  const other = await (await page.context().browser()!.newContext()).newPage();
  await signIn(other, 'customer', receiver.sub);
  await other.goto(`/accounts/${receiver.accountId}`);
  await expect(other.getByTestId('history-note').first()).toHaveText(
    'PHAM NHAP SAI chuyen tien an trua',
  );
  await other.context().close();
});

test('stage E: five wrong PINs lock transfers with a clear message', async ({ page, request }) => {
  const sender = await customerWithAccount(request, 'Vũ Khóa Pin');
  const receiver = await customerWithAccount(request, 'Vũ Nhận Pin');
  await deposit(request, sender.accountId, '300000');
  await signIn(page, 'customer', sender.sub);
  await page.goto('/transfer');
  await page.getByLabel('Số tài khoản nhận').fill(receiver.accountNumber);
  await page.getByRole('button', { name: 'Kiểm tra' }).click();
  await expect(page.getByTestId('recipient')).toBeVisible();
  await page.getByLabel('Số tiền (đồng)').fill('50000');
  await page.getByRole('button', { name: 'Tiếp tục' }).click();
  await confirmWithPin(page, '000111');
  for (let i = 1; i < 5; i++) {
    await expect(page.getByTestId('pin-error')).toBeVisible();
    await page.getByTestId('confirm-pin').fill('000111');
  }
  await expect(page.getByTestId('pin-error')).toContainText('tạm khóa');
  await expect(page.getByTestId('pin-error')).toContainText('15 phút');
  await expect(page.getByTestId('confirm-pin')).toBeDisabled();
  await page.getByRole('button', { name: 'Hủy' }).click();
  await expect(page.getByRole('button', { name: 'Chuyển', exact: true })).toBeDisabled();
});
