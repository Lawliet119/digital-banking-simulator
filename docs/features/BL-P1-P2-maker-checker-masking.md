# P1, P2, P3 · Maker-checker (nạp tiền, mở khóa, cấu hình rủi ro), trần nạp tiền, che tên khách

> **Status:** Implemented · **Vai:** techlead · **Nhánh:** `feat/maker-checker-masking` · **Quyết định:** [ADR-22](../adr/0022-maker-checker-pii-masking.md) · **Cập nhật:** 2026-12-15
>
> Techlead waiver: bỏ qua 5 phase, 4 gate và review cặp đôi. Tài liệu này chỉ ghi kết quả.

## 1. Bối cảnh

Đây là các gap P1 (maker-checker), P2 (lộ tên qua tra cứu người nhận) và P3 (nhân viên thấy tên đầy đủ ở mọi màn) trong bản rà soát kiến trúc và nghiệp vụ trước bảo vệ, cộng thêm việc nạp tiền tại quầy chưa có trần. Thiết kế và các phương án đã bỏ: xem ADR-22.

## 2. Thay đổi

| Phần | File |
|---|---|
| Bảng `approval_requests`: CHECK bốn mắt, trigger quyết một lần, chặn DELETE | `backend/src/database/migrations/1795000042000-AddApprovalRequests.ts` |
| Ghi và đọc yêu cầu, chặn tự duyệt (422), chặn duyệt lại (409) | `backend/src/modules/accounts/approval-requests.ts` |
| Mở khóa khóa-điều-tra trả 202 và tạo yêu cầu; người duyệt mở khóa trong cùng transaction | `backend/src/modules/accounts/operator-account-status.service.ts` |
| Trần nạp, ngưỡng duyệt, ghi sổ khi được duyệt | `backend/src/modules/ledger/deposit.service.ts`, `approvals.service.ts`, `operator-approvals.controller.ts` |
| Cấu hình `DEPOSIT_LIMIT_PER_TX`, `DEPOSIT_APPROVAL_THRESHOLD`, `FOUR_EYES_UNLOCK` | `backend/src/config/validation.schema.ts`, `limits.config.ts`, `env/.env.example` |
| `maskName` dùng chung; che tên ở tra cứu, người nhận gần đây, thông báo | `backend/src/common/pii/`, `account-query.service.ts`, `customer-insights.service.ts`, `notification-query.service.ts` |
| Màn "Chờ duyệt"; nạp tiền và mở khóa hiện trạng thái chờ duyệt | `frontend/src/features/staff/ApprovalsPage.tsx`, `DepositPage.tsx`, `AccountStatusPanel.tsx`, `RingLockPanel.tsx` |
| Maker-checker cấu hình rủi ro: nộp, danh sách, duyệt, từ chối; `FOUR_EYES_RISK_CONFIG` | `backend/src/modules/risk/risk-config-http.service.ts`, `risk-config-http.controller.ts`, `accounts/approval-requests.ts` (`insertRiskConfig`, `listRiskConfig`), migration `1795000042000` (kind `RISK_CONFIG`, `payload`, `risk_rule_version`) |
| P3: tên che ở mọi màn nhân viên; `GET /v1/operator/accounts/{id}/owner-name` ghi audit `pii.reveal` | `backend/src/common/pii/mask-name.ts` (`maskedOwner`), `operator-account-search.service.ts` (`reveal`), `fraud-http.service.ts`, `graph-alerts-http.service.ts`, `approval-requests.ts` |
| Màn duyệt cấu hình của admin, nút "Hiện đầy đủ" | `frontend/src/features/staff/RiskConfigApprovalsPage.tsx`, `RevealName.tsx`, `RiskConfigPage.tsx`, `RiskConfigNewPage.tsx` |
| Hợp đồng API | `docs/03_HIGH_LEVEL_ARCHITECTURE.md` §7 và §7.1, `docs/deliverables/openapi.json`, `frontend/src/api/schema.d.ts` |

## 3. Test tự động

| Bộ | Kết quả |
|---|---|
| `backend` `npm test` (unit) | 155 suite, 2.047 test, xanh |
| `test/db/maker-checker.db-spec.ts` (mới, 7 case MC-01 đến MC-07) | 7/7 |
| `test/db/risk-config-approval.db-spec.ts` (mới, RC-01 đến RC-06: nộp, tự duyệt 422 và CHECK DB, quyết một lần 409, hai người duyệt cùng lúc, nộp lại, cấu hình sai, operator bị chặn) | 6/6 |
| `test/db/pii-reveal.db-spec.ts` (mới, PR-01 đến PR-03: tên che, hiện có audit, audit lỗi thì không trả tên, quyền và id sai) | 3/3 |
| DB spec đổi kỳ vọng sang tên che: `operator-account-search`, `fraud-operator-http`, `account-lookup`; `risk-config-http` chạy với bốn mắt tắt (`NODE_ENV=test`) | xanh |
| DB spec bị ảnh hưởng: `account-lookup`, `customer-insights`, `notification-detail`, `operator-deposits`, `operator-account-status`, `funds`, `migration-revert`, `migration-run-twice` | 88/88 |
| DB spec quyền và tiền: `db-role-permissions`, `db-roles`, `db-role-provisioning`, `append-only`, `money-flow`, `auth-attacks`, `fraud-operator-http`, `session-revocation-boundary`, `security-boundaries` | 108/108 |
| `openapi-completeness` (artifact đã xuất lại) | 8/8 |
| `frontend` `vitest`, `lint`, `typecheck` | 164/164, sạch |
| Playwright 1 worker (`e2e/maker-checker.spec.ts`, `contracts.spec.ts` duyệt cấu hình bằng hai admin, ca P3 che tên và hiện đầy đủ) | 53 ca: 49 xanh ở lượt đầu, 4 ca còn kỳ vọng tên đầy đủ đã sửa (`staff`, `ui-v2`, `contracts`) và 16/16 xanh khi chạy lại bốn spec đó |

Những case quan trọng nhất:

- MC-03: người tạo tự duyệt bị 422. Một câu `UPDATE` trực tiếp đặt `checker_user_id = maker_user_id` bị CHECK `approval_requests_four_eyes` chặn.
- MC-04: hai người duyệt cùng lúc thì một nhận 200, một nhận 409, và chỉ có một lệnh nạp.
- MC-05: yêu cầu đã quyết không đổi được nữa, kể cả qua SQL (trigger trả `42501`).

## 4. Test thủ công

Môi trường: backend thật (`node dist/main.js`, `APP_ROLE=both`, `AUTH_MODE=local`), Postgres 17 Docker, Valkey và ElasticMQ của compose. Có hai nhân viên (An, Bình) và hai khách (Trần Thị Mai, Lê Văn Hùng). Script: `backend/test/manual/maker-checker.manual.mjs`. Output đầy đủ: [`screenshots/BL-P1-P2/manual-test.txt`](screenshots/BL-P1-P2/manual-test.txt).

| Bước | Kết quả |
|---|---|
| Hùng tra số tài khoản của Mai | 200, `ownerName: "Trần ••• Mai"` |
| Nhân viên tìm cùng số | `ownerName: "Trần ••• Mai"` (màn nhân viên cũng che, P3) |
| Nhân viên bấm "Hiện đầy đủ" | 200 `{ ownerName: "Trần Thị Mai" }`; audit `pii.reveal` không chứa tên |
| An nạp 50 triệu | 201 `COMPLETED` |
| An nạp 2,5 tỷ | 422 `DEPOSIT_LIMIT_EXCEEDED`; audit `deposit` `DENIED`, không có dòng `transfers` |
| An nạp 300 triệu | 202 `PENDING_APPROVAL`; gửi lại cùng key trả cùng `approvalId`; số dư vẫn 50 triệu |
| An tự duyệt | 422 `APPROVAL_SELF_DECISION` |
| Bình duyệt | 200 `APPROVED` kèm `transferId`; số dư 350 triệu; Bình duyệt lần nữa: 409 |
| An khóa Mai vì `CONFIRMED_FRAUD`, rồi mở khóa | 202 `PENDING_APPROVAL`; tài khoản vẫn `LOCKED` |
| Bình từ chối; An gửi lại; Bình duyệt | `REJECTED`, rồi 202, rồi 200; tài khoản `ACTIVE` |
| Admin A nộp cấu hình rủi ro đang hiệu lực | 202 `PENDING_APPROVAL`; nộp lại cùng `approvalId`; phiên bản hiện hành vẫn 9 |
| A tự duyệt; operator mở hàng chờ cấu hình; operator duyệt qua hàng chờ operator | 422 `APPROVAL_SELF_DECISION`; 403; 404 |
| Admin B duyệt; duyệt lần nữa | 200 `APPROVED` kèm `version: 10`; 409 `APPROVAL_ALREADY_DECIDED` |
| DB sau khi chạy | Mọi yêu cầu đã quyết (DEPOSIT, UNLOCK, RISK_CONFIG) có người duyệt khác người tạo; yêu cầu RISK_CONFIG đã duyệt trỏ về `risk_rule_version`; có đủ audit `approval.*`, `risk_config.request/approve/create`, `pii.reveal`; `check:invariants` PASS (nợ = có) |

## 5. Còn mở

- Mã hóa cột PII (P4). Phân loại dữ liệu và đối chiếu Nghị định 13 (P5) đã bỏ khỏi phạm vi theo quyết định của techlead 2026-12-15.
- Chưa che tên trong các ô nhập số tài khoản của quỹ và ở nhãn đồ thị (`FlowGraphCanvas`) bằng nút hiện riêng: đồ thị dùng tên che, muốn tên đầy đủ thì mở hồ sơ tài khoản.
- Chưa đo tải lại: luồng nạp dưới ngưỡng không đổi số câu lệnh. Luồng trên ngưỡng và luồng duyệt cấu hình không nằm trong kịch bản tải.
