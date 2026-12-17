# ADR-23: Mã hóa ngày sinh, địa chỉ thường trú và số điện thoại ở mức ứng dụng

- Trạng thái: Accepted
- Ngày: 2026-12-15
- Người quyết định: techlead

## Bối cảnh

Rà soát trước bảo vệ (gap P4): `customers.date_of_birth`, `permanent_address` và `phone_number` nằm ở dạng rõ. Mã hóa at-rest của RDS chỉ bảo vệ đĩa và snapshot, không bảo vệ trước người đọc được bảng: một câu `SELECT` lạc, một bản dump, một tài khoản DB quản trị bị lộ. Lúc đó số CCCD đã được xử lý riêng (chỉ lưu HMAC và 4 số cuối); phạm vi mở rộng ở mục "Bổ sung" bên dưới.

## Quyết định

- Ba trường được gói chung và mã hóa AES-256-GCM trong `customers.pii_data`. Mỗi dòng có một khóa dữ liệu ngẫu nhiên (DEK) riêng, lưu **đã bọc** trong `customers.pii_dek`. Khóa bọc (KEK) không bao giờ nằm trong database.
- Cả hai lớp đều ràng buộc (AAD) với `user_id` của dòng: chép bản mã của khách này sang dòng khách khác thì không giải mã được.
- KEK suy ra (HKDF-SHA-256) từ `PII_ENCRYPTION_KEY`, đúng quy tắc của `ID_CARD_HMAC_KEY`: api ở staging/production bắt buộc có (Secrets Manager `dbs/<env>/pii-encryption`), worker không cần, dev và test dùng khóa công khai.
- Tùy chọn: đặt `PII_KMS_KEY_ID` thì dòng **mới** được bọc khóa bằng AWS KMS (`GenerateDataKey`, encryption context là `user_id`). Byte đầu của `pii_dek` ghi nhà cung cấp khóa, nên dòng cũ bọc bằng khóa local vẫn đọc được.
- Giải mã lỗi thì trả 500 với thông điệp cố định, không kèm bản mã, bản rõ hay khóa.
- `full_name` giữ dạng rõ vì nhân viên tra cứu khách theo tên. `gender`, `id_issued_on`, `id_number_last4` giữ dạng rõ.

## Bổ sung 2026-12-18: số CCCD đầy đủ nằm trong khối mã hóa

Ngân hàng phải lưu được số giấy tờ của khách, không chỉ đủ để so trùng. Khối `pii_data` có thêm trường `idNumber`, cùng DEK, KEK và AAD: **không migration, không cột mới, không khóa mới**.

- `id_number_hmac` vẫn chặn một thẻ mở hai khách, `id_number_last4` vẫn là thứ màn hình hiện sẵn.
- Số đầy đủ chỉ ra khỏi API qua `GET /v1/operator/accounts/{id}/id-number` (chỉ operator, `no-store`). Lời gọi ghi audit `pii.id_number.reveal` (ai xem, tài khoản nào, không ghi số) và commit **trước** khi giải mã: ghi audit lỗi thì không trả số. `GET /v1/customers/me` không trả số đầy đủ.
- Khách đăng ký trước thay đổi này không có số đầy đủ: trả `null`, màn hình hiện "Chưa có". Không bắt quét lại thẻ.
- Lùi về image cũ: image cũ đọc khối mới bình thường và bỏ qua `idNumber`; khách đăng ký trong lúc đó không có số đầy đủ.
- Đổi lại: từ nay mất KEK hoặc bị chiếm tiến trình api thì ảnh hưởng cả số CCCD, không chỉ ba trường cũ.

## Chưa làm

- **Terraform chưa cấp KMS cho api.** CMK chung `alias/dbs-dev` chỉ cho dùng qua dịch vụ AWS (`kms:ViaService`), và task role của api cố ý không có quyền nào (DBS-120). Muốn bật `PII_KMS_KEY_ID` trên AWS phải thêm một CMK riêng, policy `kms:GenerateDataKey` và `kms:Decrypt` cho task role, và sửa assert tương ứng trong `session.tftest.hcl`. Đường KMS mới được kiểm bằng unit test với client giả, chưa chạy trên AWS thật.
- **Chưa xoay được KEK.** Đổi `PII_ENCRYPTION_KEY` làm mọi dòng cũ không đọc được. Muốn xoay phải có công cụ mở từng DEK bằng khóa cũ và bọc lại bằng khóa mới.
- Task migrate không được cấp `PII_ENCRYPTION_KEY`. Môi trường triển khai đã có khách cũ phải cấp khóa cho lần chạy migration đó, nếu không migration dừng và không đổi gì. Môi trường demo dựng RDS mới mỗi phiên nên không gặp.

## Hệ quả

- Không còn CHECK định dạng số điện thoại ở DB; `normalizePhoneNumber` kiểm trước khi mã hóa.
- Không tìm, lọc hay thống kê được theo ba trường này bằng SQL. Hiện không có chức năng nào cần.
- Mất KEK là mất ba trường của mọi khách. Production giữ secret 30 ngày sau khi xóa khi bật `termination_protection`.
- Bảo vệ này không chặn được người chiếm được tiến trình api hoặc đọc được secret của nó.
- `down()` của migration đưa dữ liệu về dạng rõ bằng cùng khóa; thiếu khóa thì dừng.

## Phương án đã cân nhắc

- `pgcrypto` trong database: khóa đi qua câu SQL, lộ ở log truy vấn và `pg_stat_activity`.
- Bắt buộc KMS cho mọi môi trường: dev và CI phải có AWS, thêm chi phí và độ trễ mạng.
- Một khóa dùng chung, không có DEK theo dòng: không đổi sang KMS dần được, và xoay khóa phải mã hóa lại toàn bộ dữ liệu.
