# Khóa xem xét và khóa thật (PR fraud): thiết kế

- Ngày: 2026-12-16
- Nền: `main` tại `edb9961e` (sau W3, PR #336)
- Nhánh: `feat/workflow-fraud-review-lock`

## 1. Mục tiêu

Không operator nào tự mình khóa vĩnh viễn hoặc mở khóa một tài khoản khách. Khóa bắt đầu bằng **khóa xem xét** do một maker, và kết thúc bằng quyết định của một **checker được chỉ định đích danh**: **Khóa thật** (vĩnh viễn) hoặc **Bỏ khóa**.

Lỗ hổng đang có trên `main`: operator khóa `CONFIRMED_FRAUD`, khóa lại bằng `OPERATOR_LOCK` (đổi lý do không cần duyệt), rồi `POST unlock` mở thẳng.

## 2. Trạng thái của tài khoản

Không thêm giá trị `status`. Khóa xem xét là `status = LOCKED` với `lock_reason = 'UNDER_REVIEW'`, nên event `AccountStatusChanged`, consumer thông báo và kiểu ở frontend giữ nguyên.

| Từ | Đến | Ai |
|---|---|---|
| `ACTIVE` | `LOCKED` / `UNDER_REVIEW` | hành động `review_lock` (maker start) |
| `LOCKED` / `UNDER_REVIEW` | `LOCKED` / `CONFIRMED_FRAUD` | hành động `confirm_lock` (checker: Khóa thật) |
| `LOCKED` / `UNDER_REVIEW` | `ACTIVE` | hành động `release_lock` (checker: Bỏ khóa) |
| mọi `LOCKED` khác, kể cả `lock_reason` NULL | không đi đâu | vĩnh viễn |

Trigger `BEFORE UPDATE OF status, lock_reason` trên `accounts` (chỉ chạy khi một trong hai cột thật sự đổi, nên cập nhật số dư không chịu thêm gì) từ chối mọi chuyển khác. Điều này chặn cả hai đường: `LOCKED → ACTIVE`, và hạ lý do của một khóa thật xuống `UNDER_REVIEW` để rồi bỏ khóa.

`accounts.review_instance_id` ghi lượt workflow đang giữ khóa xem xét. `confirm_lock` và `release_lock` chỉ chạy trên khóa của chính lượt đó.

## 3. Workflow `fraud-review`

Gieo bằng migration mới, `start_roles = {operator}`, `start_kind = maker`. Form: số tài khoản, checker (lọc loại checker), ghi chú (tùy chọn).

```
start ─▶ api review_lock ──success──▶ human "Quyết định khóa" ──approved (Khóa thật)─▶ api confirm_lock ─▶ end completed
              │                                  └─────────────rejected (Bỏ khóa)────▶ api release_lock ─▶ end rejected
              └──failure──▶ end failed
```

- `review_lock` trên tài khoản đã `LOCKED` (bất kể lý do) trả `failure`, không đụng gì vào tài khoản.
- `review_lock` thu hồi phiên của chủ tài khoản trong transaction và publish lên Redis **sau khi commit**. Engine có thêm danh sách việc-sau-commit, gom theo từng lần thử của transaction.
- `confirm_lock` chạy `AccountLockHooks` với `CONFIRMED_FRAUD`, nên `FraudLockListener` hiện có đóng các cờ. `review_lock` không đóng cờ nào. `release_lock` không đụng cờ.
- Actor trong audit của `confirm_lock` và `release_lock` là checker. Engine thêm `deciderId` (người quyết định, cả hai nhánh); `approverId` của `deposit` giữ nguyên nghĩa.

## 4. Bất biến không phụ thuộc đồ thị

Admin publish được đồ thị tùy ý từ Builder, nên các luật sau nằm trong code:

1. `confirm_lock` và `release_lock` từ chối khi chưa có quyết định Human trong lượt chạy.
2. Một lượt chạy **không được kết thúc** (bất kỳ trạng thái cuối nào) khi còn giữ khóa xem xét. Vi phạm thì cả transaction rollback: lúc start thì không có gì bị khóa, lúc quyết định thì task vẫn mở. Mã lỗi mới `WORKFLOW_REVIEW_UNRESOLVED`.

## 5. Gỡ bỏ

- `POST /v1/operator/accounts/{id}/lock` và `/unlock`, `FOUR_EYES_UNLOCK`.
- Hàng chờ duyệt mở khóa: `GET /v1/operator/approvals`, `approve`, `reject`, `ApprovalsPage` và mục menu. Hàng chờ cấu hình rủi ro giữ nguyên. Dòng `approval_requests` cũ giữ nguyên trong bảng.
- `POST /v1/operator/graph-alerts/{id}/reopen`, `GET .../lock-preview`, `reopenLockClosedFlags`.

## 6. Giao diện

- `AccountStatusPanel` thay bằng nút **Khóa xem xét**, chỉ hiện cho maker và chỉ với tài khoản `ACTIVE`, mở `/workflow/start/fraud-review` với số tài khoản điền sẵn. Có ở trang tài khoản và trang chi tiết cờ.
- Màn cảnh báo đường dây bỏ "Khóa đường dây" và "Mở khóa đường dây". Còn link cờ, **Bỏ qua đường dây**, và thêm **Đã xem xét** (ghi `REVIEWED` qua route `review` có sẵn, không khóa, không đụng cờ) vì trước đây khóa đường dây là lối duy nhất trên UI tới `REVIEWED`.
- Trang task: nhãn hai nút lấy từ `approveLabel` / `rejectLabel` của node Human, mặc định "Duyệt" / "Từ chối". Builder có hai ô để sửa.
- `SuspendedScreen` có hai biến thể, "đang xem xét" và "đã khóa". Server thêm trường `suspension: UNDER_REVIEW | LOCKED` vào body 403 `ACCOUNT_SUSPENDED` (không thêm mã lỗi). Khách có bất kỳ khóa thật nào thì là `LOCKED`. Không bao giờ trả `lock_reason` (BR-13).
- Không thêm văn bản giải thích.

## 7. Dữ liệu cũ và deploy

- Tài khoản đang `LOCKED` lúc deploy là khóa thật, kể cả `CUSTOMER_REQUEST` và `OPERATOR_LOCK`. Hai lý do này vẫn không khóa cả app của khách như hiện nay.
- Trước khi deploy: `SELECT count(*) FROM approval_requests WHERE kind = 'UNLOCK' AND status = 'PENDING';` phải bằng 0.
- Cần ít nhất một maker và một checker trong `staff_directory`, nếu không thì không khóa được tài khoản nào.

## 8. Kiểm thử

- Db-spec chứng minh lỗ hổng **trước khi sửa** (đỏ trên `main`), ở hai tầng: chuỗi HTTP lock → relock → unlock, và `UPDATE` trực tiếp bằng role `dbs_api` (tầng này vẫn có ý nghĩa sau khi route bị gỡ).
- Db-spec cho workflow: hai nhánh quyết định, actor audit, cờ, thu hồi phiên qua Redis, start trên tài khoản đã khóa, hai bất biến ở §4 với đồ thị cố tình sai.
- `TC-M10-P7-01` viết lại: khóa lại để đổi lý do bị từ chối.
- Fixture, e2e Playwright, `seed-fund`, `drill-revocation-cloud` và harness đang dùng unlock như bước phụ chuyển sang helper chạy workflow hoặc dùng tài khoản mới.

## 9. Giới hạn đã biết

- Engine chưa có hẹn giờ: checker vắng thì task kẹt và tài khoản ở trạng thái xem xét vô hạn.
- Hai người thông đồng vẫn qua được.
- Khách tự xin khóa (mất điện thoại) cũng đi qua workflow này: bị chặn cả app trong lúc chờ, và nếu checker chọn Khóa thật thì cờ của tài khoản bị đóng thành `CONFIRMED_FRAUD`.
- Duyệt từng cờ gian lận và Bỏ qua đường dây vẫn do một operator làm, ngoài phạm vi.
