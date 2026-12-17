# ADR-17: Ghi có trễ theo lô cho tài khoản nhận ủng hộ

| | |
|---|---|
| Trạng thái | Accepted |
| Ngày | 2026-11-29 |
| Người viết | Dev |
| Người duyệt | Techlead |
| Quan hệ | Ngoại lệ có giới hạn của [ADR-02](0002-postgresql-ledger.md) và [ADR-03](0003-sync-transfer-async-outbox-sqs.md) (bút toán kép trong một transaction) cho riêng tài khoản bật `deferred_credit`; giữ thứ tự khóa của [ADR-04](0004-row-locking-read-committed.md) |
| Liên quan | UC-5, BR-02, NFR-SCAL-02, `CONTRIBUTING.md` §5, báo cáo tải fan-in (đo 2026-11-29) |

## Bối cảnh

Một quỹ từ thiện công bố số tài khoản; sau một buổi kêu gọi, hàng nghìn người chuyển vào **cùng một tài khoản** trong vài phút. Mỗi lệnh chuyển khóa `FOR UPDATE` cả hai dòng `accounts` trong suốt transaction, nên mọi lệnh vào quỹ xếp một hàng ở dòng của quỹ.

Đo thật trên AWS ngày 2026-11-29 (bài k6 `fan-in`, RDS `db.m7g.xlarge` Multi-AZ, 200 người gửi):

| Tải đặt (lệnh/giây vào quỹ) | Thành công/giây | p50 |
|---|---|---|
| 50 | ≈ 50 | 23 ms (p95 724 ms) |
| 100 | ≈ 77 | 3,5 s |
| 200 | ≈ 72 | 7,2 s |
| 300 / 400 | ≈ 26 | ≈ 9 s, 75–81% lỗi |

- RDS chỉ 12–25% CPU. Câu khóa dòng tài khoản chờ trung bình 222 ms, mọi câu ghi khác dưới 1 ms: nút thắt là **khóa dòng quỹ**, không phải phần cứng.
- Hàng chờ khóa giữ hết pool kết nối của api, nên lưu lượng thường 120 RPS chạy song song cũng có khoảng 20% lỗi.
- Mục tiêu của kế hoạch: ≥ 300 lệnh/giây vào một tài khoản.

## Các phương án

| Tiêu chí | A. Chia số dư thành ngăn | B. N tài khoản thu hộ + quét về tài khoản chính | **C. Ghi có trễ theo lô** |
|---|---|---|---|
| Khóa trên lệnh ủng hộ | Một ngăn ngẫu nhiên | Một tài khoản thu hộ | **Chỉ người gửi** |
| Sửa chỗ đọc số dư | Mọi chỗ (chính + tổng ngăn) | Màn của quỹ | **Không** |
| Cột "Số dư sau" của quỹ | Mất (là số dư của ngăn) | Giữ | **Giữ** (tính lũy kế trong lô) |
| Sửa bất biến | Công thức số dư | Không | Thêm vế "tiền đang chờ" |
| Trần vào một tài khoản | ≈ số ngăn × trần một dòng | ≈ N × trần một dòng; dồn lệch nếu băm kém | Gần như chỉ phụ thuộc sức ghi của DB |
| Mức độ hiểu được | Trung bình | Người dùng thấy rủi ro dồn lệch | Gần với cách ngân hàng làm (số dư tạm + ghi sổ theo lô) |

## Quyết định

Chọn **C**, chỉ cho tài khoản có cờ `accounts.deferred_credit = true` (nhân viên bật hoặc tắt, có lý do và audit; chỉ tài khoản CHECKING của khách):

1. **Lệnh chuyển vào tài khoản bật cờ** (`TransferService`):
   - Đọc tài khoản đích **không khóa** (`findDeferredCreditTarget`); chỉ khóa dòng người gửi.
   - Kiểm tra như cũ, cùng thứ tự (`checkDeferredCreditGuards`): trạng thái hai bên (đích đọc không khóa), hạn mức lệnh, hạn mức ngày, số dư.
   - Ghi `transfers` là `COMPLETED`, bút toán DEBIT của người gửi, đổi số dư người gửi, một dòng `pending_credits`; audit, outbox `TransferCompleted` và idempotency như cũ.
2. **Job ghi có** ở worker (`DeferredCreditSettlementService`, mỗi `DEFERRED_CREDIT_INTERVAL_MS` = 1 giây, lô `DEFERRED_CREDIT_BATCH_SIZE` = 5.000) gọi hàm `settle_pending_credits(account, limit)`. Trong một transaction:
   - giữ khóa tư vấn theo tài khoản (gọi trùng thì trả 0 ngay);
   - khóa dòng tài khoản **một lần**, bằng `FOR NO KEY UPDATE`: đủ để đổi số dư và loại mọi lệnh ghi khác, nhưng không xung đột với khóa `KEY SHARE` mà lệnh ủng hộ lấy trên dòng quỹ khi ghi `transfers` (khóa ngoại), nên ghi có không bao giờ bắt người ủng hộ chờ;
   - lấy các dòng chờ cũ nhất, ghi bút toán CREDIT với `balance_after` lũy kế đúng thứ tự id;
   - cộng tổng vào số dư và đánh dấu `settled_at`.

   Hàm là `SECURITY DEFINER`: role `dbs_worker` chỉ có `EXECUTE` và `SELECT` trên `pending_credits`, không có quyền ghi `ledger_entries` hay `accounts`.
3. **Bất biến** (`invariants.sql`, job đối soát): tiền đang chờ = tổng các dòng `pending_credits` chưa ghi.
   - Tổng nợ − tổng có = tiền đang chờ.
   - Tổng số dư = −tiền đang chờ.
   - Lệnh `COMPLETED` có đúng một DEBIT; có một CREDIT, trừ khi còn dòng chờ chưa ghi thì không có CREDIT nào.
   - Báo cáo có thêm `totals.inFlight`.
4. **Ràng buộc dữ liệu:**
   - `pending_credits` có khóa ngoại kép tới `transfers(id, amount, status, to_account_id)`, cùng khóa mà bút toán CREDIT dùng: dòng chờ chỉ tồn tại cho lệnh `COMPLETED`, đúng số tiền, đúng tài khoản đích.
   - Trigger chỉ cho `settled_at` đi từ NULL sang có giá trị, không cho xóa.
   - `accounts.deferred_credit` không được bật cho tài khoản SYSTEM (CHECK).

## Lý do

- Lệnh cộng tiền không bao giờ bị từ chối vì số dư, nên được ghi trễ và gom lô. Lệnh trừ tiền vẫn tuần tự và kiểm chặt như cũ. Đây là cách core banking làm với tài khoản thu hộ (số dư tạm + ghi sổ theo lô).
- Dòng quỹ chỉ bị khóa khoảng một lần mỗi giây thay vì mỗi lệnh. Hàng chờ ở quỹ biến mất, nên pool kết nối không còn bị một tài khoản chiếm hết.
- Không có trạng thái lệnh mới: `transfers` vẫn chỉ thêm, thông báo chạy ngay khi lệnh hoàn tất (chấm điểm gian lận: xem bổ sung 2026-12-17 ở dưới). Mọi chỗ đọc số dư giữ nguyên.

## Đánh đổi và hệ quả

- **Lệch `CONTRIBUTING.md` §5 (techlead đã duyệt):** với tài khoản bật cờ, bút toán kép của một lệnh trải qua **hai** transaction. Mỗi transaction vẫn đi qua sổ cái và nhất quán; khoảng giữa được bất biến và đối soát tính là tiền đang chờ.
- **Số dư quỹ chậm khoảng 1 giây** so với lúc người gửi thấy "Thành công". Câu trên trang chủ "Tiền chỉ rời tài khoản khi người nhận được cộng đủ" không còn đúng cho mọi tài khoản, nên đổi thành "Mỗi đồng rời tài khoản đều được ghi sổ và đến đúng người nhận".
- **Quỹ bị khóa giữa chừng:** lệnh mới bị từ chối ngay (`ACCOUNT_NOT_ACTIVE`). Lệnh đã nhận trước lúc khóa vẫn được ghi có, vì tiền đã rời người gửi. Trạng thái đích đọc không khóa, nên một lệnh đọc `ACTIVE` ngay trước lúc khóa vẫn qua và vẫn được ghi có.
- **Tắt cờ:** lệnh mới khóa quỹ như cũ; các dòng đang chờ vẫn được job ghi có.
- **Worker ngừng:** tiền chờ dồn lại. Chỉ số `deferred_credit_oldest_pending_age_seconds` báo tuổi dòng chờ cũ nhất; alarm cho chỉ số này là BL-451, làm cùng PR Terraform kế tiếp.
- **Dữ liệu:** dòng đã ghi của `pending_credits` chưa có job dọn (BL-450).
- **Thông báo (BL-452):** lệnh ủng hộ chỉ báo cho người gửi. Consumer nhận ra lệnh ủng hộ khi lệnh có dòng `pending_credits`; sự kiện `TransferCompleted` không đổi. Chủ quỹ nhận thông báo gộp `donations_received`, mỗi quỹ tối đa một thông báo mỗi phút. Thông báo gộp có số lượt, tổng tiền và khoảng thời gian đặt ở cột riêng, câu chữ vẫn cố định (BR-13). Một thông báo gộp đếm các lệnh đã được ghi có trong `(period_start, period_end]`; khoảng sau nối tiếp khoảng trước. Khoảng kết thúc 10 giây trước thời điểm chạy, để không bỏ sót lệnh vừa ghi có mà chưa commit. Job chỉ nhìn lại tối đa 1 giờ: worker ngừng lâu hơn thì các lượt cũ không có thông báo gộp, nhưng vẫn có trong sổ và trên trang quỹ. Khóa advisory và unique `(account_id, period_end)` bảo đảm hai worker không ghi trùng. Dòng `pending_credits` bị dọn (BL-450) rồi mà sự kiện cũ mới được giao lại từ DLQ thì chủ quỹ sẽ nhận một thông báo lẻ như lệnh thường; chấp nhận được. Lần chạy đầu sau khi deploy nhìn lại 1 giờ, nên các lượt trong giờ đó, vốn đã có thông báo lẻ theo consumer cũ, xuất hiện thêm một lần trong thông báo gộp; chỉ lặp một lần.
- **Lời nhắn và che tên (PR B1):** lệnh chuyển vào quỹ nhận thêm `message` (1..140 ký tự, cắt khoảng trắng, chuẩn hóa NFC, không ký tự điều khiển) và `showName` (mặc định `true`). Hai trường lưu ở bảng riêng `donation_notes` trong cùng transaction, chỉ khi người gửi chọn khác mặc định. Không lưu vào `transfers`, vì bảng này chỉ thêm và có khóa ngoại kép. Không lưu vào `pending_credits`, vì dòng đã ghi sẽ bị dọn (BL-450). Đích không phải quỹ thì bỏ qua hai trường, không báo lỗi: nhân viên có thể tắt cờ giữa lúc khách đang điền. Trường có mặt thì được tính vào dấu vân tay idempotency, nên cùng khóa mà khác lời nhắn bị từ chối (422 `IDEMPOTENCY_KEY_REUSED`). Lệnh thường vẫn giữ dấu vân tay cũ. Lời nhắn không đi vào sự kiện, thông báo, audit, log hay chấm điểm gian lận. Trang quỹ hiện "Người ủng hộ ẩn danh" khi `showName` là `false`; khi đó tên thật không được đọc ra khỏi DB. Chưa có kiểm duyệt nội dung lời nhắn.
- **Đợt ủng hộ có hạn (bổ sung 2026-12-04, migration `1795000033000-AddFundAvailableAt`):** cột `accounts.funds_available_at` là thời điểm kết thúc đợt. Trước mốc, quỹ chỉ nhận: lệnh chuyển ra bị từ chối `FUND_NOT_AVAILABLE`. Từ mốc trở đi, quỹ chỉ chi: lệnh chuyển vào bị từ chối `FUND_CLOSED`. Hai lý do lưu như các lệnh bị từ chối khác (`transfers.reject_reason`, HTTP 422), xét sau `ACCOUNT_NOT_ACTIVE` và trước hạn mức. Đồng hồ là `Clock` của server. Mốc rỗng giữ hành vi cũ (vừa nhận vừa chi). Nhân viên đặt, đổi hoặc xóa mốc bằng `availableAt` của `.../deferred-credit/enable` (có múi giờ; vắng mặt là giữ nguyên, `null` là xóa); tắt cờ thì mốc bị xóa theo. Lý do tách thời gian: khi quỹ vừa nhận dồn dập vừa chi, lệnh chi phải chờ khóa của người ủng hộ (đo local 2026-12-04: khoảng 9 giây với 40 lệnh ủng hộ đang chạy). Lệnh nạp tiền tại quầy không bị chặn bởi mốc. Audit chỉ nhận khóa `id`, `reason`, `count`, nên giá trị mốc không nằm trong dòng audit; dòng audit chỉ ghi lần bật cờ. Mốc là thời điểm đọc không khóa, nên lệnh đã đọc trạng thái ngay trước lúc nhân viên dời mốc vẫn đi theo mốc cũ.
- **Đợt có ngày bắt đầu, hết đợt vẫn nhận tiền (sửa 2026-12-04, migration `1795000035000-AddFundOpenAt`):** thay phần «từ mốc trở đi, quỹ chỉ chi» ở trên. Ngày bắt đầu (`funds_open_at`) và ngày kết thúc (`funds_available_at`) giờ chỉ quyết định khoản nào hiện ở trang Quỹ: tổng, số lượt, biểu đồ và danh sách chỉ tính các khoản trong đợt. Khoản đến ngoài đợt vẫn vào tài khoản, nên «Còn trong quỹ» là số dư thật và có thể lớn hơn tổng đã nhận trừ đã chi. Lệnh chuyển vào không còn bị từ chối `FUND_CLOSED`; mã này giữ lại cho các lệnh cũ. Lệnh chi vẫn bị chặn tới khi hết đợt. Nhận và chi cùng lúc không còn chờ khóa của nhau nhờ thay đổi ngay dưới đây.
- **Lệnh chi không còn chờ người ủng hộ (bổ sung 2026-12-04, migration `1795000034000-DailyDebitNoKeyLock`):** mọi chỗ khóa dòng `accounts` để ghi dùng `FOR NO KEY UPDATE` thay `FOR UPDATE` (chuyển tiền, khóa tài khoản, bật/tắt quỹ, trigger hạn mức ngày). Hai lệnh cùng ghi vẫn loại trừ nhau; khóa `FOR KEY SHARE` mà khóa ngoại của lệnh ủng hộ giữ trên dòng quỹ thì không còn chặn. Test: `account-bulkhead.db-spec.ts`.
- **Không chấm điểm lượt tiền vào quỹ (bổ sung 2026-12-17, techlead quyết định):** consumer chấm điểm bỏ qua lệnh có dòng `pending_credits` (vẫn ghi `processed_events`), nên lệnh đó không có `risk_decisions`, không có cờ, và hai mốc chấm lại sau 1 và 7 ngày cũng không chạy (chúng chỉ làm trên lệnh đã có quyết định). Tiền **ra** khỏi quỹ và chuyển khoản thường vẫn được chấm. Lý do: đo tải ngày 2026-12-07 (báo cáo 13) chấm điểm lượt ủng hộ chiếm khoảng 18% thời gian DB ở đúng lúc quỹ đông nhất. Hệ quả: một tài khoản bị chiếm đoạt rồi «ủng hộ» vào quỹ của kẻ gian không bị model phát hiện ở lệnh đó; điểm chặn còn lại là lúc tiền rời quỹ, và nhân viên là người bật cờ quỹ. `flag-latency.cjs` đếm riêng các lượt này (`donations`), không tính là «chưa có quyết định».
- **Đối soát khi quỹ đang nhận tiền (bổ sung 2026-12-17):** xem [brief sổ cái](../components/ledger/01-concept-brief.md), mục đối soát: job cộng phần mới và đọc lại cả sổ theo định kỳ.
- **Chưa giải quyết ở đây:** tranh chấp ở dòng người gửi nóng, và việc một tài khoản chưa bật cờ bị dồn tiền. Vách ngăn (giới hạn số lệnh đồng thời theo tài khoản) là PR riêng.

## Cách kiểm chứng

- `test/db/deferred-credit.db-spec.ts` (PostgreSQL 17 thật, HTTP thật):
  - bật/tắt cờ, chỉ CHECKING, audit có dấu vân tay lý do;
  - bút toán và tiền đang chờ trước/sau khi ghi có, bất biến và câu đối soát PASS trong khoảng chờ;
  - 300 lệnh ủng hộ song song xen lệnh chi của quỹ và các lần ghi có, bất biến PASS sau mỗi lần ghi có, quỹ khớp từng đồng, `balance_after` liên tục;
  - replay cùng khóa idempotency; tắt cờ khi còn dòng chờ; khóa quỹ giữa chừng; ghi có theo lô và chạy lại ngay khi lô đầy;
  - hai lần ghi có cùng lúc không ghi trùng; khóa ngoại và trigger của bảng chờ; migration down từ chối khi còn dòng chờ.
- Mốc đợt ủng hộ: `TC-FUND-01`..`05` (`sync-guard.service.spec.ts`), `TC-FUND-10`..`12` (`operator-deferred-credit.body.spec.ts`), `TC-FUND-20` (`test/db/funds.db-spec.ts`, HTTP thật: nhận trước mốc, chi bị từ chối, đóng đợt, nhận bị từ chối, chi được, tắt cờ xóa mốc).
- Đo lại bài `fan-in` trên AWS với quỹ bật cờ.
