# ledger — Concept Brief

> **Status:** Implemented (module chạy trên `main`; lộ trình §14 là lịch sử) · **Owner:** Dev · **Verified against code:** `2026-11-22` (DBS-142, đối chiếu từng mệnh đề với code và test): đầu trang, §2, §4 đến §8, §10, §11, §13. Chưa đối chiếu: §1, §3, §9, §12 (seed qua API nạp tiền), §15, các số đo hiệu năng (0,163 ms, 0,118 ms) và quyền `dbs_worker` trên ECS thật · **Cập nhật:** 2026-11-22

> Tài liệu giải thích **một module**, cho người chưa đọc BRD và docs/03. Đọc xong bạn biết: ledger là gì, nó giữ lời hứa nào, một lệnh chuyển tiền đi qua những bước nào, và vì sao thiết kế như vậy.
> Nguồn: `docs/03_HIGH_LEVEL_ARCHITECTURE.md` §6.1, §8 · `docs/BRD.md` (AC-5.x) · `backend/src/modules/ledger/README.md`.
> Các con số (hạn mức, timeout, NFR) đã chốt ngày 2026-10-11; lý do ở ADR-04, 05, 09.

| | |
|---|---|
| **Loại** | 🔴 Core — phần quan trọng nhất của hệ thống |
| **Owner** | #1 Ledger (cặp đôi #4 Fraud cho phần sync guard) |
| **Chạy ở** | role `api`; job đối soát chạy ở role `worker` (scheduler bị chặn ở role `api`, ADR-13) |
| **Use case** | UC-3 nạp tiền · UC-5 chuyển tiền · UC-6 lịch sử · UC-7 trạng thái giao dịch |
| **Sở hữu bảng** | `transfers` · `ledger_entries` · `idempotency_keys` · `reconciliation_runs` (sự kiện ghi vào `outbox_events` của module `outbox` qua `OutboxWriter.add`) |

---

## 1. Một câu

> **Ledger là nơi duy nhất được phép làm thay đổi số dư.** Mọi đồng tiền vào, ra, di chuyển đều đi qua đây, và đi theo đúng một cách: *một transaction, hai bút toán đối xứng, có nhật ký, có mã chống trùng*.

---

## 2. Hình dung bằng cuốn sổ cái

Hãy nghĩ ledger như cuốn sổ của một thủ quỹ cẩn thận:

```
┌──────────────────────── SỔ CÁI ────────────────────────┐
│  Dòng 1:  Quỹ ngân hàng  ghi NỢ   1.000.000  ─┐        │
│           Tài khoản An   ghi CÓ   1.000.000  ─┘ cân    │
│  Dòng 2:  Tài khoản An   ghi NỢ     300.000  ─┐        │
│           Tài khoản Bình ghi CÓ     300.000  ─┘ cân    │
│                                                        │
│  ✏️ Chỉ được GHI THÊM dòng mới. Không tẩy, không xóa.   │
└────────────────────────────────────────────────────────┘
```

- **Số dư của một tài khoản = tổng các dòng của nó**, không phải một con số ai đó gõ vào.
- Mỗi giao dịch luôn có **hai dòng bằng nhau, một Nợ một Có** → cộng cả sổ lại luôn bằng 0.
- Sai thì **ghi thêm dòng sửa**, không xóa dòng cũ (đảo giao dịch nằm ngoài v1).

---

## 3. Ledger làm gì, không làm gì

```mermaid
flowchart LR
    subgraph IN["✅ Ledger làm"]
        A1["Nạp tiền tại quầy (UC-3)"]
        A2["Chuyển tiền nội bộ (UC-5)"]
        A3["Chống trừ tiền hai lần"]
        A4["Kiểm tra hạn mức, số dư"]
        A5["Xem lịch sử, trạng thái (UC-6, 7)"]
        A6["Đối soát định kỳ"]
    end
    subgraph OUT["❌ Ledger không làm"]
        B1["Đăng nhập, phân quyền → identity"]
        B2["Quản lý hồ sơ, khóa tài khoản → accounts"]
        B3["Phát hiện gian lận → risk (bất đồng bộ)"]
        B4["Gửi thông báo → notification"]
        B5["Đảo giao dịch, rút tiền, liên ngân hàng (ngoài v1)"]
    end
```

---

## 4. Năm khái niệm cần nhớ

```mermaid
erDiagram
    ACCOUNTS ||--o{ LEDGER_ENTRIES : "có nhiều dòng sổ"
    TRANSFERS ||--o{ LEDGER_ENTRIES : "COMPLETED sinh 2 dòng, REJECTED không có dòng"
    USERS ||--o{ IDEMPOTENCY_KEYS : "gửi"
    TRANSFERS ||--o| IDEMPOTENCY_KEYS : "ứng với"
    TRANSFERS ||--o{ OUTBOX_EVENTS : "phát ra"

    TRANSFERS {
        uuid id
        string type "TRANSFER hoặc DEPOSIT"
        uuid from_account_id
        uuid to_account_id
        bigint amount "đơn vị đồng, > 0"
        string status "COMPLETED hoặc REJECTED"
        string reject_reason "chỉ khi REJECTED"
    }
    LEDGER_ENTRIES {
        bigint id
        uuid transfer_id
        uuid account_id
        string direction "DEBIT hoặc CREDIT"
        bigint amount
        timestamptz created_at
    }
    IDEMPOTENCY_KEYS {
        uuid user_id "khóa chính 1/2"
        string idem_key "khóa chính 2/2"
        string request_hash
        int response_code
        jsonb response_body
    }
```

| Khái niệm | Hiểu đơn giản | Quy tắc |
|---|---|---|
| **Transfer** | Một *lệnh* (chuyển hoặc nạp) và kết quả của nó | Kể cả lệnh bị từ chối cũng được lưu, kèm lý do |
| **LedgerEntry** | Một *dòng sổ*: tài khoản nào, Nợ hay Có, bao nhiêu | Chỉ INSERT; DB thu hồi quyền UPDATE/DELETE |
| **Tài khoản SYSTEM `funding`** | "Quỹ của ngân hàng", nguồn của mọi lần nạp tiền | Được phép âm, để tiền "vào" hệ thống vẫn có bút toán đối xứng |
| **Idempotency key** | Mã duy nhất do app khách tạo cho mỗi lệnh | Cùng mã → chỉ thực hiện một lần, luôn nhận cùng kết quả |
| **Outbox event** | "Tờ giấy nhắn" `TransferCompleted` ghi cùng lúc với giao dịch | Để fraud và thông báo xử lý sau, không bị mất nếu sự cố |

> **Tiền luôn là số nguyên đồng**: `BIGINT` trong DB, `string`/`bigint` trong API và event. Không bao giờ dùng số thực.

---

## 5. Ví dụ bằng số: nạp rồi chuyển

**Bước 1 — Nhân viên nạp 1.000.000đ cho An** (`type = DEPOSIT`)
**Bước 2 — An chuyển 300.000đ cho Bình** (`type = TRANSFER`)

| # | Giao dịch | Tài khoản | Nợ / Có | Số tiền |
|---|---|---|---|---:|
| 1 | Nạp | Quỹ `funding` | NỢ | 1.000.000 |
| 1 | Nạp | An | CÓ | 1.000.000 |
| 2 | Chuyển | An | NỢ | 300.000 |
| 2 | Chuyển | Bình | CÓ | 300.000 |

| Tài khoản | Số dư sau cùng |
|---|---:|
| Quỹ `funding` | **−1.000.000** (được phép âm) |
| An | 700.000 |
| Bình | 300.000 |
| **Tổng tất cả** | **0** ✅ |

Tổng số dư toàn hệ thống **luôn bằng 0**. Nếu một ngày nó khác 0, nghĩa là có lỗi, và job đối soát sẽ kêu lên.

---

## 6. Hành trình một lệnh chuyển tiền

Đây là phần quan trọng nhất. Toàn bộ khung chữ nhật là **một transaction PostgreSQL**: hoặc tất cả cùng thành công, hoặc không có gì xảy ra.

```mermaid
flowchart TD
    S(["Client: POST /v1/transfers<br/>Header Idempotency-Key = K"]) --> P["Xác minh JWT, vai trò,<br/>quyền sở hữu tài khoản nguồn"]
    P --> V["Kiểm tra tĩnh: amount &gt; 0, from ≠ to"]
    V --> TX_START

    subgraph TX["🔒 MỘT TRANSACTION (READ COMMITTED)"]
        direction TB
        TX_START["BEGIN"] --> I["INSERT idempotency_keys (user, K)<br/>ON CONFLICT DO NOTHING"]
        I --> C1{"Insert được?"}
        C1 -- "Không: K đã có" --> R1["Đọc response cũ → trả lại<br/>(nội dung khác → 422, ROLLBACK, không ghi gì)"]
        C1 -- "Được: K mới" --> L["SELECT … FOR UPDATE hai tài khoản<br/>theo thứ tự id (đích là funding: chỉ nguồn)"]
        L --> G["🛡️ Sync guard<br/>ACTIVE? · hạn mức lần? · hạn mức ngày? · đủ số dư?"]
        G --> C2{"Hợp lệ?"}
        C2 -- "Không" --> REJ["INSERT transfer = REJECTED + lý do<br/>+ audit · lưu response"]
        C2 -- "Có" --> OK["INSERT transfer = COMPLETED<br/>+ 2 ledger_entries · cập nhật 2 số dư<br/>+ outbox_events + audit · lưu response"]
        REJ --> CM["COMMIT"]
        OK --> CM
        R1 --> CM
    end

    CM --> OUT1(["201 COMPLETED"])
    CM --> OUT2(["422 REJECTED + errorCode"])
    TX -. "lỗi hệ thống bất kỳ" .-> RB(["ROLLBACK → 5xx<br/>Không lưu gì, client gửi lại cùng K"])
```

**Sau commit** (không nằm trong transaction): worker lấy `outbox_events` đưa ra SQS → `risk` chấm điểm gian lận, `notification` gửi thông báo. Khách không phải chờ phần này.

---

## 7. Ba lá chắn của ledger

### 🛡️ Lá chắn 1 — Chống trừ tiền hai lần (idempotency)

**Chuyện gì xảy ra nếu…** mạng chậm, app khách bấm gửi lại 3 lần?

```mermaid
sequenceDiagram
    participant C as Client
    participant L as Ledger
    participant DB as PostgreSQL
    C->>L: Lần 1 · Key = K · 300.000
    L->>DB: INSERT key K ✅ (xử lý, trừ tiền)
    L-->>C: 201 COMPLETED (client không nhận được vì timeout)
    C->>L: Lần 2 · Key = K · 300.000 (gửi lại)
    L->>DB: INSERT key K → đã có, không insert
    L->>DB: SELECT response đã lưu
    L-->>C: 201 COMPLETED (cùng kết quả, KHÔNG trừ thêm)
```

| Tình huống | Kết quả |
|---|---|
| Gửi lại cùng key, cùng nội dung | Trả đúng kết quả cũ, không làm gì thêm |
| Cùng key, **khác** nội dung (số tiền khác…) | `422 IDEMPOTENCY_KEY_REUSED` |
| 10 lệnh cùng key **song song** | Đúng 1 giao dịch, 10 phản hồi giống nhau (AC-5.4) |
| Lệnh bị `REJECTED` rồi gửi lại | Nhận lại đúng lời từ chối cũ |
| Lỗi hệ thống (rollback) | Không lưu key, gửi lại cùng key là an toàn |
| Thiếu header, hoặc chỉ có khoảng trắng | `400 IDEMPOTENCY_KEY_REQUIRED` |
| Key dài quá 128 ký tự (đếm theo ký tự Unicode) | `400` thường, không kèm `errorCode` riêng |
| Vượt giới hạn tốc độ chuyển tiền của người dùng (DBS-89) | `429 RATE_LIMITED`; không chạm sổ cái, không lưu key |

Hai quyết định đáng nhớ:
- Key nằm **trong Postgres, cùng transaction** với giao dịch (không để ở Redis), nếu không sẽ có khe hở giữa Redis và DB.
- Key **scope theo user** `(user_id, idem_key)`: nếu unique toàn cục thì user A dùng trùng key của B sẽ nhận response của B, tức là lộ dữ liệu.

### 🛡️ Lá chắn 2 — Chống đua nhau khi nhiều lệnh đến cùng lúc

**Chuyện gì xảy ra nếu…** An chuyển cho Bình, đồng thời Bình chuyển cho An?

```mermaid
flowchart LR
    subgraph BAD["❌ Khóa theo thứ tự đến"]
        direction TB
        T1["Lệnh 1 khóa An → chờ Bình"]
        T2["Lệnh 2 khóa Bình → chờ An"]
        T1 -. "chờ nhau mãi" .- T2
    end
    subgraph GOOD["✅ Luôn khóa theo thứ tự id"]
        direction TB
        U1["Lệnh 1: khóa id nhỏ trước, id lớn sau"]
        U2["Lệnh 2: cũng id nhỏ trước, id lớn sau"]
        U1 --> U3["Lệnh 2 xếp hàng chờ lệnh 1<br/>→ không bao giờ deadlock chéo"]
        U2 --> U3
    end
```

- Dùng `SELECT … FOR UPDATE` ở mức READ COMMITTED; đúng-sai nhờ **khóa hàng**, không nhờ isolation cao.
- Nếu vẫn dính deadlock (`40P01`): `TransactionService` chạy lại **cả transaction** tối đa 3 lần, có backoff. Còn sót thì trả `503 + Retry-After`.
- Giới hạn chờ: `lock_timeout` 2 s, `statement_timeout` 5 s, `idle_in_transaction` 10 s, để một tài khoản "nóng" không làm cạn pool kết nối của cả hệ thống.
- **Tài khoản nóng** (nhiều lệnh vào cùng một tài khoản) là nút thắt thật của hệ thống, không phải tổng RPS. Vì vậy transaction phải **ngắn**: không gọi Redis/HTTP/SQS bên trong.

### 🛡️ Lá chắn 3 — Hạn mức đúng kể cả khi gửi song song

| Quy tắc | Giá trị | Lý do từ chối |
|---|---|---|
| Mỗi lần | ≤ 50.000.000đ | `LIMIT_PER_TX_EXCEEDED` |
| Mỗi ngày (giờ Việt Nam, chỉ tiền đi) | ≤ 200.000.000đ | `LIMIT_PER_DAY_EXCEEDED` |
| Số dư | không âm (trừ tài khoản SYSTEM) | `INSUFFICIENT_FUNDS` |
| Trạng thái | cả hai tài khoản `ACTIVE` | `ACCOUNT_NOT_ACTIVE` |

**Vì sao sync guard phải chạy SAU khi khóa tài khoản?** Ví dụ AC-5.6: hạn mức ngày 200 tr, đã chuyển 180 tr, gửi **song song 2 lệnh 15 tr**.

```
❌ Kiểm tra TRƯỚC khi khóa         ✅ Kiểm tra SAU khi khóa
Lệnh 1: đã 180, +15 = 195 ✓ ┐      Lệnh 1: khóa → đã 180, +15 = 195 ✓ → ghi → nhả khóa
Lệnh 2: đã 180, +15 = 195 ✓ ┘      Lệnh 2: (chờ) → khóa → đã 195, +15 = 210 ✗ → REJECTED
→ cả hai lọt, tổng 210 > 200 💥     → đúng 1 COMPLETED, 1 REJECTED, tổng ≤ 200 ✅
```

Hạn mức ngày = tổng các dòng `DEBIT` của tài khoản nguồn từ 00:00 giờ Việt Nam (`Asia/Ho_Chi_Minh`). Từ BL-418 guard **không còn `SUM` trong lúc giữ khóa**: nó đọc bộ đếm `accounts.sent_today` và `sent_day` trên chính dòng vừa khóa, do trigger `ledger_entries_daily_debit_counter` giữ cùng transaction với dòng sổ (`sync-guard.service.ts`, `1795000012000-AddDailyDebitCounter.ts`). `SUM` qua index `ledger_entries_daily_debit_idx` chỉ còn là **đường lùi**, khi `sent_day` lớn hơn hôm nay (đồng hồ task chạy lùi so với DB). Đối soát (§11) kiểm bộ đếm với các dòng `DEBIT`.

---

## 8. Ba kết quả có thể xảy ra

```mermaid
flowchart LR
    A["Lệnh vào"] --> B{"Kết quả"}
    B --> C["✅ COMPLETED<br/>201 · có 2 bút toán · số dư đổi"]
    B --> D["⛔ REJECTED<br/>422 · errorCode = lý do<br/>KHÔNG có bút toán · số dư không đổi<br/>vẫn được lưu và vẫn có audit"]
    B --> E["⚠️ Lỗi hệ thống<br/>503 + Retry-After hoặc 5xx<br/>KHÔNG có gì thay đổi, KHÔNG lưu key<br/>→ gửi lại cùng key là an toàn"]
```

Test theo `errorCode` (mã ổn định), **không** theo câu chữ của `detail`.

---

## 9. Ledger nói chuyện với ai

```mermaid
flowchart TB
    ID["identity<br/>ai đang gọi, vai trò"] -->|JWT, guard| LED
    ACC["accounts<br/>chủ sở hữu, trạng thái"] -->|"lockForUpdate(ids, tx)<br/>applyBalanceChange(…, tx)"| LED
    LED(("🔴 ledger"))
    LED -->|"AuditService.record(tx, …)<br/>cùng transaction"| AUD["audit"]
    LED -->|"INSERT outbox_events<br/>cùng transaction"| OUT["outbox → SQS"]
    OUT -.->|"bất đồng bộ"| RSK["risk (fraud)"]
    OUT -.->|"bất đồng bộ"| NOT["notification"]
    LED -->|"TransactionHistoryService, TransferQueryService<br/>lịch sử, trạng thái"| ACC
    FR["#4 Fraud"] -->|"sync guard viết cùng #1"| LED
```

- Nét liền: gọi **đồng bộ, cùng một transaction**. Nét đứt: **bất đồng bộ**, ledger không chờ.
- `ledger` **không ghi** bảng `accounts` trực tiếp; nó gọi hàm `accounts` export và truyền transaction vào (quy tắc ranh giới module, do eslint ép). Chỗ chỉ **đọc** thẳng: tra cứu lệnh (`TransferQueryService` nối `accounts`, `customers` để biết chủ hai đầu) và job đối soát.
- `risk` **không** chạm vào luồng chuyển tiền: lỗi ở fraud không thể làm hỏng một lệnh chuyển.

---

## 10. API ledger cung cấp

| Method | Đường dẫn | Ai gọi | Ghi chú |
|---|---|---|---|
| `POST` | `/v1/transfers` | customer | **Bắt buộc** `Idempotency-Key`; chỉ chuyển từ tài khoản của mình |
| `POST` | `/v1/workflows/counter-deposit/start` | operator (maker) | **Bắt buộc** `Idempotency-Key`; route thuộc module `workflow`, ledger ghi sổ qua `DepositService.postForWorkflow`; nguồn là `funding` |
| `GET` | `/v1/accounts/{id}/transactions` | customer | Phân trang cursor, lọc thời gian; chỉ tài khoản của mình |
| `GET` | `/v1/transfers/{id}` | customer | Người gửi xem lệnh ở mọi trạng thái; người nhận chỉ xem lệnh `COMPLETED` (lệnh bị từ chối trả 404 cho người nhận) |

Quy ước: tiền là **string** (`"500000"`); lỗi theo RFC 7807 `application/problem+json` kèm `errorCode`, `correlationId`; tài khoản không thuộc mình trả **404** (không phải 403) để không lộ rằng nó tồn tại.

---

## 11. Sáu điều không bao giờ được sai (bất biến)

| # | Bất biến | Bảo vệ bằng |
|---|---|---|
| 1 | Tổng Nợ = tổng Có | Luôn ghi cặp bút toán trong một transaction |
| 2 | Tổng số dư mọi tài khoản = 0 | Tài khoản SYSTEM `funding` được âm |
| 3 | Số dư khách ≥ 0 | `CHECK (type = 'SYSTEM' OR balance >= 0)` + sync guard |
| 4 | Số dư mỗi tài khoản = tổng bút toán của nó | Chỉ đổi số dư qua ledger |
| 5 | Bút toán không bị sửa/xóa | Thu hồi `UPDATE`/`DELETE` ở mức DB và trigger append-only trên `transfers`, `ledger_entries` (DBS-27) |
| 6 | Bộ đếm hạn mức ngày `sent_today`/`sent_day` bằng các dòng `DEBIT` (BL-418) | Trigger trong cùng transaction; đối soát và `check:invariants` kiểm lại |

**Hai bộ kiểm khác nhau, đừng nhầm:**
- **Job đối soát** (worker, mỗi chu kỳ; cách lấy số ở ngay dưới danh sách): tổng Nợ = tổng Có (1); tổng số dư = 0 (2); số dư từng tài khoản (4); mỗi lệnh `COMPLETED` có đúng một dòng Nợ và một dòng Có đúng số tiền và tài khoản; và bộ đếm (6, BL-421). Không kiểm số dư khách ≥ 0 (3, đã có `CHECK` ở DB). Lệch thì ghi `MISMATCH` (alarm `reconciliation-failed`) và dòng log có `failedChecks` nêu kiểm tra nào lệch; chi tiết từng tài khoản nằm ở `check:invariants`.
- **`npm run check:invariants`** (script, chạy tay sau **mỗi** lần load test): sáu kiểm tra, thêm số dư khách ≥ 0, in từng vi phạm theo tài khoản.

**Job lấy số thế nào (2026-12-17).** Đọc cả sổ ở mỗi chu kỳ tốn hơn 11 giây trên 250 nghìn giao dịch (báo cáo tải 13), nên job giữ một **mốc** trong bộ nhớ: tổng Nợ, tổng Có và tổng Nợ của ngày gần nhất theo từng tài khoản, tính tới một dòng sổ cũ hơn 60 giây.

- **Lượt thường (tăng dần):** chỉ đọc các dòng sổ sau mốc, cộng vào mốc, rồi so **mọi** tài khoản (số dư, bộ đếm, tiền đang chờ). Một câu `SELECT`, một snapshot.
- **Lượt đủ:** đọc cả sổ như trước. Chạy khi worker khởi động, sau mỗi `RECONCILIATION_FULL_INTERVAL_MS` (mặc định 1 giờ; 0 = lượt nào cũng đủ), sau một lượt không `OK`, và ngay trong lượt khi lượt tăng dần thấy lệch: kết quả ghi là của lượt đủ, nên mốc sai không thể tự sinh báo động.
- **Giới hạn:** lượt tăng dần không thấy dòng sổ cũ (trước mốc) bị sửa mà số dư không đổi, hay lệnh `COMPLETED` không có dòng sổ nào. Lượt đủ kế tiếp thấy, nên chậm nhất là một chu kỳ đủ. Dòng log `reconciliation_run` có `mode`.

Hai bên viết SQL riêng cho cùng một quy tắc. Chỉ bộ đếm có test so hai kết quả (`reconciliation-daily-counter.db-spec.ts`); bốn kiểm còn lại chưa có (BL-428). Đổi quy tắc ở một bên thì rà bên kia.

---

## 12. Những bẫy hay gặp

| ❌ Đừng | Vì sao |
|---|---|
| Dùng `number` cho tiền | Sai số, mất chữ số với số lớn. Luôn `bigint`/string |
| Kiểm tra hạn mức **trước** khi khóa | Hai lệnh song song cùng lọt (AC-5.6) |
| Để ORM tự mở transaction cho từng câu | Mất tính nguyên tử. Dùng một `QueryRunner` cho cả luồng |
| Gọi Redis/HTTP/SQS **trong** transaction | Deadlock làm callback chạy lại → lặp tác dụng phụ; khóa giữ lâu |
| Cache số dư ở Redis | Có lúc số cũ được dùng để quyết định chuyển tiền |
| `UPDATE balance` trực tiếp (kể cả để seed dữ liệu test) | Phá bất biến. Seed qua API nạp tiền |
| Unique `idem_key` toàn cục | User A nhận được response của B |
| Pool kết nối không giới hạn | `số task × pool` vượt `max_connections` khi scale |

---

## 13. Chứng minh bằng test và demo

| Tiêu chí | Kiểm chứng gì | Ghi chú |
|---|---|---|
| AC-5.1 | A 1.000.000 → B: chuyển 300.000 → A 700.000, B 300.000, 2 bút toán | |
| AC-5.2 | Không đủ số dư → `REJECTED`, không bút toán | |
| AC-5.3 | Gửi lại cùng key → cùng kết quả | |
| AC-5.4 | 10 lệnh cùng key song song → 1 giao dịch | Demo "chống trùng" |
| AC-5.5 | Cùng key, khác số tiền → từ chối | |
| AC-5.6 | 2 lệnh 15 tr song song khi còn 20 tr hạn mức → đúng 1 thành công | Demo "đồng thời" |
| AC-5.7 | Tài khoản đích `LOCKED` → `REJECTED` | |
| AC-5.8 | Chuyển từ tài khoản người khác → 404 + audit | Cùng `accounts` |
| AC-5.9 | Chuyển chéo đồng thời + tài khoản nóng → 0 lệch | Demo "đồng thời" |
| AC-5.10 | Kill giữa lúc xử lý rồi gửi lại cùng key → đúng một lần | Demo "sự cố" |

**Bắt buộc:** các test này chạy trên **PostgreSQL thật** (Testcontainers), **không mock database**. Mock cho test xanh nhưng không chứng minh được hành vi khóa của Postgres.

---

## 14. Lộ trình của module (theo roadmap; lịch sử, trạng thái thật xem [docs/features](../../features/README.md) và [BACKLOG](../../BACKLOG.md))

| Tuần | Việc | Xong khi |
|---|---|---|
| 1 | ERD + migration đầu (`transfers`, `ledger_entries`, `idempotency_keys`, `outbox_events`) | Migration chạy được |
| 2 | Chuyển tiền bản thô + nạp tiền | Nạp → chuyển → xem số dư chạy trên cloud |
| 3 ⚠️ | `ON CONFLICT DO NOTHING`, khóa theo thứ tự id, lưu `REJECTED`, retry deadlock, sync guard | AC-5.1 → 5.10 xanh trong CI |
| 4 | Job đối soát | Chạy định kỳ, có alarm khi lệch |
| 5–8 | Sửa lỗi từ demo, chốt ADR, tối ưu dưới tải, hỗ trợ giả lập sự cố | Bằng chứng trên cloud |

Tuần 3 là tuần quan trọng nhất của cả dự án: chuyển tiền chưa đúng thì mọi thứ phía sau đều trễ.

---

## 15. Từ điển nhanh

| Từ | Nghĩa |
|---|---|
| **Bút toán kép** | Mỗi giao dịch có một dòng Nợ và một dòng Có bằng nhau |
| **Nợ / Có (DEBIT / CREDIT)** | Nợ: tiền ra khỏi tài khoản; Có: tiền vào tài khoản |
| **Idempotency** | Gửi cùng lệnh nhiều lần chỉ tạo một tác dụng |
| **Sync guard** | Lớp chặn cứng (trạng thái, hạn mức, số dư), chạy trong transaction |
| **Outbox** | Bảng "tờ giấy nhắn" ghi cùng transaction để không mất sự kiện |
| **Tài khoản nóng** | Tài khoản nhận rất nhiều lệnh cùng lúc, nơi các lệnh phải xếp hàng chờ nhau |
| **Đối soát** | Kiểm tra sổ cái còn cân bằng không |
| **ACID** | Giao dịch nguyên tử, nhất quán, cô lập, bền vững |

---

Thiết kế chi tiết: [docs/03](../../03_HIGH_LEVEL_ARCHITECTURE.md) §6.1, §7, §8, §11 · Giao diện và mốc: Task 3 của roadmap cũ (đã xóa); việc đang làm xem bảng task trên board và [docs/features](../../features/README.md) · Quy tắc code: [`backend/src/modules/ledger/README.md`](../../../backend/src/modules/ledger/README.md).
