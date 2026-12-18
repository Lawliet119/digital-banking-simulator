# ADR-18: Mã PIN giao dịch, đặt lúc đăng ký và nhập lại ở mỗi lệnh chuyển tiền

| | |
|---|---|
| Trạng thái | Accepted |
| Ngày | 2026-12-01 |
| Người viết | Dev |
| Người duyệt | Techlead |
| Quan hệ | Bổ sung cho [ADR-05](0005-idempotency-in-postgres.md) (mã yêu cầu giữ nguyên) và [ADR-06](0006-cognito-ecs-fargate.md) (đăng nhập Cognito giữ nguyên) |
| Được bổ sung bởi | [ADR-27](0027-transfer-email-otp.md): lệnh trên 10.000.000 đ, hoặc khi tổng trong ngày vượt 20.000.000 đ, cần thêm mã gửi qua email |
| Liên quan | UC-1, UC-5, BR-07, BR-15 (mới), FR-ID-06 (mới), `CONTRIBUTING.md` §5 |

## Bối cảnh

Ngân hàng thật không cho chuyển tiền chỉ vì người cầm điện thoại đã đăng nhập: mỗi lệnh phải được **xác nhận lại** bằng một yếu tố thứ hai (OTP, mã PIN, sinh trắc học). Hệ thống trước ADR này chỉ có phiên đăng nhập, nên một phiên bị lộ hoặc một máy để quên đủ để chuyển hết số dư.

Cách đầu tiên được cân nhắc là OTP gửi qua tin nhắn. Bị loại: cần dịch vụ nhắn tin và số điện thoại đã đăng ký, mà dự án đã quyết định không làm OTP SMS (cần SNS, ra khỏi sandbox, dựng lại pool Cognito). Cách thứ hai là ứng dụng xác thực (TOTP) bị người dùng loại vì phải cài thêm ứng dụng và có luồng quên hoặc mất điện thoại.

## Quyết định

Mỗi khách đặt **một mã PIN 6 chữ số** lúc đăng ký và nhập lại ở **mọi** lệnh chuyển tiền.

1. **Đăng ký.** `POST /v1/customers/me` nhận thêm `transactionPin`, bắt buộc. Một khách không thể có hồ sơ mà không có PIN.
   - Đúng 6 chữ số. Bị từ chối (422 `TRANSACTION_PIN_WEAK`) khi các chữ số giống nhau (`111111`), là dãy tăng hoặc giảm dần (`123456`, `654321`) hoặc là ngày sinh của chủ thẻ dạng `ddmmyy` hoặc `yymmdd`. Ngày sinh lấy từ CCCD ngay trong cùng yêu cầu.
   - Máy chủ lưu `HMAC-SHA-256(khóa, "transaction-pin:v1:<userId>:<pin>")` vào `customers.pin_hash`. Không lưu PIN. Hồ sơ trả về chỉ có `hasTransactionPin`.
2. **Chuyển tiền.** `POST /v1/transfers` nhận thêm `transactionPin`.
   - PIN được kiểm trong **một transaction riêng, đã commit, trước transaction của lệnh**, với dòng `customers` khóa `FOR UPDATE`.
   - Sai PIN: **không tạo lệnh REJECTED**, **không dùng mất mã yêu cầu** (khách gửi lại đúng yêu cầu đó với PIN đúng), bộ đếm sai được ghi bền. Trả 422 `TRANSACTION_PIN_INVALID` kèm `attemptsLeft`.
   - **5 lần sai liên tiếp** khóa chuyển tiền 15 phút theo đồng hồ DB (422 `TRANSACTION_PIN_LOCKED` kèm `retryAfterSeconds`). Khóa tự hết. Xem số dư và lịch sử vẫn dùng được. Nhập đúng thì bộ đếm về 0.
   - Khóa dòng bảo đảm một loạt đoán song song được xét lần lượt: 20 lần đoán sai cùng lúc chỉ cho 4 lần `INVALID`, lần thứ 5 khóa, 15 lần còn lại nhận `LOCKED`.
   - Thiếu PIN: 422 `TRANSACTION_PIN_REQUIRED`. Khách chưa có PIN (hồ sơ tạo trước ADR này): 422 `TRANSACTION_PIN_NOT_SET`.
3. **PIN không vào dấu vân tay của yêu cầu** (`hashRequest`), không vào câu trả lời đã lưu, không vào nhật ký, sự kiện hay log. Nhật ký ghi `transaction_pin.rejected` hoặc `transaction_pin.locked` với số lần sai (`count`), không ghi mã.
4. **Nội dung chuyển khoản.** `POST /v1/transfers` nhận `message` (1–140 ký tự, không xuống dòng) cho **mọi** lệnh, lưu ở bảng `donation_notes` có sẵn của ADR-17 (bảng giữ nguyên, nghĩa mở rộng thành "ghi chú của lệnh"). Người gửi và người nhận đều thấy ở lịch sử và biên nhận. Không vào sự kiện, thông báo, nhật ký hay `feature_snapshot`. Nhân viên xét cờ không thấy.

## Lý do

- **PIN thay vì OTP dùng một lần:** đúng điều người dùng chọn, và không cần dịch vụ nào thêm. Đây là mức xác thực **đơn giản hóa**: PIN dùng lại được, nên yếu hơn OTP thật. Báo cáo phải nói rõ.
- **Kiểm PIN ngoài transaction của lệnh** là điều làm cho "sai PIN không hao mã yêu cầu" và "bộ đếm không bị hoàn tác" đều đúng: nếu kiểm trong transaction lệnh rồi ném lỗi, cả hai bị rollback.
- **HMAC có khóa, không dùng băm chậm:** bước này chạy ở **mọi** lệnh trên task api nhỏ (0,5 vCPU); bcrypt hay scrypt sẽ phá số đo tải 120 RPS. Khóa không nằm trong DB, nên lộ riêng bảng `customers` không cho phép thử cả triệu PIN ngoại tuyến.
- **Tái dùng khóa `ID_CARD_HMAC_KEY`** với tiền tố riêng, để khỏi thêm một secret Terraform.

## Đánh đổi và hệ quả

- **Giới hạn đã biết:** nếu lộ **cả** DB và khóa HMAC thì mọi PIN 6 chữ số dò ngoại tuyến được trong vài giây. Chấp nhận cho simulator; một hệ thống thật cần HSM hoặc KDF.
- **Không có luồng quên PIN, đổi PIN, hay nhân viên đặt lại.** Người dùng đã quyết định để ngoài phạm vi. Khách bị khóa chờ 15 phút. Khách chưa có PIN (DB cũ) phải dựng lại DB.
- **Mỗi lệnh thêm một transaction ngắn có khóa dòng khách.** Ở đường thành công chỉ đọc; ghi một lần khi bộ đếm đang lớn hơn 0. Các số đo tải trong báo cáo 08, 09 được làm **trước** ADR này, cần đo lại.
- **Công tắc chỉ cho test:** `TRANSACTION_PIN_ENFORCED=false` tắt kiểm PIN để các suite không nói về PIN khỏi phải mang PIN ở hàng trăm chỗ. Joi chỉ chấp nhận `false` khi `NODE_ENV=test`; development, staging và production từ chối. Terraform không đặt biến này. Seed, e2e trình duyệt, bài đo tải và `transaction-pin.db-spec` đều chạy với PIN bật.
- **Tài khoản demo:** tạo qua API đăng ký như mọi khách, cùng một PIN mẫu ghi ở `docs/demos`. Môi trường AWS dựng lại theo phiên nên mọi người dùng, kể cả tài khoản thật của người dùng, đăng ký lại và đặt PIN mới.
- **Sai PIN không ảnh hưởng chấm điểm gian lận**: lệnh chưa được tạo nên không có giao dịch để chấm. Nên thêm cảnh báo khi nhiều khách bị khóa PIN cùng lúc (BL mới), vì đó là dấu hiệu đoán PIN hàng loạt.
