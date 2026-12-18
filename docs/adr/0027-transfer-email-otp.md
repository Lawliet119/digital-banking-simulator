# ADR-27: Lệnh chuyển trên 10 triệu cần thêm mã OTP gửi qua email

- Trạng thái: Accepted
- Ngày: 2026-12-18
- Người quyết định: techlead
- Quan hệ: bổ sung cho [ADR-18](0018-transaction-pin.md) (PIN giữ nguyên cho mọi lệnh)

## Bối cảnh

ADR-18 xác nhận mọi lệnh bằng PIN. PIN dùng lại được: lộ một lần là chuyển được mãi. Quy định xác thực giao dịch trực tuyến của ngân hàng đòi yếu tố mạnh hơn cho lệnh lớn. OTP SMS vẫn loại (lý do ở ADR-18). Email thì hệ thống đã có sẵn và đã xác minh cho mọi khách lúc đăng ký.

## Quyết định

1. Lệnh **trên** `TRANSFER_OTP_THRESHOLD` (mặc định 10.000.000 đ; đúng 10.000.000 thì không) cần PIN **và** mã 6 chữ số gửi tới email của khách.
2. Không thêm endpoint. `POST /v1/transfers` thiếu `transactionOtp` thì gửi mã và trả 422 `TRANSACTION_OTP_REQUIRED`; khách gửi lại đúng body và `Idempotency-Key` kèm mã.
3. Mã gắn với `(khách, Idempotency-Key, dấu vân tay của yêu cầu)`: mã của lệnh này không duyệt được số tiền, người nhận hay key khác. Idempotency-Key làm mã chỉ dùng được cho một lệnh, nên không cần đánh dấu "đã dùng" và lần thử lại sau 503 vẫn chạy.
4. Kiểm sau PIN, trong transaction riêng đã commit, khóa dòng `customers`. Sai mã không tạo lệnh, không dùng mất key.
5. Mã sống 5 phút, sai 5 lần là hỏng; gửi lại sau 60 giây; tối đa 5 mail trong 15 phút cho một khách.
6. DB chỉ lưu `HMAC-SHA-256(khóa, "transfer-otp:v1:<userId>:<key>:<mã>")` (bảng `transfer_otps`), dùng chung khóa `ID_CARD_HMAC_KEY` như PIN. Mã và email không vào log, audit, sự kiện hay câu trả lời đã lưu.
7. Email đọc từ Cognito (`AdminGetUser`), không nhận từ client. Gửi bằng Amazon SES từ `MAIL_FROM`; `AUTH_MODE=local` ghi mail ra file `backend/.local-mail/`.
8. **Không gửi được mail thì không chuyển** (503). Thiếu `MAIL_FROM` trên cloud nghĩa là mọi lệnh trên ngưỡng bị từ chối.

## Đánh đổi và hệ quả

- Email yếu hơn OTP trên thiết bị đã đăng ký: ai chiếm được hộp thư và PIN thì qua được.
- **Chưa đạt đủ yêu cầu xác thực của lệnh lớn:** chưa có sinh trắc học, và ngưỡng chỉ tính từng lệnh, không cộng dồn trong ngày (chia nhỏ lệnh thì né được).
- SES ở sandbox chỉ gửi tới địa chỉ đã xác minh: demo phải xác minh email của khách thử, hoặc xin ra khỏi sandbox.
- Bài đo tải không đọc được mail: đặt `TRANSFER_OTP_THRESHOLD` cao qua `api_extra_environment` (chỉ `envs/dev`).
- Dòng `transfer_otps` không được dọn.

## Phương án đã loại

- **MFA email của Cognito:** xác thực lúc đăng nhập, không gắn được vào một lệnh cụ thể.
- **Endpoint riêng để xin mã:** thêm một đường vào phải bảo vệ và giới hạn; mã cũng khó gắn với đúng body sẽ gửi sau đó.
- **Đánh dấu mã đã dùng trong transaction của lệnh:** thừa khi key đã bảo đảm một lệnh.
