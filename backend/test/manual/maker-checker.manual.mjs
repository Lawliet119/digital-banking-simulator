import { randomUUID, randomInt } from 'node:crypto';
/**
 * Manual test of ADR-22 (maker-checker, deposit cap, masked names, reveal, risk config approval) against a running backend.
 * Tokens: `npm run --silent auth:dev-token -- --role operator --sub nv-quay-an` (OPA), another operator
 * sub (OPB) and two customer subs (CUS, CUS2), passed as environment variables. Output: docs/features/
 * screenshots/BL-P1-P2/manual-test.txt.
 *   OPA=… OPB=… CUS=… CUS2=… node test/manual/maker-checker.manual.mjs
 */
const env = process.env;
const API = env.DBS_API ?? 'http://127.0.0.1:3000/v1';
const call = async (token, method, path, body, key) => {
  const r = await fetch(API + path, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text(); let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: r.status, body: json };
};
const show = (label, r) => console.log(`${label}\n  -> ${r.status} ${JSON.stringify(r.body)}`);
const pad = (n, s) => String(n).padStart(s, '0');
const qr = name => [`0011950${pad(randomInt(1e6 - 1), 6).slice(0, 5)}`.padEnd(12, '7'), '', name, '15061995', 'Nữ', 'Số 1 Đường Mẫu, Phường Mẫu, Thành phố Mẫu', '01072021'].join('|');
async function onboard(token, name) {
  const p = await call(token, 'POST', '/customers/me', { idCardQr: qr(name), phoneNumber: `09${pad(randomInt(1e8), 8)}`, transactionPin: '482915' });
  if (p.status !== 200) throw new Error(JSON.stringify(p));
  const a = await call(token, 'POST', '/accounts', { type: 'CHECKING' });
  return a.body;
}
const { OPA, OPB, CUS, CUS2, ADA, ADB } = env;
const mai = await onboard(CUS, 'Trần Thị Mai');
const hung = await onboard(CUS2, 'Lê Văn Hùng');
console.log(`Khách Trần Thị Mai: ${mai.accountNumber} (${mai.id})\nKhách Lê Văn Hùng: ${hung.accountNumber}`);

console.log('\n== 1. Che tên khi tra cứu người nhận ==');
show('Hùng tra số tài khoản của Mai', await call(CUS2, 'GET', `/accounts/lookup?accountNumber=${mai.accountNumber}`));
show('Nhân viên tìm cùng số (tên cũng được che)', await call(OPA, 'GET', `/operator/accounts?q=${mai.accountNumber}`));
show('Nhân viên bấm "Hiện đầy đủ" (ghi audit pii.reveal)', await call(OPA, 'GET', `/operator/accounts/${mai.id}/owner-name`));

console.log('\n== 2. Trần nạp tiền ==');
show('NV An nạp 50.000.000 (dưới ngưỡng)', await call(OPA, 'POST', '/operator/deposits', { toAccountId: mai.id, amount: '50000000' }, randomUUID()));
show('NV An nạp 2.500.000.000 (trên trần 2 tỷ)', await call(OPA, 'POST', '/operator/deposits', { toAccountId: mai.id, amount: '2500000000' }, randomUUID()));

console.log('\n== 3. Maker-checker nạp tiền lớn ==');
const key = randomUUID();
const filed = await call(OPA, 'POST', '/operator/deposits', { toAccountId: mai.id, amount: '300000000' }, key);
show('NV An nạp 300.000.000 (trên ngưỡng 100 triệu)', filed);
show('NV An gửi lại cùng Idempotency-Key', await call(OPA, 'POST', '/operator/deposits', { toAccountId: mai.id, amount: '300000000' }, key));
show('Số dư Mai lúc này', await call(CUS, 'GET', `/accounts/${mai.id}`));
show('NV An tự duyệt', await call(OPA, 'POST', `/operator/approvals/${filed.body.approvalId}/approve`));
show('NV Bình duyệt', await call(OPB, 'POST', `/operator/approvals/${filed.body.approvalId}/approve`));
show('NV Bình duyệt lần nữa', await call(OPB, 'POST', `/operator/approvals/${filed.body.approvalId}/approve`));
show('Số dư Mai sau duyệt', await call(CUS, 'GET', `/accounts/${mai.id}`));

console.log('\n== 4. Maker-checker mở khóa vì gian lận ==');
show('NV An khóa Mai vì CONFIRMED_FRAUD', await call(OPA, 'POST', `/operator/accounts/${mai.id}/lock`, { reason: 'CONFIRMED_FRAUD' }));
const unl = await call(OPA, 'POST', `/operator/accounts/${mai.id}/unlock`, { reason: 'Khách đã xác minh tại quầy' });
show('NV An mở khóa', unl);
show('Hàng chờ (NV Bình xem)', await call(OPB, 'GET', '/operator/approvals'));
show('NV Bình từ chối', await call(OPB, 'POST', `/operator/approvals/${unl.body.approvalId}/reject`));
const unl2 = await call(OPA, 'POST', `/operator/accounts/${mai.id}/unlock`, { reason: 'Đã đủ giấy tờ' });
show('NV An gửi lại yêu cầu mở khóa', unl2);
show('NV Bình duyệt', await call(OPB, 'POST', `/operator/approvals/${unl2.body.approvalId}/approve`));
show('Trạng thái tài khoản Mai (NV tìm)', await call(OPA, 'GET', `/operator/accounts?q=${mai.accountNumber}`));
console.log(`\nMAI_ID=${mai.id}`);

console.log('\n== 5. Maker-checker cho cấu hình rủi ro (ADA nộp, ADB duyệt) ==');
const current = await call(ADA, 'GET', '/admin/risk-config');
const config = current.body.config;
delete config.rules;
console.log(`Phiên bản đang hiệu lực: ${current.body.version}`);
const filedCfg = await call(ADA, 'POST', '/admin/risk-config/versions', { config });
show('ADA nộp cấu hình', filedCfg);
show('ADA nộp lại đúng cấu hình đó (cùng approvalId)', await call(ADA, 'POST', '/admin/risk-config/versions', { config }));
show('Phiên bản hiện hành chưa đổi', { status: 200, body: { version: (await call(ADA, 'GET', '/admin/risk-config')).body.version } });
show('ADA tự duyệt', await call(ADA, 'POST', `/admin/risk-config/approvals/${filedCfg.body.approvalId}/approve`));
show('Operator vào hàng chờ cấu hình', await call(OPA, 'GET', '/admin/risk-config/approvals'));
show('Operator duyệt qua hàng chờ operator', await call(OPA, 'POST', `/operator/approvals/${filedCfg.body.approvalId}/approve`));
show('ADB duyệt', await call(ADB, 'POST', `/admin/risk-config/approvals/${filedCfg.body.approvalId}/approve`));
show('ADB duyệt lần nữa', await call(ADB, 'POST', `/admin/risk-config/approvals/${filedCfg.body.approvalId}/approve`));
show('Phiên bản hiện hành sau khi duyệt', { status: 200, body: { version: (await call(ADA, 'GET', '/admin/risk-config')).body.version } });
