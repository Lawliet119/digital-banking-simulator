# Technical Report: Digital Banking Simulator

> **Status:** Draft (bản tổng hợp toàn dự án, chờ techlead duyệt) · **Owner:** Dev · **Verified against code:** đối chiếu với `main` tại `9bbc1579` (2026-12-06), ADR-01…21 và [Báo cáo đo tải 11](../components/load-tests/11-ket-qua-do-tai-v2-2026-12-06.md) · **Cập nhật:** 2026-12-06
>
> Báo cáo **trỏ về nguồn và chép số nguyên văn**, không tự đo lại. Mỗi số có link tới tài liệu sinh ra nó; khi nguồn đổi thì sửa nguồn trước. Số liệu hiệu năng và gian lận đều đo trên **dữ liệu tổng hợp** và **một lượt mỗi bài** (mục 12 nói rõ giới hạn). Số của P4 (2026-11-22 và 2026-11-29) là số đo lịch sử trên cấu hình cũ, không phải cấu hình hiện hành. Tài liệu nào còn mô tả thiết kế cũ được liệt kê ở [Phụ lục C](#phụ-lục-c-chỗ-tài-liệu-còn-lệch-cần-sửa-trước-khi-nộp).

## 0. Tóm tắt

Digital Banking Simulator là một ngân hàng số mô phỏng cho đồ án *Cloud Application Development*: khách đăng ký bằng QR trên CCCD gắn chip, nhận tiền nạp tại quầy, chuyển tiền có PIN; nhân viên xét cờ gian lận và khóa tài khoản; kiểm toán viên tra một giao dịch bằng một mã; quản trị viên cấu hình ngưỡng chấm điểm. Không xử lý tiền thật, không dùng dữ liệu cá nhân thật.

| Cam kết | Cách làm | Bằng chứng |
|---|---|---|
| Tiền không bao giờ sai | Sổ cái bút toán kép; mọi lệnh là **một transaction** PostgreSQL; khóa dòng theo thứ tự id | `invariantExit = 0` ở **mọi** lượt đo hợp lệ của Báo cáo 11 (cuối đợt 2: tổng nợ = tổng có = 456.777.673.000 VND, `balance = 0`) |
| Không trừ tiền hai lần | `Idempotency-Key` lưu cùng transaction với lệnh | Bài `duplicate`: 61 loạt × 10 bản trùng song song → đúng một giao dịch mỗi khóa |
| Truy vết mọi thao tác | Nhật ký chỉ cho thêm, ghi cùng transaction; một `correlationId` đi suốt API → outbox → SQS → worker | Tra một mã ra cả chuỗi `transfer → fraud.flagged → notification.sent → review` |
| Phát hiện gian lận trong vài giây | Một điểm 0–100 do model `lgbm-v5` chấm bất đồng bộ ở t=0, 24 giờ, 168 giờ, kết hợp lớp đồ thị Neo4j; nhân viên quyết định | Giao dịch → cờ p95 **573,8 ms** (120 RPS) và **699,5 ms** (250 RPS), SLO < 5 s; holdout một lần đạt ba cổng |

Kết quả đo tải trên AWS `ap-southeast-1` ([Báo cáo 11](../components/load-tests/11-ket-qua-do-tai-v2-2026-12-06.md), hai đợt, image `9129a6c9`):

- **Đạt 100% NFR ở 250 RPS** (2,1× mục tiêu 120 RPS) trên cấu hình rút gọn ~520 USD/tháng: chuyển tiền p50/p95/p99 = **30,6 / 79,0 / 290,0 ms**, đọc p95 max **67,0 ms**, 1/225.010 request timeout (0,00044%).
- **Chịu quá tải có kiểm soát:** 0 lỗi suốt `250 → 400 RPS` (3,3× mục tiêu); gãy ở ~425–450 RPS; **tự hồi phục tức thì** khi hạ về 60 RPS, 0 task crash, 0 OOM.
- **Chấm lại 24 giờ và 168 giờ dưới tải đạt 100%** (33.146/33.146 giao dịch), p95 lag ~29 s (SLO < 60 s). Đây là lỗi lớn của Báo cáo 10 (luồng này đứng hẳn dưới tải) đã được sửa.
- **Chi phí đo tải cả hai đợt ~10,1 USD** (ước lượng, ~7,8 giờ AWS); hạ tầng cuối cùng đã dọn sạch 100% (`verify-clean.sh` thoát 0).

Quy mô code (đếm từ git ngày 2026-12-06): 304 commit từ 2026-10-01; 8 module backend, 340 tệp TypeScript không kể test, 327 tệp test backend, 50 migration; frontend 23 tệp test đơn vị và thư mục e2e Playwright 12 tệp; 77 tệp Terraform; 21 ADR; 159 tài liệu tính năng; 131 dòng trong [BACKLOG](../BACKLOG.md).

## 1. Bài toán, phạm vi và yêu cầu

Đề tài #4 của môn học. Bốn vai trò: **khách hàng**, **nhân viên vận hành**, **kiểm toán viên** (chỉ đọc), **quản trị viên**. Chi tiết nghiệp vụ, quy tắc BR, use case và tiêu chí chấp nhận: [BRD](../BRD.md).

Các NFR định hình kiến trúc ([BRD §NFR](../BRD.md)):

| NFR | Chỉ tiêu | Kết quả gần nhất | Nguồn |
|---|---|---|---|
| NFR-COR-01/02 | 0 sai lệch tiền; tổng nợ = tổng có; tổng số dư = 0 | `invariantExit = 0` ở 100% lượt đo hợp lệ | [11 §0](../components/load-tests/11-ket-qua-do-tai-v2-2026-12-06.md) |
| NFR-PERF-01 | Chuyển tiền p95 < 300 ms ở 120 RPS | 36,3 ms (đợt 1, 120 RPS); 42,3 ms (đợt 2, 120 RPS) | [11 §2](../components/load-tests/11-ket-qua-do-tai-v2-2026-12-06.md) |
| NFR-PERF-02 | Đọc p95 < 150 ms | max 26,8 ms (42 endpoint, 120 RPS); 67,0 ms ở 250 RPS | 11 §2 |
| NFR-SCAL-01 | 120 RPS liên tục 15 phút, lỗi < 0,1% | Đạt; còn đạt ở 250 RPS 15 phút | 11 §3 |
| NFR-SCAL-02 | 20 lệnh/giây vào một tài khoản, p95 < 1 s | p95 38,8 ms (đợt 1), 81,7 ms (đợt 2); 0,0042% / 0,0083% lỗi 503 loại `bulkhead` | 11 §3.1 |
| NFR-FRD-01 | Giao dịch → cờ p95 < 5 s | 573,8 ms (120 RPS); 699,5 ms (250 RPS) | 11 §4 |
| NFR-FRD-02 | ≤ 20 cờ / 1.000 giao dịch | 5,20 (đợt 1); 12,06 (đợt 2) trên dân số sạch; holdout 14,54–15,90 | 11 §4; [mục 4.3](#43-đánh-giá-trên-holdout-một-lần) |
| NFR-REC-01/02 | RPO ≤ 5 phút, RTO ≤ 30 phút | **Mới là thiết kế**, chưa diễn tập PITR ([BL-388](../BACKLOG.md)) | [defense-q7](defense-q7-ha-recovery.md) |
| NFR-AVL-01 | 99,9% ở cấu hình production | Chưa đo trên cửa sổ 30 ngày; chỉ có số diễn tập | [P4](P4-production-engineering.md) |
| NFR-COST-01 | Môi trường dev ≤ 150–200 USD/tháng | Dev 24/7 ≈ 113,23 USD (ước lượng 2026-11-22); chạy theo phiên | [P4 §6](P4-production-engineering.md) |

## 2. Kiến trúc

### 2.1 Phong cách

**Modular monolith**: một codebase NestJS, **một image**, chạy thành vai trò khác nhau theo biến `APP_ROLE` ([ADR-01](../adr/0001-modular-monolith-worker.md), [ADR-13](../adr/0013-one-app-app-role.md)). Đội nhỏ, thời gian ngắn, nên chọn ranh giới module (lint chặn import sâu) thay vì ranh giới mạng. Tám module: `identity`, `accounts`, `ledger`, `risk`, `audit`, `outbox`, `notification`, `health`.

Ba service chạy trên AWS từ cùng image:

| Service | `APP_ROLE` / `WORKER_JOBS` | Việc |
|---|---|---|
| `api` | `api` | Mọi use case đồng bộ; stateless, scale ngang (autoscale 2–4 ở Báo cáo 11 đợt 2) |
| `worker` | `worker` / `core` | Outbox relay, chấm điểm rủi ro t=0, thông báo, đối soát sổ cái, ghi có trễ |
| `worker-graph` | `worker` / `graph` | Đồng bộ đồ thị, chấm lại ở 24 giờ và 168 giờ; Neo4j là container phụ cùng task; đúng 1 task |

Việc tách `worker-graph` khỏi `worker` ([BL-460](../BACKLOG.md)) là kết quả trực tiếp của Báo cáo 10: khi chung một task, worker bão hòa 88–99% CPU ngay từ 12 RPS; sau khi tách, ở 120 RPS `worker` chỉ 6,9% và `worker-graph` 2,6% CPU ([11 §0](../components/load-tests/11-ket-qua-do-tai-v2-2026-12-06.md)).

### 2.2 Sơ đồ

```mermaid
flowchart LR
    B[Trình duyệt] --> CF[CloudFront] --> S3[(S3: web tĩnh)]
    CF -->|/v1, /health| ALB
    C[Client API] --> ALB[ALB] --> API["api · APP_ROLE=api"]
    API -->|1 ACID transaction:<br/>sổ cái + audit + outbox| PG[(PostgreSQL 17<br/>Multi-AZ)]
    API --> RD[(Valkey<br/>rate limit, mốc thu hồi)]
    WRK["worker · core"] -->|đọc outbox| PG
    WRK -->|publish| Q[[SQS: risk · notification · graph<br/>+ DLQ mỗi queue]]
    Q --> WRK
    Q --> WG["worker-graph<br/>+ Neo4j"]
    WG --> PG
    API & WRK & WG -->|log JSON, EMF| CW[CloudWatch]
    COG[Cognito] -.JWT, JWKS.-> API
```

Bản trung lập với nhà cung cấp cloud (năng lực trước, vendor sau, nguyên tắc P-5): [ABSTRACT_ARCHITECTURE](../ABSTRACT_ARCHITECTURE.md). Bản hiện thực AWS và từng luồng: [docs/03](../03_HIGH_LEVEL_ARCHITECTURE.md).

### 2.3 Quyết định then chốt

Mỗi quyết định có ADR với phương án đã loại; bảng đầy đủ ở [Phụ lục A](#phụ-lục-a-21-adr).

| Vấn đề | Chọn | Lý do chính | ADR |
|---|---|---|---|
| Nguồn sự thật | PostgreSQL, không phải NoSQL | ACID nhiều bảng, `FOR UPDATE`, `ON CONFLICT`, CHECK/FK/trigger ép bất biến ở tầng dữ liệu | [02](../adr/0002-postgresql-ledger.md) |
| Đồng bộ hay bất đồng bộ | Chuyển tiền đồng bộ; chấm điểm và thông báo qua outbox + SQS | Latency < 300 ms và không mất sự kiện; mỗi consumer một queue + DLQ | [03](../adr/0003-sync-transfer-async-outbox-sqs.md) |
| Đồng thời | `FOR UPDATE` theo thứ tự id ở READ COMMITTED | A→B và B→A không deadlock; đơn giản hơn SERIALIZABLE | [04](../adr/0004-row-locking-read-committed.md) |
| Gửi lại | Idempotency trong Postgres, theo user | Cùng transaction với lệnh nên không có khoảng hở | [05](../adr/0005-idempotency-in-postgres.md) |
| Cache | Valkey cho rate limit, mốc thu hồi, bộ đếm; **không cache số dư** | Cache chỉ làm nhanh, mất đi thì hệ thống vẫn đúng | [12](../adr/0012-redis-valkey-node.md) |
| Hạ tầng | AWS managed, dựng/xóa theo phiên | Ngân sách credit; mỗi buổi đo hoặc demo dựng từ trống rồi hủy | [11](../adr/0011-aws-managed-session-based.md) |
| Chấm điểm gian lận | Một điểm ML + đồ thị (xem mục 4) | Một thang điểm, một đường code, giải thích được | [21](../adr/0021-one-score.md) |

Hai nguyên tắc chi phối mọi chỗ khác: **fail-closed với tiền** (lỗi nhật ký → hủy cả lệnh) và **fail-open với phần phụ** (lỗi cache hay rate limit → vẫn chạy, chỉ lỏng hơn).

## 3. Tính đúng của tiền

### 3.1 Đường chuyển tiền

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant D as PostgreSQL
    C->>A: POST /v1/transfers (Idempotency-Key, PIN)
    A->>A: JWT, vai trò, sở hữu tài khoản, mốc thu hồi
    A->>D: Kiểm PIN (transaction riêng, trước lệnh)
    A->>D: BEGIN · ghi mã yêu cầu (ON CONFLICT DO NOTHING)
    A->>D: Khóa 2 tài khoản theo thứ tự id
    A->>D: Kiểm trạng thái, hạn mức lần và ngày, số dư
    A->>D: Lệnh + 2 bút toán + số dư + audit + outbox + kết quả · COMMIT
    A-->>C: 201 (hoặc kết quả cũ nếu mã trùng)
```

Đảm bảo ([ABSTRACT §7.1](../ABSTRACT_ARCHITECTURE.md)): debit và credit cùng xảy ra hoặc cùng không; hai lệnh song song không cùng lọt hạn mức (kiểm **sau** khi khóa hàng); tắt cache thì luồng vẫn đúng; không gọi Redis, HTTP, SQS bên trong transaction tiền ([CONTRIBUTING §5](../../CONTRIBUTING.md)).

### 3.2 Bất biến do database ép

- Tiền là số nguyên (đồng), `bigint`/string ở mọi lớp; không dùng số thực.
- Bút toán kép: tổng nợ = tổng có; số dư mỗi tài khoản = tổng bút toán của nó; tổng số dư mọi tài khoản = 0 (tài khoản SYSTEM `funding` được âm, [ADR-09](../adr/0009-funding-system-account.md)). `CHECK (balance >= 0)` cho tài khoản khách.
- `transfers`, `audit_log`, `risk_decisions` chỉ INSERT (trigger chặn UPDATE/DELETE, ngay cả với role ứng dụng). Role DB riêng: `dbs_api`, `dbs_worker`, `dbs_migrator`, `dbs_readonly`.
- Job đối soát ở worker kiểm lại các bất biến mỗi 5 phút (60 giây ở dev) và báo động khi `MISMATCH`/`ERROR`. Checker `invariants` chạy sau **mỗi** lượt đo tải.

### 3.3 Không mất sự kiện

Sự kiện ghi vào bảng `outbox_events` **cùng transaction** nghiệp vụ; relay lấy lô bằng `FOR UPDATE SKIP LOCKED` rồi gửi tới mọi queue quan tâm. At-least-once; consumer ghi dấu chống trùng (`processed_events`) cùng transaction với tác động, nên *effectively-once*. Lỗi liên tục thì thử lại có backoff → DLQ sau 5 lần nhận → alarm → redrive theo [runbook](../runbooks/dlq-redrive.md).

### 3.4 PIN giao dịch ([ADR-18](../adr/0018-transaction-pin.md))

PIN 6 chữ số đặt lúc đăng ký, nhập ở **mọi** lệnh chuyển. Kiểm trong **transaction riêng, trước lệnh**: sai PIN không tạo lệnh và không hao mã yêu cầu; 5 lần sai khóa 15 phút. Form chặn PIN dễ đoán (số giống nhau, dãy liên tiếp, ngày sinh), API kiểm lại.

### 3.5 Tài khoản nhận ủng hộ: một ngoại lệ có kiểm soát ([ADR-17](../adr/0017-deferred-credit-donation-accounts.md))

Đo thật trên AWS (2026-11-29): khi hàng nghìn người chuyển vào **một** quỹ, mọi lệnh xếp hàng ở khóa dòng quỹ; từ 100 lệnh/giây trở lên thành công/giây chững ở ~77 rồi tụt còn ~26, RDS chỉ 12–25% CPU, và hàng chờ khóa giữ hết pool kết nối làm cả lưu lượng thường mất ~20%. Nút thắt là **khóa dòng**, không phải phần cứng.

Giải pháp: với tài khoản bật `deferred_credit`, lệnh chỉ khóa người gửi và ghi một dòng `pending_credits`; worker ghi có theo lô (mỗi giây, tối đa 5.000 dòng) qua hàm `settle_pending_credits` (`SECURITY DEFINER`, `FOR NO KEY UPDATE`). Đây là **lệch có chủ ý** khỏi quy tắc "một lệnh một transaction", được techlead duyệt, và bất biến được mở rộng thành "nợ − có = tiền đang chờ". Đánh đổi: số dư quỹ chậm ~1 giây so với lúc người gửi thấy thành công. Chưa có số đo ở tải fan-in ≥ 300 lệnh/giây: 16 lượt của Báo cáo 11 không có bài fan-in, chỉ đo tài khoản nóng 20 lệnh/giây (`KB-04`, `R2-04`).

## 4. Phát hiện gian lận

### 4.1 Hành trình thiết kế

Đây là phần thay đổi nhiều nhất của dự án, và mỗi bước đều có số đo:

| Giai đoạn | Thiết kế | Kết quả | ADR |
|---|---|---|---|
| 1 | Sáu luật giải thích được R1–R6, cộng trọng số | Baseline bắt buộc | [08](../adr/0008-fraud-detection-architecture.md) |
| 2 | Luật + API AI bên ngoài (OpenAI) | Hạn mức, timeout, gate dữ liệu; dữ liệu giao dịch phải rời hệ thống | [14](../adr/0014-fraud-rules-external-ai.md) |
| 3 | **Bỏ AI ngoài, chỉ luật**; giữ `feature_snapshot` để tự train sau | Không gửi dữ liệu ra ngoài | [16](../adr/0016-rules-only-scoring.md) |
| 4 | Model LightGBM tự train, chạy bóng | **NO-GO** trên holdout: 21,39 cờ/1.000 (ngưỡng 20); cờ cả `HN_FAMILY_LOOP` → cần lớp đồ thị | [19](../adr/0019-ml-risk-scoring.md) |
| 5 | Một model, ba mốc (t=0, 1 ngày, 7 ngày) + đồ thị Neo4j; M8 NO-GO, M9 GO | Luật vẫn quyết định, model tham khảo ở t=0 | [20](../adr/0020-one-model-three-marks.md) |
| 6 | **Một điểm 0–100**, bỏ sáu luật và ba model cũ; bộ luật v7 `model_only` | Hiện hành | [21](../adr/0021-one-score.md) |

Thông điệp rút ra: chọn đúng việc **bỏ** (AI ngoài, hai thang điểm) quan trọng ngang việc thêm; và NO-GO là kết quả chấp nhận được, được ghi lại thay vì ép qua.

### 4.2 Thiết kế hiện hành (ADR-21)

```mermaid
flowchart LR
    T[Chuyển tiền COMPLETED] -->|outbox| R[risk consumer]
    R --> F["28 đặc trưng:<br/>15 lịch sử · 5 đồ thị · as_of_hours<br/>6 cột thô · reciprocal_transfers_30d"]
    F --> M["lgbm-v5 · 211 cây<br/>TypeScript thuần, không Python lúc chạy"]
    M --> S["Điểm 0–100<br/>≥ 50 mở cờ · ≥ 80 mức cao"]
    S --> FL[fraud_flags source=MODEL]
    G[(Neo4j)] -->|5 đặc trưng đồ thị| F
    T -->|graph queue| WG[worker-graph]
    WG --> G
    WG -->|chấm lại 24h, 168h| S
    FL --> OP[Nhân viên review / khóa đường dây]
```

- **Một model, một điểm, ba mốc.** Cùng ngưỡng mở cờ cho cả ba mốc; ở t=0 năm cột đồ thị là `NaN`, ở 24 giờ và 168 giờ tính lại đặc trưng đồ thị (cửa sổ 7 ngày) rồi chấm lại. Điểm là phép ánh xạ tuyến tính từng đoạn theo logit của xác suất, nên `xác suất ≥ ngưỡng` tương đương `điểm ≥ 50`: không có quy tắc thứ hai phải giữ đồng bộ.
- **Không dịch vụ Python ở runtime.** Python chỉ huấn luyện ngoại tuyến (`ml/`) và xuất `model.json` cùng tập đối chiếu `golden.csv`; worker TypeScript tự duyệt cây LightGBM, có tập đối chiếu `golden.csv` kiểm khớp với Python.
- **Lớp đồ thị Neo4j** phát hiện ba mẫu: `LAYERING_CYCLE`, `PASS_THROUGH`, `SMURF_GATHER`; chỉ chứa mã tài khoản, không có tên, CCCD hay `customer_id`. Màn đồ thị cho nhân viên thấy cả đường dây và **khóa đường dây** một lần, có xem trước số cờ sẽ đóng.
- **Hồ sơ theo dõi tự đóng** sau mốc 168 giờ hoặc khi nhân viên review; điểm và cờ đã ghi giữ lại làm bằng chứng kiểm toán.
- **Model lỗi ở t=0 thì không chấm hộ bằng thứ khác:** thử lại, nhận lần thứ 5 vào DLQ, kèm alarm `risk-dlq-not-empty`. Đây là lựa chọn có chủ ý.

### 4.3 Đánh giá trên holdout một lần

Holdout `dbs-ml-v5` được sinh bằng hạt giống chưa dùng ở lượt nào, script tự kiểm SHA-256 của model và dữ liệu, ghi file khóa sau khi chạy nên **chạy đúng một lần** (2026-12-06; [kết quả](../../ml/marks-experiment-v4.md)). Dữ liệu: 15.000 khách, 717.661 giao dịch, ~7.131 giao dịch gian lận.

| Mốc | Cờ / 1.000 giao dịch | Recall | Precision | F1 (≈) | `HN_FAMILY_LOOP` bị cờ |
|---|---:|---:|---:|---:|---:|
| 0 | 14,54 | 1,0000 | 0,6835 | 0,812 | 32 / 162 |
| 24 giờ | 14,81 | 1,0000 | 0,6782 | 0,808 | 44 (trần 58) |
| 168 giờ (tích lũy) | 15,90 | 1,0000 | 0,6739 | 0,805 | 47 |

F1 tự tính từ precision và recall đã làm tròn ở trên (`2PR/(P+R)`) để đáp ứng NFR-FRD-03; nguồn gốc chỉ công bố precision và recall.

Cả ba cổng G-0, G-24, G-168 đạt. So với bộ luật v4 ở mốc 0: cờ 5,60/1.000 và recall 0,3875; mức tăng recall +0,6125, khoảng tin cậy 95% [0,5365; 0,6812].

**Cách đọc đúng:** (a) recall 1,0000 trên dữ liệu tổng hợp cho thấy kịch bản gian lận của bộ sinh tách được khỏi nền, **không** nói gì về gian lận ngoài đời thật; (b) hạt giống huấn luyện được chọn sau khi đã thấy validation, nên validation và bộ kiểm khái quát không còn khách quan cho riêng model này, chỉ holdout là phép đo khách quan; (c) `HN_FAMILY_LOOP` (hard negative: gia đình chuyển vòng hợp lệ) vẫn bị cờ 44/162 ở mốc 24 giờ; (d) phần "tốt hơn v4b" chủ yếu do ngưỡng và hạt giống, cột `reciprocal_transfers_30d` chiếm gain 0,001–0,003%.

### 4.4 Nhân viên là người quyết định

Hệ thống **không tự khóa** tài khoản. Chi tiết cờ hiện một điểm, ba lý do chính (nhãn tiếng Việt, không lộ tên đặc trưng), điểm từng mốc và trạng thái hồ sơ; mỗi cờ review một lần (`CONFIRMED_FRAUD` / `FALSE_POSITIVE`). Khách không bao giờ thấy cờ, điểm hay kết quả (BR-13). Khóa vì gian lận đóng mọi cờ mở của tài khoản gửi **hoặc** nhận; cột `closed_by_action` phân biệt cờ đóng theo review tay với đóng theo khóa, để lọc nhãn khi huấn luyện lại ([ADR-21 §BL-467](../adr/0021-one-score.md)).

## 5. Bảo mật và kiểm toán

Mô hình mối đe dọa STRIDE cho hai luồng tiền (chuyển và nạp): [threat-model](../security/threat-model.md).

| Lớp | Biện pháp | Nguồn |
|---|---|---|
| Định danh | Cognito (4 nhóm, access token 15 phút); đăng nhập SRP, mật khẩu không qua máy chủ của dự án; JWT xác minh bằng JWKS | [ADR-06](../adr/0006-cognito-ecs-fargate.md) |
| Phân quyền | Guard theo vai trò **và** kiểm sở hữu ở service; tài nguyên của người khác trả 404 và ghi `DENIED` | [docs/03 §12](../03_HIGH_LEVEL_ARCHITECTURE.md) |
| Thu hồi | Khóa tài khoản ghi mốc thu hồi ở DB + cache Valkey; request kế tiếp bị 401 `SESSION_REVOKED`, không đợi token hết hạn; Valkey mất thì đọc lại từ SQL | [DBS-186](../features/DBS-186-redis-revocation-drill.md) |
| Danh tính khách | QR CCCD đọc **trên trình duyệt**; API kiểm lại (mã tỉnh, đủ 18 tuổi, ngày cấp); lưu số CCCD đã mã hóa (ADR-23), kèm HMAC để một thẻ chỉ mở một khách và 4 số cuối để hiện; nhân viên xem số đầy đủ có ghi nhật ký | [demo-v2-web](../demos/demo-v2-web.md) |
| Giới hạn tần suất | 10 lệnh chuyển/phút/khách, 100 yêu cầu/phút/IP (Valkey); WAF `rate-limit` 1.000 yêu cầu/300 s (WAF tắt khi bật web và khi đo tải) | [DBS-153](../features/DBS-153-waf-alb.md) |
| Mạng | Ba vùng: biên (ALB) → ứng dụng (chỉ nhận từ ALB) → dữ liệu (không route ra internet); task Fargate ở public subnet, không NAT để tiết kiệm | [ADR-10](../adr/0010-fargate-egress-public-subnet.md) |
| Mã hóa | TLS mọi kết nối; KMS CMK xoay khóa 365 ngày cho RDS, Valkey, SQS, Secrets Manager | [DBS-154](../features/DBS-154-kms-cmk.md) |
| Bí mật & chuỗi cung ứng | Secrets Manager; Trivy quét image (HIGH/CRITICAL đã có bản sửa làm job đỏ), gitleaks quét toàn lịch sử mọi PR | [DBS-155](../features/DBS-155-ci-image-secret-scan.md) |
| Quyền tối thiểu | IAM role riêng cho api, worker, migration, deploy (OIDC GitHub, không khóa dài hạn); role DB riêng | [P3](P3-security-devops.md) |
| Kiểm toán | Nhật ký chỉ INSERT, ghi trong transaction nghiệp vụ; tra theo người, thời gian hoặc `correlationId`; kiểm toán viên không có nút ghi nào | [demo-4](../demos/demo-4-security-audit.md) |

## 6. Hạ tầng, CI/CD và vận hành

- **IaC:** Terraform, hai tầng `base` (bền: ECR, Cognito, KMS, SQS, DLQ) và `session` (dựng/xóa theo phiên: VPC, ALB, ECS, RDS, Valkey, CloudFront). `prod/session` cùng module. `infra/scripts/verify-clean.sh` kiểm không còn tài nguyên tính tiền sau `destroy` (13 loại; thoát 0 ở cả hai đợt đo của Báo cáo 11).
- **CI/CD (GitHub Actions):** lint, typecheck, unit, e2e, test DB trên PostgreSQL thật (Testcontainers), build **một** image, quét Trivy trước khi lấy credential AWS, gitleaks, kiểm Terraform; đẩy ECR với tag = commit SHA; deploy ECS cuốn chiếu theo health check. Migration là bước riêng kiểu expand → migrate → contract.
- **Rollback:** trỏ service về task definition trước đó; diễn tập thật trên AWS mất 267–301 giây tùy lần ghi (ngưỡng ≤ 10 phút), số dư nguyên, bất biến PASS ([DBS-156](../features/DBS-156-rollback-drill.md), [runbook](../runbooks/rollback.md)).
- **Quan sát:** log JSON (`pino`) có `correlationId` và `role`; metric xuất bằng CloudWatch EMF (không cần IAM hay cổng mới); dashboard `dbs-dev-overview` (31 widget trong Terraform hiện tại: 7 văn bản, 1 trạng thái alarm, 23 metric) và `dbs-dev-infra`; 21 alarm hiển thị trên dashboard theo các SLI, sau khi ADR-21 bỏ alarm lỗi luật ([docs/03 §14](../03_HIGH_LEVEL_ARCHITECTURE.md); P4 ghi 22 alarm và 33 widget của thời điểm 29/11). Worker không có health check HTTP nên **worker treo được phát hiện qua tuổi outbox và tuổi message**.
- **Quy trình nhóm:** không push thẳng `main`, mọi thay đổi qua PR có review và CI xanh; mỗi task một tài liệu `features/DBS-<n>-*.md` (thiết kế, test case, kết quả); [CONTRIBUTING](../../CONTRIBUTING.md) cấm gọi Redis/HTTP/SQS trong transaction tiền.

## 7. Giao diện web

App tĩnh React + Vite gọi lại `/v1` có sẵn, không thêm service nào, phân quyền vẫn ở server ([ADR-15](../adr/0015-web-frontend.md)); lưu ở S3, phát qua CloudFront. Bốn vai trò, cùng một ứng dụng:

| Vai trò | Màn hình |
|---|---|
| Khách | Đăng ký email + SĐT + QR CCCD + PIN; tài khoản và lịch sử; chuyển tiền (tra người nhận, PIN, nội dung); quỹ nhận ủng hộ; thông báo; hồ sơ; màn tạm khóa chỉ đọc |
| Nhân viên | Nạp tiền tại quầy; tìm, khóa, mở khóa tài khoản (lý do chọn từ danh sách); hàng chờ cờ có lọc; chi tiết cờ; **đồ thị cảnh báo** và khóa đường dây |
| Kiểm toán | Tra nhật ký theo người, thời gian, hành động, `correlationId` |
| Quản trị | Cấu hình ngưỡng theo phiên bản (chỉ thêm, kiểm hợp lệ ở server); trang model đang chấm |

## 8. Kiểm thử và chất lượng

| Lớp | Cách làm |
|---|---|
| Đơn vị, tích hợp | Jest + Supertest; **Testcontainers với PostgreSQL và Valkey thật**, không mock DB trong test đồng thời |
| Test DB | Bộ `db-spec` chạy trên PostgreSQL thật: trigger chỉ-thêm, bất biến, migration, quyền role |
| E2E giao diện | Playwright (thư mục `frontend/e2e`, 12 tệp) với stack riêng; 23 tệp test đơn vị frontend |
| Parity ML | `golden.csv` đối chiếu từng giá trị giữa LightGBM Python và bộ duyệt cây TypeScript |
| Tải | k6 (kịch bản v1 và v2), checker bất biến DBS-69 sau mỗi lượt, đối soát `committedNotSeen`/`badRows` |
| Sự cố | Kịch bản chạy lặp lại được: kill task, worker chết, DLQ, Redis tắt/chậm, thu hồi phiên ([runbook](../runbooks/async-incident-scenarios.md)) |
| Bảo mật | Bộ test tấn công xác thực ([DBS-158](../features/DBS-158-security-suite.md), [DBS-159](../features/DBS-159-auth-attack-tests.md)); WAF kiểm trên AWS thật (XSS, LFI, Log4Shell trả 403) |

## 9. Hiệu năng

### 9.1 Chiến dịch đo tải bản 2 (Báo cáo 11)

Hai đợt độc lập trên AWS `ap-southeast-1`, cùng image `9129a6c9`, cùng bộ luật v7 và model `lgbm-v5` (ba mốc nén 0 / 3 phút / 21 phút), dân số 8.204 người dùng Cognito tạm (8.000 khách sạch, 200 tác nhân gian lận chèn 6 mẫu thật, 1 thương nhân nóng, 3 nhân viên). Khác Báo cáo 08 và 10 ở dân số (8.000 so với 3 khách) và cách chấm (một điểm của model): mỗi khách giữ tối đa 2 lệnh trong 600 giây để cờ trên giao dịch sạch phản ánh model chứ không phản ánh mật độ do harness tự tạo ([đặc tả](../plans/2026-12-05-load-scenarios-v2.md)).

| | Đợt 1 · khám phá trần | Đợt 2 · rút gọn cho 250 RPS | Giảm |
|---|---|---|---|
| RDS PostgreSQL 17 Multi-AZ | `db.m7g.xlarge` (4 vCPU, 16 GiB) | `db.m7g.large` (2 vCPU, 8 GiB) | −50% |
| Valkey Multi-AZ | `cache.t4g.small` | `cache.t4g.micro` | −50% |
| `api` | 4 task × 512/1024 | 3 task × 512/1024, autoscale 2–4 | −25% |
| `worker` | 2 × 1024/2048 | 2 × 512/1024, autoscale 2–3 | −50% |
| `worker-graph` + Neo4j | 4 vCPU / 12 GiB | 2 vCPU / 6 GiB | −50% |
| Chi phí 24/7 (ước tính) | ~1.050 USD/tháng | **~520 USD/tháng** | **~−50%** |

| Kết quả | Đợt 1 (120 RPS) | Đợt 2 (250 RPS) |
|---|---|---|
| Request / lỗi hệ thống | 174.187 / 0 | 225.010 / 1 (0,00044%) |
| Chuyển tiền p50 / p95 / p99 | 28,6 / 36,3 / 74,5 ms | 30,6 / 79,0 / 290,0 ms |
| Đọc p95 max | 26,8 ms (42 endpoint) | 67,0 ms (29 endpoint) |
| Chấm lại 24 giờ / 168 giờ | 17.271/17.271 (100%) | 33.146/33.146 (100%) |
| p95 lag chấm lại 24 giờ / 168 giờ | 29,00 / 29,08 s | 29,13 / 29,12 s |
| Cờ trên 1.000 giao dịch sạch | 5,20 | 12,06 |
| Giao dịch → cờ p95 | 573,8 ms | 699,5 ms |
| KB-12 review (100 hồ sơ) | 100/100, p95 21,05 ms | 100/100, p95 24,70 ms |

**Điểm gãy.** Đợt 1 (`KB-08b`): đạt toàn bộ NFR tới **~540 RPS** (p95 183,7 ms), gãy ở ~580–630 RPS vì CPU container `api` chạm trần 511,97/512 nhanh hơn tốc độ scale-out, trong khi RDS mới dùng 40,2% CPU. Đợt 2 (`R2-06`, 16 phút liên tục, không abort):

| RPS thực đạt | 250 | 300 | 350 | **400** | ~428 | ~449 | → 60 |
|---|---:|---:|---:|---:|---:|---:|---:|
| Lỗi (timeout 2 s) | 0 | 0 | 0 | **0** | 0,339% | 0,226% | **0** |
| Chuyển tiền p95 (ms) | 70,2 | 85,9 | 102,0 | **169,6** | 992,0 | 835,4 | **39,1–45,4** |

Khi quá tải, `api` tự scale 3 → 4 task, 0 crash, 0 OOM; hạ tải về 60 RPS thì lỗi về 0 ngay phút đầu hạ tải (p95 95,4 ms) và p95 về 39,1–45,4 ms từ phút kế tiếp.

**Nút thắt đã dịch chuyển.** Toàn bộ đường tiền và chấm điểm t=0 nay dưới 0,5 ms mỗi câu SQL kể cả ở 450 RPS (`INSERT ledger_entries` 0,42 ms; đặc trưng ML t=0 từ 16–67 ms ở Báo cáo 10 xuống 0,05–0,11 ms). Hai truy vấn tốn nhất là **batch nền của worker** (`delayed_risk_scores` poller 103,2 ms, `pending_credits` settler 410,4 ms ở stress), có số buffer tăng tuyến tính theo bảng tích lũy, nên là ưu tiên tối ưu đầu tiên khi DB lên hàng triệu giao dịch ([11 §5.3](../components/load-tests/11-ket-qua-do-tai-v2-2026-12-06.md)).

### 9.2 Đường đi từ 120 RPS tới 250 RPS

Mỗi báo cáo chạy trên cấu hình khác nhau nên **không so trực tiếp**; đây là dòng thời gian của các nút thắt đã tìm ra và sửa.

| Mốc | Phát hiện / thay đổi | Kết quả chính | Nguồn |
|---|---|---|---|
| 21–22/11 | Đo lần đầu trên AWS, rồi tối ưu: một câu SQL gộp thay 3 lượt quét, autovacuum, `keepAliveTimeout`, **bộ đếm hạn mức ngày** trên dòng tài khoản (BL-418) | p95 120 RPS: 218 → 344 → 262 → 91,9 ms; chờ khóa dòng 22,4 → 9,8 ms | [02](../components/load-tests/02-ket-qua-tai-cloud-2026-11-21.md), [03](../components/load-tests/03-ket-qua-toi-uu-p95-2026-11-21.md), [04](../components/load-tests/04-ket-qua-bl-418-2026-11-22.md) |
| 22/11 | Redis tắt và chậm giữa tải 120 RPS | 0 lỗi hệ thống khi tắt; chậm vừa phải là ca xấu nhất | [05](../components/load-tests/05-ket-qua-redis-2026-11-22.md) |
| 29/11 | Giao diện v2, bỏ AI ngoài | p95 68,0 ms, 0 lỗi, 16/16 phút dưới 300 ms; gãy ở 240 RPS do CPU `api` và worker | [08](../components/load-tests/08-ket-qua-tai-giao-dien-v2-2026-11-29.md) |
| 05/12 | ML ba mốc + Neo4j | Đường tiền đạt, nhưng **chấm lại không chạy dưới tải**: worker bão hòa, `graph-sync` kẹt khóa, hàng `graph-events` tồn 102.552 tin | [10](../components/load-tests/10-ket-qua-m9-2026-12-05.md) |
| 06/12 | Tách `worker-graph`, role `dbs_readonly`, phân loại 503, tối ưu Neo4j | Chấm lại 100%, p95 lag 29 s; 250 RPS đạt; trần ~400 RPS | [11](../components/load-tests/11-ket-qua-do-tai-v2-2026-12-06.md) |

Bài học từ chuỗi này: lỗi nằm ở **cách tổ chức tiến trình** (hai việc tranh một task) nhiều hơn ở phần cứng; đo lần nào cũng phải kèm checker bất biến, vì một lượt "xanh" về latency vẫn có thể sai tiền.

## 10. Độ tin cậy và sự cố

Bảng đầy đủ, phân biệt môi trường local và AWS: [P4-incident-table](P4-incident-table.md); ghi chú bảo vệ: [defense-q7](defense-q7-ha-recovery.md).

| Sự cố | Phản ứng | Phục hồi |
|---|---|---|
| Task `api` bị dừng giữa lệnh | Transaction không commit, không để lại dòng nào | Gửi lại cùng `Idempotency-Key` → đúng một giao dịch; task mới RUNNING sau 131 s (1 task: mất dịch vụ ≈ 2 phút) |
| Worker chết | Chuyển tiền vẫn 201; sự kiện nằm trong outbox; alarm `outbox-age` sau 9 phút 5 giây | Bật lại: cờ gian lận sau 43 s; không mất sự kiện |
| Message hỏng | Vào DLQ sau 2 s, không chặn queue | Alarm sau 190 s; bỏ qua có ghi nhận |
| Redis tắt giữa 120 RPS | 0 lỗi hệ thống, `/health/ready` 200 (`redis: degraded`), p95 119 ms | `redis: up` ổn định sau 42,5 s |
| Redis flush rồi khóa tài khoản | Request kế tiếp 401 `SESSION_REVOKED` (đường SQL, 312 ms) | Mốc thu hồi còn nguyên trong PostgreSQL |
| Deploy bản lỗi (`DB_HOST` sai) | `/health/ready` 503 sau ~40 s | Rollback 267–301 s; số dư nguyên |
| Quá tải 450 RPS | Timeout 0,23–0,34%, `api` scale 3 → 4 | Tự hồi phục về 0 lỗi khi hạ tải ([R2-06](../components/load-tests/11-ket-qua-do-tai-v2-2026-12-06.md)) |

**Vì sao tiền không sai khi một phần chết:** tiền chỉ phụ thuộc PostgreSQL; mọi thứ khác (Redis, SQS, worker, Neo4j, model) chỉ làm **trễ** cờ và thông báo, không làm lệnh dở dang hay trùng.

## 11. Chi phí

| Hạng mục | Giá trị | Ghi chú |
|---|---|---|
| Hai đợt đo tải bản 2 | ~10,1 USD (~7,8 giờ) | Ước lượng; Cost Explorer trễ ~24 giờ; dưới trần 17 USD ([11 §8](../components/load-tests/11-ket-qua-do-tai-v2-2026-12-06.md)) |
| Cấu hình rút gọn 250 RPS, 24/7 | ~520 USD/tháng (ước tính) | Giảm ~50% so với ~1.050 USD/tháng của cấu hình đợt 1 |
| Dev (Single-AZ) 24/7 | ≈ 113,23 USD/tháng | Số 2026-11-22, cấu hình nhỏ ([P4 §6](P4-production-engineering.md)) |
| Chi phí cộng dồn 01/10 → 21/11 | 8,2642 USD | Credit 200 USD, còn ≈ 191,29 USD tại thời điểm đó (ước tính; chưa đối chiếu hóa đơn, [BL-426](../BACKLOG.md)) |
| HA thêm so với Single-AZ | +80,14 USD/tháng | RDS Multi-AZ 39,99 + replica Valkey 14,02 + task `api` thứ hai 26,13 |

Chiến lược chi phí chính là **dựng/xóa theo phiên** thay vì tối ưu từng đồng khi chạy 24/7: NAT Gateway ≈ 43 USD/tháng mỗi AZ nên bị loại (ADR-10); mỗi buổi đo hay demo dựng từ trống, kéo bằng chứng về máy, rồi `destroy` và kiểm `verify-clean.sh`. Lưu ý: NFR-COST-01 (≤ 150–200 USD/tháng) áp cho **môi trường dev**; cấu hình ~520 USD/tháng là cho tải 250 RPS và chưa bao giờ chạy 24/7.

## 12. Giới hạn trung thực và việc còn lại

**Về phương pháp đo** ([11 §6](../components/load-tests/11-ket-qua-do-tai-v2-2026-12-06.md)):

1. Đo trong cùng vùng: độ trễ phản ánh phía backend; người dùng ở Việt Nam cộng thêm ~35–60 ms RTT (ước tính, ~114–139 ms p95 ở 250 RPS, vẫn dưới 300 ms).
2. Một máy tải, một IP nguồn, keep-alive: tốt hơn thực tế cho TLS, khắt khe hơn cho rate limit theo IP (đã nâng ngưỡng IP sau khi kiểm `KB-07` ở mức mặc định).
3. WAF tắt và chứng chỉ tự ký khi đo: WAF thật cộng thêm ~2–5 ms.
4. Mốc chấm lại nén 480×: khắt khe hơn thực tế về dồn việc, nhưng không phản ánh bảng phình sau nhiều tháng.
5. **Một lượt mỗi kịch bản**, không có khoảng tin cậy; chỉ củng cố chéo bằng việc lặp các kịch bản lõi trên hai cấu hình.

**Về ML:** dữ liệu hoàn toàn tổng hợp; recall 1,0000 không chứng minh giá trị ngoài đời; chưa có pipeline huấn luyện lại từ nhãn review trong DB (hoãn; [ADR-21](../adr/0021-one-score.md), [BL-465](../BACKLOG.md)); `HN_FAMILY_LOOP` vẫn bị cờ.

**Về độ sẵn sàng (theo P4, 2026-11-29; chưa thấy cập nhật sau đó):**

- Failover RDS **chưa được xác nhận** (AZ không đổi trong raw, chưa có sự kiện RDS, chưa chuyển tiền trong lúc failover; [BL-386](../BACKLOG.md)).
- PITR và khôi phục snapshot **chưa diễn tập**: RPO ≤ 5 phút và RTO ≤ 30 phút mới là thiết kế ([BL-388](../BACKLOG.md)).
- Alarm chưa gửi email thật; chỉ `risk-flag-rate` đã kích hoạt thử trên AWS thật, các alarm còn lại mới kiểm bằng `terraform test` mock ([BL-276](../BACKLOG.md), [BL-341](../BACKLOG.md)).
- Failover ElastiCache dưới tải chưa diễn tập ([BL-220](../BACKLOG.md)).

**Về tài khoản nóng:** tải fan-in ≥ 300 lệnh/giây vào một quỹ (mục tiêu của ADR-17) **chưa đo lại** sau khi có ghi có trễ; chỉ có số của 20 lệnh/giây vào một thương nhân.

**Việc kỹ thuật kế tiếp** ([11 §7.2](../components/load-tests/11-ket-qua-do-tai-v2-2026-12-06.md)): partial index hoặc cursor cho hai batch nền của worker; điều tra các nháy `redis-fallback` khi Valkey chỉ 2–8% CPU; hạ ngưỡng scale-out `api` xuống 50% hoặc nâng `max_capacity` 4 → 6 nếu cần chịu ramp dốc.

**Việc của người** (agent không làm được): video demo giữa kỳ và luyện trả lời câu bảo vệ ([BL-380](../BACKLOG.md), [BL-387](../BACKLOG.md), [BL-390](../BACKLOG.md)); nộp P1–P5 theo hạn của giảng viên.

## 13. Bài học

1. **Đo trước, sửa sau, và đo lại.** Báo cáo 10 tìm ra luồng chấm lại đứng hẳn dưới tải; Báo cáo 11 xác nhận đã sửa. Không bài tối ưu nào được kết luận từ một lần chạy đẹp.
2. **Bất biến là phép thử cuối cùng.** Mỗi lượt tải kết thúc bằng checker nợ = có; latency tốt mà sổ cái lệch thì lượt đó vô nghĩa.
3. **Nút thắt thường ở tổ chức tiến trình hoặc khóa, không ở phần cứng.** Tài khoản nóng (khóa dòng), worker chung task với Neo4j (CPU), `api` chạm trần trước khi scale-out kịp: cả ba đều xảy ra khi RDS còn dưới 50% CPU.
4. **Chọn bỏ cũng là thiết kế.** Bỏ AI ngoài (ADR-16), bỏ sáu luật (ADR-21), bỏ mốc 30 ngày: mỗi lần bỏ làm hệ thống đơn giản hơn và giải thích được hơn.
5. **NO-GO là kết quả hợp lệ.** ADR-19 ghi NO-GO với số cụ thể; sau đó các lượt M8, M9, M10 đi theo tiêu chí đăng ký trước và holdout chạy một lần.
6. **Ghi rõ giới hạn trước khi người khác tìm ra.** Dữ liệu tổng hợp, một lượt mỗi bài, failover chưa xác nhận: tất cả nằm ở mục 12 chứ không bị giấu.

---

## Phụ lục A: 21 ADR

| # | Quyết định | Trạng thái |
|---|---|---|
| [01](../adr/0001-modular-monolith-worker.md) | Modular monolith + worker | Accepted |
| [02](../adr/0002-postgresql-ledger.md) | PostgreSQL 17 làm sổ cái | Accepted |
| [03](../adr/0003-sync-transfer-async-outbox-sqs.md) | Chuyển tiền đồng bộ, phần phụ qua outbox + SQS | Accepted |
| [04](../adr/0004-row-locking-read-committed.md) | `FOR UPDATE` theo thứ tự id ở READ COMMITTED | Accepted |
| [05](../adr/0005-idempotency-in-postgres.md) | Idempotency trong Postgres, theo user | Accepted |
| [06](../adr/0006-cognito-ecs-fargate.md) | Cognito; ECS Fargate | Accepted |
| [07](../adr/0007-nestjs-typeorm-explicit-sql.md) | NestJS/TypeScript; SQL tường minh cho luồng tiền | Accepted |
| [08](../adr/0008-fraud-detection-architecture.md) | Fraud bất đồng bộ, sáu luật R1–R6 | Accepted (phần ONNX bị ADR-14 thay) |
| [09](../adr/0009-funding-system-account.md) | Nạp tiền qua tài khoản SYSTEM `funding` | Accepted |
| [10](../adr/0010-fargate-egress-public-subnet.md) | Task Fargate ở public subnet, không NAT | Accepted |
| [11](../adr/0011-aws-managed-session-based.md) | AWS managed, dựng/xóa theo phiên | Accepted |
| [12](../adr/0012-redis-valkey-node.md) | Valkey node; không cache số dư | Accepted |
| [13](../adr/0013-one-app-app-role.md) | Một app, một image, theo `APP_ROLE` | Accepted |
| [14](../adr/0014-fraud-rules-external-ai.md) | Luật + AI ngoài | Superseded (ADR-16) |
| [15](../adr/0015-web-frontend.md) | Web tĩnh React + Vite gọi `/v1` | Accepted |
| [16](../adr/0016-rules-only-scoring.md) | Chỉ sáu luật, bỏ AI ngoài | Accepted (nay lịch sử, ADR-21) |
| [17](../adr/0017-deferred-credit-donation-accounts.md) | Ghi có trễ theo lô cho tài khoản nhận ủng hộ | Accepted |
| [18](../adr/0018-transaction-pin.md) | PIN giao dịch 6 chữ số | Accepted |
| [19](../adr/0019-ml-risk-scoring.md) | Model ML: NO-GO, chạy bóng | Accepted (NO-GO) |
| [20](../adr/0020-one-model-three-marks.md) | Một model ba mốc | Superseded (ADR-21) |
| [21](../adr/0021-one-score.md) | Một điểm duy nhất do model chấm | Accepted |

## Phụ lục B: Nguồn chính

| Chủ đề | Tài liệu |
|---|---|
| Nghiệp vụ, NFR, tiêu chí chấp nhận | [BRD](../BRD.md) |
| Kiến trúc, luồng, dữ liệu, SLO | [docs/03](../03_HIGH_LEVEL_ARCHITECTURE.md), [ABSTRACT](../ABSTRACT_ARCHITECTURE.md), [database-design](../components/_shared/database-design.md), [api-design](../components/_shared/api-design.md), [event-contract](../components/_shared/event-contract.md) |
| Gian lận và ML | [FRAUD_DETECTION_GUIDE](../components/risk/FRAUD_DETECTION_GUIDE.md), [15-delayed-ml-flags](../components/risk/15-delayed-ml-flags.md), [13-graph-layer-neo4j](../components/risk/13-graph-layer-neo4j.md), [ml/README](../../ml/README.md), [marks-experiment-v4](../../ml/marks-experiment-v4.md) |
| Đo tải | [Báo cáo 11](../components/load-tests/11-ket-qua-do-tai-v2-2026-12-06.md), [10](../components/load-tests/10-ket-qua-m9-2026-12-05.md), [08](../components/load-tests/08-ket-qua-tai-giao-dien-v2-2026-11-29.md), [đặc tả v2](../plans/2026-12-05-load-scenarios-v2.md), [runbook đo](../runbooks/load-test-v2-aws.md) |
| Sự cố và vận hành | [P4](P4-production-engineering.md), [P4-incident-table](P4-incident-table.md), [defense-q7](defense-q7-ha-recovery.md), [runbooks](../runbooks/rollback.md) |
| Bảo mật | [threat-model](../security/threat-model.md), [P3](P3-security-devops.md) |
| Demo | [demo-v2-web](../demos/demo-v2-web.md), [demo-checklist](../runbooks/demo-checklist.md) |

## Phụ lục C: Tài liệu từng lệch và tình trạng sửa

Phát hiện khi tổng hợp báo cáo này; ngày 2026-12-06 và 2026-12-07 đã sửa cho khớp hiện tại (ADR-17…21, Báo cáo 11, Terraform), trừ các mục ở bảng cuối.

| Tài liệu | Từng lệch | Đã sửa |
|---|---|---|
| [Báo cáo 11](../components/load-tests/11-ket-qua-do-tai-v2-2026-12-06.md) §1 | Ghi "bộ luật ML v6 (`lgbm-v3`…)" | Nhãn đổi thành v7 / `lgbm-v5-20261205-s20261206`, kèm ghi chú đính chính |
| [docs/03](../03_HIGH_LEVEL_ARCHITECTURE.md) | R1–R6 ở §6.3, §6.5, §7, §15; 22 alarm ở §14; "16 ADR" ở §18; chưa có `worker-graph` | Viết lại §15; thêm `worker-graph` và Neo4j ở §4; §14 đếm lại (21 alarm trên dashboard); §18 đủ 21 ADR; phiên bản 1.19 |
| [ABSTRACT_ARCHITECTURE](../ABSTRACT_ARCHITECTURE.md) | Gian lận R1–R6 + AI ngoài tùy chọn; chưa có khối đồ thị | Bỏ khối AI, thêm worker đồ thị và graph store, viết lại luồng chấm điểm, bảng ADR đủ tới 21 |
| [demo-v2-web](../demos/demo-v2-web.md) | D2, G1 còn "R3 +35, R6 +30", "sáu thẻ luật"; số tải lấy từ Báo cáo 08 | D, G, E (thêm khóa đường dây, khách bị khóa) và hỏi đáp viết lại theo một điểm; số tải lấy từ Báo cáo 11 |
| [`seed-ml-marks.mjs`](../../backend/scripts/seed-ml-marks.mjs) | Chú thích "luật R3 + R6 mở cờ ở t=0" | Sửa chú thích; hành vi script không đổi |
| [P4](P4-production-engineering.md) | Đứng trên thiết kế trước M9 | Thêm lưu ý đầu trang trỏ Báo cáo 11 và ghi số widget, alarm hiện tại; **không sửa số đo lịch sử** |
| [observability/01-concept-brief](../components/observability/01-concept-brief.md) | Bảng alarm và dashboard còn 22 alarm, alarm lỗi luật, tỉ lệ fallback AI, nhãn `AiStatus`, `AiAdded` | Đếm lại từ Terraform: 31 widget, 21 alarm (có `graph-events`, `deferred-credit-age`, `graph-delayed-due-age`); bỏ metric và alarm đã xóa |
| [BRD](../BRD.md) | FR-RSK-02 "áp dụng 6 luật R1–R6", ghi chú đầu theo ADR-14 | Phiên bản 1.2: FR-RSK-02, 03, 07 viết lại, thêm FR-RSK-08, AC-9.1, từ điển; §2.1 giữ làm lịch sử |
| [risk/01-concept-brief](../components/risk/01-concept-brief.md), [risk/02-architecture](../components/risk/02-architecture.md) | Mô tả R1–R6, AI gate, `OpenAI Decisions` | Viết lại theo ADR-21; các tài liệu `04`…`15` cùng thư mục thêm banner "lịch sử" |
| [database-design](../components/_shared/database-design.md) | Banner đầu theo ADR-14 | Banner theo ADR-21 (nội dung §4.8 đã có ghi chú ML M10 từ trước) |

Còn lệch, cố ý giữ:

| Tài liệu | Lý do |
|---|---|
| [ADR-21](../adr/0021-one-score.md) ghi "alarm còn 19 hiển thị trên dashboard" | ADR đã Accepted, không sửa. Con số 19 đúng với bản test Terraform dựng giả hai DLQ; hạ tầng thật có ba queue (`risk`, `notification`, `graph`) nên dashboard hiển thị 21 |
| [DBS-178](../features/DBS-178-dashboard-complete.md), [DBS-188](../features/DBS-188-flag-rate-alarm.md), [DBS-143](../features/DBS-143-cost-report.md), [BACKLOG](../BACKLOG.md), [P2](P2-application-data-integration.md), P4 | Tài liệu lịch sử của một task hoặc một lần nộp: số liệu đúng ở thời điểm viết |
| Demo trọn kịch bản `demo-v2-web` trên bản v7 | Chưa diễn tập lại; chỉ có kiểm chức năng cờ MODEL trên AWS ngày 06/12 (7/7 đạt) |
