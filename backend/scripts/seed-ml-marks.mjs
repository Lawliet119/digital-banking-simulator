/**
 * ML M9: seed hồ sơ demo ở nhiều giai đoạn, chỉ qua API (đường ghi hợp lệ: sổ cái, outbox, worker).
 *
 *   node scripts/seed-ml-marks.mjs <api-url> <tokens.json> [số-đợt] [giãn-cách-giây]
 *
 * tokens.json: { "operator": "<token>", "customers": ["<token A>", "<token B>", "<token C>"] }
 * (ít nhất 3 khách; mỗi khách cần tài khoản CHECKING). Mỗi đợt: khách A mở một tài khoản MỚI, nhân viên
 * nạp 21 triệu, A chuyển 20 triệu sang B (tài khoản mới chuyển gần hết số dư: kiểu giao dịch model một điểm của ADR-21 thường chấm từ 50 trở lên và mở cờ ở t=0; script không kiểm, hãy xem màn Cờ gian lận sau khi seed); rồi vòng B -> C -> A một phần
 * tiền để đồ thị có chu trình cho mốc sau.
 *
 * KHÔNG lùi ngày được: `transfers` chỉ-ghi-thêm và `created_at` do DB đặt, không có đường ghi hợp lệ
 * nào cho ngày quá khứ. "Lùi ngày" ở đây làm bằng mốc nén (GRAPH_DELAYED_MARK_MS / _168_MS của worker)
 * và giãn cách giữa các đợt: đợt đầu đã qua cả hai mốc khi đợt cuối vừa chạy. Không ghi trực tiếp vào
 * bảng tiền, nên tổng sổ cái vẫn bằng 0 (kiểm bằng `npm run check:invariants` sau khi chạy).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const [api, tokensPath, waves = '3', gapSeconds = '0'] = process.argv.slice(2);
if (!api || !tokensPath) {
  console.error('Cách dùng: node scripts/seed-ml-marks.mjs <api-url> <tokens.json> [số-đợt] [giãn-cách-giây]');
  process.exit(2);
}
const { operator, customers } = JSON.parse(readFileSync(tokensPath, 'utf8'));
if (!operator || !Array.isArray(customers) || customers.length < 3) {
  console.error('tokens.json cần "operator" và ít nhất 3 token khách trong "customers"');
  process.exit(2);
}
const PIN = process.env.SEED_TRANSACTION_PIN ?? '482915';
const base = api.replace(/\/+$/, '');

/** The signed slip the `counter-deposit` form asks for. */
async function uploadSlip(token) {
  const form = new FormData();
  form.append('file', new Blob(['%PDF-1.4\nseed\n%%EOF'], { type: 'application/pdf' }), 'giay-nop-tien.pdf');
  const res = await fetch(`${base}/v1/workflow-files`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  if (res.status !== 201) throw new Error(`POST /v1/workflow-files -> ${res.status}`);
  return (await res.json()).id;
}

async function call(token, method, path, body, idempotent = false) {
  const res = await fetch(base + path, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(idempotent ? { 'Idempotency-Key': randomUUID() } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(json).slice(0, 160)}`);
  return json;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const [A, B, C] = customers;
const firstChecking = async token => (await call(token, 'GET', '/v1/accounts')).find(a => a.type === 'CHECKING').id;
const transfer = (token, from, to, amount, message) =>
  call(token, 'POST', '/v1/transfers', { fromAccountId: from, toAccountId: to, amount, transactionPin: PIN, message }, true);

const made = [];
for (let wave = 1; wave <= Number(waves); wave += 1) {
  const fresh = await call(A, 'POST', '/v1/accounts', { type: 'CHECKING' });
  // Counter deposit (ADR-25): the operator of this script must be a registered maker.
  const depositSlip = await uploadSlip(operator);
  const paid = await call(operator, 'POST', '/v1/workflows/counter-deposit/start', { input: { accountNumber: fresh.accountNumber, amount: '21000000', cashCount: '500000:42', payerName: 'Seed', payerIdNumber: '000000000000', depositSlip } }, true);
  if (paid.status !== 'COMPLETED') throw new Error(`nạp tiền chưa xong: lượt ${paid.instanceId} đang ${paid.status}`);
  const toB = await firstChecking(B);
  const toC = await firstChecking(C);
  const sent = await transfer(A, fresh.id, toB, '20000000', `Đợt ${wave}: chuyển lớn từ tài khoản mới`);
  await transfer(B, toB, toC, '19000000', `Đợt ${wave}: chuyển tiếp`);
  await transfer(C, toC, fresh.id, '18000000', `Đợt ${wave}: chuyển về`);
  made.push({ wave, transferId: sent.transferId, at: new Date().toISOString() });
  console.log(`đợt ${wave}: giao dịch dự kiến bị gắn cờ ${sent.transferId} (${sent.status})`);
  if (wave < Number(waves) && Number(gapSeconds) > 0) await sleep(Number(gapSeconds) * 1000);
}
writeFileSync('seed-ml-marks.out.json', JSON.stringify(made, null, 2));
console.log('đã ghi seed-ml-marks.out.json; chạy `npm run check:invariants` để kiểm tổng sổ cái = 0');
