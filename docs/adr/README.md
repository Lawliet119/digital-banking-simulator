# Architecture Decision Records

Mỗi quyết định kiến trúc quan trọng được ghi thành một ADR theo [mẫu](0000-template.md): bối cảnh, các phương án, lựa chọn, lý do và đánh đổi. Đề bài yêu cầu tối thiểu 3 ADR; nhóm có **21 ADR** (18 `Accepted`, 1 `Accepted (NO-GO)`, 2 `Superseded`).

**Trạng thái:** `Proposed` (đề xuất) → `Accepted` (đã chốt) → có thể `Superseded` (bị thay bởi ADR mới). Đổi một quyết định đã `Accepted` thì viết ADR mới thay thế, không sửa ADR cũ.

| # | Quyết định | Phương án so sánh | Chủ ADR | Trạng thái |
|---|---|---|---|---|
| [ADR-01](0001-modular-monolith-worker.md) | Modular monolith + worker | Monolith thuần · Microservices | #1 | Accepted |
| [ADR-02](0002-postgresql-ledger.md) | PostgreSQL 17 làm sổ cái và nguồn sự thật | DynamoDB · MongoDB | #1 | Accepted |
| [ADR-03](0003-sync-transfer-async-outbox-sqs.md) | Chuyển tiền đồng bộ, tác vụ phụ bất đồng bộ (outbox + SQS, mỗi consumer một queue) | Đồng bộ toàn bộ · Full async / saga · SNS fan-out | #3 | Accepted |
| [ADR-04](0004-row-locking-read-committed.md) | Khóa `FOR UPDATE` theo thứ tự id ở READ COMMITTED | Optimistic version · SERIALIZABLE | #1 | Accepted |
| [ADR-05](0005-idempotency-in-postgres.md) | Idempotency trong Postgres, theo user, `ON CONFLICT DO NOTHING`, giữ 7 ngày | Redis · Không idempotency | #1 | Accepted |
| [ADR-06](0006-cognito-ecs-fargate.md) | Cognito (4 nhóm, access token 15 phút); ECS Fargate | JWT tự cấp · Keycloak; EKS · ECS trên EC2 | #2, #5 | Accepted |
| [ADR-07](0007-nestjs-typeorm-explicit-sql.md) | NestJS/TypeScript; TypeORM + SQL tường minh cho luồng tiền | Spring Boot · FastAPI; Kysely · Prisma | #1 | Accepted |
| [ADR-08](0008-fraud-detection-architecture.md) | Fraud bất đồng bộ: 6 luật giải thích được (`R1–R6`) làm baseline bắt buộc (phần `v2`/`v3` ONNX được thay bởi ADR-14) | Chặn đồng bộ · Chỉ luật tĩnh · Microservice Python riêng | #4 | Accepted |
| [ADR-09](0009-funding-system-account.md) | Nạp tiền qua tài khoản SYSTEM `funding`, một hàng ở v1 | Sửa số dư trực tiếp · Nhiều tài khoản funding | #1 | Accepted |
| [ADR-10](0010-fargate-egress-public-subnet.md) | Task Fargate ở public subnet, security group chỉ nhận từ ALB; không NAT | NAT Gateway · VPC interface endpoint | #5 | Accepted |
| [ADR-11](0011-aws-managed-session-based.md) | AWS managed services, `ap-southeast-1`, dựng/xóa theo phiên | VPS tự quản · Kết hợp VPS + cloud | #5 | Accepted |
| [ADR-12](0012-redis-valkey-node.md) | Valkey node (cluster mode tắt) cho rate limit, mốc thu hồi, bộ đếm, cấu hình; không cache số dư | Không cache · Bộ nhớ từng task · Cache cả số dư; Serverless | #2, #4 | Accepted |
| [ADR-13](0013-one-app-app-role.md) | Một ứng dụng, một image, chạy theo `APP_ROLE` | Hai app riêng · Hai repo | #1, #5 | Accepted |
| [ADR-14](0014-fraud-rules-external-ai.md) | Giữ R1–R6 (`rule_only`), dùng API AI bổ sung (`rules_with_external_ai`), bỏ tự train/ONNX; có gate chất lượng/dữ liệu/vận hành | Chỉ rules · Tự train/host · Rules + API hosted | Fraud | Superseded bởi ADR-16 |
| [ADR-15](0015-web-frontend.md) | Giao diện web là app tĩnh React + Vite gọi `/v1` có sẵn; không thêm service, phân quyền vẫn ở server | Render phía server (service web mới) · Giữ dòng lệnh | Dev | Accepted |
| [ADR-16](0016-rules-only-scoring.md) | Chấm điểm gian lận chỉ bằng sáu luật R1–R6; bỏ API AI bên ngoài (gate, secret, cột AI, metric AI), giữ `feature_snapshot` cho model tự train sau này | Giữ AI tắt mặc định · Bỏ hẳn | Dev | Accepted |
| [ADR-17](0017-deferred-credit-donation-accounts.md) | Tài khoản nhận ủng hộ (`deferred_credit`): lệnh vào chỉ khóa người gửi, worker ghi có theo lô qua `settle_pending_credits`; bất biến tính tiền đang chờ | Chia số dư thành ngăn · N tài khoản thu hộ | Dev | Accepted |
| [ADR-18](0018-transaction-pin.md) | Mã PIN giao dịch 6 chữ số đặt lúc đăng ký, nhập lại ở mọi lệnh chuyển; kiểm trong transaction riêng trước lệnh (sai PIN không tạo lệnh, không hao mã yêu cầu); 5 lần sai khóa 15 phút; nội dung chuyển khoản cho mọi lệnh | OTP SMS · Ứng dụng xác thực (TOTP) · Chỉ phiên đăng nhập | Dev | Accepted |
| [ADR-19](0019-ml-risk-scoring.md) | Model ML chấm điểm giao dịch: **NO-GO** trên holdout (cờ 21,39 trên 1.000, ngưỡng 20), giữ chạy bóng, cờ vẫn do sáu luật; model gắn cờ cả `HN_FAMILY_LOOP`, cần lớp đồ thị | Chỉ sáu luật · Luật cộng model góp điểm ngay · Chạy bóng | Dev | Accepted (NO-GO) |
| [ADR-20](0020-one-model-three-marks.md) | Một model `lgbm-v3-20261204` chấm lại ở t=0 (tham khảo), 1 ngày và 7 ngày (mở cờ); bộ luật v6 có một khối `model`; hồ sơ tự đóng sau 7 ngày hoặc khi review; M8 NO-GO, M9 GO | Giữ hai model · Một model hai mốc (M8) · Một model ba mốc | Dev | Superseded (ADR-21) |
| [ADR-21](0021-one-score.md) | Một điểm 0–100 do model `lgbm-v5-20261205-s20261206` chấm ở t=0, 1 ngày, 7 ngày (mở cờ từ 50, mức cao từ 80); bỏ sáu luật, ScoringService và ba model cũ; bộ luật v7 `model_only` | Luật quyết định, model tham khảo (ADR-20) · Cột luật 0/1 làm đặc trưng · Sáu cột thô, một điểm | Dev | Accepted |
| [ADR-22](0022-maker-checker-pii-masking.md) | Maker-checker: nạp trên 100 triệu và mở khóa gian lận cần nhân viên thứ hai (DB chặn tự duyệt); trần nạp 2 tỷ; che tên khách ở mọi màn của khách | Nhóm Cognito `checker` riêng · Lệnh `PENDING` trong `transfers` · Che cả màn nhân viên | Dev | Accepted |
| [ADR-23](0023-pii-column-encryption.md) | Ngày sinh, địa chỉ, số điện thoại mã hóa AES-256-GCM ở ứng dụng, khóa dữ liệu riêng từng khách; KMS tùy chọn | `pgcrypto` trong DB · Bắt buộc KMS · Một khóa chung | Dev | Accepted |
| [ADR-24](0024-region-ap-southeast-2.md) | Chuyển vùng AWS sang `ap-southeast-2` vì SCP của account mới chặn `ap-southeast-1` | Chờ nới SCP · Rời Organization | Dev |
| [ADR-25](0025-workflow-engine.md) | Engine workflow low-code trong ứng dụng (đồ thị `jsonb`, ghim phiên bản, task giao đích danh); operator có loại maker/checker ở `staff_directory`; tạo nhân viên qua Cognito `AdminCreateUser` | Engine ngoài · Luồng viết cứng · Nhóm Cognito mới cho checker | Dev | Accepted |
| [ADR-26](0026-fraud-review-lock.md) | Khóa tài khoản khách chỉ qua workflow `fraud-review`: maker khóa xem xét, checker chọn Khóa thật (vĩnh viễn) hoặc Bỏ khóa; bỏ luồng mở khóa, trigger DB giữ ba chuyển trạng thái | Vá riêng đường khóa lại · Thêm `status` mới · Chặn chỉ ở service | Dev | Accepted |
| [ADR-27](0027-transfer-email-otp.md) | Lệnh chuyển trên 10.000.000 đ, hoặc khi tổng trong ngày vượt 20.000.000 đ, cần thêm mã 6 chữ số gửi qua email (SES), gắn với đúng yêu cầu; không gửi được mail thì không chuyển | MFA email của Cognito · Endpoint xin mã riêng |
| [ADR-28](0028-transfer-dispute.md) | Khách gửi yêu cầu tra soát từ biên lai (API riêng), ngân hàng xử lý bằng workflow `dispute`: maker điều tra, checker kết luận, maker trả lời; không tự chuyển tiền | Mở API workflow chung cho khách · Module tra soát riêng · Tự đảo bút toán | techlead | Accepted |

ADR-14 thay thế riêng phần học tham số `v2` và ONNX `v3` của ADR-08; phần 6 luật `R1–R6` của ADR-08 giữ nguyên làm mặc định (`rule_only`).

Tên file: `NNNN-tieu-de-ngan.md`, ví dụ `0001-modular-monolith-worker.md`.
