# P1, P2 · Maker-checker, trần nạp tiền, che tên khách

> **Status:** Implemented · **Vai:** techlead · **Nhánh:** `feat/maker-checker-masking` · **Quyết định:** [ADR-22](../adr/0022-maker-checker-pii-masking.md) · **Cập nhật:** 2026-12-14
>
> Techlead waiver: bỏ qua 5 phase, 4 gate và review cặp đôi. Tài liệu này chỉ ghi kết quả.

## 1. Bối cảnh

Đây là các gap P1 (maker-checker) và P2 (lộ tên qua tra cứu người nhận) trong bản rà soát kiến trúc và nghiệp vụ trước bảo vệ, cộng thêm việc nạp tiền tại quầy chưa có trần. Thiết kế và các phương án đã bỏ: xem ADR-22.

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
| Hợp đồng API | `docs/03_HIGH_LEVEL_ARCHITECTURE.md` §7 và §7.1, `docs/deliverables/openapi.json`, `frontend/src/api/schema.d.ts` |

## 3. Test tự động

| Bộ | Kết quả |
|---|---|
| `backend` `npm test` (unit) | 155 suite, 2.047 test, xanh |
| `test/db/maker-checker.db-spec.ts` (mới, 7 case MC-01 đến MC-07) | 7/7 |
| DB spec bị ảnh hưởng: `account-lookup`, `customer-insights`, `notification-detail`, `operator-deposits`, `operator-account-status`, `funds`, `migration-revert`, `migration-run-twice` | 88/88 |
| DB spec quyền và tiền: `db-role-permissions`, `db-roles`, `db-role-provisioning`, `append-only`, `money-flow`, `auth-attacks`, `fraud-operator-http`, `session-revocation-boundary`, `security-boundaries` | 108/108 |
| `openapi-completeness` (artifact đã xuất lại) | 8/8 |
| `frontend` `vitest`, `lint`, `typecheck` | 164/164, sạch |
| Playwright (`e2e/maker-checker.spec.ts` mới, kèm các spec bị đổi tên đã che và luồng mở khóa đường dây) | xem §5 |

Những case quan trọng nhất:

- MC-03: người tạo tự duyệt bị 422. Một câu `UPDATE` trực tiếp đặt `checker_user_id = maker_user_id` bị CHECK `approval_requests_four_eyes` chặn.
- MC-04: hai người duyệt cùng lúc thì một nhận 200, một nhận 409, và chỉ có một lệnh nạp.
- MC-05: yêu cầu đã quyết không đổi được nữa, kể cả qua SQL (trigger trả `42501`).

## 4. Test thủ công

Môi trường: backend thật (`node dist/main.js`, `APP_ROLE=both`, `AUTH_MODE=local`), Postgres 17 Docker, Valkey và ElasticMQ của compose. Có hai nhân viên (An, Bình) và hai khách (Trần Thị Mai, Lê Văn Hùng). Script: `backend/test/manual/maker-checker.manual.mjs`. Output đầy đủ: [`screenshots/BL-P1-P2/manual-test.txt`](screenshots/BL-P1-P2/manual-test.txt).

| Bước | Kết quả |
|---|---|
| Hùng tra số tài khoản của Mai | 200, `ownerName: "Trần ••• Mai"` |
| Nhân viên tìm cùng số | `ownerName: "Trần Thị Mai"` (đủ tên, để đối chiếu giấy tờ) |
| An nạp 50 triệu | 201 `COMPLETED` |
| An nạp 2,5 tỷ | 422 `DEPOSIT_LIMIT_EXCEEDED`; audit `deposit` `DENIED`, không có dòng `transfers` |
| An nạp 300 triệu | 202 `PENDING_APPROVAL`; gửi lại cùng key trả cùng `approvalId`; số dư vẫn 50 triệu |
| An tự duyệt | 422 `APPROVAL_SELF_DECISION` |
| Bình duyệt | 200 `APPROVED` kèm `transferId`; số dư 350 triệu; Bình duyệt lần nữa: 409 |
| An khóa Mai vì `CONFIRMED_FRAUD`, rồi mở khóa | 202 `PENDING_APPROVAL`; tài khoản vẫn `LOCKED` |
| Bình từ chối; An gửi lại; Bình duyệt | `REJECTED`, rồi 202, rồi 200; tài khoản `ACTIVE` |
| DB sau khi chạy | 3 yêu cầu, cả 3 có người duyệt khác người tạo; 8 dòng audit `approval.*` và `deposit` `DENIED`; `check:invariants` PASS (nợ = có = 350 triệu) |

## 5. Còn mở

- Che tên ở màn nhân viên, kèm nút "xem đầy đủ" có audit (gap P3); mã hóa cột PII (P4); phân loại dữ liệu và đối chiếu Nghị định 13 (P5).
- Admin tạo phiên bản cấu hình rủi ro vẫn do một người làm (chưa có maker-checker).
- Chưa đo tải lại: luồng nạp dưới ngưỡng không đổi số câu lệnh. Luồng trên ngưỡng không nằm trong kịch bản tải.
