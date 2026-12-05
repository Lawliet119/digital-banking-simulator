# DBS-129 / DBS-130 · API fraud dành cho operator

> Trạng thái: đã triển khai và kiểm tra cục bộ; đã merge vào `main` trong [PR #129](https://github.com/Lawliet119/digital-banking-simulator/pull/129) (2026-11-10, CI 6 job xanh); chưa có review GitHub của người khác tác giả. Vai: #4 Fraud. Trạng thái PR kiểm 2026-11-14.

## Phạm vi và thiết kế

Chỉ operator được gọi `GET /v1/operator/fraud-flags`, `GET /v1/operator/fraud-flags/:transferId` và `POST /v1/operator/fraud-flags/:transferId/review`. Module chỉ đăng ký cho api/both; JWT và phân quyền toàn cục không đổi. Customer, admin và auditor không được đọc hoặc suy ra sự tồn tại của flag. Review không khóa tài khoản hay phát outbox. Chi tiết trả thêm `fromAccountStatus`, `toAccountStatus` (`ACTIVE`/`LOCKED`, `null` với tài khoản không có chủ) và `sameOwner` (so khóa khách hàng, không so tên) để màn hình đưa nút khóa (TC-FLAG-LOCK-01..03); việc khóa vẫn là `POST /v1/operator/accounts/{id}/lock` do nhân viên bấm xác nhận.

List nhận `review_status` (mặc định OPEN), `level` (HIGH/MEDIUM), `limit` 1–100 và cursor gắn bộ lọc. Thứ tự HIGH trước MEDIUM, thời gian giảm dần rồi UUID giảm dần. Cursor giữ sáu chữ số microsecond PostgreSQL và từ chối năm 0000 hoặc ngày không hợp lệ bằng 400. Cursor không ký, không cấp quyền và không bảo đảm snapshot khi có insert/review đồng thời.

Detail trả score tổng đã lưu, hits theo rule và `aiAssessment` giới hạn status, probability, model, rubric hash. AI-only có `hits: []`; baseline có `aiAssessment: null`. Không trả raw provider, feature snapshot, input digest, request ID, review note hoặc secret. Tối đa 10 movement gần nhất của tài khoản nguồn dùng `buildHistorySql` và `TransactionItemDto` từ ledger; đây chỉ là truy vấn đọc, không thay logic tiền.

List, detail và review ghi audit trong cùng transaction. Audit lỗi thì không trả dữ liệu; review rollback toàn bộ. Review chỉ cập nhật flag OPEN, lần hai hoặc thua tranh chấp trả 409 `FLAG_ALREADY_REVIEWED`; không có flag trả 404. Note giới hạn độ dài, không đưa vào audit/response. Migration cấp `dbs_api` duy nhất SELECT `v_transfer_facts`; SELECT `risk_decisions` và quyền cập nhật các cột review đã có. Script role giữ cùng grant khi chạy lại.

## Bộ lọc hàng chờ (thêm 2026-12-05)

`GET /v1/operator/fraud-flags` nhận thêm sáu bộ lọc; thiếu khóa nào thì không lọc theo khóa đó. Khóa lạ vẫn bị 400.

| Khóa | Ý nghĩa | Kiểm tra (sai thì 400, không `errorCode`) |
|---|---|---|
| `from`, `to` | `YYYY-MM-DD` theo giờ Việt Nam (UTC+7); `from` gồm đầu ngày, `to` gồm hết ngày; lọc theo `fraud_flags.created_at` | ngày thật (không `2026-02-30`), năm 2000 đến 2999, `from` không sau `to`; có thể cùng một ngày |
| `source` | `RULES`, `DELAYED_ML_V2`, `DELAYED_ML_V3` | giá trị khác hoặc lặp khóa |
| `min_amount`, `max_amount` | số tiền VND (nguyên, không âm) của giao dịch gắn với cờ, hai đầu đều gồm | chỉ chữ số, không số 0 đứng đầu, không quá `bigint`; `min` không lớn hơn `max` |
| `q` | khớp **bên gửi hoặc bên nhận** của giao dịch | 1 đến 100 ký tự sau NFC và cắt khoảng trắng, không ký tự điều khiển, một chuỗi |

Quyết định thiết kế:

- **`q` khớp cả hai bên.** Nhân viên tìm một người thường muốn thấy cờ của người đó dù họ gửi hay nhận. Chuỗi chỉ gồm chữ số và dấu cách là số tài khoản (bỏ dấu cách, nên số chép theo nhóm bốn vẫn dùng được): đủ 12 chữ số thì khớp đúng (chỉ mục UNIQUE của `accounts`), ít hơn thì khớp một phần. Chuỗi khác là một phần tên chủ tài khoản, so theo `lower(f_unaccent(...))` hai phía như tìm tài khoản của BL-178 (gõ «nguyen» tìm được «Nguyễn»). Tài khoản SYSTEM không có chủ nên không khớp theo tên.
- **Chống SQL injection.** Mọi giá trị là tham số bind; chỉ có câu lệnh được ghép theo bộ lọc có mặt. Với tên, `\`, `%`, `_` được thoát trong SQL sau bước `unaccent` (ký tự toàn chiều rộng như `％` chỉ thành `%` ở bước đó), nên chúng khớp chính nó, không phải ký tự đại diện.
- **Con trỏ gắn bộ lọc.** Con trỏ có thêm phần tử thứ sáu là sáu giá trị lọc; đổi, thêm hoặc bỏ một bộ lọc (hoặc `review_status`, `level`) thì con trỏ cũ bị 400. Con trỏ năm phần tử của bản trước cũng bị 400 (con trỏ không ký và chỉ sống trong một phiên xem, nên không giữ tương thích).
- **Bốn thẻ đếm không đổi.** `GET .../summary` không đọc bộ lọc nào; màn hình vẫn gọi nó và cảnh báo đồ thị như cũ.
- **Hiệu năng.** `fraud_flags` điều khiển truy vấn, `transfers` tra theo khóa chính; `test/db/fraud-flag-filter-plan.db-spec.ts` (200.000 giao dịch, 2.000 tài khoản, 1% bị gắn cờ) kiểm không có quét tuần tự `transfers` cho từng bộ lọc, trừ `min_amount`/`max_amount` đứng một mình (không có chỉ mục theo số tiền, và không thêm chỉ mục lên `transfers` vì là bảng đường tiền; kế hoạch đọc song song `transfers`, 22 ms trên dữ liệu thử). Không có migration. Lọc theo tên quét `customers` (giống tìm tài khoản của BL-178, ghi ở đó: khoảng 50.000 dòng), chưa đo trên RDS.
- **Giao diện** (`FraudFlagsPage`): các ô Từ ngày, Đến ngày, Nguồn, Từ số tiền, Đến số tiền, Tài khoản hoặc tên, nút «Lọc» và «Xóa lọc». Bộ lọc chỉ áp dụng khi bấm «Lọc»; lỗi nhập hiện ngay trong trang, không gửi request. Trạng thái lọc nằm trong state của trang, giống mức và review (trang này chưa dùng URL query).

Test case: TC-FLAGFILTER-01..04 (`src/modules/risk/fraud-http.query.spec.ts`: pipe, con trỏ, biên ngày, SQL tham số hóa), TC-FLAGFILTER-10 (`test/db/fraud-flag-filter.db-spec.ts`: từng bộ lọc, kết hợp, phân trang, con trỏ cũ 400, thẻ đếm, biên ngày 00:00 và 23:59:59,999999 giờ Việt Nam, `%`/`_`/`\`, injection), TC-FLAGFILTER-20 (`test/db/fraud-flag-filter-plan.db-spec.ts`: kế hoạch), `frontend/src/lib/fraud-filters.test.ts` và bài e2e «flag queue filters» trong `frontend/e2e/staff.spec.ts`.

## Tự review quyết định

- Sắp xếp trực tiếp `risk_level` (HIGH trước MEDIUM) để mở đường dùng index hàng đợi hiện có; cursor vẫn giữ microsecond/UUID. Chưa có index phủ đủ mọi status và tie-breaker UUID, chưa benchmark backlog lớn. Tạo index mới trên bảng đang dùng phải làm `CONCURRENTLY` theo kế hoạch triển khai riêng; migration hiện chạy gộp trong transaction.
- Mở rộng không phá tương thích `AuditReason` với `FRAUD_FALSE_POSITIVE` (xác nhận gian lận dùng lại `CONFIRMED_FRAUD` đã có). Review giữ action `fraud_flag.review`, actor operator thật và map kết luận vào `metadata.reason`; không mở thêm key metadata hay ghi note. **Cập nhật DBS-135:** dòng `fraud_flag.review` mang `correlationId` của giao dịch gốc (lấy qua `transferCorrelationId` của module ledger) để AC-8.2 tra được cả bước review bằng một mã; mã của request review nằm ở `metadata.id` (key `id` đã có trong danh sách đóng của metadata guard). **Cập nhật BL-226:** dòng `fraud_flag.view` của chi tiết cờ cũng mang `correlationId` của giao dịch gốc và `metadata.id` = mã request xem; `fraud_flag.search` giữ mã request. Cần bàn giao mở rộng enum cho owner audit.
- Reuse truy vấn lịch sử ledger qua export chính thức, không sao chép hay sửa quy tắc sổ cái. Không cấp quyền sửa score, xóa flag hoặc xóa decision cho API.
- Một lệnh UPDATE có điều kiện và audit cùng transaction bảo đảm chỉ một review thành công. Không hứa snapshot toàn trang khi dữ liệu đang đổi.

## Kiểm thử cục bộ

| Kiểm tra | Kết quả |
|---|---|
| Lint toàn backend và typecheck | Đạt |
| Unit audit metadata/types | 2 suite, 39 test đạt |
| PostgreSQL + HTTP + JWT thực, kể cả role `dbs_api` hạn chế | 1 suite, 14 test đạt, gồm OpenAPI ví dụ và mã lỗi |
| Manual với dữ liệu tổng hợp | Operator detail 200; customer 403; review 200 rồi 409; audit được commit |

Suite kiểm tra phân quyền, token hết hạn, cursor/microsecond, lọc trạng thái và mức rủi ro, lịch sử 10 movement, baseline/AI-only, lỗi audit rollback, review đồng thời và quyền DB. Fixture role tạo PostgreSQL riêng với mật khẩu ngẫu nhiên trong bộ nhớ, kiểm tra không thể UPDATE score hay DELETE flag/decision. Test và manual không gọi provider.

Lệnh từ `backend/`: `npm run lint:check`, `npm run typecheck`, `npm test -- --runInBand --runTestsByPath src/modules/audit/audit.types.spec.ts src/modules/audit/audit-metadata.guard.spec.ts`, `npm run test:db -- --runInBand --runTestsByPath test/db/fraud-operator-http.db-spec.ts`, `npx ts-node -r tsconfig-paths/register test/manual/fraud-operator.manual.ts` với `DATABASE_URL` trỏ PostgreSQL thử nghiệm.

## Giới hạn

PR #129 đã có CI xanh và đã merge, nhưng chưa có Dev review độc lập trên PR. Kết quả synthetic không chứng minh chất lượng AI. Việc triển khai, egress và sử dụng dữ liệu thật vẫn cần quyền của owner dữ liệu và Ops; mặc định vẫn `rule_only`.
