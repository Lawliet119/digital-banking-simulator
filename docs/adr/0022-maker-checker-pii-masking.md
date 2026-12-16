# ADR-22: Maker-checker cho thao tác nhạy cảm và cấu hình rủi ro, trần nạp tiền, che tên khách

- Trạng thái: Accepted
- Ngày: 2026-12-14
- Người quyết định: techlead
- Bị thay thế một phần: **mở khóa hai người** (yêu cầu loại `UNLOCK`, hàng chờ của operator, `FOUR_EYES_UNLOCK`) đã gỡ ở [ADR-26](0026-fraud-review-lock.md), và nạp tiền trên ngưỡng đã chuyển sang workflow ở [ADR-25](0025-workflow-engine.md). Phần cấu hình rủi ro, trần nạp và che tên giữ nguyên.

## Bối cảnh

Rà soát trước bảo vệ (gap P1, P2) tìm ra ba lỗ nghiệp vụ:

1. **Một người tự làm trọn thao tác chạm tiền và chạm rủi ro.** Một nhân viên tự nạp bất kỳ số tiền nào (không có trần) và tự mở khóa tài khoản đang bị khóa vì gian lận. Không có bước duyệt, cũng không có gì chặn người gửi tự duyệt.
2. **Nạp tiền tại quầy không có trần.** API nhận tới 2^63−1 đồng.
3. **Lộ họ tên đầy đủ cho mọi khách.** `GET /v1/accounts/lookup` trả `ownerName` đầy đủ cho bất kỳ khách nào biết 12 số tài khoản, nên dò dải số là lấy được danh sách họ tên. Danh sách người nhận gần đây và thông báo cũng hiện tên đầy đủ của bên kia.

## Quyết định

### Maker-checker (bốn mắt)

- Bảng mới `approval_requests` (migration `1795000042000`), chỉ cho ghi quyết định một lần:
  - CHECK `approval_requests_four_eyes`: người duyệt khác người tạo. DB chặn, kể cả khi service có lỗi.
  - CHECK `approval_requests_decision_shape`: `PENDING` thì chưa có người duyệt; đã quyết thì có đủ người duyệt và thời điểm.
  - Trigger `approval_requests_decide_once`: chỉ cho đổi một lần từ `PENDING`, và chỉ các cột quyết định. Trigger chặn `DELETE` và `TRUNCATE`.
  - Unique index một phần: mỗi tài khoản có tối đa một yêu cầu mở khóa đang chờ.
- Các thao tác phải qua người thứ hai:
  - Nạp tiền trên `DEPOSIT_APPROVAL_THRESHOLD` (mặc định 100 triệu): API trả 202 `PENDING_APPROVAL`, chưa có tiền. Câu trả lời lưu theo `Idempotency-Key`, nên gửi lại không tạo yêu cầu thứ hai.
  - Mở khóa tài khoản đang khóa vì `CONFIRMED_FRAUD`, `SUSPICIOUS_ACTIVITY`, `COMPLIANCE_HOLD`, hoặc khóa cũ chưa có mã. Đây đúng là các mã làm treo app của khách (`SuspendedCustomerGuard`). Khóa vì mã khác vẫn mở ngay.
- Người duyệt dùng `POST /v1/operator/approvals/{id}/approve`. Hành động chạy **trong cùng transaction** với quyết định:
  - Với nạp tiền: ghi sổ kép, người duyệt là `initiated_by`, key chống trùng là `approval:<id>`.
  - Với mở khóa: tài khoản chuyển sang `ACTIVE`.

  Vì cùng một commit, không bao giờ có trạng thái "đã duyệt mà chưa có tiền" hay ngược lại.
- Từ chối (`/reject`) chỉ ghi quyết định.
- Mã lỗi:
  - 422 `APPROVAL_SELF_DECISION`: người tạo tự duyệt hoặc tự từ chối.
  - 409 `APPROVAL_ALREADY_DECIDED`: yêu cầu đã quyết. Hai người duyệt cùng lúc thì một người nhận 200, người kia 409 (khóa dòng `FOR UPDATE`).
- Audit: người tạo ghi `approval.request`, người duyệt ghi `approval.approve` hoặc `approval.reject`, cùng `target_type = approval_request`. Hai dòng audit tách người gửi và người duyệt mà không cần thêm khóa metadata.
- Vai trò: giữ nhóm `operator`, các nhân viên duyệt chéo cho nhau. Không thêm nhóm Cognito mới, vì sẽ phải sửa Terraform và chạm vào user pool, mà pool hiện đang bị xóa.

- **Cấu hình rủi ro** (`POST /v1/admin/risk-config/versions`): admin nộp, không ghi. Service kiểm cấu hình như cũ (`validateRiskConfig`), lưu vào `approval_requests` với `kind = RISK_CONFIG`, `payload` là cấu hình, rồi trả 202. Admin khác duyệt ở `POST /v1/admin/risk-config/approvals/{id}/approve`: kiểm lại cấu hình (luật có thể đổi từ lúc nộp), ghi `risk_rule_sets` cùng transaction với quyết định, `risk_rule_version` của yêu cầu trỏ về phiên bản vừa tạo. Tác giả phiên bản (`created_by`) là người nộp, actor của audit `risk_config.create` và `risk_config.approve` là người duyệt. Cùng admin gửi lại đúng cấu hình đó nhận lại yêu cầu đang chờ, không tạo yêu cầu thứ hai. Yêu cầu loại này không đi qua hàng chờ của operator: `/v1/operator/approvals/{id}/approve` trả 404 cho nó. Cờ `FOUR_EYES_RISK_CONFIG` luôn bật, chỉ `NODE_ENV=test` được tắt.
  - Các CHECK mới: `approval_requests_target_shape` (RISK_CONFIG không có tài khoản, có payload; loại khác ngược lại) và `approval_requests_version_shape` (phiên bản chỉ có ở yêu cầu RISK_CONFIG đã duyệt).

### Trần nạp tiền

- `DEPOSIT_LIMIT_PER_TX` (mặc định 2 tỷ): vượt thì trả 422 `DEPOSIT_LIMIT_EXCEEDED` và chỉ ghi dòng audit `deposit` `DENIED`. Không tạo dòng `transfers`, nên không phải mở rộng CHECK `transfers_reject_reason_check`.
- Cấu hình kiểm `DEPOSIT_APPROVAL_THRESHOLD ≤ DEPOSIT_LIMIT_PER_TX` lúc khởi động.

### Che tên khách

- `maskName` chuyển sang `@common/pii`: giữ chữ đầu và chữ cuối, ví dụ `Phạm ••• Hồng`.
- Áp cho mọi nơi một khách thấy tên của khách khác: tra cứu người nhận, người nhận gần đây, thông báo, trang quỹ.
- **Màn nhân viên cũng che** (P3): tìm tài khoản, hàng chờ duyệt, danh sách và chi tiết cờ gian lận, đồ thị và cảnh báo vòng. Nhân viên cần tên đầy đủ thì bấm "Hiện đầy đủ", gọi `GET /v1/operator/accounts/{id}/owner-name`. Lời gọi ghi audit `pii.reveal` (người xem, tài khoản bị xem, không có tên) trong cùng transaction: audit lỗi thì không trả tên. Kiểm toán viên lọc `action = pii.reveal` để biết ai đã xem PII của tài khoản nào. Tên đầy đủ chỉ nằm trong state của component, không vào cache truy vấn.

### Cờ cấu hình

`FOUR_EYES_UNLOCK` và `FOUR_EYES_RISK_CONFIG` luôn bật. Giống `TRANSACTION_PIN_ENFORCED`, chỉ `NODE_ENV=test` được tắt, để các bộ test cũ (mở khóa như một bước phụ) không phải đổi.

## Phương án đã cân nhắc

| Phương án | Bỏ vì |
|---|---|
| Nhóm Cognito `checker` riêng | Phải sửa Terraform và user pool (pool đang bị xóa). Duyệt chéo trong `operator` cùng CHECK ở DB đã đủ cho bốn mắt |
| Lưu yêu cầu nạp tiền thành `transfers` trạng thái `PENDING` | `transfers` chỉ thêm, có khóa ngoại ghép với sổ cái và bất biến đối soát. Thêm trạng thái thứ ba làm thay đổi mọi truy vấn số dư |
| Từ chối nạp vượt trần thành `transfers` `REJECTED` | Phải mở rộng CHECK lý do. Lệnh vượt trần không phải là một giao dịch đã xảy ra, nên chỉ cần audit |
| Giữ tên đầy đủ ở màn nhân viên "vì đối chiếu giấy tờ tại quầy" (bản đầu của ADR) | Mọi nhân viên thấy mọi tên, không dấu vết ai xem ai. Che mặc định cộng nút hiện có audit đạt mục đích đối chiếu mà vẫn truy được |

## Hệ quả

- Mở khóa đường dây (BL-474): nếu tài khoản bị khóa vì gian lận, giao diện gửi một yêu cầu cho mỗi tài khoản và chưa mở lại cảnh báo. Sau khi người thứ hai duyệt hết thì mới mở lại đường dây.
- Bộ test nạp tiền dùng fixture "không trần" làm mặc định. `maker-checker.db-spec.ts` dùng giá trị thật.
- Role chỉ đọc `dbs_readonly` không được đọc cột `reason` (lý do mở khóa do nhân viên gõ).
