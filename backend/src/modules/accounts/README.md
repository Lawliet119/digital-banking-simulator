# accounts 🟡 Supporting

> **Status:** Accepted · **Owner:** Dev · **Verified against code:** public service, ownership, audit denial và toàn bộ API khách/nhân viên (UC-1, UC-2, UC-4, FR-ACC-04, UC-11).

Hồ sơ khách hàng, tài khoản, trạng thái khóa.

|             |                                                                                |
| ----------- | ------------------------------------------------------------------------------ |
| Use case    | UC-1 onboarding · UC-2 mở tài khoản · UC-4 xem số dư · UC-11 khóa / mở khóa    |
| Chạy ở      | `api` và phần API của `both`; chưa nạp trong `worker`                          |
| Sở hữu bảng | `customers`, `accounts` (gồm tài khoản SYSTEM `funding`)                       |
| Thiết kế    | `docs/03` §6.2 (khóa và thu hồi phiên), §8 · `docs/BRD.md` Phần 2 §3 (AC-11.x) |

## Phải giữ

- **Số dư chỉ đổi qua `ledger`.** Module này export `lockForUpdate(ids, manager)` và `applyBalanceChange(…, manager)` cho `ledger` gọi, và nhận transaction của `ledger` — không tự mở transaction riêng cho việc đó.
- **`sent_today` và `sent_day` (BL-418) không do mã ứng dụng ghi.** Bộ đếm hạn mức ngày là dữ liệu dẫn xuất từ `ledger_entries`, do trigger `ledger_entries_daily_debit_counter` giữ (`SECURITY DEFINER`); `dbs_api` không có quyền `UPDATE` hai cột này. `lockForUpdate` trả chúng trong `LockedAccount` (`sentToday`, `sentDay`); `getOwnedAccount` và DTO thì không. Đừng thêm `UPDATE` hai cột này vào service.
- Mỗi khách tối đa 3 tài khoản (`ACCOUNT_LIMIT_REACHED`); kiểm tra trong transaction mở tài khoản, khóa hàng `customers`.
- `CHECK (type = 'SYSTEM' OR balance >= 0)` ở mức database.
- Khóa tài khoản = đổi trạng thái **và** thu hồi phiên của chủ tài khoản trong cùng lệnh (gọi `identity`), không chờ sự kiện.
- Việc module khác làm khi khóa chạy qua `AccountLockHooks` (export), trong transaction của lệnh khóa, kể cả khi tài khoản đã khóa sẵn: `risk` đăng ký đóng cờ đang mở thành `CONFIRMED_FRAUD` khi lý do là `CONFIRMED_FRAUD` (ML M10). `accounts` không import `risk` (tránh vòng phụ thuộc).
- Khách có ít nhất một tài khoản `LOCKED` vì lý do điều tra (BL-472) bị chặn ở mọi route `@Roles('customer')` trừ bốn route đọc của `SUSPENDED_READ_ROUTES` (BL-473, danh sách cho phép theo method và mẫu route: danh sách tài khoản, chi tiết, lịch sử giao dịch, thông báo): `SuspendedCustomerGuard` (guard toàn cục, sau `RolesGuard`) trả `403 ACCOUNT_SUSPENDED`, không nêu tài khoản hay lý do; lệnh ghi bị chặn ghi `customer.suspended_attempt` (BL-468). Mỗi request của khách tốn một câu `EXISTS`, không cache, nên mở khóa có hiệu lực ngay. `GET /v1/identity/me` và route nhân viên không bị chặn (ML M10). Hệ quả: lệnh chuyển từ tài khoản bị khóa không còn tạo dòng `REJECTED ACCOUNT_NOT_ACTIVE`; nhánh đó chỉ còn cho đích bị khóa và nạp tiền.
- Truy cập tài khoản không thuộc mình trả **404**, không phải 403.
- Số tài khoản (`accounts.account_number`, 12 chữ số, migration `1795000013000`) có mặt trên `AccountViewDto`, `OpenedAccountDto`, `OperatorAccountDto`; `POST /v1/transfers` vẫn nhận UUID. Module `ledger` đọc số của đối tác qua `AccountNumberReader` (export của module này), không JOIN `accounts` trực tiếp.
- `GET /v1/operator/accounts` (FR-ACC-04): nhân viên tìm tài khoản theo `accountId`, số tài khoản (đúng 12 chữ số, khớp chính xác) hoặc tên khách, tối đa 20 kết quả, **không trả số dư**, mỗi lần tra cứu ghi nhật ký.

## Export công khai (`index.ts`)

Import qua `@modules/accounts`: `AccountsModule`, `AccountsService`, các type `Account`, `LockedAccount`, `AccountOwnershipAction`, `AccountOwnershipContext`, ba lớp lỗi `AccountNotLockedError`, `AccountBalanceNegativeError`, `AccountBalanceOverflowError`. `AccountsModule` import public `AuditModule`; DataSource và TransactionService thật do DatabaseModule global cung cấp.

| Hàm                                                                                           | Contract service hiện có                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `lockForUpdate(ids: string[], manager: EntityManager): Promise<LockedAccount[]>`              | Manager phải có QueryRunner còn hoạt động, ở **cấp transaction ngoài cùng** (không trong `manager.transaction` lồng). SQL lấy khóa account theo id tăng dần; duplicate được bỏ, empty trả `[]`, id thiếu chỉ bị loại khỏi snapshot. Tối đa 16 id khác nhau và 256 phần tử, vượt thì `TypeError` trước SQL. LOCKED/SYSTEM vẫn được trả để caller quyết định guard                                                                                             |
| `applyBalanceChange(accountId: string, delta: bigint, manager: EntityManager): Promise<void>` | Cộng số dư bằng SQL trong transaction người gọi, `updated_at = clock_timestamp()`; nhận bigint, không tự mở/commit/retry. Account phải đã có trong kết quả `lockForUpdate` của **cùng QueryRunner, cùng transaction**, nếu không thì `AccountNotLockedError` (kể cả id không tồn tại). Khách xuống âm → `AccountBalanceNegativeError`; tràn signed bigint → `AccountBalanceOverflowError`; lỗi gốc nằm ở `cause`. Lỗi DB khác (deadlock, timeout) ném nguyên |
| `getOwnedAccount(accountId: string, context: AccountOwnershipContext): Promise<Account>`      | Context bắt buộc lấy từ server sau JWT/customer guard. Owner hợp lệ trả snapshot, kể cả LOCKED, không tự ghi SUCCESS. Missing/foreign/SYSTEM/resource UUID sai đều await một audit DENIED đã commit rồi trả cùng 404. Lỗi lookup hoặc audit lan ra; context sai và lời gọi trong callback transaction bị chặn trước SELECT                                                                                                                                   |

Snapshot dùng camelCase, `balance` là chuỗi chính xác, thời gian là Date. Không đổi tiền sang Number hoặc cache Redis. Các truy vấn mutation dùng manager đã truyền vào; `startTransaction()` phải chạy trước, raw SQL BEGIN không đáp ứng trạng thái QueryRunner. Invalid UUID/array (kể cả sparse array) hoặc delta không-bigint bị chặn trước SQL. Không bắt lỗi SQL để tiếp tục transaction đã bị abort.

### Context kiểm quyền sở hữu

[AccountOwnershipContext](account.types.ts) gồm `userId`, `role`, `action`, `correlationId`. Caller tạo nó sau khi JWT đã được xác minh và endpoint đã chấp nhận vai customer:

```ts
await accounts.getOwnedAccount(accountId, {
  userId: currentUser.userId,
  role: 'customer',
  action: 'account.read',
  correlationId: request.correlationId,
});
```

`userId` là internal `users.id`; `correlationId` do middleware server sinh. Action do endpoint chọn trong `account.read`, `account.transactions`, `ledger.transfer`. Với token nhiều nhóm, caller chọn literal customer theo policy endpoint. Không bind context từ body/query/header hoặc lấy `roles[0]`. Helper này phục vụ tài nguyên của khách; operator search/deposit/lock dùng policy operator riêng.

Service snapshot mỗi scalar đúng một lần trước await, chuẩn hóa UUID thành chữ thường và không serialize context. Context thiếu, chữ ký userId string cũ, actor/correlation sai UUID hoặc role/action ngoài allowlist gây TypeError cố định trước SQL. Actor UUID đúng dạng nhưng không tồn tại trong `users` làm audit FK từ chối (`23503`); lỗi lan ra thay vì trả 404 sạch.

Foreign/missing/SYSTEM dùng cùng `AuditReason.NOT_OWNER`. Resource id sai dạng không SELECT account; audit dùng target `{type:'account',id:'invalid'}`. Resource UUID hợp lệ dùng target UUID đã chuẩn hóa. Mỗi denial ghi actor customer, action đã chọn, server correlation và metadata `{reason:'NOT_OWNER'}` qua `AuditService.recordDenied`; không chép input thô hay dữ liệu hồ sơ. Audit INSERT/commit lỗi phải làm lời gọi thất bại, không bắt lỗi để tiếp tục trả 404.

Gọi ownership **trước** `TransactionService.run` nghiệp vụ. Service kiểm `activeTransactionContext` trước SELECT ở cả đường owned và denied để tránh giữ thêm connection audit trong transaction. ALS chỉ theo dõi transaction helper hiện có; raw BEGIN/savepoint tự viết nằm ngoài khả năng phát hiện này và không được dùng để bọc ownership.

### Hợp đồng với ledger (BL-122)

- Gọi `lockForUpdate` rồi `applyBalanceChange` trên **cùng `manager`** của một `TransactionService.run`. Không bọc chúng trong `manager.transaction` lồng. Không để `SAVEPOINT` viết tay nào đang mở khi lock, và không `ROLLBACK TO SAVEPOINT` giữa lock và apply: `ROLLBACK TO SAVEPOINT` nhả khóa hàng mà service không phát hiện được với savepoint viết tay.
- So snapshot với các id đã yêu cầu **trước** khi apply. Chuyển tới đích không tồn tại và nạp vào tài khoản không tồn tại là `REJECTED` / 422 `ACCOUNT_NOT_ACTIVE` (`to_account_id` NULL). Nguồn không thuộc caller bị chặn trước transaction (404, audit DENIED trong transaction riêng). Thiếu `funding` là lỗi cài đặt (500).
- Guard quyết định REJECTED (số dư, trạng thái, hạn mức) **trước** UPDATE. Ba lớp lỗi ở trên nghĩa là guard hoặc giao thức của caller có bug: chúng phải ra 500, không map sang 422, vì sau khi PostgreSQL từ chối UPDATE transaction đã hủy, không còn ghi được `transfers` REJECTED, audit hay response idempotency (BR-07).

Primitive cho ledger được chứng minh trong [DBS-55](../../../../docs/features/DBS-55-accounts-service.md). Test tiền gọi service thật trên DB tạm rồi rollback; không SQL seed tiền/bút toán. Mở/khóa tài khoản, guard chuyển tiền và bút toán thuộc task riêng.

## Onboarding (DBS-62)

`POST /v1/customers/me` dành cho customer là bước cuối của đăng ký: nhận `{idCardQr, phoneNumber}`, trong đó `idCardQr` là nguyên văn mã QR ở mặt trước CCCD gắn chip (`số|CMND cũ|họ tên|ddmmyyyy|Nam/Nữ|nơi thường trú|ddmmyyyy ngày cấp`). Không còn trường `fullName`: họ tên, ngày sinh, giới tính, nơi thường trú và ngày cấp lấy từ thẻ. API tự đọc và kiểm lại (`src/common/id-card/id-card.ts`): số 12 chữ số, mã tỉnh có thật, chữ số thứ 4 (giới tính, thế kỷ) và năm sinh trong số khớp ngày sinh, đủ 18 tuổi, ngày cấp không ở tương lai. Lỗi: 422 `ID_CARD_UNREADABLE`, `ID_CARD_INVALID` (kèm `field`), `ID_CARD_UNDERAGE`, `PHONE_NUMBER_INVALID`; 409 `ID_CARD_ALREADY_USED` khi thẻ đã mở khách khác. Số CCCD không bao giờ được lưu nguyên: `id_number_hmac` (HMAC-SHA-256 với `ID_CARD_HMAC_KEY`, unique) và `id_number_last4`; số điện thoại chuẩn hóa về E.164, chưa xác minh. Ngày sinh, nơi thường trú và số điện thoại chỉ được lưu đã mã hóa (`pii_dek`, `pii_data`, `src/common/pii`, ADR-23); response không đổi. Trả 200 hồ sơ cho cả tạo mới và gọi lại; hồ sơ đã có được trả nguyên (body không được đọc). Hai request đầu tiên của cùng người đua nhau mà PostgreSQL báo trùng thẻ trước: trả hồ sơ của chính người đó, không phải 409. QR mẫu cho test và seed: `src/common/id-card/id-card-sample.ts`. UNIQUE `customers.user_id` và INSERT ON CONFLICT DO NOTHING bảo vệ request đồng thời. Caller chỉ lấy từ JWT đã xác minh; không nhận owner từ body/query. `GET /v1/customers/me` trả hồ sơ của caller hoặc 404 nếu chưa tạo.

Đăng ký nhận thêm `transactionPin` (6 chữ số, bắt buộc, không được giống nhau, liên tiếp hay là ngày sinh trên thẻ: 422 `TRANSACTION_PIN_WEAK`). `TransactionPinService.hashForSignUp` lưu HMAC có khóa vào `customers.pin_hash`; hồ sơ trả `hasTransactionPin`, không bao giờ trả PIN ([ADR-18](../../../../docs/adr/0018-transaction-pin.md)).

`CustomerProfileService` nội bộ dùng TransactionService và AuditService thật: `customer.created` khi tạo, `customer.read` khi GET/replay, cùng transaction với dữ liệu; lỗi audit trả 500, không tiết lộ hồ sơ và rollback mutation. Metadata chỉ có id, không có tên/token. Không tạo tài khoản hoặc sửa số dư. Test HTTP với JWT local và PostgreSQL thật, gồm 20 request song song và lỗi audit, nằm trong [DBS-62](../../../../docs/features/DBS-62-customer-onboarding.md).

## Mở tài khoản (DBS-63)

`POST /v1/accounts` dành cho customer đã onboarding; body chỉ có `{type: "CHECKING" | "SAVINGS"}`. Trả 201 `{id,type,status,balance,createdAt,updatedAt}`, số dư là chuỗi `"0"`, trạng thái `ACTIVE`. Mỗi lần gọi tạo tài khoản mới cho caller đến tối đa ba tài khoản; tài khoản LOCKED cũng được tính. SYSTEM và các trường owner/balance/status/id do client gửi bị từ chối 400.

`AccountOpeningService` nội bộ khóa hàng `customers` của caller bằng `FOR UPDATE`, rồi COUNT và INSERT trong cùng transaction READ COMMITTED. Audit SUCCESS cùng manager với INSERT. Đủ ba tài khoản: audit REJECTED được commit trước khi trả 409 `ACCOUNT_LIMIT_REACHED`. Chưa onboarding: audit REJECTED (target `user`) cùng transaction, rồi trả 404 sau commit; khác `GET /v1/customers/me` (404, không audit) vì đây là một lệnh ghi bị từ chối. Lỗi audit bất ngờ trả 500 và rollback; lỗi DB tạm thời trả 503 `SERVICE_TEMPORARILY_UNAVAILABLE` với `Retry-After` theo filter hiện có. Không phát sự kiện mới hoặc thay đổi số dư/bút toán. `SELECT … FOR UPDATE` cần quyền `UPDATE` một cột của `customers` cho role ứng dụng; `infra/scripts/db-roles.sql` cấp `UPDATE (full_name)` và `test/db/db-roles.db-spec.ts` chứng minh mở tài khoản chạy được bằng `dbs_api`. Chứng minh request đồng thời, parent lock, timeout/recovery và audit tại [DBS-63](../../../../docs/features/DBS-63-open-accounts.md).

## Tra người nhận theo số tài khoản (kế hoạch UI, chặng A)

`GET /v1/accounts/lookup?accountNumber=<12 chữ số>` (`@Roles('customer')`) trả `{accountId, accountNumber, ownerName}` để màn hình chuyển tiền hiện tên người nhận ở bước xác nhận. Không có tài khoản, hoặc là tài khoản SYSTEM (không có dòng `customers` để JOIN), đều trả cùng 404 `ACCOUNT_NOT_FOUND`. Tài khoản `LOCKED` vẫn trả 200: lệnh chuyển sau đó bị từ chối theo luật sẵn có. Sai định dạng (thiếu, không đủ 12 chữ số, tham số thừa hoặc lặp) là 400. Mỗi lần tra ghi nhật ký `account.lookup` cùng transaction (SUCCESS); lần trượt ghi REJECTED (target `user`, `reason` `ACCOUNT_NOT_FOUND`) để một lượt dò số để lại dấu vết. Giới hạn riêng `RATE_LIMIT_LOOKUPS_PER_MINUTE` (mặc định 20 mỗi khách mỗi phút, scope `lookup` nên không ăn vào 10 lệnh chuyển/phút), do `LookupRateLimitGuard` thực thi trước controller; vượt thì 429 kèm `Retry-After`, fail-open khi Redis hỏng như các giới hạn khác. Route khai báo **trước** `:id` trong controller.

## Đọc tài khoản và số dư (DBS-64)

`GET /v1/accounts` trả mảng tài khoản của caller (cả ACTIVE/LOCKED), thứ tự createdAt rồi id; chưa có tài khoản trả `[]`. `GET /v1/accounts/{id}` trả đúng một tài khoản thuộc caller. Cả hai trả `{id,accountNumber,type,status,balance,createdAt,updatedAt}`; balance là chuỗi thập phân chính xác qua `@common/money`, không có tên, ownerId hoặc dữ liệu fraud. UUID không hợp lệ, thiếu, của người khác hoặc SYSTEM đều trả cùng 404.

`AccountQueryService` dùng PostgreSQL trực tiếp, SQL JOIN customer lọc internal users.id đã xác minh, không cache Redis. SELECT và audit SUCCESS cùng transaction; chỉ trả dữ liệu sau commit. Không có owned row: ghi DENIED riêng bên ngoài transaction rồi mới trả 404; path không hợp lệ không được lưu vào metadata. Audit lỗi trả 500/503 thay vì tiết lộ balance. Số dư phản ánh dữ liệu đã commit tại thời điểm SELECT; có thể có giao dịch khác commit sau đó. Chứng minh đọc số dư sau nạp tiền thật (kể cả >2^53), audit và phép đo p95 HTTP sơ bộ tại [DBS-64](../../../../docs/features/DBS-64-read-accounts.md).

## Operator tra cứu tài khoản của khách (DBS-88)

`GET /v1/operator/accounts?q=` (`@Roles('operator')`, chỉ operator): `q` là một UUID đầy đủ thì tìm `accountId`, còn lại tìm một phần, không phân biệt hoa thường và không phân biệt dấu, theo `customers.full_name` (`lower(public.f_unaccent(full_name)) LIKE lower(public.f_unaccent($1))` với `ESCAPE '\'`: `nguyen` ra `Nguyễn`, `unaccent` chạy trước `lower()` nên không phụ thuộc locale của PostgreSQL; `%`, `_`, `\` là chữ thường, escape trong SQL sau khi gấp dấu; cần extension `unaccent` của migration `1795000008000`, BL-178). Tối đa 20 dòng; mỗi dòng chỉ `id`, `type`, `status`, `ownerName` (DTO chép từng trường, SQL không chọn `balance`). `JOIN customers` nên không bao giờ trả tài khoản `funding`. Không có index trên `full_name` (database-design §6.2): với 50.000 khách và từ khóa trùng 10% tên, Seq Scan mất khoảng 25 ms ([DBS-88](../../../../docs/features/DBS-88-operator-account-search.md) M-88-06).

- Mỗi lần tra cứu hợp lệ ghi audit `operator.account.search` trong cùng transaction với việc đọc (audit lỗi thì không trả dữ liệu). Audit không lưu tên khách vì bộ khóa metadata là danh sách đóng: `target` là `accountId` (tìm theo id) hoặc `account_search` + 32 ký tự đầu SHA-256 của từ khóa (tìm theo tên), `metadata.count` là số kết quả. Muốn tra ngược, băm từ khóa đã biết và tìm `target_id`.

## Operator khóa và mở khóa tài khoản của khách (DBS-113)

Sau khi transaction khóa COMMIT, `OperatorAccountStatusService` publish marker đã commit qua IdentityService sang Redis (epoch giây, TTLaccess token). Không Redis trong callback retry: chỉ outcome của attempt cuối được publish. Cache SET lỗi không đổi kết quả COMMIT; guard đọcSQL khi cache không đủ bằng chứng để từ chối, kể cả stale marker ở APIinstance khác. Unlock không xóa mốc/cache để phục hồi token cũ. Chi tiết và proof trong [DBS-114](../../../../docs/features/DBS-114-session-revocation.md).

`POST /v1/operator/accounts/{id}/lock` và `POST /v1/operator/accounts/{id}/unlock` (`@Roles('operator')`, chỉ operator): nhận `:id` UUID tài khoản khách hàng (sai UUID → 400; không tồn tại hoặc là tài khoản `SYSTEM` `funding` → 404) và body `{ reason }` (NFC + trim, 1–200 ký tự, không có ký tự điều khiển hay surrogate lẻ; sai/thiếu → 400). Trả 200 `{id,type,status,updatedAt}` (`Cache-Control: no-store`), không trả `balance`.

`OperatorAccountStatusService` thực hiện toàn bộ trong một `TransactionService.run` (`READ COMMITTED`): khóa dòng bằng `SELECT … FROM accounts a JOIN customers c ON c.id = a.customer_id WHERE a.id = $1::uuid FOR NO KEY UPDATE OF a`; khi chuyển trạng thái thì cập nhật `accounts.status` và `updated_at = clock_timestamp()`, gọi `IdentityService.revokeSessions(manager, ownerUserId)` khi khóa (`users.sessions_revoked_at = clock_timestamp()`), ghi `audit_log` (`account.lock` / `account.unlock`, `outcome = 'SUCCESS'`, `metadata.reason` thuộc `AuditReason`, `metadata.id` là 32 ký tự hex đầu của SHA-256 chuỗi lý do) và phát sự kiện `AccountStatusChanged` qua `OutboxWriter.add` (không có trường `reason`, giữ BR-13). Nếu tài khoản đã ở sẵn trạng thái đích thì không cập nhật lại `accounts`/`users` và không phát sự kiện trùng, nhưng vẫn ghi dòng `audit_log`. Chi tiết và bằng chứng tại [DBS-113](../../../../docs/features/DBS-113-lock-unlock-account.md).

## Operator bật/tắt tài khoản nhận ủng hộ (ADR-17)

`POST /v1/operator/accounts/{id}/deferred-credit/enable` và `/disable`, body `{ reason }` như khóa tài khoản. Chỉ tài khoản CHECKING của khách (khác: 400; SYSTEM hoặc không có: 404). Một transaction: khóa dòng, đổi `deferred_credit`, audit `account.deferred_credit.enable|disable` với dấu vân tay lý do (`OPERATOR_DEFERRED_CREDIT`); gọi lại khi đã ở trạng thái đó vẫn audit, không đổi gì. Không phát sự kiện. Tắt cờ không ảnh hưởng tiền đang chờ: job vẫn ghi có. `AccountsService.findDeferredCreditTarget` đọc tài khoản đích bật cờ cho `TransferService`, không khóa.
