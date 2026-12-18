# Threat model: chuyển tiền và nạp tiền (STRIDE)

> **Status:** Accepted (2026-10-11) · **Owner:** Dev (ứng dụng), #5 (hạ tầng) · **Verified against code:** một phần (T2 đã kiểm biên SQL/giây trong DBS-115; T1, T10–T12 ghi ở cột Trạng thái; T5 đã kiểm bởi DBS-22; T9 có hàm kiểm tra schema từ DBS-24, chờ consumer); các mối đe dọa khác vẫn là thiết kế, bằng chứng là các task DBS-n ở cột Bằng chứng · **Cập nhật:** 2026-11-28 (T26–T28: giao diện web, ADR-15)

Phạm vi: hai luồng đụng tới tiền, UC-5 chuyển tiền và UC-3 nạp tiền tại quầy, cùng các thành phần chúng đi qua. Nguồn thiết kế: [docs/03 §6, §12, §13](../03_HIGH_LEVEL_ARCHITECTURE.md), [ADR-05](../adr/0005-idempotency-in-postgres.md), [ADR-06](../adr/0006-cognito-ecs-fargate.md), [ADR-10](../adr/0010-fargate-egress-public-subnet.md), [database-design §8](../components/_shared/database-design.md).

## 1. Sơ đồ luồng dữ liệu và ranh giới tin cậy

```mermaid
flowchart LR
    subgraph Z0[Internet - không tin cậy]
        KH((Khách hàng))
        NV((Nhân viên))
    end
    subgraph Z1[Biên AWS]
        WAF[WAF]
        ALB[ALB<br/>TLS]
        COG[Cognito<br/>JWKS]
    end
    subgraph Z2[Ứng dụng - public subnet, SG chỉ nhận từ ALB]
        API[API<br/>APP_ROLE=api]
        WRK[Worker<br/>APP_ROLE=worker]
    end
    subgraph Z3[Dữ liệu - private subnet]
        PG[(PostgreSQL<br/>dbs_api / dbs_worker)]
        RD[(Valkey<br/>TLS + AUTH)]
    end
    SQS[[SQS + DLQ<br/>IAM của worker]]
    SM[Secrets Manager<br/>KMS]

    KH -->|1. đăng nhập| COG
    NV -->|1. đăng nhập| COG
    KH -->|2. POST /v1/transfers<br/>JWT + Idempotency-Key| WAF
    NV -->|2. POST /v1/workflows/counter-deposit/start<br/>JWT + Idempotency-Key| WAF
    WAF --> ALB -->|3| API
    API -->|4. xác minh chữ ký| COG
    API -->|5. rate limit, mốc thu hồi| RD
    API -->|6. một transaction:<br/>key, khóa, bút toán, audit, outbox| PG
    WRK -->|7. đọc outbox| PG
    WRK -->|8. gửi sự kiện| SQS
    SQS -->|9. nhận| WRK
    WRK -->|10. cờ, notification_log, audit| PG
    API & WRK -->|secret lúc khởi động| SM
```

| Ranh giới | Giữa | Kiểm soát chính |
|---|---|---|
| B1 | Internet → biên AWS | TLS ở ALB, WAF (managed rules, rate rule), chỉ mở cổng 443 |
| B2 | Biên → ứng dụng | Security group của task chỉ nhận cổng 3000 từ security group của ALB; JWT xác minh ở mọi request |
| B3 | Ứng dụng → dữ liệu | Private subnet không route ra internet; security group chỉ nhận từ task; TLS tới RDS và Valkey; DB role tối thiểu |
| B4 | Ứng dụng → dịch vụ AWS | IAM task role riêng cho `api` và `worker`; GitHub → AWS qua OIDC |

## 2. Tài sản cần bảo vệ

| Tài sản | Nằm ở | Hậu quả nếu bị xâm phạm |
|---|---|---|
| Số dư và sổ cái (`accounts.balance`, `ledger_entries`, `transfers`) | PostgreSQL | Mất tiền, sai đối soát |
| Nhật ký kiểm toán (`audit_log`) | PostgreSQL | Mất khả năng truy vết |
| Mã yêu cầu và response đã lưu (`idempotency_keys`) | PostgreSQL | Trừ tiền hai lần, lộ response của người khác |
| Access token, mốc thu hồi phiên | Client, Valkey, `users.sessions_revoked_at` | Mạo danh |
| Cờ gian lận và lý do khóa | `fraud_flags`, `audit_log` | Lộ cho kẻ gian cách né luật (BR-13) |
| Dữ liệu cá nhân (họ tên, ngày sinh, địa chỉ, số điện thoại, số CCCD) | PostgreSQL (trừ họ tên: mã hóa, ADR-23; nhân viên xem số CCCD có audit `pii.id_number.reveal`) | Lộ thông tin khách |
| Secret (mật khẩu DB, AUTH Valkey, mật khẩu demo, khóa HMAC CCCD, khóa PII) | Secrets Manager | Chiếm quyền dữ liệu |
| Cấu hình luật (`risk_rule_sets`) | PostgreSQL | Tắt phát hiện gian lận |

## 3. Bảng STRIDE

Trạng thái: **Thiết kế** = biện pháp đã nằm trong thiết kế, chờ code; **Đã kiểm** = có test hoặc ảnh làm bằng chứng. Cột bằng chứng ghi task sẽ tạo ra bằng chứng đó.

| # | STRIDE | Mối đe dọa | Biện pháp | Bằng chứng | Trạng thái |
|---|---|---|---|---|---|
| T1 | **S**poofing | Token giả, token ký bằng khóa khác, token hết hạn | Xác minh chữ ký qua JWKS, kiểm `iss`, `client_id`, `token_use`, `exp`; không tin claim trước khi verify | DBS-50, [DBS-159](../features/DBS-159-auth-attack-tests.md) | **Đã kiểm** (local): `jwks-verifier.service.spec.ts` kiểm sai `iss`, sai `client_id`, `token_use` khác `access`, token hết hạn, khóa không công bố; `test/identity.e2e-spec.ts` kiểm qua HTTP (DBS-50); DBS-159 kiểm trên endpoint tiền thật và PostgreSQL thật: không token, rác, khóa khác cùng `kid`, payload sửa, `alg none`, HS256 bằng khóa công khai, ID token → 401 `UNAUTHENTICATED`, hết hạn → 401 `TOKEN_EXPIRED`, không ghi dòng tiền hay key nào (TC-159-05/06, M-159-05). Cognito thật trên cloud: DBS-186 |
| T2 | **S**poofing | Token cũ của tài khoản đã bị khóa vẫn dùng được tới khi hết hạn | Mốc `sessions_revoked_at` ghi cùng transaction khóa; guard so `iat` (token cùng giây với mốc bị từ chối); Redis chỉ là cache, miss thì đọc DB | AC-11.1, [DBS-113](../features/DBS-113-lock-unlock-account.md) (TC-113-01, TC-113-04, M-113-02), [DBS-115](../features/DBS-115-same-second-revocation.md) (TC-115-01/02, M-115-02/04), DBS-114, DBS-186 | Đã kiểm phần SQL và biên giây: khóa ghi mốc cùng transaction, `iat <= floor(epoch_seconds(sessions_revoked_at))` trả401 SESSION_REVOKED, token giây sau dùng được tài khoản ACTIVE khác cùng chủ; kiểm cả microsecond và mutation phép so sánh. T2 vẫn chỉ hoàn tất một phần: cache Redis/fallback do DBS-114, kiểm Cognito/Redis trên cloud do DBS-186 |
| T3 | **S**poofing | Đường xác thực local (`AUTH_MODE=local`) lọt lên cloud | Validation schema từ chối khởi động ở staging/production khi có `AUTH_MODE=local` **hoặc** `AUTH_LOCAL_JWKS_PATH`; khóa dev sinh vào `backend/.auth-local/` (gitignore, dockerignore), image không `COPY` thư mục đó và CLI ký token bị loại khỏi bản build; hai lệnh CLI chỉ chạy khi `NODE_ENV` là development, test hoặc trống | [DBS-53](../features/DBS-53-local-test-auth-keys-tokens.md) (TC-53-02…04, 11, 12, 32; M-53-10, M-53-13) | **Đã kiểm** ở môi trường dev và test, bằng test và chạy `main.ts` thật. Chưa kiểm trên một task ECS thật |
| T4 | **T**ampering | Sửa hoặc xóa bút toán, giao dịch, nhật ký | Trigger `forbid_mutation` chặn UPDATE/DELETE/TRUNCATE trên transfers, ledger_entries, audit_log; production còn cần thu quyền UPDATE/DELETE của `dbs_api`, `dbs_worker` | [DBS-27](../features/DBS-27-append-only-triggers.md) TC-27-01…12; DBS-122 | **Đã kiểm lớp trigger bằng owner NOSUPERUSER**; chưa kiểm production roles/grants hoặc chống owner cố ý đổi DDL/tắt trigger |
| T5 | **T**ampering | Client gửi số tiền âm, thập phân, vượt 2^63 hoặc dạng số mũ để làm sai số dư | DTO chỉ nhận chuỗi số nguyên dương; DB `CHECK (amount > 0)`; tiền là `bigint` | [DBS-22](../features/DBS-22-common-money-type-dto-validator.md) (TC-22-19, 20, 27, 28; M-22-05b), DBS-21 | **Đã kiểm** |
| T6 | **T**ampering | Gửi song song nhiều lệnh để vượt hạn mức ngày hoặc rút quá số dư | Khóa `FOR UPDATE` theo thứ tự id, sync guard sau khóa; DB `CHECK (balance >= 0)` cho tài khoản khách | AC-5.6, AC-5.9, DBS-98, [DBS-99](../features/DBS-99-concurrent-transfers.md) | Đã kiểm phần AC-5.9: 10×50 transfer HTTP/PostgreSQL thật, có đích nóng, checker sau từng round; AC-5.6 và đầy đủ DBS-98 vẫn theo task riêng |
| T7 | **T**ampering | Gửi lại một lệnh (replay) để trừ tiền nhiều lần | `Idempotency-Key` bắt buộc, `PRIMARY KEY (user_id, idem_key)`, `ON CONFLICT DO NOTHING`, cùng transaction | AC-5.3, 5.4, 5.10, DBS-97, DBS-185 | Thiết kế |
| T8 | **T**ampering | Dùng cùng key với nội dung khác để đổi số tiền của lệnh đã chạy | `request_hash` SHA-256; khác hash → `422 IDEMPOTENCY_KEY_REUSED` | AC-5.5, DBS-79 | Thiết kế |
| T9 | **T**ampering | Message giả hoặc hỏng trong queue làm sai cờ | Chỉ IAM role của worker gửi/nhận được SQS; consumer validate schema, sai thì vào DLQ ngay; idempotent theo `eventId` | [DBS-24](../features/DBS-24-common-events-types-schema.md) (hàm kiểm tra `validateEvent`), DBS-101, DBS-104, [DBS-120](../features/DBS-120-ecs-task-roles.md) | Đã kiểm: role api không có quyền SQS và bị queue policy chặn (gọi thật `explicit deny`), role worker có policy riêng; queue policy có thêm danh sách cho phép (BL-241): chỉ role `dbs-dev-worker-task` và principal vận hành (mặc định mọi IAM user của tài khoản, chặt hơn qua `sqs_ops_principal_arns`) gửi/nhận/xóa được message, principal khác `Deny`. **Đã gọi thật 2026-11-14** bằng role `dbs-dev-cognito-seeder` (ngoài danh sách): `SendMessage`, `ReceiveMessage`, `PurgeQueue` trên `dbs-dev-risk-events` đều `AccessDenied ... with an explicit deny in a resource-based policy`; role `dbs-dev-worker-task` vẫn nhận và xử lý message (outbox xả, `risk_decisions` có dòng); IAM user `dev1` (trong danh sách) chạy redrive DLQ được (BL-241) |
| T10 | **R**epudiation | Nhân viên chối đã nạp tiền, khóa tài khoản hay kết luận cờ | Mọi thao tác ghi có `audit_log` cùng transaction (fail-closed), kèm người, vai trò, lý do, `correlationId` | AC-11.3, AC-8.2, DBS-56, [DBS-113](../features/DBS-113-lock-unlock-account.md), DBS-135 | Một phần: `AuditService.record` fail-closed trong transaction (DBS-56, `test/db/audit.service.db-spec.ts`); nạp tiền ghi audit cùng transaction (DBS-60, `test/db/operator-deposits.db-spec.ts`); khóa xem xét, khóa thật và bỏ khóa ghi audit `account.lock`/`account.unlock` cùng transaction, actor là maker rồi checker (ADR-26, `test/db/fraud-review-workflow.db-spec.ts`, `test/db/operator-account-status.db-spec.ts` TC-113-01, TC-113-02, TC-113-10). Còn kết luận cờ gian lận (DBS-135) |
| T11 | **R**epudiation | Lần truy cập bị từ chối không để lại dấu vết | Ghi `outcome = DENIED` cho truy cập trái quyền, ở transaction riêng để không bị rollback theo lỗi | AC-5.8, DBS-56, DBS-86 | Một phần: `AccountsService.getOwnedAccount` (DBS-86) bắt buộc context server và `await` ghi `DENIED` ở transaction riêng trước 404, lỗi audit lan ra fail-closed; `POST /v1/transfers` dùng nó cho nguồn (DBS-61, DBS-86, TC-61-03, TC-61-11 trong `test/db/customer-transfers.db-spec.ts`; phần service: [DBS-86 §8](../features/DBS-86-resource-ownership.md#8-kết-quả)). 403 do `RolesGuard` (DBS-51) cũng ghi `audit_log` `DENIED` (action `access.denied`, `NO_PERMISSION`, transaction riêng, fail-closed; BL-132): `TC-51-33`, `TC-159-08`, `TC-158-02` (auditor trên 7 endpoint ghi), `TC-60-04`, `TC-61-05`; dòng log `warn` được giữ làm tín hiệu vận hành. Các endpoint tài khoản khác chưa có trên `main` (BL-170) |
| T12 | **I**nformation disclosure | Khách A đọc tài khoản hoặc giao dịch của khách B (IDOR) | Kiểm sở hữu trong service ở mọi endpoint có id, qua context server bắt buộc (`AccountOwnershipContext`); trả 404 giống hệt cho "không tồn tại" và "không phải của bạn" | AC-5.8, DBS-86, DBS-158 | Một phần: `POST /v1/transfers` kiểm sở hữu trong service và trả 404 giống nhau cho nguồn của người khác, không tồn tại hoặc SYSTEM (DBS-61, TC-61-03, TC-61-13). Service và formatter đã kiểm ở [DBS-86 §8](../features/DBS-86-resource-ownership.md#8-kết-quả). Còn các endpoint có id khác, chưa có trên `main` (BL-170, DBS-158) |
| T13 | **I**nformation disclosure | Dùng `Idempotency-Key` của người khác để đọc response của họ | Key theo user nên hai user không bao giờ đụng nhau | [DBS-159](../features/DBS-159-auth-attack-tests.md) | **Đã kiểm**: key của An gửi lại bởi Bình với body của An → 404 giống hệt tài khoản không tồn tại, audit `DENIED`, không tạo key; với body của Bình → lệnh mới của Bình, An vẫn replay đúng kết quả cũ; `GET /v1/transfers/{id}` của người khác → 404; hai operator trùng key là hai lệnh nạp (ADR-05) (TC-159-01..04, M-159-02..04) |
| T14 | **I**nformation disclosure | Khách biết giao dịch của mình bị gắn cờ, hoặc biết lý do khóa | API khách không có trường nào về cờ; event `AccountStatusChanged` và thông báo không mang lý do | AC-10.2, [DBS-87](../features/DBS-87-history-and-transfer-status.md), [DBS-113](../features/DBS-113-lock-unlock-account.md), DBS-131, DBS-102 | Một phần: lịch sử/trạng thái giao dịch không lộ cờ gian lận (DBS-87, TC-87-07); `AccountStatusChanged` và mọi API khách không lộ lý do khóa hay vân tay lý do khóa (DBS-113, TC-113-05, M-113-03). Còn consumer notification (DBS-102, BL-163) và kiểm mở rộng (DBS-131) |
| T15 | **I**nformation disclosure | Log, Redis hoặc lỗi 500 lộ token, số tài khoản đầy đủ, stack trace, SQL | Logger che key nhạy cảm, quét bí mật trong mọi giá trị chuỗi, bỏ body/URL/header và raw error/SQL; lỗi 500 trả nội dung chung; lỗi khởi động chỉ ghi tên biến sai, lỗi cấp tiến trình ra một dòng JSON không stack; Redis chỉ chứa id và số đếm | [DBS-42](../features/DBS-42-json-logger.md), DBS-158 | Đã kiểm phần logger/HTTP, bootstrap và lỗi cấp tiến trình (còn giới hạn ghi ở backend/README §8); Redis và phần kiểm thử mở rộng chờ DBS-158 |
| T16 | **I**nformation disclosure | Secret lộ trong repo, image hoặc biến môi trường viết thẳng | Secrets Manager; không có access key (OIDC); gitleaks quét toàn lịch sử và Trivy quét image trong CI (NFR-SEC-04) | DBS-36, DBS-67, [DBS-155](../features/DBS-155-ci-image-secret-scan.md), [kết quả quét](../components/ci-cd/scan-results.md) | **Đã kiểm trên CI** (PR #147, Draft PR thử #148 và #150): `image-scan` bắt lỗ hổng HIGH trong image và `secret-scan` bắt khóa giả kể cả sau revert; `image.yml` thật chưa chạy (BL-034) |
| T17 | **I**nformation disclosure | Nghe lén đường truyền tới DB hoặc Redis | TLS bắt buộc (validation từ chối khởi động nếu thiếu ở staging/production); `rds.force_ssl = 1`; Valkey `rediss://` | DBS-67, DBS-75 | Thiết kế |
| T18 | **D**enial of service | Một user hoặc một IP spam lệnh chuyển | Rate limit 10 lệnh/phút/khách, 100 yêu cầu/phút/IP; WAF rate rule 1.000 req/5 phút/IP + managed rules ở biên | NFR-SEC-05, DBS-89, [DBS-153](../features/DBS-153-waf-alb.md) | Một phần: WAF đã có trong Terraform (`modules/waf`, `session/waf.tf`, `terraform test` mock); chờ test thủ công trên AWS thật (`BL-290`) |
| T19 | **D**enial of service | Tài khoản nóng giữ khóa lâu làm cạn pool | `lock_timeout` 2 s, `statement_timeout` 5 s; không gọi dịch vụ ngoài trong transaction; trả 503 + `Retry-After` | DBS-80, DBS-166 | Thiết kế |
| T20 | **D**enial of service | Redis chậm kéo sập API | Timeout 50 ms, circuit breaker, đường dự phòng Postgres, rate limit fail-open | DBS-76, DBS-100, DBS-167 | Thiết kế |
| T21 | **E**levation of privilege | Khách tự gán vai trò `operator` qua body hoặc header | Vai trò chỉ lấy từ `cognito:groups` trong token đã verify; nhóm do Terraform và seed quản lý | [DBS-51](../features/DBS-51-roles-guard-current-user.md), DBS-159 | **Đã kiểm phần DBS-51**: ma trận 4 vai × 4 endpoint, giả mạo qua header/body/query/cookie, token sửa payload, khóa lạ, ID token, `cognito:groups` sai kiểu (TC-51-15, 22, 23, 29); phần mở rộng **đã kiểm ở [DBS-159](../features/DBS-159-auth-attack-tests.md)** trên endpoint tiền thật: header/cookie/query/body giả vai trò, claim `role`/`custom:role`/`scope` trong token ký đúng, auditor/admin trên nạp tiền và khóa, operator trên chuyển tiền → 403 `FORBIDDEN` không ghi DB; trường `role`/`userId` trong body → 400; người thực hiện luôn là user của token (TC-159-08..11, M-159-06). Mỗi 403 nay để lại một dòng `audit_log` `DENIED` với vai trò thật của token, không phải vai trò bị giả (BL-132) |
| T22 | **E**levation of privilege | Kiểm toán viên sửa dữ liệu | GET audit chỉ nhận auditor, không admin ngầm; không có route mutation audit. Production DB grants và policy trên endpoint ghi nghiệp vụ thật còn chờ triển khai | AC-8.1, DBS-103, DBS-119 | Đã kiểm phần HTTP audit bằng JWT/AppModule/PostgreSQL thật: [DBS-103 §8](../features/DBS-103-audit-search.md#8-kết-quả). Mutation audit404 không thay full AC-8.1; production ACL/endpoint ghi thật còn BL-019 |
| T23 | **E**levation of privilege | Một task bị chiếm dùng quyền AWS của task khác | Task role riêng: `api` không có quyền SQS; `worker` chỉ 2 queue + DLQ; execution role tách khỏi task role | [DBS-120](../features/DBS-120-ecs-task-roles.md) | **Đã kiểm** (task Fargate thật dưới từng role, `simulate-principal-policy`, `terraform test`). Execution role worker chỉ kiểm bằng simulate tới DBS-121 (BL-242) |
| T24 | **E**levation of privilege | Admin tắt luật gian lận âm thầm | Cấu hình luật chỉ thêm phiên bản mới (trigger chặn sửa), mỗi phiên bản ghi audit người tạo; alarm khi cảnh báo/1.000 bất thường | DBS-160, DBS-188 | Thiết kế |
| T25 | **I**nformation disclosure | ADR-14 (Accepted): đặc trưng giao dịch (số tiền, số dư trước giao dịch, tuổi tài khoản, thống kê cửa sổ) gửi tới dịch vụ AI bên ngoài bị lộ, bị giữ lại ngoài ý muốn hoặc lộ qua log/lỗi; khóa API bị lộ; dịch vụ ngoài lỗi hoặc chậm làm dừng phần phát hiện bổ sung | Chỉ gửi allowlist 11 trường FeatureInput (không ID, tên, email, free text, nhãn, thời điểm tuyệt đối); HTTPS; khóa trong Secrets Manager, không nằm trong repo hay image; không log body, raw response, `Authorization`; timeout 2s, hạn mức ngày/đồng thời qua Durable AI Gate ở PostgreSQL; lỗi provider thì fallback về R1–R6, không chặn chuyển tiền; ZDR theo thỏa thuận nhà cung cấp; AI tắt mặc định (`RISK_AI_EGRESS_APPROVED=false`) | [ADR-14](../adr/0014-fraud-rules-external-ai.md) (Accepted), [Chính sách dữ liệu AI](../components/risk/04-ai-data-governance.md), [RSK-05](../features/RSK-05-ai-data-governance.md) (xác nhận duyệt 2026-11-22), [RSK-02](../features/RSK-02-durable-ai-gate.md) | **Thiết kế** (chính sách RSK-05: techlead xác nhận đã duyệt ngày 2026-11-22, xem §0 của [chính sách](../components/risk/04-ai-data-governance.md); BL-043 và BL-050 còn mở). Đã kiểm kỹ thuật: allowlist 11 trường qua `toAiFeatureInput` (`feature-projection.spec.ts`) và cổng hạn mức PostgreSQL bền vững ở RSK-02. Chưa có: lựa chọn ZDR hay 30 ngày của chủ dữ liệu, xác minh điều khoản nhà cung cấp, secret có giá trị, cảnh báo chi phí; egress cho dữ liệu thật vẫn tắt (`RISK_AI_EGRESS_APPROVED=false`) |
| T26 | **I**nformation disclosure | Lỗi XSS trong giao diện web chạy script đọc access token hoặc dữ liệu khách | React escape mọi chuỗi, không dùng `dangerouslySetInnerHTML`; không render HTML từ API; `referrer` = `no-referrer`; đợt cloud đặt Content-Security-Policy ở nơi host file tĩnh | [ADR-15](../adr/0015-web-frontend.md), `frontend/` | Thiết kế (CSP chờ đợt cloud) |
| T27 | **I**nformation disclosure | Token nằm lâu trong trình duyệt (máy dùng chung, extension, ổ đĩa) | Token chỉ ở bộ nhớ và `sessionStorage` (mất khi đóng tab), không `localStorage` (ESLint chặn); sống 15 phút; mọi 401 xóa token và về màn hình đăng nhập; khóa tài khoản thu hồi ngay (T2). Plugin ký token local chỉ có ở `vite dev`, không vào bản build; backend từ chối `AUTH_MODE=local` ở staging/production (T3) | `frontend/e2e/login.spec.ts`, `demo.spec.ts` G10 | Đã kiểm (local) |
| T28 | **I**nformation disclosure | Dò lần lượt số tài khoản (tuần tự, đoán được) qua `GET /v1/accounts/lookup` để gom tên chủ | Giới hạn riêng 20 lần/phút/khách (`RATE_LIMIT_LOOKUPS_PER_MINUTE`), audit `account.lookup` mỗi lần (cả lần không tìm thấy); tài khoản SYSTEM trả cùng 404 với số không có; chỉ trả tên, không số dư hay trạng thái | `test/db/account-lookup.db-spec.ts`, `test/services/rate-limit.services-spec.ts` | Đã kiểm; giới hạn fail-open khi Valkey lỗi (xem §4) |
| T29 | **I**nformation disclosure | Người đọc được bảng `customers` (bản dump, snapshot khôi phục, tài khoản DB quản trị bị lộ) lấy được ngày sinh, địa chỉ, số điện thoại, số CCCD của mọi khách | Mã hóa AES-256-GCM ở ứng dụng, DEK riêng từng dòng gắn với `user_id`, KEK ngoài database (Secrets Manager, tùy chọn KMS); `dbs_readonly` và `dbs_worker` không có quyền đọc hai cột | [ADR-23](../adr/0023-pii-column-encryption.md), `test/db/pii-encryption.db-spec.ts` | **Đã kiểm** (local, PostgreSQL thật). Chưa chạy trên AWS; `full_name` vẫn rõ |
| T30 | **E**levation of privilege | Người làm một bước sửa dữ liệu người khác đã nhập, tự duyệt việc của mình, hoặc bước maker được tính là đã duyệt | `input` chỉ nhận ô của bước, giá trị cũ ở bảng chỉ thêm; chỉ quyết định của checker khác người start mới đặt `approverId`/`decision` (luật ở engine); giao tự động không chọn người start; chỉ người được giao quyết task, một lần | [ADR-25](../adr/0025-workflow-engine.md), `backend/test/db/workflow-shared-form.db-spec.ts` | **Đã kiểm** bằng test DB |
| T31 | **I**nformation disclosure / **E**levation | Khách xem hoặc mở tra soát cho giao dịch của người khác, gọi API của nhân viên, hoặc đọc ghi chú nội bộ; người nhận biết mình bị khiếu nại | API riêng chỉ cho người gửi (người nhận và người ngoài cùng 404, người ngoài có audit `DENIED`); `/v1/workflows/*` và `/v1/workflow-*` từ chối vai trò khách; phản hồi cho khách chỉ gồm trạng thái, lý do, mô tả, câu trả lời; một yêu cầu đang mở mỗi giao dịch, tối đa 10 tệp chưa gắn mỗi ngày | [ADR-28](../adr/0028-transfer-dispute.md), `backend/test/db/workflow-dispute.db-spec.ts` | Kiểm bằng test DB trên CI; hệ thống không tự khóa tài khoản khi khách báo nghi lừa đảo |

## 4. Rủi ro chấp nhận

| Rủi ro | Vì sao chấp nhận | Khi nào xem lại |
|---|---|---|
| Task ECS có IP công khai (ADR-10) | Security group chỉ nhận từ ALB; NAT Gateway tốn khoảng 10 lần | Chạy production lâu dài |
| Rate limit fail-open khi Redis lỗi | Không để lớp phụ làm sập API; WAF vẫn giới hạn theo IP | Nếu Redis lỗi thường xuyên |
| Số tài khoản tuần tự, đoán được (T28) | Số chỉ để tra và hiển thị; tên chủ đã là thông tin người chuyển cần xác nhận; dò bị giới hạn và ghi audit | Khi có người dùng thật: cân nhắc số ngẫu nhiên có chữ số kiểm tra, alarm theo tần suất `account.lookup` REJECTED |
| `USER_PASSWORD_AUTH` bật cho app client | Chỉ cho script seed và k6 với tài khoản demo, qua TLS | Khi có người dùng thật |
| Giao dịch gian lận đã chuyển xong khi bị gắn cờ | Async để không làm chậm chuyển tiền; nhân viên review và khóa ngay | Khi thêm giữ tiền chờ duyệt (`HELD`) |
| Không có MFA cho nhân viên trong ứng dụng | Ngoài phạm vi v1; nhân viên demo do seed tạo | Khi có nhân viên thật |
| Một DB role cho mọi phần của `worker` (không tách role riêng cho risk) | Đủ tách biệt ở v1 nhờ view `v_transfer_facts` chỉ đọc | Khi tách `risk` thành service riêng |

## 5. Cập nhật tài liệu này

Mỗi task ở cột bằng chứng khi xong thì đổi trạng thái hàng tương ứng thành **Đã kiểm** và thêm link test hoặc ảnh. Thêm luồng mới đụng tới tiền thì thêm hàng vào bảng STRIDE trong cùng PR.
