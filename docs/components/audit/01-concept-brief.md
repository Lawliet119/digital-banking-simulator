# audit — Concept Brief

> **Status:** Implemented · **Owner:** Dev · **Verified against code:** một phần: bảng `audit_log` (DBS-26), trigger append-only (DBS-27), `AuditService.record` ghi trong transaction của module gọi (DBS-56). Chưa có trên `main`: API tra cứu UC-8 (DBS-103, PR #59 đang mở) · **Cập nhật:** 2026-11-07

## Component

| | |
|---|---|
| **Slug** | `audit` |
| **Loại** | 🟡 Supporting · module backend (thư viện + API tra cứu) |
| **Chạy ở** | `api` và `worker` (là thư viện mọi module ghi dữ liệu gọi; API tra cứu chỉ ở `api`) |
| **Use case / NFR** | UC-8 |
| **Sở hữu bảng** | `audit_log` (chỉ INSERT và SELECT) |
| **Task trong roadmap** | Task 4 của roadmap cũ (đã xóa ngày 2026-11-07); việc đang làm xem bảng task trên board và [docs/features](../../features/README.md) |

## Vấn đề

Nhật ký thao tác rời rạc và có thể bị sửa nên không đáp ứng kiểm toán, khó điều tra sự cố (P-4 trong BRD Phần 1).

## Ý tưởng

- Thư viện `AuditService.record(manager, …)` được module ghi dữ liệu gọi **trong transaction của chính nó**; không ghi được nhật ký thì cả transaction rollback.
- Bảng `audit_log` chỉ cấp quyền INSERT/SELECT ở mức DB.
- Ghi cả truy cập dữ liệu nhạy cảm và các lần bị từ chối quyền: từ chối sở hữu (404, `NOT_OWNER`, action của thao tác bị thử) và từ chối vai trò (403 của `RolesGuard`, action `access.denied`, `NO_PERMISSION`; BL-132).
- Khách có tài khoản bị khóa thử một route ghi (403 `ACCOUNT_SUSPENDED` của `SuspendedCustomerGuard`): action `customer.suspended_attempt`, DENIED, target là mẫu route, `reason = ACCOUNT_SUSPENDED`, không ghi thân request (BL-468). Gộp theo người dùng và phút: guard mở transaction riêng, khóa advisory theo người dùng, chỉ ghi khi phút hiện tại chưa có dòng (một lần tra index `audit_log (actor_user_id, occurred_at)`). Chi phí chỉ rơi vào đường bị chặn. Không ghi được thì lỗi lan ra (500), như BL-132. Lệnh đọc bị chặn không ghi.
- `action`, `actor_role` và `target_type` là registry đóng ở compile time (`backend/src/modules/audit/audit.registry.ts`, danh sách đầy đủ ở đó); cột DB vẫn là text mở.
- `correlationId` xuyên suốt API → outbox → consumer → audit. Với hành động gắn vào một giao dịch, dòng audit mang mã của giao dịch (kể cả lượt operator xem `fraud_flag.view` và review `fraud_flag.review`; mã request nằm ở `metadata.id`), để auditor tra trọn chuỗi bằng một mã (DBS-135, BL-226).
- `fraud_flag.review` có thêm `metadata.closedBy` (BL-467): `REVIEW`, `ACCOUNT_LOCK` hoặc `RING_DISMISS`, cùng giá trị với `fraud_flags.closed_by_action`. Đây là khóa metadata thứ tư sau `id`, `reason`, `count`; giá trị thuộc tập đóng và được guard metadata kiểm lúc chạy, như `reason`.
- BL-474 thêm hai hành động: `graph_alert.reopen` (target `graph_alert`, `metadata.count` = số cờ mở lại) và `fraud_flag.reopen` (target `fraud_flag`, `metadata.closedBy = ACCOUNT_LOCK`, một dòng mỗi cờ), cùng mã tương quan của request.

## Ngoài phạm vi (v1)

- Export sang S3 Object Lock (tùy chọn).
- Báo cáo theo chuẩn cơ quan quản lý.

## Liên kết

- Thiết kế cấp hệ thống: [docs/03](../../03_HIGH_LEVEL_ARCHITECTURE.md) — §8 Dữ liệu; §12 Bảo mật; §14 Quan sát (`correlationId`).
- Nghiệp vụ, yêu cầu và mô hình miền: [docs/BRD.md](../../BRD.md).
- Quy tắc code và những điều phải giữ: [`backend/src/modules/audit/README.md`](../../../backend/src/modules/audit/README.md).
- Giao diện và mốc: Task 4 của roadmap cũ (đã xóa); việc đang làm xem bảng task trên board và [docs/features](../../features/README.md). Thiết kế chi tiết nằm ở các mục docs/03 nêu trên (không có file 02 riêng).
