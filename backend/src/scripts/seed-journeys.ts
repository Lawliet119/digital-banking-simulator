import { randomUUID } from 'node:crypto';
import { sampleIdCardQr, SAMPLE_TRANSACTION_PIN } from '@common/id-card/id-card-sample';
import { cashCountOf } from '@common/money/cash-count';
import { DEFAULT_KEY_DIR, mintDevToken } from './dev-auth';
import { requestJson, SeedError } from './seed-core';

/**
 * Local test data for the workflow screens: one run of each journey at each place it can stand, so
 * every screen has something to open. It goes through the API like the app does, needs a backend with
 * `AUTH_MODE=local` and the maker `demo-operator` and checker `demo-checker`; each part runs once. The
 * money-laundering part needs the backend's graph layer and runs when `NEO4J_URI` is set here too.
 *
 *   npm run seed:journeys
 */
const BASE = 'http://127.0.0.1:3000';
const MAKER = 'demo-operator';
const CHECKER = 'demo-checker';

interface Account {
  id: string;
  accountNumber: string;
  balance?: string;
}
interface Customer {
  sub: string;
  name: string;
  token: string;
  account: Account;
}
interface Staff {
  token: string;
}

const token = (role: 'operator' | 'customer', sub: string): Promise<string> =>
  mintDevToken({ role, sub, dir: DEFAULT_KEY_DIR });

const get = async <T>(who: string, path: string): Promise<T> =>
  (await requestJson<T>(`${BASE}${path}`, 'GET', who)).data;
const post = async <T>(who: string, path: string, body: unknown, key?: string): Promise<T> =>
  (await requestJson<T>(`${BASE}${path}`, 'POST', who, body, key)).data;

/** A one-page PDF a viewer can open, saying what it stands for. */
function samplePdf(title: string): Blob {
  const text = `BT /F1 20 Tf 60 760 Td (${title}) Tj 0 -30 Td (DU LIEU MAU - KHONG CO THAT) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const table = offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${table}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new Blob([body], { type: 'application/pdf' });
}

async function upload(who: string, path: string, name: string): Promise<string> {
  const form = new FormData();
  form.append('file', samplePdf(name.replace('.pdf', '')), name);
  const response = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${who}` },
    body: form,
  });
  if (response.status !== 201) throw new Error(`Upload ${name}: HTTP ${response.status}`);
  return ((await response.json()) as { id: string }).id;
}

async function customer(
  sub: string,
  name: string,
  serial: string,
  phone: string,
): Promise<Customer> {
  const mine = await token('customer', sub);
  await post(mine, '/v1/customers/me', {
    idCardQr: sampleIdCardQr({
      fullName: name,
      dateOfBirth: '1992-03-15',
      gender: 'FEMALE',
      province: '001',
      serial,
      permanentAddress: 'Số 1 Đường Mẫu, Hà Nội',
    }),
    phoneNumber: phone,
    transactionPin: SAMPLE_TRANSACTION_PIN,
  });
  const open = await get<Account[]>(mine, '/v1/accounts');
  const account = open[0] ?? (await post<Account>(mine, '/v1/accounts', { type: 'CHECKING' }));
  return { sub, name, token: mine, account };
}

/**
 * A part has run when its first customer holds money, or is suspended: a seeded request locks one of
 * them, and a suspended customer is refused on every route. Asked before anything is created.
 */
async function alreadySeeded(sub: string): Promise<boolean> {
  try {
    const accounts = await get<Account[]>(await token('customer', sub), '/v1/accounts');
    return accounts.some(account => BigInt(account.balance ?? '0') > 0n);
  } catch (error) {
    const body = error instanceof SeedError ? (error.responseBody as { errorCode?: string }) : null;
    if (body?.errorCode === 'ACCOUNT_SUSPENDED') return true;
    throw error;
  }
}

/** Starts a run as the maker and says which one it is. */
async function start(maker: Staff, key: string, input: Record<string, string>): Promise<string> {
  const run = await post<{ instanceId: string }>(
    maker.token,
    `/v1/workflows/${key}/start`,
    { input },
    randomUUID(),
  );
  return run.instanceId;
}

async function deposit(
  maker: Staff,
  into: Customer,
  amount: string,
  approver?: string,
): Promise<string> {
  return start(maker, 'counter-deposit', {
    accountNumber: into.account.accountNumber,
    amount,
    cashCount: cashCountOf(BigInt(amount)),
    payerName: into.name,
    payerIdNumber: '001099012345',
    depositSlip: await upload(maker.token, '/v1/workflow-files', 'giay-nop-tien.pdf'),
    ...(approver && {
      fundsSource: 'asset_sale',
      fundsDocument: await upload(maker.token, '/v1/workflow-files', 'hop-dong-mua-ban.pdf'),
      approver,
    }),
  });
}

interface Task {
  id: string;
  instanceId: string;
}

const openTasks = (who: Staff): Promise<Task[]> =>
  get<Task[]>(who.token, '/v1/workflow-tasks?status=open');

/** Completes the open step of a run; whoever holds it is the one passed in. */
async function decide(
  who: Staff,
  instanceId: string,
  decision: 'approved' | 'rejected',
  body: { input?: Record<string, string>; note?: string } = {},
): Promise<void> {
  const task = (await openTasks(who)).find(item => item.instanceId === instanceId);
  if (!task) throw new Error(`No open step of run ${instanceId} for this person`);
  await post(who.token, `/v1/workflow-tasks/${task.id}/decide`, { decision, ...body });
}

async function transfer(from: Customer, to: Customer, amount: string): Promise<string> {
  const sent = await post<{ transferId: string }>(
    from.token,
    '/v1/transfers',
    {
      fromAccountId: from.account.id,
      toAccountId: to.account.id,
      amount,
      transactionPin: SAMPLE_TRANSACTION_PIN,
    },
    randomUUID(),
  );
  return sent.transferId;
}

/** A customer asks about a transfer; answers with the run that was started for it. */
async function dispute(
  maker: Staff,
  from: Customer,
  transferId: string,
  reason: string,
  description: string,
): Promise<string> {
  const before = new Set((await openTasks(maker)).map(task => task.instanceId));
  const attachment = await upload(from.token, '/v1/dispute-files', 'sao-ke.pdf');
  await post(
    from.token,
    `/v1/transfers/${transferId}/dispute`,
    { reason, description, attachment },
    randomUUID(),
  );
  const run = (await openTasks(maker)).find(task => !before.has(task.instanceId));
  if (!run) throw new Error('The dispute gave the maker no task');
  return run.instanceId;
}

async function journeys(maker: Staff, checker: Staff, approver: string): Promise<void> {
  if (await alreadySeeded('demo-khach-tra-soat')) {
    process.stdout.write('Journeys already seeded.\n');
    return;
  }
  const sender = await customer('demo-khach-tra-soat', 'Lê Thu Trang', '810001', '0912000001');
  const receiver = await customer('demo-khach-nhan', 'Phạm Quốc Bảo', '810002', '0912000002');
  const depositor = await customer('demo-khach-nap', 'Vũ Hải Nam', '810003', '0912000003');
  const waitingLock = await customer(
    'demo-khach-khoa-cho',
    'Đặng Minh Khôi',
    '810004',
    '0912000004',
  );
  const locked = await customer('demo-khach-khoa-han', 'Bùi Ngọc Lan', '810005', '0912000005');
  const released = await customer('demo-khach-bo-khoa', 'Hoàng Gia Huy', '810006', '0912000006');
  const untouched = await customer('demo-khach-khoa-moi', 'Ngô Thanh Tâm', '810007', '0912000007');

  // Counter deposits: below the threshold, then above it in every state.
  await deposit(maker, sender, '20000000');
  for (const who of [waitingLock, locked, released, untouched]) {
    await deposit(maker, who, '3000000');
  }
  await deposit(maker, depositor, '5000000');
  await decide(checker, await deposit(maker, depositor, '120000000', approver), 'approved', {
    note: 'Đủ chứng từ',
  });
  await decide(checker, await deposit(maker, depositor, '130000000', approver), 'rejected', {
    note: 'Hợp đồng thiếu chữ ký bên mua',
  });
  await deposit(maker, depositor, '150000000', approver);

  // Disputes: one transfer left alone, then one request at each step.
  const amounts = ['150000', '200000', '300000', '400000', '500000', '600000', '700000'];
  const sent: string[] = [];
  for (const amount of amounts) sent.push(await transfer(sender, receiver, amount));
  const investigate = (instanceId: string, contacted = true): Promise<void> =>
    decide(maker, instanceId, 'approved', {
      input: {
        findings: 'Đã đối chiếu sổ cái, lệnh ghi đúng',
        proposal: 'Liên hệ người nhận hoàn trả',
        ...(contacted && {
          contactResult: 'AGREED_TO_RETURN',
          contactNote: 'Người nhận hẹn trong ngày',
        }),
      },
    });

  await dispute(maker, sender, sent[1], 'WRONG_RECIPIENT', 'Chuyển nhầm sang người khác');
  await investigate(
    await dispute(maker, sender, sent[2], 'WRONG_AMOUNT', 'Chuyển thừa một số không'),
  );
  const returned = await dispute(maker, sender, sent[3], 'SCAM_SUSPECTED', 'Nghi bị lừa đảo');
  await investigate(returned);
  await decide(checker, returned, 'rejected', { note: 'Thiếu sao kê của người nhận' });
  const replying = await dispute(maker, sender, sent[4], 'OTHER', 'Cần xác nhận lại giao dịch');
  await investigate(replying);
  await decide(checker, replying, 'approved', { note: 'Thống nhất với đề xuất' });
  const answered = await dispute(maker, sender, sent[5], 'NOT_RECEIVED', 'Người nhận báo chưa có');
  await investigate(answered, false);
  await decide(checker, answered, 'approved', { note: 'Tiền đã ghi có' });
  await decide(maker, answered, 'approved', {
    input: { reply: 'Tiền đã vào tài khoản người nhận lúc chuyển' },
  });

  // Waiting for the maker with no recipient to contact: the form asks the investigation only.
  await dispute(maker, sender, sent[6], 'NOT_RECEIVED', 'Người nhận chưa thấy tiền');

  // Account locks: waiting for the checker, confirmed, and lifted.
  const lock = async (who: Customer, extra: Record<string, string>): Promise<string> =>
    start(maker, 'fraud-review', {
      accountNumber: who.account.accountNumber,
      checker: approver,
      ...extra,
    });
  await lock(waitingLock, {
    reason: 'police_request',
    policeRef: '01/MP-THU-NGHIEM',
    policeFile: await upload(maker.token, '/v1/workflow-files', 'cong-van.pdf'),
  });
  await decide(
    checker,
    await lock(locked, {
      reason: 'customer_report',
      complaintFile: await upload(maker.token, '/v1/workflow-files', 'don-to-cao.pdf'),
    }),
    'approved',
    { note: 'Đủ căn cứ khóa' },
  );
  await decide(
    checker,
    await lock(released, { reason: 'other', note: 'Rà soát theo yêu cầu nội bộ' }),
    'rejected',
    { note: 'Không đủ căn cứ' },
  );

  process.stdout.write(
    [
      'Seeded. Customers (PIN ' + SAMPLE_TRANSACTION_PIN + '):',
      ...[sender, receiver, depositor, waitingLock, locked, released, untouched].map(
        who => `  ${who.sub.padEnd(22)} ${who.account.accountNumber}  ${who.name}`,
      ),
      '',
    ].join('\n'),
  );
}

interface Alert {
  id: string;
  pattern: string;
  accounts: string[];
}

/**
 * The three patterns the graph layer looks for, made with real transfers, and a lock waiting for the
 * checker because of the cycle. The alerts themselves are left open for the screen.
 */
async function moneyLaundering(maker: Staff, approver: string): Promise<void> {
  const people: [string, string][] = [
    ['vong-1', 'Trịnh Quốc Việt'],
    ['vong-2', 'Lý Thanh Hằng'],
    ['vong-3', 'Đỗ Anh Tuấn'],
    ['gom-nguon', 'Phan Thị Mỹ'],
    ['gom-1', 'Vương Đức Long'],
    ['gom-2', 'Tạ Thu Uyên'],
    ['gom-3', 'Mai Xuân Phúc'],
    ['gom-4', 'Cao Bích Ngọc'],
    ['gom-5', 'Lương Hữu Đạt'],
    ['gom-dich', 'Đinh Gia Khang'],
    ['tiep-1', 'Hồ Kim Chi'],
    ['tiep-2', 'Châu Minh Trí'],
    ['tiep-3', 'Kiều Nhật Hạ'],
  ];
  if (await alreadySeeded('demo-aml-vong-1')) {
    process.stdout.write('Money laundering already seeded.\n');
    return;
  }
  const all: Customer[] = [];
  for (const [index, [key, name]] of people.entries()) {
    const serial = String(820001 + index);
    const phone = `0913${String(index + 1).padStart(6, '0')}`;
    all.push(await customer(`demo-aml-${key}`, name, serial, phone));
  }
  const [a, b, c, source, m1, m2, m3, m4, m5, destination, first, middle, last] = all;
  const before = (await get<{ items: Alert[] }>(maker.token, '/v1/operator/graph-alerts')).items
    .length;

  for (const who of [a, b, c, first]) await deposit(maker, who, '5000000');
  await deposit(maker, source, '10000000');
  // A circle that keeps at least 95% of the money at every step.
  await transfer(a, b, '4000000');
  await transfer(b, c, '3900000');
  await transfer(c, a, '3850000');
  // One source, five go-betweens, one destination.
  const mules = [m1, m2, m3, m4, m5];
  for (const mule of mules) await transfer(source, mule, '1500000');
  for (const mule of mules) await transfer(mule, destination, '1450000');
  // Received and sent on almost unchanged.
  await transfer(first, middle, '3000000');
  await transfer(middle, last, '2990000');

  // The worker finds the patterns a moment after the transfers.
  let alerts: Alert[] = [];
  for (let attempt = 0; attempt < 60; attempt++) {
    alerts = (await get<{ items: Alert[] }>(maker.token, '/v1/operator/graph-alerts')).items;
    const patterns = new Set(alerts.map(alert => alert.pattern));
    if (alerts.length >= before + 3 && patterns.size >= 3) break;
    await new Promise(done => setTimeout(done, 1000));
  }
  const cycle = alerts.find(
    alert => alert.pattern === 'LAYERING_CYCLE' && alert.accounts.includes(a.account.id),
  );
  if (!cycle) throw new Error('No alert for the circle: is the graph layer of the backend on?');
  await start(maker, 'fraud-review', {
    accountNumber: a.account.accountNumber,
    checker: approver,
    reason: 'aml',
    graphAlert: cycle.id,
  });

  process.stdout.write(
    [
      'Seeded money laundering:',
      ...all.map(who => `  ${who.sub.padEnd(22)} ${who.account.accountNumber}  ${who.name}`),
      `  alerts: ${alerts.map(alert => alert.pattern).join(', ')}`,
      '',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  const maker: Staff = { token: await token('operator', MAKER) };
  const checker: Staff = { token: await token('operator', CHECKER) };
  const checkers = await get<{ userId: string; email: string }[]>(
    maker.token,
    '/v1/workflow-staff?role=operator&kind=checker',
  );
  const approver = checkers.find(person => person.email.startsWith(CHECKER))?.userId;
  if (!approver) throw new Error(`Register the checker first: ${CHECKER}`);

  await journeys(maker, checker, approver);
  if (process.env.NEO4J_URI) await moneyLaundering(maker, approver);
  else process.stdout.write('Money laundering skipped: NEO4J_URI is not set.\n');
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
