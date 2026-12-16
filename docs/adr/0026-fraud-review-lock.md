# ADR-26: Khóa xem xét và khóa thật qua workflow `fraud-review`

- Trạng thái: Accepted
- Ngày: 2026-12-16
- Người quyết định: techlead
- Thay thế: phần mở khóa hai người của [ADR-22](0022-maker-checker-pii-masking.md)

## Bối cảnh

ADR-22 bắt mở khóa một khóa điều tra phải có người thứ hai duyệt, nhưng khóa thì một operator làm được, và **khóa lại để đổi lý do cũng không cần duyệt**. Nên một operator đi vòng được cả luật: khóa lại tài khoản `CONFIRMED_FRAUD` bằng `OPERATOR_LOCK`, rồi `POST unlock` mở thẳng vì `OPERATOR_LOCK` không phải mã cần duyệt. Chiều ngược lại cũng là một người: một operator tự khóa một khách và đóng mọi cờ của khách đó thành `CONFIRMED_FRAUD`.

Engine workflow (ADR-25) đã có sẵn đúng hình dạng cần dùng: maker start, checker được chỉ định đích danh quyết định, DB chặn người quyết định trùng người start.

## Quyết định

### Khóa tài khoản khách chỉ đi qua workflow `fraud-review`

```
start (maker: số tài khoản, checker) ─▶ review_lock ─▶ human "Quyết định khóa" ─┬─ Khóa thật ─▶ confirm_lock ─▶ end completed
                                                                               └─ Bỏ khóa   ─▶ release_lock ─▶ end rejected
```

- `review_lock` đặt `status = LOCKED`, `lock_reason = UNDER_REVIEW`, ghi lượt workflow vào `accounts.review_instance_id` và thu hồi phiên của chủ tài khoản. Không đóng cờ nào.
- `confirm_lock` (Khóa thật) đặt `lock_reason = CONFIRMED_FRAUD` và đóng các cờ gian lận mở của tài khoản thành `CONFIRMED_FRAUD`. **Vĩnh viễn.**
- `release_lock` (Bỏ khóa) đưa tài khoản về `ACTIVE`. Cờ giữ nguyên. Mốc thu hồi phiên không bị xóa.
- Actor trong audit là maker ở `review_lock` và checker ở hai hành động còn lại.

Không thêm giá trị `status`: khóa xem xét là một `lock_reason`, nên event `AccountStatusChanged` và consumer thông báo không đổi.

### Không có luồng mở khóa

Gỡ `POST /v1/operator/accounts/{id}/lock`, `/unlock`, hàng chờ duyệt mở khóa, khóa và mở khóa cả đường dây, và cờ `FOUR_EYES_UNLOCK`. Mọi khóa không phải khóa xem xét đều là khóa thật, kể cả tài khoản đã `LOCKED` từ trước với bất kỳ lý do nào.

### Bất biến nằm ở DB và code, không nằm ở đồ thị

Admin publish được đồ thị tùy ý từ Builder, nên đồ thị không phải chỗ giữ luật:

1. Trigger `accounts_lock_transition` trên `accounts` chỉ cho ba chuyển: `ACTIVE → LOCKED/UNDER_REVIEW`, `LOCKED/UNDER_REVIEW → LOCKED/CONFIRMED_FRAUD`, `LOCKED/UNDER_REVIEW → ACTIVE`. Mọi `UPDATE status, lock_reason` khác bị từ chối, kể cả bằng role `dbs_api`.
2. `confirm_lock` chỉ chạy sau quyết định `approved`, `release_lock` chỉ chạy sau `rejected`, `review_lock` không chạy khi lượt đã có quyết định, và hai hành động sau chỉ chạy trên khóa do chính lượt đó giữ. Đồ thị nối nhầm hai nút vào một hành động thì không làm được gì.
3. Một lượt chạy không được kết thúc khi còn giữ khóa xem xét (`422 WORKFLOW_REVIEW_UNRESOLVED`, cả transaction rollback).

### Engine thêm ba thứ

- `deciderId`: người quyết định task gần nhất, có ở cả nhánh duyệt và nhánh từ chối.
- Việc-sau-commit: publish mốc thu hồi phiên lên Redis chỉ sau khi transaction của engine commit.
- Node Human có `approveLabel` và `rejectLabel` cho hai nút quyết định.

### Màn khách

`403 ACCOUNT_SUSPENDED` có thêm trường `suspension`: `UNDER_REVIEW` hoặc `LOCKED`, để app hiện "Tài khoản đang được xem xét" hoặc "Tài khoản đã bị khóa". Không trả lý do khóa (BR-13). Khách có bất kỳ khóa thật nào thì nhận `LOCKED`.

## Phương án đã cân nhắc

| Phương án | Bỏ vì |
|---|---|
| Vá riêng đường khóa lại, giữ `unlock` hai người | Vẫn để một người tự khóa vĩnh viễn và tự đóng cờ; mỗi mã lý do mới là một đường vòng mới |
| Thêm `status = UNDER_REVIEW` | Phải sửa mọi chỗ so `status = 'ACTIVE'` / `'LOCKED'`, event contract và consumer, trong khi hành vi với tiền giống hệt `LOCKED` |
| Chặn chuyển trạng thái chỉ trong service | Một service mới hoặc một script chạy bằng `dbs_api` bỏ qua được |
| Giữ nút khóa cả đường dây, sinh một lượt workflow cho mỗi tài khoản | Checker vẫn phải quyết từng tài khoản; thêm luồng hàng loạt mà không bớt bước nào |

## Triển khai

- Trước khi deploy lên DB đang có dữ liệu: `SELECT count(*) FROM approval_requests WHERE kind = 'UNLOCK' AND status = 'PENDING';` phải bằng 0. Còn dòng nào thì duyệt hoặc từ chối bằng bản cũ trước: sau deploy dòng đó không hiện ở màn nào và tài khoản của nó là khóa thật.
- Cần ít nhất một **maker** và một **checker** trong `staff_directory`, nếu không thì không khóa được tài khoản nào.
- Rollback ứng dụng về bản cũ sau khi migration đã chạy: route `unlock` của bản cũ sẽ bị trigger từ chối với mọi khóa thật.

## Giới hạn đã biết

- Engine chưa có hẹn giờ: checker vắng thì task kẹt và tài khoản ở trạng thái xem xét vô hạn.
- Hai người thông đồng vẫn qua được.
- Khách tự xin khóa (mất điện thoại) cũng đi qua workflow này: bị chặn cả app trong lúc chờ, và nếu checker chọn Khóa thật thì cờ của tài khoản bị đóng thành `CONFIRMED_FRAUD`.
- Duyệt từng cờ gian lận và Bỏ qua đường dây vẫn do một operator làm, ngoài phạm vi.
- Khóa thật nhầm không có đường sửa trong ứng dụng. Sửa nó là một thao tác vận hành ở DB bằng role có quyền tắt trigger.
