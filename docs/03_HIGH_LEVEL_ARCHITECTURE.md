# 03 — High-Level Architecture: Digital Banking Simulator

> **Status:** Accepted v1.13 (chốt 2026-10-11, bổ sung 2026-11-08) · **Owner:** Dev (duyệt kiến trúc) · **Verified against code:** một phần: đã có code cho identity (JWT guard, vai trò), accounts (onboarding, mở tài khoản, lịch sử giao dịch, tra cứu operator, khóa tài khoản UC-11 qua workflow `fraud-review`), ledger (nạp tiền, chuyển tiền, idempotency replay, hạn mức lần/ngày, tra cứu lệnh), rate limit (IP + user), audit (ghi + tìm kiếm), outbox writer, outbox relay và consumer thông báo (`notification_log`), health, khung risk và adapter AI độc lập (`ADR-14`); thu hồi phiên SQL + cache Redis sau COMMIT ở `JwtAuthGuard`/IdentityService; script role `dbs_api` / `dbs_worker` đã có và được kiểm (chưa áp dụng cho task ECS); chưa có consumer và scoring đầy đủ của risk, hạ tầng worker/SQS/alarm; job đối soát ledger (5 kiểm tra, gồm bộ đếm hạn mức ngày BL-421, lưu `reconciliation_runs`) đã chạy ở role worker (DBS-117); phần ledger (§6.1 khóa, replay, retry, hạn mức; §8 bất biến, index, đối soát) đối chiếu lại với code ngày 2026-11-22 (DBS-142); các phần còn lại của dòng này (hạ tầng worker/SQS/alarm…) chưa đối chiếu lại · **Cập nhật:** 2026-12-06 (§4, §6.3, §6.5, §7, §14, §15, §18 theo ADR-17…21; các phần còn lại chưa đối chiếu lại)

> **Cập nhật ADR-21 (Accepted 2026-12-05):** chấm điểm gian lận là **một điểm 0–100 do model `lgbm-v5-20261205-s20261206` chấm** ở ba mốc t=0, 1 ngày và 7 ngày; cờ mở khi điểm ≥ 50, mức cao từ 80, cùng ngưỡng cho ba mốc. Sáu luật R1–R6, `ScoringService`, chạy bóng và ba model cũ đã bị bỏ; bộ luật `v7` (`model_only`) chỉ còn cấu hình model, ngưỡng và mốc. Model chạy trong tiến trình Node (không gọi dịch vụ ngoài); mốc 24 giờ và 168 giờ do `worker-graph` chấm lại, vì cần đặc trưng đồ thị ở Neo4j. Lịch sử: [ADR-19](adr/0019-ml-risk-scoring.md) (NO-GO), [ADR-20](adr/0020-one-model-three-marks.md) (bị thay), [ADR-21](adr/0021-one-score.md). Các ghi chú ADR-14 và ADR-16 dưới đây là lịch sử.
>
> **Lịch sử, ADR-14 (Accepted 2026-11-08, Superseded):** Phương án rules `R1–R6` + API AI ngoài tiến trình ([ADR-14](adr/0014-fraud-rules-external-ai.md), [FRAUD-API-01](features/FRAUD-API-01-external-ai-decision.md), [FRAUD-API-02](features/FRAUD-API-02-standalone-risk.md)) đã được nhóm chấp nhận để thay thế hướng học tham số (`v2`) và mô hình ONNX in-process (`v3`) của [ADR-08](adr/0008-fraud-detection-architecture.md). Baseline `rule_only` (`R1–R6`) vẫn là bắt buộc.
>
> **Cập nhật ADR-18 (Accepted 2026-12-01):** khách đặt mã PIN 6 chữ số lúc đăng ký và nhập lại ở mọi lệnh chuyển tiền; kiểm trong transaction riêng trước lệnh; `POST /v1/transfers` có thêm `transactionPin` và `message` (nội dung chuyển khoản).
>
> **Lịch sử, ADR-16 (Accepted 2026-11-28):** bỏ đường API AI bên ngoài của ADR-14 (phần này vẫn đúng); chấm điểm gian lận khi đó chỉ bằng sáu luật R1–R6 (phần chấm bằng luật đã được ADR-21 thay; không gọi mạng, không gate, không cột AI). `risk_decisions.feature_snapshot` giữ làm dữ liệu cho model tự train sau này ([ADR-16](adr/0016-rules-only-scoring.md)).

| Thuộc tính | Giá trị |
|---|---|
| Tài liệu | 03 / 03 — Kiến trúc tổng thể |
| Phiên bản | 1.19 — đã chốt; đổi thiết kế thì sửa file này trong cùng PR (code tại [`backend/`](../backend/README.md)) |
| Dựa trên | [BRD.md](BRD.md) (Phần 1: BG, BR · Phần 2: UC, FR, NFR · Phần 3: domain model) |
| Tài liệu liên quan | [ADR-01…21](adr/README.md) · [threat model](security/threat-model.md) · [adr/](adr/README.md) |
| Lưu ý | Mọi con số đã chốt ngày 2026-10-11 (lý do ở các ADR). Giá cloud là giá tham khảo region `ap-southeast-1`; số thật lấy từ Cost Explorer |

Tài liệu này trả lời câu hỏi **"xây như thế nào và vì sao"**. Mỗi quyết định đều truy về một yêu cầu ở [BRD](BRD.md).

---

## 1. Architecture drivers

Không phải yêu cầu nào cũng ảnh hưởng tới kiến trúc như nhau. Các yêu cầu dưới đây **quyết định hình dạng** của hệ thống.

| # | Driver | Nguồn | Hệ quả lên kiến trúc |
|---|---|---|---|
| D-1 | Tiền không bao giờ sai, kể cả khi đồng thời | NFR-COR-01…03, BR-02, 03, 06 | Database quan hệ có ACID và khóa hàng; ghi sổ trong **một transaction**; hạn mức kiểm tra trong cùng transaction |
| D-2 | Chống trừ tiền hai lần khi gửi lại | NFR-COR-01, BR-07 | Bảng mã yêu cầu nằm **trong cùng database và cùng transaction** với giao dịch |
| D-3 | Truy vết 100% | NFR-AUD-01, 02, BR-09 | Nhật ký ghi trong cùng transaction; bảng chỉ cho INSERT; mã liên kết xuyên suốt |
| D-4 | Phản hồi chuyển tiền < 300 ms; gian lận phát hiện < 5 giây | NFR-PERF-01, NFR-FRD-01 | Đường đồng bộ chỉ làm phần bắt buộc; thông báo và chấm điểm chạy **bất đồng bộ** qua hàng đợi |
| D-5 | Không mất sự kiện khi sự cố | NFR-FRD-01, FR-RSK-04 | Mẫu **transactional outbox** + hàng đợi có DLQ + consumer idempotent |
| D-6 | Thu hồi truy cập ngay khi khóa tài khoản | NFR-SEC-02, BR-12 | Mốc thu hồi phiên lưu ở DB, cache ở Redis, kiểm tra ở mọi request |
| D-7 | 99,9% ở cấu hình production; RPO ≤ 5 phút, RTO ≤ 30 phút | NFR-AVL-01, REC-01, 02 | Dịch vụ managed có Multi-AZ và PITR; app stateless chạy ≥ 2 bản |
| D-8 | Đội 6 người, 10 tuần, ≤ $150–200/tháng | Ràng buộc dự án (BRD Phần 1 §8.2), NFR-COST-01 | **Modular monolith**, ưu tiên managed services, hai cấu hình dev/production, dựng/xóa theo giờ |

## 2. Phong cách kiến trúc và nguyên tắc

**Quyết định:** *modular monolith* — một ứng dụng triển khai được, chia module rõ theo bounded context ở BRD Phần 3 §6 — cộng **một worker** xử lý bất đồng bộ dùng chung codebase. **Không dùng microservices** (ADR-01).

| Phương án | Ưu | Nhược với bài toán này | Kết luận |
|---|---|---|---|
| Monolith không chia module | Đơn giản nhất | Code dính chặt, khó giao việc cho 6 người, khó tách sau này | ❌ |
| **Modular monolith + worker** | Một transaction cho chuyển tiền; module rõ ràng; một lần deploy | Scale theo cả khối (chấp nhận được ở 120 RPS) | ✅ |
| Microservices | Scale và deploy độc lập | Chuyển tiền trải qua nhiều service → cần saga, mất ACID đơn giản; vận hành nặng cho 6 người | ❌ |

**Nguyên tắc thiết kế:**

| # | Nguyên tắc | Ý nghĩa |
|---|---|---|
| P-1 | **PostgreSQL là nguồn sự thật duy nhất** | Redis và hàng đợi chỉ phục vụ tốc độ và tách rời; mất chúng không làm sai dữ liệu |
| P-2 | **Đường đồng bộ ngắn nhất có thể** | Request chuyển tiền chỉ làm: xác thực → một transaction DB → trả kết quả |
| P-3 | **Mọi thứ có thể chạy lại đều idempotent** | Lệnh của khách (mã yêu cầu), sự kiện (mã sự kiện), cờ gian lận (khóa theo giao dịch) |
| P-4 | **Module chỉ nói chuyện qua interface** | Không module nào đọc/ghi bảng của module khác trực tiếp |
| P-5 | **Concept first, vendor second** | Thiết kế theo năng lực (database, queue, cache); dịch vụ AWS cụ thể chỉ là một cách hiện thực (ADR-11) |

---

## 3. C4 — Mức 1: System Context

```mermaid
flowchart TB
    KH((Khách hàng))
    NV((Nhân viên vận hành))
    KT((Kiểm toán viên))
    AD((Admin))

    SYS["<b>Digital Banking Simulator</b><br/>Quản lý tài khoản, nạp tiền, chuyển tiền nội bộ,<br/>phát hiện gian lận, nhật ký kiểm toán"]

    IDP["Nhà cung cấp danh tính<br/>(Amazon Cognito)"]
    NOTI["Kênh thông báo<br/>(giả lập bằng log ở v1)"]
    MON["Giám sát<br/>(CloudWatch)"]

    KH -->|đăng ký, xem số dư, chuyển tiền| SYS
    NV -->|nạp tiền, review cờ, khóa tài khoản| SYS
    KT -->|tra cứu nhật ký| SYS
    AD -->|cấu hình chấm điểm, hạn mức| SYS
    KH & NV & KT & AD -.->|đăng nhập| IDP
    SYS -->|xác minh token| IDP
    SYS -->|gửi thông báo| NOTI
    SYS -->|log, metric, alarm| MON
```

## 4. C4 — Mức 2: Container

```mermaid
flowchart LR
    C[Client<br/>web app tĩnh · Postman / k6] -->|HTTPS| EDGE[WAF + Load Balancer]
    EDGE --> API

    subgraph RUN[Container runtime - ECS Fargate]
        API["<b>API</b> · APP_ROLE=api<br/>NestJS · stateless<br/>identity · accounts · ledger<br/>risk (review) · audit"]
        WRK["<b>Worker</b> · APP_ROLE=worker<br/>cùng image · không mở port<br/>outbox · risk (chấm điểm t=0)<br/>notification · audit (ghi nhật ký)"]
        WRKG["<b>Worker-graph</b> · WORKER_JOBS=graph<br/>đúng 1 task + Neo4j kèm theo<br/>graph-sync · chấm lại mốc 24h / 168h"]
    end

    API -->|1 ACID transaction:<br/>nghiệp vụ + audit + outbox| PG[("<b>PostgreSQL</b><br/>RDS<br/>nguồn sự thật")]
    API -->|rate limit, mốc thu hồi phiên,<br/>cache cấu hình| RD[("<b>Redis</b><br/>ElastiCache Valkey")]
    API -->|xác minh JWT qua JWKS| COG[Cognito]
    WRK -->|đọc outbox| PG
    WRK -->|publish theo bảng định tuyến| Q[["<b>SQS</b><br/>risk-events · notification-events · graph-events<br/>+ DLQ mỗi queue"]]
    Q -->|consume| WRK
    Q -->|graph-events| WRKG
    WRKG -->|cờ mốc 24h / 168h, cảnh báo đồ thị| PG
    WRK -->|bộ đếm velocity, fan-out| RD
    WRK -->|ghi cờ, đọc lịch sử| PG
    API & WRK -->|log, metric| CW[CloudWatch]
```

| Container | Trách nhiệm | Công nghệ | Trạng thái | Scale |
|---|---|---|---|---|
| **Web client** | Giao diện cho bốn vai trò; chỉ gọi các endpoint `/v1` có sẵn, không có logic nghiệp vụ | React + Vite, file tĩnh ở `frontend/` ([ADR-15](adr/0015-web-frontend.md)); local qua Vite proxy, đợt cloud host sau Edge (Static Web Hosting, chưa dựng) | Token trong bộ nhớ và `sessionStorage` | Không có service mới |
| **WAF + ALB** | TLS, chặn request độc hại, chia tải, health check | AWS WAF, ALB | — | Managed |
| **API** | Toàn bộ use case đồng bộ; ghi DB trong transaction | NestJS (Node.js, TypeScript), `APP_ROLE=api` | Stateless | Ngang: 1 → N task |
| **Worker** | Đưa sự kiện từ outbox ra hàng đợi; chấm điểm rủi ro ở t=0; gửi thông báo; job sổ cái | **Cùng image với API**, `APP_ROLE=worker`, `WORKER_JOBS=core`, không mở cổng HTTP | Stateless | 1–4 task |
| **Worker-graph** | Dựng đồ thị giao dịch (graph-sync), chấm lại ở mốc 24 giờ và 168 giờ, sinh cảnh báo đồ thị | **Cùng image**, `APP_ROLE=worker`, `WORKER_JOBS=graph`, **Neo4j chạy cùng task** | Mỗi task có đồ thị riêng | **Đúng 1 task** |
| **PostgreSQL** | Dữ liệu nghiệp vụ, sổ cái, mã yêu cầu, nhật ký, outbox | Amazon RDS for PostgreSQL | **Nguồn sự thật** | Dọc; Multi-AZ ở production |
| **Redis** | Rate limit, mốc thu hồi phiên, bộ đếm gian lận, cache cấu hình | ElastiCache for Valkey | Tạm, dựng lại được | Managed |
| **SQS + DLQ** | Mỗi consumer một queue (`risk-events`, `notification-events`), mỗi queue một DLQ giữ message lỗi | Amazon SQS | Bền vững | Managed |
| **Cognito** | Đăng ký, đăng nhập, cấp JWT, nhóm vai trò | Amazon Cognito | — | Managed |
| **CloudWatch** | Log, metric, dashboard, alarm | Amazon CloudWatch | — | Managed |

**Một image, ba service (ADR-13; `worker-graph` thêm ở ML M7).** API và Worker là cùng một ứng dụng NestJS; biến `APP_ROLE` quyết định instance chạy gì:

| `APP_ROLE` | Chạy | Không chạy | Dùng ở |
|---|---|---|---|
| `api` | HTTP (controller) | consumer, scheduler | ECS service `api` |
| `worker` (`WORKER_JOBS=core`) | outbox relay, risk scoring (t=0), notification, job sổ cái | HTTP listener | ECS service `worker` |
| `worker` (`WORKER_JOBS=graph`) | graph-sync, chấm lại mốc 24 giờ và 168 giờ | HTTP listener, job `core` | ECS service `worker-graph` (kèm Neo4j) |
| `both` (mặc định) | tất cả | — | máy local, test |

Lý do: một Dockerfile, một pipeline build, một lần quét image, và module dùng chung (ví dụ `risk` vừa có API review vừa có consumer chấm điểm) nằm trong cùng một thư mục thay vì tách đôi. Quy tắc: producer (ghi bảng outbox, publish) chạy ở mọi role vì xảy ra trong request; chỉ **consumer và scheduler** bị chặn ở role `api`. Instance `worker` không có cổng HTTP: ECS thay task khi tiến trình thoát, còn worker bị treo được phát hiện qua alarm tuổi outbox chưa gửi và tuổi message cũ nhất của queue (mục 14).

---

## 5. Mức 3: Module bên trong ứng dụng

Mỗi module tương ứng một bounded context ở BRD Phần 3 §6.

```mermaid
flowchart TB
    subgraph APIM[Chạy ở role api]
        IDM[identity<br/>JWT guard, vai trò,<br/>mốc thu hồi phiên]
        ACCM[accounts<br/>khách hàng, tài khoản,<br/>khóa xem xét, khóa thật]
        LEDM[ledger<br/>nạp tiền, chuyển tiền,<br/>idempotency, hạn mức]
    end
    subgraph SHM[Chạy ở cả hai role]
        RSKM[risk<br/>api: review cờ, cấu hình luật<br/>worker: một điểm 0–100 bằng model]
        AUDM[audit<br/>ghi nhật ký: cả hai role<br/>tra cứu UC-8: api]
    end
    subgraph WRKM[Chạy ở role worker]
        OUTM[outbox<br/>relay sự kiện ra queue]
        NOTM[notification]
    end
    COMMON[common · config · database · libs<br/>ErrorCode, app-role, TransactionService, adapter]

    LEDM -->|lockForUpdate, applyBalanceChange<br/>trong cùng transaction| ACCM
    LEDM --> AUDM
    ACCM --> AUDM
    RSKM --> AUDM
    ACCM -->|revokeSessions| IDM
    APIM -.-> COMMON
    SHM -.-> COMMON
    WRKM -.-> COMMON
```

Sơ đồ trên là kiến trúc đích. Trên nhánh này có hai chỗ khác: `workerModules` có `OutboxRelayModule`, `NotificationModule`, `LedgerReconciliationModule` (job đối soát, DBS-117) và `RiskWorkerModule` (phần risk chạy ở worker; phạm vi xem README module risk); `notification` mới ghi log, chưa gửi gì ra ngoài. Danh sách module theo role nằm ở `backend/src/modules/index.ts`.

**Quy tắc phụ thuộc giữa module:**
- `ledger` **không ghi** bảng `accounts` trực tiếp: khóa và đổi số dư qua các hàm `accounts` export (`lockForUpdate`, `applyBalanceChange`), **truyền transaction hiện tại** vào. Nhờ vậy chuyển tiền vẫn là một transaction mà quyền sở hữu dữ liệu không bị phá (P-4). Hai chỗ chỉ **đọc** thẳng: tra cứu lệnh (`transfer-query.service.ts` nối `accounts` và `customers` để biết chủ hai đầu) và job đối soát (`public.accounts`, vai `dbs_worker` chỉ có `SELECT`).
- `audit` là thư viện được mọi module ghi gọi **trong transaction của chính module đó**.
- Mỗi module có một `index.ts` là API công khai duy nhất; module khác chỉ import qua `@modules/<tên>`. **eslint ép quy tắc này** (chặn cả import sâu qua alias lẫn `../` sang module khác), nên không cần thêm plugin. Lý do làm ngay từ tuần 1: codebase lớn lên mà không có rào chắn thì module sẽ tự đăng ký schema của nhau và phải vá phụ thuộc vòng bằng `forwardRef` — không sửa được nữa khi đã có hàng chục module.
- Không có phụ thuộc vòng.
- Code trong repo: [`backend/`](../backend/README.md) (cấu trúc `common / config / database / libs / modules / scripts`).

---

## 6. Luồng xử lý quan trọng

Mỗi use case lớn có một sơ đồ trong đó **người dùng thật** thao tác và đi qua từng thành phần của hệ thống (các container ở mục 4). Dùng bảng này để tìm sơ đồ:

| Use case | Người dùng | Sơ đồ |
|---|---|---|
| UC-5 Chuyển tiền | Khách hàng | [6.3](#63-chuyển-tiền-uc-5--khách-hàng-đi-qua-từng-thành-phần) từ đầu đến cuối, kể cả phần bất đồng bộ · [6.1](#61-chuyển-tiền-uc-5--critical-path) chi tiết bên trong transaction |
| UC-3 Nạp tiền tại quầy | Nhân viên vận hành, Khách hàng | [6.4](#64-nạp-tiền-tại-quầy-uc-3--nhân-viên-đi-qua-từng-thành-phần) |
| UC-11 Khóa tài khoản | Nhân viên vận hành, Khách hàng | [6.2](#62-khóa-tài-khoản-và-thu-hồi-phiên-uc-11) |
| UC-10 Review cờ gian lận | Nhân viên vận hành | [6.5](#65-review-cờ-gian-lận-uc-10--nhân-viên-đi-qua-từng-thành-phần); cờ do UC-9 tạo ra ở cuối 6.3 |
| UC-8 Tra cứu nhật ký kiểm toán | Kiểm toán viên | [6.6](#66-tra-cứu-nhật-ký-kiểm-toán-uc-8--kiểm-toán-viên-đi-qua-từng-thành-phần) |

Chưa có sơ đồ riêng: UC-1, 2, 4, 6, 7, 12.

### 6.1 Chuyển tiền (UC-5) — critical path

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API (ledger)
    participant R as Redis
    participant DB as PostgreSQL

    C->>A: POST /v1/transfers (Idempotency-Key: K)
    A->>A: Xác minh JWT, vai trò, quyền sở hữu tài khoản nguồn
    A->>R: Token đã bị thu hồi? Vượt rate limit?
    A->>A: Validate tĩnh: amount > 0, from ≠ to
    A->>DB: BEGIN (READ COMMITTED)
    A->>DB: INSERT idempotency_keys(user_id, K, request_hash) ON CONFLICT DO NOTHING
    Note over A,DB: Nếu lệnh cùng K đang chạy, câu lệnh này chờ nó commit/rollback
    alt Không insert được (K đã có)
        A->>DB: SELECT request_hash, response
        A->>DB: COMMIT (cùng nội dung) hoặc ROLLBACK (khác nội dung: lỗi ném ngay trong transaction, không ghi gì)
        A-->>C: Response cũ, hoặc 422 nếu request_hash khác
    else K mới
        A->>DB: SELECT ... FOR UPDATE 2 tài khoản (theo thứ tự id; chỉ tài khoản nguồn nếu đích là funding)
        A->>DB: Sync guard (checkGuards): ACTIVE? hạn mức lần? hạn mức ngày? đủ số dư?
        alt Vi phạm
            A->>DB: INSERT transfer(REJECTED, reason) + audit_log
            A->>DB: UPDATE idempotency_keys SET response
            A->>DB: COMMIT
            A-->>C: 422 problem+json {errorCode: lý do, transferId}
        else Hợp lệ
            A->>DB: INSERT transfer(COMPLETED) + 2 ledger_entries, UPDATE 2 balance
            A->>DB: INSERT outbox_events(TransferCompleted + snapshot) + audit_log
            A->>DB: UPDATE idempotency_keys SET response
            A->>DB: COMMIT
            A-->>C: 201 {transferId, status: COMPLETED}
        end
    end
    Note over A,DB: Lỗi hệ thống bất kỳ → ROLLBACK → 5xx. Key không được lưu nên client retry an toàn với cùng K
```

**Các quy tắc của luồng:**

| Quy tắc | Vì sao |
|---|---|
| **Một transaction** cho mã yêu cầu, khóa tài khoản, kiểm tra, bút toán, số dư, nhật ký, outbox | Debit và credit cùng thành công hoặc cùng không xảy ra (BR-02). Không có trạng thái "đã trừ, chưa cộng" |
| Mã yêu cầu **scope theo user**: `UNIQUE(user_id, key)` | Nếu unique toàn cục, user A dùng trùng mã của B sẽ nhận response của B — lộ dữ liệu |
| `INSERT … ON CONFLICT DO NOTHING` | Ở READ COMMITTED, câu lệnh chờ transaction đang giữ cùng key kết thúc. Nó commit → câu lệnh không insert, `SELECT` sau thấy response đã lưu. Nó rollback → câu lệnh insert và xử lý như lệnh mới. Không phát sinh lỗi `23505` nên transaction không bị hủy (AC-5.4) |
| Khóa hai tài khoản **theo thứ tự id** | Hai lệnh A→B và B→A không khóa chéo nhau gây deadlock. Ngoại lệ: đích là `funding` thì chỉ khóa tài khoản nguồn (khóa funding sẽ xếp sau mọi lệnh nạp rồi vẫn nhận cùng câu trả lời từ chối) |
| Sync guard đặt **sau** `FOR UPDATE` | Hạn mức ngày = tổng tiền đi hôm nay của tài khoản nguồn, đọc từ bộ đếm `accounts.sent_today`/`sent_day` trên chính dòng vừa khóa (trigger của sổ cái giữ, BL-418; không còn `SUM` trong lúc giữ khóa). Tài khoản nguồn đang bị khóa nên lệnh khác phải chờ; không thể hai lệnh cùng lọt hạn mức (AC-5.6) |
| Lưu cả kết quả `REJECTED` cùng mã yêu cầu | Cùng mã luôn trả cùng kết quả (BR-07) |
| Tài khoản SYSTEM `funding` chỉ là nguồn của nạp tiền | Đích là SYSTEM: lệnh `TRANSFER` bị từ chối `ACCOUNT_NOT_ACTIVE` (`to_account_id` NULL, cùng câu trả lời với tài khoản không tồn tại). Nguồn là SYSTEM: không khách nào sở hữu nó nên bước kiểm tra sở hữu tài khoản nguồn trả 404 kèm nhật ký `DENIED` (AC-5.8). Id `funding` cố định nên đoán được, không thể để khách chuyển tiền vào hay ra khỏi nó |
| Không lưu trạng thái lỗi hệ thống | Rollback thì không có gì để lưu; client gửi lại cùng mã (AC-5.10) |
| READ COMMITTED + `FOR UPDATE`, không dùng SERIALIZABLE | Đủ an toàn nhờ khóa hàng. Retry có giới hạn (3 lần, backoff gấp đôi có jitter) khi deadlock `40P01` hoặc lỗi tuần tự hóa `40001`; lỗi tạm thời khác (mất kết nối, hết thời gian lệnh hoặc khóa, hết kết nối) **không** retry mà trả 503 kèm `Retry-After` |
| Redis chỉ đứng trước cửa | Mọi kiểm tra quyết định đúng-sai của tiền nằm trong Postgres; tắt Redis thì luồng vẫn đúng |
| Vách ngăn theo tài khoản (`TRANSFER_ACCOUNT_CONCURRENCY`, mặc định 4) | Mỗi task api đếm trong bộ nhớ số lệnh đang chờ trên từng dòng sẽ khóa; vượt thì trả 503 + `Retry-After` ngay, trước khi xếp hàng ở dòng đó, và rollback cả mã yêu cầu. Đo fan-in 2026-11-29: không có vách ngăn, hàng chờ khóa ở một tài khoản nóng giữ hết pool kết nối và kéo sập cả lưu lượng thường. Tài khoản nhận ủng hộ (ADR-17) không bị khóa nên không bị đếm |

**Nạp tiền (UC-3)** dùng cùng luồng với `type = DEPOSIT`: tài khoản nguồn là tài khoản SYSTEM `funding`, chỉ vai trò `operator` gọi được, bỏ qua kiểm tra số dư và hạn mức của tài khoản SYSTEM nhưng vẫn có idempotency, bút toán kép, nhật ký và outbox. Script tạo dữ liệu demo cũng gọi API này thay vì sửa số dư trực tiếp, để bất biến luôn đúng.

**Giới hạn đã biết:** hàng `funding` bị khóa ở mỗi lần nạp tiền, nên mọi lệnh nạp tiền xếp hàng qua một hàng duy nhất. V1 chấp nhận vì nạp tiền do nhân viên làm tại quầy, tần suất thấp, và chuyển tiền (đường nóng) không đụng tới `funding`. Seed vài nghìn lệnh nạp chạy tuần tự trong vài chục giây. Nếu load test cho thấy nghẽn, chia thành nhiều tài khoản funding và chọn ngẫu nhiên một tài khoản mỗi lệnh (ghi ở ADR-09).

### 6.2 Khóa tài khoản và thu hồi phiên (UC-11)

Nhân viên tìm tài khoản cần khóa bằng `GET /v1/operator/accounts`, như ở 6.4. Khóa chỉ đi qua workflow `fraud-review` ([ADR-26](adr/0026-fraud-review-lock.md)): maker start thì tài khoản bị **khóa xem xét** và phiên bị thu hồi (sơ đồ dưới), sau đó checker được chỉ định quyết định task bằng `POST /v1/workflow-tasks/{id}/decide`: `approved` là **Khóa thật** (vĩnh viễn, đóng cờ), `rejected` là **Bỏ khóa** (về `ACTIVE`, cờ giữ nguyên). Trigger `accounts_lock_transition` từ chối mọi chuyển trạng thái khác.

JWT được xác minh tại chỗ bằng khóa công khai (JWKS), nên API không tự biết token đã bị thu hồi. Cách xử lý: lưu **mốc thu hồi phiên** của user; token nào phát hành trước mốc đó thì bị từ chối.

```mermaid
sequenceDiagram
    participant O as Nhân viên
    participant A as API
    participant DB as PostgreSQL
    participant R as Redis
    participant K as Khách hàng

    O->>A: POST /v1/workflows/fraud-review/start (maker)
    A->>DB: BEGIN
    A->>DB: UPDATE accounts SET status = LOCKED, lock_reason = UNDER_REVIEW
    A->>DB: INSERT workflow_tasks (giao cho checker)
    A->>DB: UPDATE users SET sessions_revoked_at = now() (chủ tài khoản)
    A->>DB: INSERT audit_log + outbox(AccountStatusChanged)
    A->>DB: COMMIT
    A->>R: SET revoked_at:{userId} = epoch giây của mốc DB đã commit (TTL token)
    A-->>O: 202 WAITING
    K->>A: Bất kỳ request nào với token cũ
    A->>R: GET revoked_at:{userId}
    alt marker cache đủ để từ chối token
        A-->>K: 401 — phiên đã bị thu hồi
    else miss hoặc lỗi hoặc marker chưa đủ kết luận
        A->>DB: SELECT users.sessions_revoked_at
        DB-->>A: Mốc đã commit hoặc NULL
        A-->>K: Từ chối hoặc cho phép theo SQL
    end
    Note over A,DB: Miss hoặc lỗi hoặc chưa đủ bằng chứng từ chối thì đọc users.sessions_revoked_at. Cache không cấp quyền.
```

- **Nguồn sự thật là cột `users.sessions_revoked_at` trong Postgres.** Cache epoch giây chỉ đủ để từ chối iat≤marker. Mọi nhánh còn có thể hợp lệ đều xác nhận SQL, kể cả cachehit nhưng marker cũ hơn token: SET sauCOMMIT có thể lỗi hoặc cachefill cũ về muộn. Không cacheNULL. P-1 ở đây giảm query cho phiên chắc chắn đã bị thu hồi, không hứa bỏ SQL trên mọi request. Cache fill chỉ sau SELECT/transaction đọc kết thúc; lỗi SQL không cho qua phiên. Xem [DBS-114](features/DBS-114-session-revocation.md).
- Khách đăng nhập lại thì nhận token mới (phát hành sau mốc) và dùng được các tài khoản khác; tài khoản bị khóa vẫn bị chặn bởi kiểm tra `ACTIVE` trong transaction.
- Thu hồi phiên làm **đồng bộ trong lệnh khóa**, không chờ sự kiện, để đạt AC-11.1 ("yêu cầu kế tiếp bị từ chối").

**Độ chính xác thời gian của JWT:** đặt `R = floor(epoch_seconds(users.sessions_revoked_at))`. Khi có mốc thu hồi, từ chối token nếu **`iat <= R`**; chỉ token có `iat > R` mới qua bước kiểm phiên. JWT có độ chính xác giây nên cả token cùng giây với mốc (kể cả mốc có microsecond) đều bị `401 SESSION_REVOKED`. Ví dụ mốc `2026-11-09T06:00:00.999999Z`: `iat=1794204000` bị từ chối, `iat=1794204001` qua bước này. Không dùng `<`, `ceil`, `round` hoặc trộn giây với mili giây. Token giây sau dùng được tài khoản **khác còn ACTIVE của cùng chủ**; không mở khóa tài khoản đã LOCKED, không xóa mốc, và mọi kiểm tra vai trò/sở hữu/trạng thái giao dịch vẫn áp dụng. [Bằng chứng biên HTTP/PostgreSQL](features/DBS-115-same-second-revocation.md).

### 6.3 Chuyển tiền (UC-5) — khách hàng đi qua từng thành phần

Cùng use case với 6.1 nhưng nhìn từ phía khách, từ lúc bấm nút đến lúc cờ gian lận và thông báo được tạo. Phần trong `BEGIN … COMMIT` được giải thích ở 6.1.

**Bộ luật mặc định (ADR-21):** `risk_rule_sets` do migration nạp các phiên bản 1 đến 7; phiên bản 1 đến 6 là luật cũ và giữ nguyên làm dữ liệu lịch sử. Phiên bản 7 (`model_only`) chỉ chứa model `lgbm-v5-20261205-s20261206`, ngưỡng mở cờ 50, ngưỡng mức cao 80 và ba mốc (0, 24, 168 giờ). Worker đọc phiên bản lớn nhất nên DB mới chấm bằng phiên bản 7; không còn luật nào chạy. Bảng append-only, nên đổi cấu hình là thêm phiên bản, không sửa phiên bản cũ.

```mermaid
sequenceDiagram
    autonumber
    actor KH as Khách hàng
    participant APP as App của khách
    participant EDGE as WAF + ALB
    participant API as API (identity, accounts, ledger)
    participant RD as Redis
    participant DB as PostgreSQL
    participant WRK as Worker (outbox, risk, notification)
    participant Q as SQS

    Note over KH,APP: Khách đã đăng nhập qua Cognito và giữ access token còn hạn
    KH->>APP: Chọn tài khoản nguồn, nhập tài khoản đích và số tiền, bấm Chuyển
    APP->>APP: Tạo Idempotency-Key K mới cho lệnh này
    APP->>EDGE: POST /v1/transfers<br/>Bearer token, Idempotency-Key K
    EDGE->>API: Lọc request độc hại, chuyển tiếp
    API->>API: identity: xác minh chữ ký token bằng khóa JWKS đã cache, vai trò customer
    API->>RD: identity: token có bị thu hồi không, đã vượt rate limit chưa
    RD-->>API: Chưa thu hồi, chưa vượt giới hạn
    Note over API,RD: Redis chậm hoặc lỗi: đọc mốc thu hồi từ PostgreSQL, rate limit bỏ qua
    API->>DB: accounts: tài khoản nguồn có thuộc khách này không
    opt Không thuộc khách
        API-->>APP: 404, ghi nhật ký truy cập bị từ chối (outcome DENIED, transaction riêng)
    end
    API->>API: ledger: kiểm tra số tiền lớn hơn 0, nguồn khác đích, có Idempotency-Key
    API->>DB: BEGIN (READ COMMITTED)
    API->>DB: ledger: INSERT idempotency_keys ON CONFLICT DO NOTHING
    Note over API,DB: Key K đã có: trả lại đúng response đã lưu, hoặc 422 IDEMPOTENCY_KEY_REUSED nếu nội dung khác
    API->>DB: accounts: SELECT FOR UPDATE hai tài khoản theo thứ tự id
    API->>API: ledger: sync guard sau khi khóa: tài khoản ACTIVE, hạn mức lần, hạn mức ngày, đủ số dư
    alt Vi phạm một luật
        API->>DB: INSERT transfers REJECTED, audit_log (outcome REJECTED), lưu response vào key K
        API->>DB: COMMIT
        API-->>APP: 422 problem json, errorCode và transferId
        APP-->>KH: Hiện lý do bị từ chối
    else Hợp lệ
        API->>DB: INSERT transfers COMPLETED và 2 ledger_entries (Nợ nguồn, Có đích)
        API->>DB: UPDATE balance của hai tài khoản
        API->>DB: INSERT outbox_events (TransferCompleted kèm snapshot), audit_log, lưu response vào key K
        API->>DB: COMMIT
        API-->>APP: 201 transferId, COMPLETED
        APP-->>KH: Hiện Chuyển tiền thành công
    end

    Note over WRK,Q: Từ đây khách không phải chờ nữa
    loop Mỗi một giây hoặc ít hơn
        WRK->>DB: Relay: BEGIN, SELECT outbox_events chưa gửi FOR UPDATE SKIP LOCKED
        WRK->>Q: Gửi TransferCompleted tới risk-events và notification-events
        WRK->>DB: Relay: UPDATE published_at, COMMIT
    end
    Note over WRK,Q: Relay là ngoại lệ duy nhất của quy tắc không gọi SQS trong transaction, xem mục 10
    Q->>WRK: risk consumer nhận TransferCompleted
    WRK->>DB: risk: đọc đặc trưng (lịch sử chuyển tiền qua view v_transfer_facts, kết hợp ảnh chụp trong sự kiện)
    WRK->>WRK: risk: model chấm một điểm 0–100 (model hoặc đặc trưng lỗi thì ném lỗi, thử lại rồi vào DLQ, không ghi điểm dự phòng)
    WRK->>DB: BEGIN, INSERT processed_events
    opt Điểm từ 50 trở lên
        WRK->>DB: INSERT fraud_flags (nguồn MODEL, mốc 0), audit_log
    end
    WRK->>DB: COMMIT
    WRK->>Q: Xóa message sau khi đã commit
    Q->>WRK: notification consumer nhận TransferCompleted
    WRK->>DB: INSERT processed_events, notification_log
    WRK-->>KH: Thông báo giao dịch (v1: giả lập bằng ghi log)
```

### 6.4 Nạp tiền tại quầy (UC-3) — nhân viên đi qua từng thành phần

Cùng một luồng với 6.3, nguồn tiền là tài khoản SYSTEM `funding` và người gọi là nhân viên (`operator`).

```mermaid
sequenceDiagram
    autonumber
    actor NV as Nhân viên vận hành
    participant APP as Công cụ của nhân viên
    participant EDGE as WAF + ALB
    participant API as API (identity, ledger)
    participant RD as Redis
    participant DB as PostgreSQL
    participant WRK as Worker (outbox, notification)
    participant Q as SQS
    actor KH as Khách hàng

    NV->>APP: Tìm tài khoản của khách theo tên hoặc mã tài khoản
    APP->>API: GET /v1/operator/accounts, tìm theo tên khách hoặc accountId
    API->>API: identity: xác minh token, vai trò operator
    API->>DB: accounts: SELECT tài khoản và tên chủ, tối đa 20 kết quả
    API->>DB: audit: INSERT audit_log (nhân viên, số kết quả, accountId hoặc vân tay SHA-256 của từ khóa; không lưu tên khách)
    API-->>APP: 200 danh sách tài khoản, không kèm số dư
    NV->>APP: Nhận tiền mặt tại quầy, chọn tài khoản vừa tìm, nhập số tiền, bấm Nạp
    APP->>APP: Tạo Idempotency-Key K mới
    APP->>EDGE: POST /v1/workflows/counter-deposit/start<br/>Bearer token, Idempotency-Key K
    EDGE->>API: Lọc request, chuyển tiếp
    API->>API: identity: xác minh token, vai trò phải là operator
    opt Vai trò không phải operator, hoặc operator không phải maker
        API-->>APP: 403, ghi nhật ký truy cập bị từ chối
    end
    Note over API,DB: workflow (ADR-25): trên DEPOSIT_APPROVAL_THRESHOLD lượt chạy dừng ở task của checker được chỉ định,<br/>các bước ghi sổ dưới đây chạy trong transaction của lệnh duyệt
    API->>RD: identity: kiểm tra mốc thu hồi và rate limit (lỗi thì đọc PostgreSQL)
    RD-->>API: Hợp lệ
    API->>DB: BEGIN (READ COMMITTED)
    API->>DB: ledger: INSERT idempotency_keys ON CONFLICT DO NOTHING
    API->>DB: accounts: SELECT FOR UPDATE tài khoản funding và tài khoản khách, theo thứ tự id
    API->>API: ledger: chỉ kiểm tra tài khoản khách còn ACTIVE, bỏ qua số dư và hạn mức của funding
    alt Tài khoản khách bị khóa
        API->>DB: INSERT transfers REJECTED (ACCOUNT_NOT_ACTIVE), audit_log, lượt chạy FAILED
        API->>DB: COMMIT
        API-->>APP: 202 instanceId, FAILED (ACCOUNT_NOT_ACTIVE)
        APP-->>NV: Báo không nạp được vì tài khoản không hợp lệ
    else Hợp lệ
        API->>DB: INSERT transfers loại DEPOSIT và 2 ledger_entries (Nợ funding, Có khách)
        API->>DB: UPDATE balance của funding và của khách
        API->>DB: INSERT outbox_events (TransferCompleted), audit_log (người thực hiện là nhân viên), lượt chạy COMPLETED
        API->>DB: COMMIT
        API-->>APP: 202 instanceId, COMPLETED
        APP-->>NV: In biên nhận nạp tiền
        Note over WRK,Q: Phần bất đồng bộ giống 6.3. Risk nhận sự kiện nhưng bỏ qua DEPOSIT
        WRK->>Q: Relay gửi TransferCompleted tới risk-events và notification-events
        Q->>WRK: notification consumer nhận sự kiện
        WRK->>DB: INSERT processed_events, notification_log
        WRK-->>KH: Thông báo số dư mới (v1: giả lập bằng ghi log)
    end
```

### 6.5 Review cờ gian lận (UC-10) — nhân viên đi qua từng thành phần

Cờ đã được worker tạo sau giao dịch (cuối 6.3), hoặc ở mốc 24 giờ và 168 giờ do `worker-graph` chấm lại. Khóa tài khoản là UC-11, xem 6.2: từng tài khoản qua workflow `fraud-review`, và chỉ quyết định «Khóa thật» của checker mới đóng các cờ OPEN có tài khoản đó ở phía gửi hoặc nhận. Ở màn đồ thị, nhân viên kết luận cả đường dây bằng «Đã xem xét» (không đụng cờ) hoặc «Bỏ qua đường dây» (cờ mở của đường dây sang `FALSE_POSITIVE`). Khách có tài khoản bị khóa nhận `403 ACCOUNT_SUSPENDED` ở mọi route khách.

```mermaid
sequenceDiagram
    autonumber
    actor NV as Nhân viên vận hành
    participant APP as Công cụ của nhân viên
    participant API as API (identity, risk, audit)
    participant DB as PostgreSQL
    actor KH as Khách hàng

    NV->>APP: Mở danh sách cờ chưa xử lý, lọc mức HIGH
    APP->>API: GET /v1/operator/fraud-flags, lọc status OPEN và level HIGH
    API->>API: identity: xác minh token, vai trò operator
    API->>DB: risk: SELECT fraud_flags đang OPEN, HIGH lên trước, mới nhất trước
    DB-->>API: Danh sách cờ
    API-->>APP: 200 danh sách cờ
    NV->>APP: Mở một cờ
    APP->>API: GET /v1/operator/fraud-flags/{transferId}
    API->>DB: risk: SELECT cờ, điểm từng mốc, ba lý do của model, giao dịch, 10 giao dịch gần nhất của tài khoản nguồn
    API->>DB: audit: INSERT audit_log (nhân viên xem dữ liệu của khách)
    API-->>APP: 200 chi tiết: một điểm, ba lý do chính, điểm từng mốc
    NV->>NV: Đọc giải thích rồi quyết định
    NV->>APP: Chọn kết luận và ghi chú
    APP->>API: POST /v1/operator/fraud-flags/{transferId}/review, decision và note
    API->>DB: BEGIN
    API->>DB: risk: UPDATE fraud_flags SET review_status WHERE transfer_id và review_status là OPEN
    alt Không có dòng nào được cập nhật, cờ đã có kết luận
        API->>DB: ROLLBACK
        API-->>APP: 409 FLAG_ALREADY_REVIEWED, không cho review lại
    else Cập nhật được một dòng
        API->>DB: audit: INSERT audit_log (người review, kết luận, ghi chú)
        API->>DB: COMMIT
        API-->>APP: 200 đã ghi kết luận
    end
    opt Kết luận là gian lận thật
        NV->>APP: Start khóa xem xét tài khoản (UC-11, xem 6.2)
    end
    Note over KH,API: Khách xem lịch sử hay trạng thái giao dịch: không có trường nào về cờ
```

### 6.6 Tra cứu nhật ký kiểm toán (UC-8) — kiểm toán viên đi qua từng thành phần

`GET /v1/audit/entries` dùng JWT và `@Roles('auditor')`; admin-only bị403, token có nhóm auditor vẫn được phép. `AuditHttpModule` chỉ được nạp ở api/both, writer `AuditModule` dùng ở cả worker. Query exact actor/action/correlation và khoảng UTC `[from,to)`, limit1–100 mặc định50, cursor gắn bộ lọc; thứ tự numeric `(occurred_at,id)` giảm dần, id là string và thời gian giữ6chữ số microsecond. Không có snapshot xuyên request. Chi tiết [contract và bằng chứng DBS-103](features/DBS-103-audit-search.md).

Trong một `TransactionService.run`, service INSERT audit.search (actor users.id, role auditor, server correlation, metadata{}) trước SELECT bằng cùng manager; chỉ trả page sau COMMIT. Lỗi không công bố entries. Response có Cache-Control no-store; không ghi raw filters/cursor vào audit hoặc log. Permission production và kiểm auditor trên endpoint ghi nghiệp vụ thật còn chờ DBS-119 và các task endpoint, xem BL-019; guard thu hồi phiên còn DBS-114/186 (BL-169).

**Truy vết một giao dịch bằng một mã (AC-8.2, DBS-135).** Mã `correlationId` do server sinh ở request chuyển tiền; tra `?correlationId=<mã>` trả đúng các dòng `transfer` (yêu cầu và ghi sổ, cùng transaction với hai bút toán), `notification.sent` (thông báo, worker), `fraud.flagged` (cờ, worker), `fraud_flag.view` (mỗi lượt operator xem chi tiết cờ, nếu có) và `fraud_flag.review` (review của operator); hai dòng `fraud_flag.*` ghi dưới mã của giao dịch gốc, mã của request xem hoặc review nằm ở `metadata.id`, còn `fraud_flag.search` (danh sách) ở lại dưới mã request. Chuỗi chỉ gồm dòng audit nên kiểm toán viên không cần quyền đọc bảng nào khác. Index `audit_log_correlation_idx`; chứng cứ [DBS-135](features/DBS-135-trace-by-correlation-id.md) và TC-103-18.

```mermaid
sequenceDiagram
    autonumber
    actor KT as Kiểm toán viên
    participant APP as Công cụ kiểm toán
    participant API as API identity và audit
    participant DB as PostgreSQL
    KT->>APP: Chọn bộ lọc và cursor
    APP->>API: GET /v1/audit/entries với JWT
    API->>API: Xác minh JWT và vai auditor, validate query
    API->>DB: BEGIN với timeout của TransactionService
    API->>DB: INSERT audit.search với server correlation
    API->>DB: SELECT page theo numeric keyset
    DB-->>API: Các dòng và sentinel limit cộng một
    API->>DB: COMMIT
    DB-->>API: Xác nhận commit
    API-->>APP: 200 page, nextCursor và Cache-Control no-store
    Note over API,DB: Lỗi INSERT, SELECT hoặc COMMIT không công bố page
    Note over API,DB: Production ACL và endpoint ghi thật còn bàn giao
```

---

## 7. API (tổng quan)

Đặc tả đầy đủ sinh tự động bằng OpenAPI (Swagger) — đây là artifact "API Specification" của P2. Chi tiết headers, schema JSON request/response, query params và ví dụ payload của từng endpoint nằm tại [`components/_shared/api-design.md`](components/_shared/api-design.md).

| Method | Path | Vai trò | UC | Ghi chú |
|---|---|---|---|---|
| GET | `/v1/identity/me` | mọi vai trò đã đăng nhập | — | Trả claims đã xác thực của caller (smoke test cho `JwtAuthGuard`, DBS-50); 401 `UNAUTHENTICATED`, `TOKEN_EXPIRED` hoặc `SESSION_REVOKED` |
| POST | `/v1/customers/me` | customer | UC-1 | Bước cuối của đăng ký: 200 tạo hồ sơ từ `{idCardQr, phoneNumber, transactionPin}` (họ tên, ngày sinh, giới tính, nơi thường trú, ngày cấp lấy từ QR CCCD, API tự kiểm lại) hoặc trả hồ sơ cũ nguyên vẹn; 422 `ID_CARD_*`/`PHONE_NUMBER_INVALID`/`TRANSACTION_PIN_WEAK` (PIN giống nhau, liên tiếp hoặc ngày sinh; [ADR-18](adr/0018-transaction-pin.md)), 409 `ID_CARD_ALREADY_USED`. PIN chỉ lưu HMAC có khóa (`customers.pin_hash`); hồ sơ trả `hasTransactionPin`, không bao giờ trả PIN. Số CCCD chỉ lưu HMAC (unique) và 4 số cuối. UNIQUE `customers.user_id`; audit cùng transaction, lỗi audit rollback |
| GET | `/v1/customers/me` | customer | UC-1 | 200 hồ sơ của caller và audit đọc; 404 nếu chưa onboarding; lỗi audit trả 500 |
| POST | `/v1/accounts` | customer | UC-2 | 201 CHECKING/SAVINGS, ACTIVE, balance chuỗi `"0"`; khóa hàng `customers` rồi COUNT/INSERT + audit SUCCESS cùng transaction; đủ 3 kể cả LOCKED → 409 ACCOUNT_LIMIT_REACHED (audit REJECTED commit trước khi trả 409); chưa onboarding → 404 (audit REJECTED cùng transaction); hết thời gian chờ khóa → 503 SERVICE_TEMPORARILY_UNAVAILABLE + `Retry-After` |
| GET | `/v1/accounts` | customer | UC-4 | 200 mảng own accounts (ACTIVE/LOCKED), chưa có → []; balance chuỗi từ PostgreSQL, audit trước khi trả dữ liệu, không Redis |
| GET | `/v1/accounts/{id}` | customer | UC-4 | 200 own account, balance chuỗi tại thời điểm SELECT; foreign/missing/SYSTEM/invalid → cùng 404 sau audit DENIED; audit lỗi → 500/503 |
| GET | `/v1/accounts/lookup` | customer | UC-5 | `?accountNumber=` đúng 12 chữ số (sai dạng → 400). 200 `{accountId, accountNumber, ownerName, donationAccount}` để xác nhận người nhận; `ownerName` **đã che** (chữ đầu và chữ cuối, ví dụ `Phạm ••• Hồng`) để dò số tài khoản không lấy được họ tên đầy đủ (`donationAccount`: tài khoản nhận ủng hộ, ADR-17), kể cả tài khoản `LOCKED`; không có hoặc là tài khoản SYSTEM → cùng 404 `ACCOUNT_NOT_FOUND`. Audit `account.lookup` cùng transaction (trượt ghi `REJECTED`). Giới hạn riêng `RATE_LIMIT_LOOKUPS_PER_MINUTE` (20/khách/phút) → 429 + `Retry-After`. Các view tài khoản có thêm `accountNumber`, lịch sử và trạng thái lệnh có số của đối tác; `POST /v1/transfers` vẫn nhận UUID |
| GET | `/v1/funds` | customer | UC-5 | Mục "Quỹ" (ADR-17): các tài khoản đang bật nhận ủng hộ và `ACTIVE`, tối đa 50, theo tên: `{ items: [{ id, accountNumber, name, totalReceived, donations, lastMinute }] }` tính từ lệnh `COMPLETED` loại `TRANSFER` nhận được. Chỉ đọc, không audit (số liệu công khai). Cache 5 giây mỗi task |
| GET | `/v1/funds/{id}` | customer | UC-5 | Một quỹ: như danh sách, thêm `balance`, `perMinute` (30 phút), `recent` (20 lượt mới nhất, tên người gửi che dạng "Họ ••• Tên"), `payments` (10 khoản chi mới nhất). Không phải tài khoản nhận ủng hộ `ACTIVE` → 404; id sai dạng → 400. Cache 5 giây mỗi task |
| GET | `/v1/accounts/{id}/transactions` | customer | UC-6 | `direction=DEBIT`|`CREDIT` lọc tiền ra hoặc vào (gắn với cursor). Tài khoản của người gọi (khác → cùng 404 + audit `DENIED`). Các dòng sổ vào/ra của giao dịch **đã hoàn tất**, mới nhất trước, phân trang bằng cursor `(created_at, id)` (không OFFSET): `limit` 1–100 (mặc định 20), `from` (bao gồm), `to` (không bao gồm), `cursor` mờ gắn với bộ lọc. Mỗi dòng: `entryId`, `transferId`, `type`, `direction`, `amount`, `balanceAfter`, `counterpartyAccountId` và `counterpartyAccountNumber` (null với `DEPOSIT`), `createdAt` (6 chữ số lẻ). Không có trường nào về cờ gian lận (AC-10.2). Đọc + audit `account.transactions` cùng transaction. Lệnh `REJECTED` không nằm trong lịch sử: xem qua UC-7 |
| GET | `/v1/accounts/{id}/limits` | customer | UC-5 | Hạn mức một lần và một ngày (BR-06), đã chuyển hôm nay theo giờ Việt Nam (đọc từ sổ cái), còn lại. Tài khoản không phải của mình → cùng 404 + audit `DENIED` `account.limits` |
| GET | `/v1/insights/summary` | customer | UC-6 | `?days=1`|`30` (mặc định 30), tính cả hôm nay theo giờ Việt Nam: tiền vào, tiền ra, số giao dịch từng tài khoản của mình; tổng bỏ qua chuyển giữa các tài khoản của chính mình. Tham số lạ → 400. Audit `account.summary` |
| GET | `/v1/insights/recipients` | customer | UC-5 | Tối đa 5 tài khoản người khác đã nhận tiền gần nhất từ người gọi: số tài khoản, tên đã che, lần gần nhất. Audit `account.recipients` |
| POST | `/v1/transfers` | customer | UC-5 | **Bắt buộc** `Idempotency-Key` 1–128 ký tự; body `fromAccountId`, `toAccountId`, `amount` (chuỗi), `transactionPin` (6 chữ số, bắt buộc), `transactionOtp` (6 chữ số, chỉ cho lệnh trên 10.000.000 đ hoặc khi tổng trong ngày vượt 20.000.000 đ, [ADR-27](adr/0027-transfer-email-otp.md)), `message` (tùy chọn, 1–140 ký tự, nội dung chuyển khoản), `showName` (chỉ tài khoản nhận ủng hộ). Nguồn phải của người gọi. **Trước khi mở transaction của lệnh**, PIN được kiểm trong một transaction riêng đã commit, khóa dòng `customers` ([ADR-18](adr/0018-transaction-pin.md)): sai thì 422 `TRANSACTION_PIN_INVALID` kèm `attemptsLeft`, không tạo lệnh và không dùng mất `Idempotency-Key`; 5 lần sai liên tiếp khóa 15 phút (422 `TRANSACTION_PIN_LOCKED` kèm `retryAfterSeconds`); thiếu PIN 422 `TRANSACTION_PIN_REQUIRED`; chưa có PIN 422 `TRANSACTION_PIN_NOT_SET`. PIN không nằm trong dấu vân tay của yêu cầu. Lệnh **trên** `TRANSFER_OTP_THRESHOLD` (10.000.000 đ), hoặc làm tổng đã chuyển trong ngày của khách **trên** `TRANSFER_OTP_DAILY_THRESHOLD` (20.000.000 đ), cần thêm mã gửi qua email, kiểm sau PIN và cũng trong transaction riêng (riêng tổng trong ngày được kiểm trong transaction của lệnh, sau khi khóa tài khoản rồi khóa dòng `customers`; thứ tự này không được đảo): thiếu mã thì gửi mã và trả 422 `TRANSACTION_OTP_REQUIRED`; mã gắn với đúng khách, `Idempotency-Key` và body đó. Dưới khóa tài khoản (`SyncGuardService.checkGuards`), lý do đầu tiên đúng được trả, theo thứ tự: hai tài khoản ACTIVE (đích không tồn tại tính là không ACTIVE), đợt của tài khoản nhận ủng hộ (ADR-17), hạn mức mỗi lần, hạn mức ngày (giờ Việt Nam), đủ tiền. 201 `COMPLETED`, hoặc 422 `ACCOUNT_NOT_ACTIVE` / `FUND_NOT_AVAILABLE` / `INSUFFICIENT_FUNDS` / `LIMIT_PER_TX_EXCEEDED` / `LIMIT_PER_DAY_EXCEEDED` kèm `transferId` (lệnh bị từ chối vẫn được commit); nguồn của người khác, không tồn tại hoặc SYSTEM → 404 kèm audit DENIED. Cùng key và cùng body → trả lại đúng kết quả lần đầu (201, hoặc cùng 422 và `transferId`) mà không ghi lần hai; cùng key khác body → 422 `IDEMPOTENCY_KEY_REUSED`. Giới hạn tốc độ (10 lệnh chuyển/phút/khách và 100 yêu cầu/phút/IP, 429 `RATE_LIMITED`) và thu hồi phiên (`SESSION_REVOKED`) đã chạy. Xem [trạng thái triển khai](features/DBS-61-customer-transfers.md). Quá 10 yêu cầu/phút/khách → 429 `RATE_LIMITED` + `Retry-After`, chặn trước mọi truy vấn DB (không ghi `transfers`, key hay audit); Redis lỗi thì không giới hạn (fail-open) |
| GET | `/v1/transfers/{id}` | customer | UC-7 | Người gửi xem mọi trạng thái; người nhận chỉ xem lệnh `COMPLETED`; mọi trường hợp khác (không tồn tại, của người khác, id sai) là cùng một 404 + audit `DENIED` `transfer.read`. Lệnh `REJECTED` có `rejectReason` nhưng **không bao giờ có id đích** (đích không tồn tại, `funding` hay LOCKED không phân biệt được); lệnh `DEPOSIT` không lộ tài khoản `funding`. Không có trường nào về cờ gian lận. Audit `transfer.read` cùng transaction |
| GET | `/v1/transfers/{id}/dispute` | customer | UC-13 | Chỉ người gửi: còn được đề nghị tra soát không, đang tra soát hay đã trả lời, và nội dung trả lời; không có tên nhân viên hay ghi chú nội bộ. Người nhận và người khác → cùng 404 (ADR-28) |
| POST | `/v1/transfers/{id}/dispute` | customer | UC-13 | `Idempotency-Key` bắt buộc; body `reason`, `description`, `attachment` (tùy chọn). Chỉ người gửi, lệnh `COMPLETED` trong hạn, mỗi giao dịch một yêu cầu đang mở (409 `DISPUTE_ALREADY_OPEN`). Trả `202`; không có tiền di chuyển (ADR-28) |
| POST | `/v1/dispute-files` | customer | UC-13 | Tệp đính kèm của yêu cầu tra soát (PDF, PNG, JPEG, tối đa 5 MB), tối đa 10 tệp chưa gắn mỗi ngày (ADR-28) |
| GET | `/v1/notifications` | customer | UC-5, UC-11 | Thông báo của chính người gọi, mới nhất trước theo thời điểm sự kiện (`occurred_at, id`, BL-211); phân trang cursor (gắn với bộ lọc), `limit` 1–50 (mặc định 20), `filter` = `all`\|`in`\|`out`\|`account`, tham số lạ → 400. Trả `{items, nextCursor, unreadCount}`; mỗi dòng có `id, kind, message, occurredAt, read, accountNumber, transfer`; `transfer` (hoặc null) gồm chiều, số tiền và số dư sau **đọc từ sổ cái**, tên đã che và số tài khoản bên kia (null khi nạp tiền). Không trả `event_id`, `correlation_id`, không có gì về cờ hay lý do khóa (BR-13). Không audit (dữ liệu của chính mình) |
| POST | `/v1/notifications/read` | customer | UC-5 | Body đúng `{upToId}`; đánh dấu đã đọc thông báo đó và các thông báo cũ hơn **của chính người gọi**, trả `{unreadCount}`; id của người khác không đổi gì. `dbs_api` chỉ có `UPDATE (read_at)` |
| GET | `/v1/operator/accounts` | operator | UC-3, UC-11 | Tìm tài khoản của khách bằng `q`: một UUID đầy đủ là `accountId`, đúng 12 chữ số là số tài khoản (khớp chính xác), còn lại là khớp một phần, không phân biệt hoa thường **và không phân biệt dấu** (tìm `nguyen` ra `Nguyễn`; `lower(unaccent())` trên cả tên khách và từ khóa, BL-178), trên tên khách (`%`, `_` là chữ thường). Tối đa 20 kết quả theo `full_name, created_at, id`; mỗi phần tử chỉ có `id`, `accountNumber`, `type`, `status`, `ownerName` (**không** số dư; không có tài khoản `funding`; tài khoản LOCKED có). `q` 1–100 ký tự, thiếu hoặc sai → 400. Chỉ operator (customer, auditor, admin → 403). Mỗi lần tra cứu hợp lệ, kể cả rỗng, ghi audit `operator.account.search` cùng transaction (BR-10): người tra, `count`, và `accountId` hoặc 32 ký tự đầu của SHA-256 từ khóa; **không** lưu tên khách (PII). Audit lỗi → 500, không trả dữ liệu. Không có index trên `customers.full_name` (database-design §6.2) |
| GET | `/v1/operator/accounts/{id}/owner-name` | operator | UC-3, UC-11 | **Hiện đầy đủ** họ tên chủ tài khoản (P3, ADR-22). Mọi màn nhân viên chỉ thấy tên che dạng `Nguyễn ••• Anh` (kể cả `ownerName` ở tìm kiếm tài khoản, chi tiết cờ, đồ thị, task workflow); lời gọi này trả `{ accountId, ownerName }` đầy đủ và ghi audit `pii.reveal` (người xem, tài khoản bị xem, **không** có tên) cùng transaction: audit lỗi → 500, không trả tên. Không có khách (SYSTEM) hoặc không tồn tại → 404; id sai → 400 |
| GET | `/v1/operator/accounts/{id}/id-number` | operator | UC-3, UC-11 | **Hiện số CCCD đầy đủ** của chủ tài khoản (ADR-23). Màn nhân viên chỉ thấy 4 số cuối (`idNumberLast4` ở tìm kiếm tài khoản, `fromIdNumberLast4`/`toIdNumberLast4` ở chi tiết cờ); lời gọi này trả `{ accountId, idNumber }` (`null` nếu khách đăng ký trước khi số được lưu). Ghi audit `pii.id_number.reveal` (không ghi số) rồi mới giải mã: audit lỗi → 500, không trả số. SYSTEM hoặc không tồn tại → 404; id sai → 400 |
| POST | `/v1/operator/accounts/{id}/deferred-credit/enable` | operator | UC-11 | Biến tài khoản CHECKING của khách thành tài khoản nhận ủng hộ (`deferred_credit`, ADR-17): lệnh chuyển vào chỉ khóa người gửi, worker ghi có theo lô khoảng 1 giây sau. Bắt buộc `{ reason }`; một transaction (`FOR UPDATE OF a`) đổi cờ + ghi `audit_log` `account.deferred_credit.enable` (`metadata.reason = OPERATOR_DEFERRED_CREDIT`, `metadata.id` là dấu vân tay lý do). Trả 200 `{ id, status, deferredCredit, updatedAt }`; không phải CHECKING thì 400; SYSTEM hoặc không có thì 404. Không phát event. Xem [ADR-17](adr/0017-deferred-credit-donation-accounts.md) Tùy chọn `opensAt` và `availableAt` (ISO 8601 có múi giờ, `null` để xóa): ngày bắt đầu và kết thúc đợt ủng hộ; `opensAt` phải trước `availableAt`. Trang Quỹ chỉ tính các khoản trong đợt. Tài khoản luôn nhận tiền, nhưng chỉ được chi từ `availableAt` (trước đó là `FUND_NOT_AVAILABLE`). |
| POST | `/v1/operator/accounts/{id}/deferred-credit/disable` | operator | UC-11 | Tắt chế độ nhận ủng hộ: lệnh mới lại khóa tài khoản như thường; tiền đang chờ vẫn được worker ghi có. Cùng hợp đồng với `enable`, audit `account.deferred_credit.disable`. Xem [ADR-17](adr/0017-deferred-credit-donation-accounts.md) |
| GET | `/v1/operator/fraud-flags` | operator | UC-10 | Lọc theo trạng thái, mức rủi ro. Mỗi cờ có `source`: `MODEL` (từ ADR-21, ở mọi mốc 0 / 24 giờ / 168 giờ, mở khi điểm ≥ 50, mức cao từ 80; `mlMarkHours` cho biết mốc) hoặc nguồn cũ `RULES`, `DELAYED_ML_V2`, `DELAYED_ML_V3` của dữ liệu trước ADR-21. Lọc thêm theo cảnh báo đồ thị bằng `graph_alert` (mã alert) |
| GET | `/v1/operator/fraud-flags/summary` | operator | UC-9 | Số cờ theo trạng thái review: `{open, confirmedFraud, falsePositive}`. Audit `fraud_flag.search`. Danh sách và chi tiết cờ có thêm `amount`, số tài khoản và tên chủ hai bên |
| GET | `/v1/operator/fraud-flags/{transferId}` | operator | UC-10 | Chi tiết cờ: một điểm 0–100, mức, nguồn cờ, ba lý do chính của model (`topFeatures`, nhãn tiếng Việt), điểm từng mốc (`marks[]`: 0, 24 giờ, 168 giờ; mốc chưa tới là `PENDING`), 10 giao dịch gần nhất của tài khoản nguồn; dữ liệu của cờ cũ (trước ADR-21) không bị xóa; mỗi lần xem ghi audit |
| POST | `/v1/operator/fraud-flags/{transferId}/review` | operator | UC-10 | Chỉ review một lần; lần hai trả 409 `FLAG_ALREADY_REVIEWED` |
| GET | `/v1/operator/graph-alerts` | operator | UC-10 | Danh sách cảnh báo lớp đồ thị (G4) kèm trạng thái hiệu lực (`OPEN`, `REVIEWED`, `DISMISSED`) và đếm theo trạng thái; audit `graph_alert.list` |
| GET | `/v1/operator/graph-alerts/{alertId}` | operator | UC-10 | Hồ sơ một cảnh báo đồ thị: tài khoản kèm tên chủ và số tài khoản, tối đa 40 cạnh giao dịch trong ±24 giờ, các cờ liên quan của đường dây; không còn điểm cảnh báo đồ thị (cột `graph_alerts.score` giữ trong DB, ADR-21); audit `graph_alert.view` |
| POST | `/v1/operator/graph-alerts/{alertId}/review` | operator | UC-10 | Ghi kết luận `REVIEWED` hoặc `DISMISSED` vào bảng chỉ-thêm `graph_alert_reviews` (G4), một lần mỗi thế hệ (BL-474: sau khi mở lại được kết luận lần nữa); alert đã có kết luận trả 409; audit `graph_alert.review` |
| GET | `/v1/audit/entries` | auditor | UC-8 | Lọc theo người, hành động, thời gian, `correlationId` |
| GET | `/v1/admin/risk-config` | admin | UC-12 | Phiên bản cấu hình mới nhất đã commit; 404 nếu chưa có phiên bản nào (DBS-160) |
| GET | `/v1/admin/risk-config/ml-models` | admin | UC-12 | Danh sách mô hình ML đóng gói, số đo đánh giá, cấu hình chạy bóng đang hiệu lực (mốc 0 và 24 giờ) và thống kê lượt chấm bóng; chỉ đọc (ML M5) |
| GET | `/v1/admin/risk-config/versions` | admin | UC-12 | Danh sách phiên bản bất biến, mới nhất trước; `limit` 1–100 (mặc định 50), `before` là cursor phiên bản (loại trừ) |
| GET | `/v1/admin/risk-config/versions/{version}` | admin | UC-12 | Một phiên bản; 404 nếu không tồn tại |
| POST | `/v1/admin/risk-config/versions` | admin | UC-12 | **Maker-checker** (ADR-22): kiểm cấu hình bằng cùng bộ kiểm tra khi đọc (`parseRuleSet`) rồi **nộp**, không ghi: trả 202 `{status: PENDING_APPROVAL, approvalId}`; cùng admin gửi lại đúng cấu hình đó trả cùng yêu cầu. Phiên bản chỉ ra đời khi admin khác duyệt (bên dưới). Audit `risk_config.request`. Chỉ khi `NODE_ENV=test` mới tắt được (`FOUR_EYES_RISK_CONFIG`), khi đó ghi ngay, trả 201 (DBS-160) |
| GET | `/v1/admin/risk-config/approvals` | admin | UC-12 | Cấu hình đang chờ admin thứ hai, rồi các yêu cầu đã quyết gần nhất (tối đa 50); `mine` = người gọi là người nộp, không được tự duyệt. Audit `risk_config.approvals` |
| POST | `/v1/admin/risk-config/approvals/{id}/approve` | admin | UC-12 | Duyệt cấu hình của admin khác: ghi phiên bản mới cùng transaction với quyết định (tác giả phiên bản là người nộp, người duyệt là actor của audit `risk_config.create` và `risk_config.approve`). Người nộp tự duyệt → 422 `APPROVAL_SELF_DECISION`; đã quyết → 409 `APPROVAL_ALREADY_DECIDED` |
| POST | `/v1/admin/risk-config/approvals/{id}/reject` | admin | UC-12 | Từ chối cấu hình của admin khác; không ghi phiên bản. Cùng các lỗi như duyệt. Audit `risk_config.reject` |
| GET | `/v1/workflows/startable` | operator, admin | UC-3 | Các workflow đã publish mà vai trò (và loại maker/checker) của tôi được start, kèm các trường của form start (ADR-25) |
| POST | `/v1/workflows/{key}/start` | operator, admin | UC-3 | Start một workflow, header `Idempotency-Key` bắt buộc (cùng key trả lại lượt cũ). Trả `202` `{ instanceId, status }`: chạy tới chỗ phải chờ người hoặc tới End; lỗi nghiệp vụ (số tài khoản lạ, tài khoản khóa) là `202` với `status=FAILED` và `errorCode` ở lượt chạy. Sai role hoặc loại → 403 `WORKFLOW_NOT_STARTABLE`; operator chưa vào danh bạ nhân viên → 403 `STAFF_NOT_REGISTERED`; form sai → 422 `WORKFLOW_INPUT_INVALID` kèm `issues`; cùng key nhưng nội dung hoặc workflow khác → 422 `IDEMPOTENCY_KEY_REUSED`; lượt sẽ kết thúc khi còn giữ khóa xem xét → 422 `WORKFLOW_REVIEW_UNRESOLVED`, không có gì được ghi; không có workflow → 404 `WORKFLOW_NOT_FOUND`. Audit `workflow.start` |
| GET | `/v1/workflow-instances` | operator, admin | UC-3 | Tối đa 50 lượt chạy tôi start hoặc có task của tôi, mới trước |
| GET | `/v1/workflow-instances/{id}` | operator, admin | UC-3 | Một lượt chạy: các trường đã nhập (người duyệt hiện bằng email), dòng thời gian các bước, task đang mở. Không phải của tôi → 404 `WORKFLOW_NOT_FOUND` |
| GET | `/v1/workflow-tasks` | operator, admin | UC-3 | Task giao cho tôi, `status=open` hoặc `done` |
| GET | `/v1/workflow-tasks/{id}` | operator, admin | UC-3 | Một task của tôi hoặc của lượt tôi start; số tài khoản kèm tên chủ **đã che** (ADR-22) để người duyệt biết mình duyệt cho ai; `form` là các ô tôi phải điền ở bước này |
| POST | `/v1/workflow-tasks/{id}/decide` | operator, admin | UC-3 | Duyệt hoặc từ chối task giao cho tôi, quyết một lần: không phải người được giao → 403 `TASK_NOT_ASSIGNEE`; đã quyết → 409 `TASK_ALREADY_DECIDED`. Duyệt thì workflow chạy tiếp trong cùng transaction (nạp tiền thì ghi sổ, người duyệt là `initiated_by`). Bước có ô phải điền gửi kèm `input`; ô sai, thiếu hay không thuộc bước → 422 `WORKFLOW_INPUT_INVALID`; không còn ai nhận bước tự giao kế tiếp → 422 `WORKFLOW_NO_ASSIGNEE`. Audit `workflow.task.decide` |
| GET | `/v1/workflow-deposit-allowance` | operator | UC-3 | Số tiền còn được nạp hôm nay vào tài khoản `accountNumber` mà chưa cần checker: ngưỡng duyệt trừ tổng nạp tại quầy trong ngày và các lượt nạp đang chờ duyệt (ADR-25) |
| GET | `/v1/workflow-account-context` | operator | UC-3 | Chủ tài khoản (đã che, ADR-22), cờ gian lận và cảnh báo rửa tiền của tài khoản `accountNumber`, cho form khởi chạy workflow (ADR-25). Chỉ operator có trong danh bạ nhân viên; tra ra tài khoản thì ghi audit `workflow.account_context.read` cùng transaction |
| POST | `/v1/workflow-files` | operator, admin | UC-3 | Tải lên một tệp (PDF, PNG, JPEG, tối đa 5 MB, loại đọc từ nội dung) để đính vào field `file` khi start workflow; một tệp gắn vào đúng một lượt chạy (ADR-25). Quá cỡ → 413 `WORKFLOW_FILE_TOO_LARGE`; sai loại → 415 `WORKFLOW_FILE_TYPE_NOT_ALLOWED`; chưa cấu hình kho → 503 `WORKFLOW_FILE_STORAGE_UNAVAILABLE` |
| GET | `/v1/workflow-files/{id}` | operator, admin | UC-3 | Tải tệp của một lượt chạy: chỉ người start và người được giao task của lượt đó, người khác → 404 `WORKFLOW_NOT_FOUND`. Audit `workflow.file.download` |
| GET | `/v1/workflow-staff` | operator, admin | UC-3 | Operator theo `role=operator` và `kind=maker\|checker` cho ô chọn người duyệt; không gồm chính tôi |
| GET | `/v1/workflow-staff/me` | operator, admin | UC-3 | Vai trò và loại maker/checker của tôi, để giao diện biết hiện menu nào |
| GET | `/v1/admin/workflows` | admin | UC-12 | Mọi workflow, kèm số của bản đang publish (ADR-25) |
| POST | `/v1/admin/workflows` | admin | UC-12 | Tạo workflow (`key`, `name`, `startRoles`, `startKind`) cùng bản nháp v1. `startKind` chỉ đi với `startRoles = [operator]`; hai trường này không sửa được sau khi tạo. Trùng key → 409 `WORKFLOW_KEY_TAKEN`. Audit `workflow.version.create` |
| GET | `/v1/admin/workflows/{id}/versions` | admin | UC-12 | Các phiên bản, mới trước, kèm trạng thái và email người tạo |
| POST | `/v1/admin/workflows/{id}/versions` | admin | UC-12 | Bản nháp mới, số kế tiếp: sao chép `fromVersionId`, nếu không có thì bản đang publish, nếu không có nữa thì đồ thị chỉ có Start và End. Audit `workflow.version.create` |
| GET | `/v1/admin/workflow-versions/{id}` | admin | UC-12 | Một phiên bản kèm đồ thị |
| PUT | `/v1/admin/workflow-versions/{id}` | admin | UC-12 | Lưu đồ thị của bản nháp (được phép dở dang): tối đa 50 node, 200 cạnh; sai hình dạng → 422 `WORKFLOW_VALIDATION_FAILED` (`issues` mã `MALFORMED` hoặc `TOO_LARGE`; thân quá giới hạn chung của API là 413). Bản đã publish hoặc đã ngừng → 409 `WORKFLOW_VERSION_LOCKED`. Không ghi audit |
| POST | `/v1/admin/workflow-versions/{id}/validate` | admin | UC-12 | `{ issues }`: những gì chặn publish, kèm `nodeId`; rỗng là publish được. Không ghi gì |
| POST | `/v1/admin/workflow-versions/{id}/publish` | admin | UC-12 | Trong một transaction: bản đang publish thành `inactive`, bản nháp này thành `published`. Đồ thị chưa hợp lệ (kể cả hành động không cho người start của workflow gọi) → 422 `WORKFLOW_VALIDATION_FAILED` kèm `issues`; không phải nháp, hoặc bản khác vừa publish trước → 409 `WORKFLOW_VERSION_LOCKED`. Audit `workflow.version.publish` (và `workflow.version.deactivate` cho bản cũ) |
| POST | `/v1/admin/workflow-versions/{id}/deactivate` | admin | UC-12 | Ngừng bản đang publish: workflow không start được nữa, lượt đang chờ vẫn chạy xong. Không phải bản published → 409 `WORKFLOW_VERSION_LOCKED`. Audit `workflow.version.deactivate` |
| GET | `/v1/admin/workflow-actions` | admin | UC-12 | Danh sách hành động cố định cho node API, kèm tham số bắt buộc |
| GET | `/health/live`, `/health/ready` | — | — | Cho load balancer |

**Quy ước chung:**
- Tiền trong request/response là **string** chứa số nguyên đồng (ví dụ `"500000"`).
- Lỗi trả theo chuẩn `application/problem+json` (RFC 7807): `type`, `title`, `status`, `detail`, kèm `errorCode` (mã ổn định để client và test rẽ nhánh — **test theo mã, không theo câu chữ**), `correlationId`, và `errors[]` cho lỗi validate.
- Lệnh chuyển tiền bị **REJECTED** trả **422**: `errorCode` là lý do (cùng chuỗi được lưu ở `transfers.reject_reason`) và `transferId`. Trường `status` của problem+json luôn là mã HTTP.
- Lỗi database tạm thời (deadlock còn sót sau retry, mất kết nối) trả **503 + `Retry-After`** với `errorCode = SERVICE_TEMPORARILY_UNAVAILABLE`. Yêu cầu chưa thay đổi gì, client gửi lại **cùng `Idempotency-Key`** là an toàn.
- Lỗi không lường trước trả 500 với nội dung chung chung; log chỉ ghi loại lỗi, mã kỹ thuật an toàn và `correlationId`, không ghi raw error message, stack, SQL hay credential.
- Truy cập tài khoản không thuộc mình trả **404** thay vì 403 để không tiết lộ tài khoản đó có tồn tại (AC-5.8).
- Mọi response có header `X-Correlation-Id`.
- **Danh sách `errorCode` của từng endpoint** nằm ở extension `x-error-codes` của OpenAPI (`{ "<status>": ["MÃ", …] }`) và ở dòng «Vai trò … errorCode …» cuối mô tả endpoint trong Swagger UI. Mã dùng chung được thêm từ hình dạng của endpoint: endpoint có `security` có 401 (`UNAUTHENTICATED`, `TOKEN_EXPIRED`, `SESSION_REVOKED`) và 503, endpoint có vai trò có 403 `FORBIDDEN`, mọi endpoint trừ health có 429 `RATE_LIMITED`; mã đặc thù (400, 409, 422) khai báo bằng `@ApiErrorCodes`. Một status 4xx vẫn có thể trả problem **không có** `errorCode` (lỗi validate 400, 404). Các dòng «Chưa triển khai» ở bảng trên không có trong Swagger; test `openapi-completeness` (DBS-137) giữ bảng này khớp Swagger.

### 7.1 Mã lỗi (`errorCode`)

Định nghĩa duy nhất ở `backend/src/common/errors/error-code.enum.ts`. **Chỉ thêm mã khi client phải rẽ nhánh theo nó**; lỗi không ai rẽ nhánh chỉ cần `detail` rõ ràng.

| `errorCode` | HTTP | Khi nào | Quy tắc |
|---|---|---|---|
| `ACCOUNT_NOT_ACTIVE` | 422 | Tài khoản nguồn hoặc đích không `ACTIVE` | BR-05, BR-12 · lưu ở `reject_reason` |
| `LIMIT_PER_TX_EXCEEDED` | 422 | Vượt hạn mức mỗi lần | BR-06 · lưu ở `reject_reason` |
| `LIMIT_PER_DAY_EXCEEDED` | 422 | Vượt hạn mức trong ngày | BR-06 · lưu ở `reject_reason` |
| `INSUFFICIENT_FUNDS` | 422 | Không đủ số dư | BR-03 · lưu ở `reject_reason` |
| `FUND_CLOSED` | 422 | Không còn trả cho lệnh mới: quỹ vẫn nhận tiền sau khi hết đợt. Giữ cho các lệnh cũ đã lưu lý do này | ADR-17 · lưu ở `reject_reason` |
| `FUND_NOT_AVAILABLE` | 422 | Chuyển ra từ tài khoản nhận ủng hộ khi đợt chưa kết thúc | ADR-17 · lưu ở `reject_reason` |
| `DEPOSIT_LIMIT_EXCEEDED` | 422 | Lệnh nạp tại quầy lớn hơn `DEPOSIT_LIMIT_PER_TX` | Không tạo lệnh; audit `deposit` `DENIED` |
| `DEPOSIT_APPROVAL_REQUIRED` | 422 | Bước `deposit` chưa có checker duyệt mà tổng nạp tại quầy trong ngày của tài khoản (kể cả lượt đang chờ duyệt) cộng lượt này vượt `DEPOSIT_APPROVAL_THRESHOLD` | Không tạo lệnh; audit `deposit` `DENIED`; mã nằm ở `errorCode` của lượt chạy `FAILED` |
| `WORKFLOW_FILE_TOO_LARGE` | 413 | Tệp đính kèm workflow lớn hơn 5 MB | ADR-25 |
| `WORKFLOW_FILE_TYPE_NOT_ALLOWED` | 415 | Tệp đính kèm workflow không phải PDF, PNG hay JPEG (theo nội dung, không theo tên) | ADR-25 |
| `WORKFLOW_FILE_STORAGE_UNAVAILABLE` | 503 | Môi trường deploy chưa có `WORKFLOW_FILES_BUCKET` nên không nhận và không trả tệp | ADR-25 |
| `APPROVAL_ALREADY_DECIDED` | 409 | Yêu cầu maker-checker đã được duyệt hoặc từ chối | Quyết một lần |
| `APPROVAL_SELF_DECISION` | 422 | Người tạo yêu cầu tự duyệt hoặc tự từ chối | Bốn mắt; DB cũng chặn |
| `WORKFLOW_NOT_FOUND` | 404 | Workflow, lượt chạy hoặc task không có, hoặc không phải của người gọi | ADR-25 |
| `WORKFLOW_NOT_STARTABLE` | 403 | Vai trò hoặc loại maker/checker của người gọi không được start workflow này | ADR-25 |
| `WORKFLOW_INPUT_INVALID` | 422 | Form start (hoặc ghi chú bắt buộc khi duyệt) không hợp lệ; kèm `issues` | ADR-25 |
| `WORKFLOW_VALIDATION_FAILED` | 422 | Đồ thị không lưu được (sai hình dạng) hoặc không publish được; kèm `issues` với `code` và `nodeId` | ADR-25 |
| `WORKFLOW_VERSION_LOCKED` | 409 | Phiên bản không ở trạng thái cần thiết: sửa và publish cần bản nháp, ngừng cần bản đang publish; hoặc bản khác vừa được publish trước | ADR-25 |
| `WORKFLOW_KEY_TAKEN` | 409 | Đã có workflow với key này | ADR-25 |
| `WORKFLOW_REVIEW_UNRESOLVED` | 422 | Lượt workflow (lúc start hoặc lúc quyết định task) sẽ kết thúc khi tài khoản khách còn đang khóa xem xét; cả transaction rollback | ADR-26 |
| `WORKFLOW_NO_ASSIGNEE` | 422 | Một bước do hệ thống tự giao mà không có operator loại đó (khác người start); lượt không được tạo, hoặc quyết định bị hủy | ADR-25 |
| `DISPUTE_NOT_ELIGIBLE` | 422 | Giao dịch không còn hoặc không được tra soát: không phải lệnh chuyển đã hoàn tất, hoặc quá `DISPUTE_WINDOW_DAYS` (mặc định 60 ngày) | ADR-28 |
| `DISPUTE_ALREADY_OPEN` | 409 | Giao dịch đang có một yêu cầu tra soát chưa được trả lời | ADR-28 |
| `TASK_NOT_ASSIGNEE` | 403 | Người gọi không phải người được giao task | ADR-25 |
| `TASK_ALREADY_DECIDED` | 409 | Task đã được duyệt hoặc từ chối | Quyết một lần; DB cũng chặn |
| `ASSIGNEE_NOT_CHECKER` | 422 | Người được chọn duyệt không phải operator loại checker (mã của lượt chạy `FAILED`) | ADR-25 |
| `STAFF_NOT_REGISTERED` | 403 | Operator chưa có dòng trong danh bạ nhân viên nên chưa biết là maker hay checker | ADR-25 |
| `STAFF_ALREADY_EXISTS` | 409 | Email đã có tài khoản nhân viên (mã của lượt chạy `FAILED`) | ADR-25 |
| `ACCOUNT_ALREADY_LOCKED` | 422 | Khóa xem xét một tài khoản đã `LOCKED` (mã của lượt chạy `FAILED`) | ADR-26 |
| `ACCOUNT_NOT_UNDER_REVIEW` | 422 | Khóa thật hoặc bỏ khóa trên khóa xem xét không còn do lượt chạy này giữ (mã của lượt chạy `FAILED`) | ADR-26 |
| `HUMAN_DECISION_REQUIRED` | 422 | Bước khóa không khớp quyết định của checker: chưa quyết định, `confirm_lock` sau «Bỏ khóa», `release_lock` sau «Khóa thật», hoặc `review_lock` sau khi đã quyết (mã của lượt chạy `FAILED`) | ADR-26 |
| `IDEMPOTENCY_KEY_REQUIRED` | 400 | Lệnh chuyển/nạp tiền thiếu header `Idempotency-Key` | BR-07 |
| `IDEMPOTENCY_KEY_REUSED` | 422 | Cùng `Idempotency-Key` nhưng nội dung khác | BR-07 |
| `ACCOUNT_LIMIT_REACHED` | 409 | Khách đã có tối đa số tài khoản | BR-14 |
| `ACCOUNT_NOT_FOUND` | 404 | Tra cứu theo số tài khoản không ra tài khoản khách nào | Tài khoản SYSTEM trả cùng mã nên không phân biệt được |
| `UNAUTHENTICATED` | 401 | Thiếu token, token sai dạng, sai chữ ký, khóa ký lạ, sai `iss` / `client_id` / `token_use`; hoặc route có `@Roles` mà không có người gọi (route `@Public`) | Đăng nhập lại, gửi lại cùng token không bao giờ được |
| `TOKEN_EXPIRED` | 401 | `exp` của access token đã qua | Khác `UNAUTHENTICATED`: client có refresh token được phép làm mới im lặng |
| `FORBIDDEN` | 403 | Token hợp lệ nhưng không vai trò nào của người gọi được dùng endpoint này | Không nêu vai trò đang có hay cần. Tài nguyên của người khác là 404, không phải mã này (AC-5.8). Mỗi 403 để lại đúng một dòng `audit_log` `DENIED` (action `access.denied`, FR-AUD-02, BL-132); nếu không ghi được dòng đó thì trả 500/503 chứ không trả 403 không có bằng chứng |
| `ACCOUNT_SUSPENDED` | 403 | Khách có ít nhất một tài khoản `LOCKED` với `UNDER_REVIEW` hoặc mã điều tra (`CONFIRMED_FRAUD`, `SUSPICIOUS_ACTIVITY`, `COMPLIANCE_HOLD`, hoặc khóa cũ chưa có mã; BL-472) gọi một route `@Roles('customer')` bất kỳ, trừ bốn route đọc trong danh sách cho phép `SUSPENDED_READ_ROUTES` (BL-473: `GET /v1/accounts`, `GET /v1/accounts/{id}`, `GET /v1/accounts/{id}/transactions`, `GET /v1/notifications`) (ML M10, `SuspendedCustomerGuard`). Khóa vì `CUSTOMER_REQUEST` hoặc `OPERATOR_LOCK` chỉ đóng băng tài khoản đó, app vẫn dùng được | Không nêu tài khoản nào hay lý do khóa; body có `suspension` = `UNDER_REVIEW` (chỉ có khóa xem xét) hoặc `LOCKED` (có khóa thật), ADR-26. Giao diện chỉ hiện màn tạm khóa, danh sách tài khoản và số dư chỉ đọc (BL-473), và nút Quay lại (đăng xuất); `GET /v1/customers/me` vẫn bị chặn nên mọi trang khách đều hiện màn này. Lệnh ghi bị chặn (POST, PUT, PATCH, DELETE) ghi một dòng `audit_log` `customer.suspended_attempt` (DENIED, `target_type = 'route'`, `target_id = '<METHOD> <mẫu route>'`, `metadata.reason = ACCOUNT_SUSPENDED`, không ghi thân request), tối đa một dòng mỗi người dùng mỗi phút (BL-468); lệnh đọc bị chặn không ghi. `GET /v1/identity/me` và route của nhân viên không bị chặn. Hết chặn ngay khi mở khóa |
| `SESSION_REVOKED` | 401 | Token phát hành trước mốc thu hồi phiên (ví dụ tài khoản bị khóa) | BR-12 · khác "hết hạn": dùng lại token không bao giờ được |
| `RATE_LIMITED` | 429 | Vượt giới hạn tần suất | NFR-SEC-05 |
| `SERVICE_TEMPORARILY_UNAVAILABLE` | 503 | Lỗi database tạm thời | Kèm `Retry-After`; gửi lại cùng `Idempotency-Key` |
| `FLAG_ALREADY_REVIEWED` | 409 | Cờ gian lận đã có kết luận, không cho review lại | AC-10.1 |
| `ID_CARD_UNREADABLE` | 422 | Nội dung gửi lên không phải QR của CCCD gắn chip | Đăng ký bằng QR CCCD |
| `ID_CARD_INVALID` | 422 | Một trường của CCCD sai quy tắc (số, họ tên, ngày sinh, giới tính, nơi thường trú, ngày cấp) | Kèm `field` |
| `ID_CARD_UNDERAGE` | 422 | Chủ thẻ chưa đủ 18 tuổi | Đăng ký bằng QR CCCD |
| `ID_CARD_ALREADY_USED` | 409 | Thẻ đã mở một khách khác | Một CCCD một khách (HMAC số CCCD unique) |
| `PHONE_NUMBER_INVALID` | 422 | Số điện thoại không phải số di động Việt Nam | Đăng ký bằng QR CCCD |
| `TRANSACTION_PIN_WEAK` | 422 | Mã PIN khi đăng ký quá dễ đoán: số giống nhau, dãy liên tiếp hoặc ngày sinh trên thẻ | BR-15 · [ADR-18](adr/0018-transaction-pin.md) |
| `TRANSACTION_PIN_REQUIRED` | 422 | Lệnh chuyển thiếu mã PIN giao dịch | BR-15 |
| `TRANSACTION_PIN_INVALID` | 422 | Mã PIN sai; kèm `attemptsLeft` | Không tạo lệnh, không dùng mất `Idempotency-Key` |
| `TRANSACTION_PIN_LOCKED` | 422 | Sai 5 lần liên tiếp, chuyển tiền bị khóa 15 phút; kèm `retryAfterSeconds` | Xem số dư và lịch sử vẫn dùng được |
| `TRANSACTION_PIN_NOT_SET` | 422 | Khách chưa có mã PIN (hồ sơ tạo trước ADR-18) | Phải dựng lại DB |
| `TRANSACTION_OTP_REQUIRED` | 422 | Lệnh chuyển trên ngưỡng (10.000.000 đ một lệnh, hoặc tổng trong ngày 20.000.000 đ) cần mã gửi qua email (ADR-27); kèm `sentTo`, `expiresInSeconds`, `resendAfterSeconds` | Nhập mã, gửi lại đúng yêu cầu và `Idempotency-Key` đó |
| `TRANSACTION_OTP_INVALID` | 422 | Mã sai; kèm `attemptsLeft` | Nhập lại mã |
| `TRANSACTION_OTP_EXPIRED` | 422 | Mã quá 5 phút, đã sai 5 lần, hoặc thuộc yêu cầu khác | Gửi lại yêu cầu không kèm mã để nhận mã mới |
| `TRANSACTION_OTP_LIMITED` | 422 | Đã gửi 5 mã trong 15 phút; kèm `retryAfterSeconds` | Chờ rồi thử lại |

Bốn mã đầu cũng là tập `RejectReason`: chuỗi lưu trong database và chuỗi trên đường truyền là một.

### 7.2 Workflow (ADR-25)

Đồ thị `jsonb` gồm năm loại node (`start`, `guard`, `human`, `api`, `end`); mỗi lượt chạy ghim phiên bản đã publish lúc start và chạy trong một transaction cùng sổ cái. Hai workflow gieo sẵn trong migration `1795000050000`:

| Workflow | Ai start | Luồng |
|---|---|---|
| `create-staff` | admin | `start (email, role, kind) → api create_staff_account → end`; lỗi → `end(failed)` |
| `counter-deposit` | operator loại maker | Form có bảng kê mệnh giá, tổng phải bằng số tiền. `start → guard (số tiền > ngưỡng)`: không vượt → `api deposit`; vượt → `human` (checker được chỉ định) → duyệt: `api deposit`, từ chối: `end(rejected)` |

Task chỉ giao đích danh, người duyệt phải là operator loại checker và khác người start (CHECK ở DB). Sáu bảng mới là bằng chứng chỉ thêm (trigger chặn `DELETE`, `TRUNCATE`; `graph` của bản đã publish bất biến). Admin dựng và publish workflow ở màn **Workflow Builder** qua `/v1/admin/workflow*`: lưu nháp chỉ kiểm tra hình dạng, publish kiểm tra cả đồ thị và hành động được phép, mỗi workflow có tối đa một bản published. Danh sách hành động cố định trong code; `start_roles`/`start_kind` không sửa được sau khi tạo (giới hạn ở ADR-25). Ngoài phạm vi: gỡ đường nạp tiền cũ (PR W3).

---

**Tra soát (ADR-28).** Khách không gọi API workflow: `GET`/`POST /v1/transfers/{id}/dispute` và `POST /v1/dispute-files` (module `workflow/dispute`) kiểm chủ giao dịch, hạn và yêu cầu đang mở rồi start workflow `dispute` thay khách. Maker điều tra, checker kết luận, maker trả lời; không bút toán nào được ghi.

## 8. Data architecture

### 8.1 Dữ liệu nằm ở đâu

| Loại dữ liệu | Nơi lưu | Lý do |
|---|---|---|
| Nghiệp vụ: khách hàng, tài khoản, giao dịch, bút toán, mã yêu cầu | PostgreSQL | ACID, ràng buộc, khóa hàng — nguồn sự thật |
| Sự kiện chờ gửi | Bảng `outbox_events` → SQS | Không mất sự kiện khi sự cố sau commit |
| Nhật ký kiểm toán | PostgreSQL, bảng chỉ INSERT, ghi **cùng transaction** (tùy chọn export S3 Object Lock) | Bất biến, không có thao tác ghi nào thiếu nhật ký |
| Dữ liệu nóng, tạm thời | Redis | Có TTL, dựng lại được (mục 9). **Không chứa số dư** |
| Backup | RDS automated backup + PITR + snapshot | RPO ≤ 5 phút, RTO ≤ 30 phút. Redis không cần backup |

**Vì sao PostgreSQL** (ADR-02):

| Tiêu chí (từ BRD Phần 2) | PostgreSQL | DynamoDB | MongoDB |
|---|---|---|---|
| Transaction nhiều hàng, nhiều bảng | ✅ Tự nhiên | ⚠️ Có nhưng giới hạn, đắt | ⚠️ Có từ v4, phức tạp hơn |
| Khóa hàng `SELECT … FOR UPDATE` | ✅ | ❌ Phải dùng điều kiện ghi | ⚠️ Hạn chế |
| Ràng buộc (UNIQUE, CHECK, FK) để bảo vệ bất biến | ✅ | ❌ | ⚠️ Một phần |
| Truy vấn lịch sử, đối soát, đặc trưng gian lận bằng SQL | ✅ | ❌ Phải thiết kế trước theo truy vấn | ⚠️ |
| Scale ngang | ⚠️ Khó hơn | ✅ | ✅ |
| **Kết luận** | ✅ Phù hợp workload OLTP 120 RPS | Thừa khả năng scale, thiếu thứ cần nhất | Không có lợi thế rõ |

### 8.2 Mô hình dữ liệu vật lý (rút gọn)

```mermaid
erDiagram
    USERS ||--o| CUSTOMERS : "linked to"
    CUSTOMERS ||--o{ ACCOUNTS : owns
    ACCOUNTS ||--o{ LEDGER_ENTRIES : has
    TRANSFERS ||--o{ LEDGER_ENTRIES : produces
    TRANSFERS ||--o| FRAUD_FLAGS : "may raise"
    FRAUD_FLAGS ||--|{ FRAUD_RULE_HITS : contains
    USERS ||--o{ IDEMPOTENCY_KEYS : sends

    USERS { uuid id PK
            string cognito_sub UK
            timestamptz sessions_revoked_at }
    CUSTOMERS { uuid id PK
                uuid user_id FK
                string full_name }
    ACCOUNTS { uuid id PK
               uuid customer_id FK
               string type
               bigint balance
               string status
               timestamptz created_at }
    TRANSFERS { uuid id PK
                string type
                uuid from_account_id FK
                uuid to_account_id FK "NULL khi REJECTED tới tài khoản không tồn tại"
                bigint amount
                string status
                string reject_reason
                uuid initiated_by FK
                timestamptz created_at }
    LEDGER_ENTRIES { bigint id PK
                     uuid transfer_id FK
                     uuid account_id FK
                     string direction
                     bigint amount
                     bigint balance_after
                     timestamptz created_at }
    IDEMPOTENCY_KEYS { uuid user_id PK
                       string idem_key PK
                       string request_hash
                       int response_code
                       jsonb response_body
                       timestamptz created_at }
    FRAUD_FLAGS { uuid transfer_id PK
                  string risk_level
                  int score
                  string review_status
                  uuid reviewed_by
                  timestamptz reviewed_at }
    FRAUD_RULE_HITS { uuid transfer_id PK
                      string rule_id PK
                      int weight
                      string explanation }
```

Các bảng kỹ thuật không vẽ trong sơ đồ: `outbox_events`, `processed_events`, `audit_log`, `risk_rule_sets`, `notification_log`, `reconciliation_runs`. Sơ đồ trên là bản rút gọn; **schema đầy đủ** (cột, ràng buộc, index, quyền) chỉ nằm ở [`components/_shared/database-design.md`](components/_shared/database-design.md). Vai trò người dùng không lưu ở `users` mà lấy từ nhóm Cognito trong JWT.

DBS-96: `notification_log.message` chỉ chứa thông báo chung, không chứa lý do gian lận (BR-13). Writer chịu trách nhiệm kiểm nội dung và phải có test; COMMENT của migration ghi lại quy tắc, không kiểm được ngữ nghĩa văn bản. `event_id` có index không unique vì một event có thể có nhiều người nhận; chống xử lý trùng thuộc `processed_events` của consumer.

| Domain (BRD Phần 3) | Bảng | Ràng buộc bảo vệ bất biến |
|---|---|---|
| Account | `accounts` | `CHECK (type = 'SYSTEM' OR balance >= 0)` |
| Transfer + LedgerEntry | `transfers`, `ledger_entries` | `amount > 0`; `UNIQUE (transfer_id, direction)`; khóa ngoại tổng hợp (dòng sổ đúng số tiền và tài khoản của giao dịch `COMPLETED`); quyền DB thu hồi UPDATE/DELETE trên `ledger_entries` |
| IdempotencyRecord | `idempotency_keys` | `PRIMARY KEY (user_id, idem_key)` |
| FraudFlag + RuleHit | `fraud_flags`, `fraud_rule_hits` | Khóa chính theo `transfer_id` và `(transfer_id, rule_id)` → không cờ trùng |
| AuditEntry | `audit_log` | Chỉ cấp quyền INSERT và SELECT |
| Customer (tối đa 3 tài khoản) | `accounts` | Kiểm tra trong transaction mở tài khoản, khóa hàng `customers` |

**Quy ước:**
- Tiền là `BIGINT` (đồng), không dùng kiểu số thực.
- Tài khoản SYSTEM `funding` được âm; `SUM(balance mọi tài khoản) = 0` luôn đúng (ví dụ ở BRD Phần 3 §7.3).
- Job đối soát định kỳ (worker, `ReconciliationService`) kiểm tra năm điều trong một snapshot: tổng Nợ = tổng Có; `balance` mỗi tài khoản = tổng bút toán của nó; tổng số dư = 0; mỗi lệnh `COMPLETED` có đúng một cặp Nợ và Có; bộ đếm hạn mức ngày `accounts.sent_today`/`sent_day` bằng các dòng Nợ (BL-421). Lệch thì ghi `MISMATCH` và log tên kiểm tra lệch. Script `check:invariants` sau mỗi lượt tải kiểm sáu điều: năm điều trên (cặp bút toán đọc từ `transfers` thay vì `v_transfer_facts`) và số dư khách không âm (`customer_balances`); hai bên viết SQL riêng cho cùng quy tắc, nên đổi một bên thì rà bên kia (BL-428).
- Index chính (đầy đủ và lý do ở database-design §6): `ledger_entries_account_history_idx (account_id, created_at DESC, id DESC)` cho lịch sử; `ledger_entries_daily_debit_idx (account_id, created_at) INCLUDE (amount) WHERE direction = 'DEBIT'` cho đường lùi `SUM` của hạn mức ngày (đường chính đọc bộ đếm, BL-418) và đối soát; `transfers(from_account_id, created_at)` và `transfers(from_account_id, to_account_id, created_at)` cho luật gian lận.

---

## 9. Cache & Redis strategy

Theo P2 (slide 30–31), câu hỏi không phải "có dùng Redis không?" mà là **data nào cache được, TTL bao nhiêu, khi nào invalidate, và Redis hỏng thì sao**. Redis phục vụ R-1, R-2 và R-4; phương án bộ đếm R-3 đã bỏ vì không bảo đảm đủ giao dịch theo thứ tự commit.

**Engine:** Valkey trên Amazon ElastiCache (tương thích Redis, mã nguồn mở). Dev local dùng container Valkey. Dùng node cố định, cluster mode tắt, TLS và AUTH token ([ADR-12](adr/0012-redis-valkey-node.md)).

### 9.1 Các mục đích sử dụng

| # | Mục đích | Không có Redis thì | Cấu trúc | TTL / invalidate | Phục vụ |
|---|---|---|---|---|---|
| **R-1** | **Rate limit toàn cục** theo user và IP | Mỗi task đếm riêng: 2 task → giới hạn thực tế gấp đôi | Counter theo cửa sổ cố định một phút, `INCR` + `EXPIRE`. Khóa `rl:ip:{ip}:{phút}` (100/phút, **middleware** `IpRateLimitMiddleware`, đếm cả đường dẫn không tồn tại, chạy trước JWT, bỏ qua `/health`) và `rl:user:{users.id}:{phút}` (10/phút, guard toàn cục `TransferRateLimitGuard` sau `RolesGuard`, bật bằng `@LimitTransfers()` ở `POST /v1/transfers`). IP lấy từ `request.ip` theo `TRUST_PROXY_HOPS` (0 bỏ qua `X-Forwarded-For`; 1 sau ALB). Vượt → `429 RATE_LIMITED` + `Retry-After` (giây đến hết phút). Cửa sổ cố định cho phép tối đa gấp đôi quanh ranh giới phút; metric `rate_limited_total{scope}` | Hết hạn theo cửa sổ (60 giây) | NFR-SEC-05 |
| **R-2** | **Cache mốc thu hồi phiên** | Token chắc chắn bị thu hồi không cần đọc SQL; token có thể hợp lệ xác nhận SQL để tránh stale cache cho qua | `revoked_at:{userId}` (epoch giây) | TTL = thời gian sống tối đa access token; SET sau COMMIT, không cacheNULL | NFR-SEC-02 |
| **R-3** | **Đã bỏ bộ đếm feature** (velocity, fan-out) | Mọi extraction đọc fact đã commit bằng SQL | Không còn `risk:vel:*` hoặc `risk:fan:*` trong provider hiện hành | Không áp dụng; cần đo tải RDS khi 120 RPS | NFR-FRD-01 |
| **R-4** | **Cache cấu hình** chấm điểm | Mỗi sự kiện đọc lại cấu hình từ DB | `cfg:risk:latest:v2` (chỉ số phiên bản, chỉ đi tiến); nội dung luật chỉ đọc từ PostgreSQL và giữ trong bộ nhớ tiến trình | `latest` tối đa 60 giây, miss/lỗi/giá trị hỏng đọc `risk_rule_sets`; cấu hình mới là version mới | UC-12 |

R-3 trước đây dùng sorted set theo event đã nhận; event đến đảo thứ tự có thể thiếu fact đã commit. [Sửa lỗi](features/BUG-20261110-fraud-feature-order.md) chuyển sang SQL authoritative; chưa benchmark tải production.

### 9.2 Những gì **không** đưa vào Redis

| Dữ liệu | Lý do |
|---|---|
| **Số dư** | Cache số dư = có lúc khách thấy số cũ, hoặc tệ hơn, một logic nào đó dùng số cũ để quyết định chuyển tiền. Đọc theo khóa chính trong Postgres đã đủ nhanh cho p95 < 150 ms |
| **Trạng thái, lịch sử giao dịch** | Phải đúng ngay sau khi chuyển tiền; truy vấn có index đã đủ nhanh |
| **Mã yêu cầu** | Phải nằm cùng transaction với giao dịch mới đảm bảo "chỉ một lần". Đặt ở Redis sẽ có khe hở giữa Redis và DB |
| **Session** | JWT là stateless; Redis chỉ cache mốc thu hồi |
| **Dữ liệu cá nhân** | Redis chỉ chứa id, số đếm, mốc thời gian và cấu hình |

### 9.3 Nguyên tắc và chế độ khi Redis lỗi

> **Xóa sạch Redis bất kỳ lúc nào, hệ thống vẫn đúng — chỉ chậm hơn hoặc rate limit tạm lỏng hơn.**

| Mục đích | Khi Redis không trả lời | Lý do |
|---|---|---|
| R-1 Rate limit | **Fail-open** + alarm; WAF vẫn giới hạn theo IP ở biên | Không để một lớp bảo vệ phụ làm sập API |
| R-2 Mốc thu hồi | **Đọc `users.sessions_revoked_at` từ Postgres** | Kết quả như nhau, chậm hơn vài ms |
| R-3 Feature fraud | **Luôn truy vấn view SQL** | Không phụ thuộc Redis; cần đo tải DB |
| R-4 Cấu hình | **Đọc thẳng Postgres** | Bảng nhỏ |

Client Redis đặt timeout 50 ms mỗi lệnh và circuit breaker (mở khi ≥ 50% của ít nhất 10 lệnh lỗi trong 10 giây, thử lại sau 5 giây) để Redis chậm không kéo latency API vượt SLO (ADR-12). Số lần rơi về đường dự phòng là một metric (mục 14).

### 9.4 Đo được lợi ích

| Mục đích | Thí nghiệm ở P4/P5 |
|---|---|
| R-1 | Load test vượt giới hạn với 2 task API: có Redis → số request được chấp nhận đúng bằng giới hạn; không Redis → gấp đôi |
| R-2 | Thời gian từ lúc khóa tài khoản đến lúc request kế tiếp bị từ chối |
| R-3 | CPU, số truy vấn RDS và p95 gắn cờ ở 120 RPS/hot-account với SQL authoritative |

---

## 10. Bất đồng bộ: outbox và event

```mermaid
flowchart LR
    TX["Transaction chuyển tiền<br/>INSERT outbox_events"] --> OB[(outbox_events)]
    OB -->|poll mỗi ≤ 1 giây<br/>FOR UPDATE SKIP LOCKED| REL[Outbox relay]
    REL -->|theo bảng định tuyến| QR[[SQS risk-events]]
    REL -->|theo bảng định tuyến| QN[[SQS notification-events]]
    REL -->|set published_at| OB
    QR --> RS[Risk consumer]
    QN --> NT[Notification consumer]
    QR -.->|lỗi quá N lần| DR[[risk-events-dlq]]
    QN -.->|lỗi quá N lần| DN[[notification-events-dlq]]
    RS -->|processed_events + fraud_flags<br/>cùng transaction| PG[(PostgreSQL)]
```

**Mỗi consumer một queue riêng.** Một queue SQS giao mỗi message cho **một** consumer duy nhất. Nếu risk và notification đọc chung một queue, mỗi sự kiện chỉ tới được một trong hai. Vì vậy relay gửi mỗi sự kiện tới **mọi queue quan tâm** theo bảng định tuyến (bảng sự kiện bên dưới), và mỗi queue có DLQ riêng để lỗi của consumer này không chặn consumer kia.

| Thành phần | Thiết kế | Đảm bảo |
|---|---|---|
| **Outbox** | Sự kiện ghi trong cùng transaction với nghiệp vụ | Commit thì chắc chắn có sự kiện; rollback thì không có |
| **Relay** | `SELECT … WHERE published_at IS NULL ORDER BY id LIMIT n FOR UPDATE SKIP LOCKED` → gửi tới từng queue theo bảng định tuyến → set `published_at`; poll 500 ms khi rảnh, lô 100 sự kiện; job dọn riêng (`OutboxCleanupService`, DBS-92) xóa dòng đã gửi quá `OUTBOX_RETENTION_DAYS` ngày (mặc định 7) và dấu chống trùng quá `PROCESSED_EVENTS_RETENTION_DAYS` ngày (mặc định 7, tối thiểu 7) theo lô 1000 dòng, mỗi lô một transaction ngắn. Đây là **ngoại lệ duy nhất** của quy tắc "không gọi SQS trong transaction": relay chỉ khóa hàng `outbox_events` (không đụng hàng tài khoản), gửi lặp vẫn đúng vì vốn là at-least-once; relay dùng timeout riêng và không dùng cơ chế chạy lại khi deadlock của `withTransaction` | Nhiều task không lấy trùng; sự cố giữa chừng thì gửi lại cho mọi queue (**at-least-once**). Khi một sự kiện gửi lỗi, nó ở lại hàng và relay đi tiếp sự kiện sau (thứ tự không được bảo đảm, không consumer nào phụ thuộc); lỗi lặp lại chắc chắn (4xx trừ 429) được gạt tạm trong bộ nhớ; ba lỗi tạm thời liên tiếp kết thúc lô. Một lô không bắt đầu sự kiện mới sau 15 s và mỗi lần gửi tối đa 5 s, nên xong trong 25 s, dưới giới hạn 60 s của phiên mở và dưới 30 s `stopTimeout` mặc định của ECS (BL-182) |
| **SQS standard** | Mỗi consumer một queue + một DLQ; visibility timeout 30 giây; long polling 20 giây; chuyển DLQ sau 5 lần nhận (`maxReceiveCount = 5`); giữ message 4 ngày (ADR-03); backoff retry 10, 20, 40, 80 giây (≈ 150 giây tới DLQ, BL-210); DLQ giữ 6 ngày, ngắn hơn 7 ngày của `processed_events` (DBS-73), và tuổi message tính từ lần gửi gốc qua `OriginalSentTimestamp`, không replay quá 6 ngày (BL-210) | Không mất message; consumer lỗi không ảnh hưởng consumer khác; không đảm bảo thứ tự |
| **Phương án thay thế** | SNS topic fan-out ra các queue (relay chỉ publish một lần) | Tách producer khỏi danh sách consumer, đổi lại thêm một dịch vụ và khó giả lập ở local. Nhóm chọn bảng định tuyến vì chỉ có 2 consumer và chạy giống hệt nhau ở local (ElasticMQ) lẫn AWS. Ghi trong ADR-03 |
| **Consumer** | Ghi `processed_events(consumer, event_id)` cùng transaction với tác động | Sự kiện trùng bị bỏ qua (**effectively-once**) |
| **Thứ tự** | Không consumer nào phụ thuộc thứ tự sự kiện | An toàn với SQS standard |

**Event là contract**, mang **ảnh chụp tại thời điểm giao dịch** để consumer không đọc trạng thái hiện tại (đã đổi):

```json
{
  "eventId": "uuid",
  "eventType": "TransferCompleted",
  "occurredAt": "2026-10-01T10:00:00Z",
  "correlationId": "uuid",
  "transferId": "uuid",
  "type": "TRANSFER",
  "fromAccountId": "uuid",
  "toAccountId": "uuid",
  "amount": "500000",
  "fromBalanceBefore": "520000",
  "fromAccountCreatedAt": "2026-09-30T08:00:00Z",
  "toAccountCreatedAt": "2026-01-15T08:00:00Z",
  "sameOwner": false,
  "fromUserId": "uuid",
  "toUserId": "uuid"
}
```

**Bảng định tuyến sự kiện** (relay dùng bảng này):

| Event | Phát ra khi | Gửi tới queue |
|---|---|---|
| `TransferCompleted` | Nạp tiền hoặc chuyển tiền hoàn tất | `risk-events`, `notification-events` |
| `TransferRejected` | Lệnh bị từ chối | **Không phát ở v1** |
| `AccountStatusChanged` | Khóa xem xét / bỏ khóa tài khoản | `notification-events` |

Ở v1 chỉ `TransferCompleted` và `AccountStatusChanged` đi qua outbox. `TransferRejected` không phát vì chưa có bên tiêu thụ: risk chỉ chấm giao dịch hoàn tất, còn khách đã nhận 422 ngay trong request; lệnh bị từ chối vẫn được lưu ở `transfers` và `audit_log`. `occurredAt` của `TransferCompleted` là `transfers.created_at`, nên cửa sổ thời gian của luật gian lận và hạn mức ngày dùng cùng một đồng hồ (DB). `FraudFlagRaised` và `FraudFlagReviewed` (docs/BRD.md Phần 3 §9) là khái niệm miền: việc tạo và kết luận cờ đã được lưu ở `fraud_flags` và `audit_log`, nên chưa phát sự kiện cho tới khi có bên tiêu thụ. Trường của từng sự kiện nằm ở [event-contract](components/_shared/event-contract.md).

---

## 11. Xử lý sự cố

| Kịch bản | Cơ chế | Bằng chứng |
|---|---|---|
| Ghi nợ xong, ghi có lỗi | Một transaction → rollback toàn bộ | Kill task giữa transfer |
| Client timeout rồi gửi lại | Mã yêu cầu → trả kết quả cũ | AC-5.3, 5.10 |
| Hai lệnh cùng mã đến đồng thời | `ON CONFLICT DO NOTHING` chờ lệnh đầu | AC-5.4 |
| Lệnh bị REJECTED rồi gửi lại cùng mã | Trả lại REJECTED cũ | AC-5.3 |
| Ghi nhật ký lỗi | Cả transaction rollback (fail-closed) | Test tự động |
| Sự cố sau commit, trước khi gửi sự kiện | Outbox: relay gửi lại | Kill worker rồi bật lại |
| Consumer nhận sự kiện trùng | `processed_events` và claim duy nhất `risk_decisions.transfer_id`; event trùng không ghi thêm cờ | AC-9.2 |
| Consumer lỗi liên tục | Retry + backoff → DLQ sau 5 lần nhận + alarm | Inject lỗi consumer |
| Hai lệnh đồng thời trên cùng tài khoản | Khóa hàng theo thứ tự id; deadlock (`40P01`) thì `withTransaction` chạy lại cả transaction tối đa 3 lần với backoff; còn sót thì trả 503 + `Retry-After` | AC-5.9 |
| **Redis down hoặc chậm** | Timeout ngắn + circuit breaker; chế độ dự phòng mục 9.3 | Tắt Redis giữa load test |
| **Redis mất dữ liệu** (restart, failover) | Bộ đếm và cache tự dựng lại; mốc thu hồi đọc lại từ Postgres | Flush Redis rồi chạy AC-11.1 |
| Dịch vụ thông báo lỗi | Bất đồng bộ, không ảnh hưởng chuyển tiền; circuit breaker | Inject lỗi notification |
| DB primary lỗi | RDS Multi-AZ failover (cấu hình production) | Demo failover tuần 8 |

---

## 12. Bảo mật

Customer ownership ở `AccountsService.getOwnedAccount(accountId, context)` bắt buộc context gồm internal users.id, role customer, một action account.read/account.transactions/ledger.transfer và correlationId do server sinh. Service snapshot scalar trước await; owned trả Account hiện có, foreign/missing/SYSTEM/malformed await một DENIED độc lập rồi cùng404. Audit lỗi lan ra; lookup lỗi không chuyển thành missing. Gọi trước transaction nghiệp vụ: ALS guard chặn cả owned/denied trước SELECT; raw BEGIN/savepoint ngoài ALS không được dùng để bọc helper. Các luồng operator có policy riêng. [Contract và evidence DBS-86](features/DBS-86-resource-ownership.md) chỉ chứng minh service; HTTP DBS-61/64/87 và full AC-5.8 còn BL-122/145.

Từ chối vai trò (403 `FORBIDDEN` của `RolesGuard`) khác với từ chối sở hữu ở trên: không có tài nguyên nên không có 404. Guard gọi `AuditService.recordRoleDenied` qua cổng `RoleDenialAudit` trước khi ném 403; dòng `audit_log` có `outcome = DENIED`, `action = access.denied`, `actor_user_id` là `users.id` của người gọi, `actor_role` là mọi vai trò đã suy ra (nối bằng dấu phẩy, ví dụ `operator,auditor`), `target = {route, "<METHOD> <mẫu route>"}`, `correlation_id` của request và `metadata.reason = NO_PERMISSION`. Ghi ở transaction riêng (`recordDenied`, trước khi handler chạy nên không có transaction nghiệp vụ để rollback theo). Fail-closed như `recordDenied` ở đường 404: lỗi ghi audit lan ra thành 500/503, handler vẫn không chạy. Dòng log `warn` cũ được giữ có chủ đích làm tín hiệu vận hành và dấu vết duy nhất khi chính lần ghi audit lỗi. 401 không ghi audit (chưa có danh tính để gán). Auditor bị từ chối ở mọi endpoint ghi nay để lại dòng `DENIED` (AC-8.1).

```mermaid
flowchart LR
    I[Internet] -->|TLS| W[WAF<br/>lọc request, giới hạn IP]
    W --> L[ALB<br/>TLS termination]
    L -->|security group:<br/>chỉ từ ALB| API[API]
    API -->|JWT + vai trò +<br/>mốc thu hồi| AUTHZ{Phân quyền}
    AUTHZ -->|ownership check| SVC[Service]
    SVC -->|TLS, IAM role riêng| PG[(Postgres<br/>KMS)]
    SVC -->|TLS, AUTH| RD[(Redis<br/>KMS)]
```

| Lớp | Biện pháp | NFR |
|---|---|---|
| **Biên** | WAF ([DBS-153](features/DBS-153-waf-alb.md), `modules/waf` + `session/waf.tf`: `AWSManagedRulesCommonRuleSet`, `AWSManagedRulesKnownBadInputsRuleSet`, rate rule 1.000 yêu cầu/5 phút/IP trả 429, chỉ bật tuần 6–8, ngày tắt dự kiến `2026-11-26`); rate limit toàn cục trong app: 10 lệnh chuyển/phút/khách, 100 yêu cầu/phút/IP (R-1). Khi load test, IP của máy chạy k6 được loại khỏi rate rule của WAF qua `waf_rate_limit_exempt_cidrs` và giới hạn theo IP của app được nâng qua biến môi trường; kịch bản `rate-limit` chạy với giá trị mặc định | NFR-SEC-05 |
| **Định danh** | Cognito với nhóm `customer` / `operator` / `auditor` / `admin`; JWT xác minh bằng JWKS (kiểm `iss`, `client_id`, `token_use = access`, `exp`); vai trò lấy từ `cognito:groups`, token không thuộc nhóm nào (khách tự đăng ký) là `customer`; access token 15 phút, refresh token 1 ngày (ADR-06). Dòng `users` được tạo bằng upsert theo `cognito_sub` ở token hợp lệ đầu tiên của **mọi** vai trò (ánh xạ `sub → users.id` không bao giờ đổi nên cache trong tiến trình). Tài khoản nhân viên (operator, auditor, admin) tạo bằng workflow `create-staff` (admin start; Cognito `AdminCreateUser` gửi mật khẩu tạm qua email, lần đăng nhập đầu bắt đổi mật khẩu; ADR-25), hoặc do Terraform (user pool, nhóm) và script seed (tài khoản demo, mật khẩu ở Secrets Manager) tạo; loại maker/checker của operator nằm ở `staff_directory`, không phải nhóm Cognito. Local và test dùng `AUTH_MODE=local` với JWKS cục bộ; staging và production có `AUTH_MODE=local` thì app từ chối khởi động | FR-ID-01, 03 |
| **Thu hồi** | Mốc `sessions_revoked_at` trong DB + cache Redis (mục 6.2) | NFR-SEC-02 |
| **Phân quyền** | Guard theo vai trò **cộng** kiểm tra sở hữu trong service ở mọi truy vấn theo tài khoản; mã yêu cầu scope theo user; trả 404 cho tài nguyên không thuộc mình | NFR-SEC-01 |
| **Mã hóa** | TLS ở ALB, tới RDS, tới ElastiCache; mã hóa at-rest bằng CMK KMS cho RDS, ElastiCache, SQS, Secrets Manager (S3 state dùng SSE-S3; nâng cấp CMK ở BACKLOG) | NFR-SEC-03 |
| **Bí mật** | Secrets Manager; không có bí mật trong repo hay image; quét bí mật trong CI | NFR-SEC-04 |
| **Quyền tối thiểu** | IAM role riêng cho task API và worker (task role api không có quyền nào, worker chỉ hai queue và DLQ; execution role riêng cho api, worker và migrate, mỗi role chỉ đọc secret của service mình, [DBS-120](features/DBS-120-ecs-task-roles.md)); DB role riêng cho tiến trình `api` và `worker` (`dbs_api`, `dbs_worker`; không role nào được UPDATE/DELETE sổ cái và nhật ký), risk đọc giao dịch qua view chỉ đọc `v_transfer_facts` (database-design §8); Redis và RDS chỉ mở cho security group của app | NFR-SEC-06 |
| **Kiểm toán** | Nhật ký ghi trong transaction; ghi cả truy cập nhạy cảm và lần bị từ chối; kiểm toán viên chỉ đọc | NFR-AUD-01 |
| **Threat model** | STRIDE cho luồng chuyển tiền và nạp tiền: [security/threat-model.md](security/threat-model.md) (P3) | — |

---

## 13. Triển khai (baseline AWS)

```mermaid
flowchart TB
    Dev[GitHub] -->|Actions: lint, test, build, scan| ECR[ECR]
    ECR --> ECS
    TF[Terraform] -.provisions.-> VPC
    subgraph VPC[VPC - 2 AZ]
        subgraph Pub[Public subnets]
            ALB[ALB + WAF]
            ECS[ECS Fargate: api + worker<br/>IP công khai, SG chỉ nhận từ ALB]
        end
        subgraph Priv[Private subnets - không route ra internet]
            RDS[(RDS PostgreSQL)]
            REDIS[(ElastiCache Valkey)]
        end
    end
    ALB --> ECS --> RDS
    ECS --> REDIS
    ECS --> SQS[[SQS + DLQ]]
    ECS --> CW[CloudWatch + Alarms]
    RDS --> KMS[KMS]
```

### 13.1 Hai cấu hình môi trường

| | Local | Dev (cloud) | Production (demo HA, đo SLO) |
|---|---|---|---|
| Chạy ở | `docker compose` cho hạ tầng + `npm run start:dev` (`APP_ROLE=both`) | AWS, dựng/xóa theo giờ làm việc | AWS, bật trong các đợt demo và đo |
| PostgreSQL | Container `postgres:17` | RDS `db.t4g.micro` Single-AZ | RDS `db.t4g.small` Multi-AZ |
| Redis | Container Valkey | 1 node `cache.t4g.micro` | 1 primary + 1 replica, Multi-AZ |
| API (`APP_ROLE=api`) | cùng 1 process với worker | 1 task (0,5 vCPU / 1 GB) | ≥ 2 task trên 2 AZ |
| Worker (`APP_ROLE=worker`) | cùng 1 process với API | 1 task (0,25 vCPU / 0,5 GB) | 1–4 task (đo fan-in 2026-11-29: 2 worker 100% CPU, tồn 32 nghìn quyết định; tối đa 4 nằm trong trần kết nối theo cỡ RDS) |
| Hàng đợi | ElasticMQ (tương thích SQS) | SQS | SQS |
| Mục tiêu availability | — | Không cam kết | 99,9% |

Stack Terraform cấu hình production nằm ở `infra/terraform/envs/prod/session/` ([DBS-152](features/DBS-152-terraform-prod-env.md), dùng lại `dev/base`).

### 13.2 Chi phí và các lựa chọn ảnh hưởng chi phí

| Hạng mục | Lựa chọn | Ghi chú |
|---|---|---|
| Redis | Node `cache.t4g.micro`, cluster mode tắt | ADR-12 |
| Egress mạng | Task ở public subnet có IP công khai, security group chỉ nhận từ ALB; không NAT Gateway, không interface endpoint; gateway endpoint S3 (miễn phí) | ADR-10. NAT ≈ 43 USD/tháng mỗi AZ; 5 interface endpoint × 2 AZ ≈ 95 USD/tháng; IPv4 ≈ 3,6 USD/tháng mỗi task |
| Dev khi đang bật | ≈ 0,14 USD/giờ (`ap-southeast-1`, ước tính) | Bảng chi tiết ở phụ lục [ADR-11](adr/0011-aws-managed-session-based.md) |
| Dựng/xóa theo phiên, 10 tuần | ≈ 80–100 USD (gồm WAF tuần 6–8 ≈ 0,5 USD/tuần theo phiên hoặc ≈ 1,85 USD/tuần 24/7, tắt từ `2026-11-26`, [DBS-153](features/DBS-153-waf-alb.md) §3; và ~20 giờ cấu hình production) | Nằm trong credit AWS 200 USD; chạy 24/7 sẽ ≈ 230–250 USD |

**Connection pool:** `DATABASE_POOL_MAX = 10` mỗi task, và `số task × 10 + 5 (migration, quản trị) ≤ max_connections`. `db.t4g.micro` có `max_connections` khoảng 80–110 (kiểm bằng `SHOW max_connections;`) nên dev chạy tối đa 6 task (api + worker, worker tối đa 4: `envs/dev/session/worker.tf`, DBS-121); `db.t4g.small` của cấu hình production gấp khoảng đôi. Số đo thật của micro là 79, ứng dụng dùng được 74 (trừ phần dành cho superuser và reserved). Stack `envs/dev/session` tính trần tổng số task theo cỡ RDS (`db_capacity.tf`): micro 6, small 17 (181 đo thật), `db.m7g.large` 19 và `db.m7g.xlarge` 39 (hai cỡ này chưa đo nên parameter group đặt tường minh `max_connections` 200 và 400); cỡ khác bị chặn ở `plan`. Khi bật AI, cộng thêm `số task worker × RISK_AI_CONCURRENCY` (mỗi lần gọi AI mở một kết nối ngoài pool), và không cần nhân đôi lúc rolling deploy vì service `api` đặt `deployment_maximum_percent = 100` (BL-234; mặc định của ECS là 200%). Chi tiết ở [database-design §6.4](components/_shared/database-design.md).

### 13.3 Deploy và rollback

| Bước | Cách làm |
|---|---|
| Build | Mỗi commit vào nhánh chính → lint, typecheck, unit + e2e test (gồm Testcontainers), build **một image** (`backend/Dockerfile`), quét bằng Trivy (lỗ hổng HIGH/CRITICAL đã có bản sửa và secret trong image làm job đỏ; chạy trước khi lấy credential AWS và trước khi push), quét secret toàn lịch sử bằng gitleaks ở mọi PR, rồi đẩy lên ECR với tag = commit SHA ([kết quả quét](components/ci-cd/scan-results.md)) |
| Migration | Chạy như một bước riêng trước deploy, theo kiểu backward-compatible: **expand → migrate → contract** |
| Deploy | Hai ECS service dùng chung image, khác `APP_ROLE`. Service `api`: rolling update; ALB kiểm `/health/ready` mỗi 15 giây, timeout 5 giây, 2 lần đạt là healthy, 3 lần trượt liên tiếp là unhealthy; ECS `healthCheckGracePeriodSeconds = 60`. Ngưỡng 3 × 15 giây đủ rộng để một đợt pool bão hòa ngắn không làm ECS thay task hàng loạt. Service `worker` ([DBS-121](features/DBS-121-worker-service.md), `envs/dev/session/worker.tf`): không có cổng HTTP, không `healthCheck` container, không load balancer; container `essential` nên ECS thay task khi tiến trình thoát; `stopTimeout` 60 giây; lăn 0%/100% (không hai worker song song) |
| Rollback | Cập nhật **cả** service `api` và `worker` về task definition chạy ngay trước bản lỗi (image cũ); migration kiểu expand nên schema vẫn tương thích. Ngưỡng ≤ 10 phút; diễn tập thật 267 s ([DBS-156](features/DBS-156-rollback-drill.md)); quy trình: [runbook rollback](runbooks/rollback.md) |
| Dựng từ trống, checklist demo, dọn | Bảng bước và thời gian ở [infra/terraform/README.md](../infra/terraform/README.md#dựng-từ-trạng-thái-trống-và-đo-thời-gian-dbs-139); [checklist trước và sau demo](runbooks/demo-checklist.md); `infra/scripts/verify-clean.sh` kiểm không còn tài nguyên tính tiền sau `destroy` ([DBS-139](features/DBS-139-dev-env-rebuild-demo-checklist.md)) |

---

## 14. Quan sát và SLI/SLO

SLO chính thức (chốt 2026-10-11). Đo trong các đợt bật cấu hình production và trong load test; môi trường dev không cam kết.

| SLI | Đo ở đâu | SLO | Cửa sổ | Alarm khi |
|---|---|---|---|---|
| Tỉ lệ request API không lỗi 5xx (422 và 429 không tính là lỗi) | ALB, API | ≥ 99,9% | 30 ngày (ngân sách lỗi ≈ 43 phút) | Tỉ lệ 5xx > 1% trong 5 phút |
| Latency chuyển tiền p95 / p99 | API | p95 < 300 ms, p99 < 1 s ở ≤ 120 RPS | 5 phút | p95 > 300 ms trong 3 cửa sổ liên tiếp |
| Latency đọc (số dư, lịch sử) p95 | API | < 150 ms | 5 phút | p95 > 150 ms trong 3 cửa sổ liên tiếp |
| Thời gian từ giao dịch tới khi có cờ p95 | Worker (`fraud_flags.created_at − transfers.created_at`) | < 5 giây | 15 phút | p95 > 5 giây |
| Tuổi outbox chưa gửi cũ nhất | Worker | < 10 giây | 1 phút | > 30 giây (relay hoặc worker treo) |
| Số message trong DLQ; tuổi message cũ nhất của queue chính | SQS | DLQ = 0; tuổi < 60 giây | 1 phút | DLQ > 0; tuổi > 120 giây |
| Kết quả đối soát sổ cái | Job đối soát | 0 lệch | Mỗi lần chạy | `MISMATCH` hoặc `ERROR` |
| Cảnh báo gian lận trên 1.000 giao dịch | Worker | ≤ 20 | 24 giờ trượt, khi có ≥ 1.000 giao dịch | > 20 |
| Latency Redis, số lần rơi về đường dự phòng (`redis_fallback_total`), số request bị rate limit | API, Worker | Theo dõi | — | Redis không truy cập được > 1 phút |

- **Log:** `nestjs-pino` xuất JSON với `level`, `time` ISO UTC, `message`, `role` (`api|worker`) và `correlationId` (UUID của request, `null` ngoài context). HTTP logger dùng ID do server sinh, gắn trước CORS/body parser; không ghi URL/query, headers hoặc body. Cấu hình sai khi khởi động ghi tên biến sai (`invalidKeys`) mà không kèm giá trị, và lỗi lọt cấp tiến trình ra đúng một dòng JSON `fatal` thay vì stack text. Chi tiết redaction và log level: [backend — Log JSON](../backend/README.md#8-log-json). Mã truy vết được thiết kế đi từ API → outbox → sự kiện → consumer → nhật ký kiểm toán; context xuyên worker/message còn thuộc DBS-43.
- **Xuất metric (DBS-144):** CloudWatch EMF: một dòng JSON ra log, `awslogs` biến thành metric trong namespace `DBS/Backend`, không cần IAM hay cổng mới. Có: độ trễ và 5xx theo `Route`/`Method` (p50/p95/p99 tính ở CloudWatch), `redis_fallback_total`, `rate_limited_total`, `outbox_oldest_unpublished_age_seconds`; DLQ và tuổi message dùng metric gốc `AWS/SQS`. Consumer fraud xuất `risk_decision_total`, `risk_flag_total` (số cờ) và `risk_transfer_to_flag_ms`; metric lỗi luật và chạy bóng đã bị bỏ cùng sáu luật (ADR-21). Chi tiết: [observability](components/observability/01-concept-brief.md#xuất-metric-dbs-144).
- **Dashboard:** CloudWatch `dbs-dev-overview`, dựng bằng Terraform ở `envs/dev/session` (DBS-145; DBS-178 thêm trạng thái alarm và health, độ sâu hàng đợi chính, request/giây; ảnh chụp bằng `infra/scripts/dashboard-snapshot.mjs`) theo các SLI trên, đường kẻ ngang là ngưỡng SLO; widget ALB, ECS, RDS, Valkey ở dashboard riêng dbs-dev-infra (BL-261). Chi tiết: [observability](components/observability/01-concept-brief.md#dashboard-dbs-145-dbs-178).
- **Alarm:** theo cột cuối của bảng trên, gửi SNS email; tạo bằng Terraform (DBS-177). Đối soát sổ cái: job ở worker chạy mỗi 60 s ở dev (`RECONCILIATION_INTERVAL_MS`, mặc định ứng dụng 300 s), mỗi lượt cộng phần sổ mới và đọc lại cả sổ mỗi `RECONCILIATION_FULL_INTERVAL_MS` (mặc định 1 giờ) và alarm `dbs-dev-reconciliation-failed` báo `MISMATCH`/`ERROR` trong vài phút ([DBS-123](features/DBS-123-reconciliation-alarms.md)). Dashboard hiển thị 21 alarm (ADR-21 bỏ alarm lỗi luật nên không còn 22 như ghi trước đây: 15 alarm đơn lẻ và 3 alarm tuổi queue ở `session/alarms.tf`, 3 alarm DLQ rỗng ở base cho ba queue `risk`, `notification`, `graph`; ba alarm `dlq-oldest-age` có trong code, chưa apply): DLQ > 0 và tuổi message DLQ, tuổi message > 120 s, tuổi outbox, sự kiện outbox bị cách ly (BL-181), tín dụng chờ ghi quá hạn, hồ sơ đồ thị chờ chấm mốc quá hạn, Redis (node và fallback), cấu hình rủi ro (fallback Redis và độ mới), rate limit, đối soát, tỉ lệ 5xx > 1%, latency chuyển tiền p95 > 300 ms (3 cửa sổ), latency đọc p95 > 150 ms (3 cửa sổ), thời gian tới cờ p95 > 5 s và `dbs-dev-risk-flag-rate` (**> 20 cờ / 1.000 giao dịch trong 24 giờ trượt, chỉ khi có ≥ 1.000 giao dịch**, [DBS-188](features/DBS-188-flag-rate-alarm.md)). Chỉ alarm cờ/1.000 giao dịch đã được kích hoạt thử trên AWS thật (bơm giao dịch kiểu gian lận, bằng chứng ở DBS-188 §8); các alarm còn lại chưa (BL-341). Bảng và lý do ngưỡng: [observability](components/observability/01-concept-brief.md#alarm-cloudwatch-bl-051-bl-117-bl-127-bl-179-bl-181-bl-182).
- **Health check:** `/health/ready` báo Redis ở trạng thái *degraded* chứ không *down*, vì hệ thống vẫn chạy được khi không có Redis.

DBS-78: khi PostgreSQL ổn, response giữ Terminus `status: ok`, các trường database và HTTP200, thêm trường root `redis: up|degraded`. Redis timeout/breaker-open/ngừng hoạt động không loại task khỏi ALB. PostgreSQL lỗi vẫn503 và không cần probe Redis; `/health/live` không gọi cả hai dependency.

---

## 15. Kiến trúc phát hiện gian lận (P5)

Từ ADR-21 mỗi giao dịch hoàn tất nhận **một điểm 0–100** do một model gradient boosting (`lgbm-v5-20261205-s20261206`, 211 cây, 28 cột, suy luận bằng TypeScript trong tiến trình Node) chấm ở ba mốc. Không còn luật cứng R1–R6; sáu luật nằm trong lịch sử ở [ADR-08](adr/0008-fraud-detection-architecture.md) và [ADR-21](adr/0021-one-score.md). Phần này mô tả **cách chạy**.

### 15.1 Hai tầng

| Tầng | Chạy khi nào | Hành động | Ví dụ |
|---|---|---|---|
| **Sync guard** (module `ledger`) | Trong transaction, sau `FOR UPDATE` | Chặn cứng → `REJECTED` | Vượt hạn mức lần/ngày, tài khoản bị khóa |
| **Async detection** (module `risk`) | Sau commit, qua sự kiện `TransferCompleted` | Chỉ **gắn cờ** | Điểm model ≥ 50 |

Sync guard phải rẻ (chỉ đọc tài khoản đang khóa và bộ đếm tổng tiền đi trong ngày nằm trên dòng đó, không truy vấn, BL-418) và không được làm hỏng giao dịch. Phân tích bất đồng bộ nên không ảnh hưởng SLO chuyển tiền. Đánh đổi: giao dịch đáng ngờ đã chuyển xong khi bị phát hiện. V1 chấp nhận vì có nhân viên review; giữ tiền chờ duyệt nằm ngoài phạm vi.

### 15.2 Ba mốc, một điểm

| Mốc | Ai chấm | Nguồn dữ liệu | Kết quả |
|---|---|---|---|
| **t=0** | Consumer `risk` ở role `worker`, ngay sau khi nhận sự kiện | SQL trên `v_transfer_facts` và ảnh chụp trong sự kiện (`fromBalanceBefore`, `fromAccountCreatedAt`): đúng tại thời điểm giao dịch | Một quyết định bất biến trong `risk_decisions` (điểm, xác suất, ba cột mạnh nhất); điểm ≥ 50 mở cờ nguồn `MODEL` |
| **24 giờ** | `worker-graph` (job đến hạn) | Như t=0 cộng đặc trưng đồ thị ở Neo4j, tính tại mốc | Cờ mới nếu điểm của mốc ≥ 50, giữ điểm của chính mốc đó |
| **168 giờ** | `worker-graph` | Như mốc 24 giờ | Như mốc 24 giờ |

Cùng ngưỡng cho ba mốc: cờ từ 50, mức cao từ 80. Model hoặc đặc trưng lỗi ở t=0 thì consumer ném lỗi: không ghi gì, message được thử lại và vào DLQ ở lần nhận thứ năm; không có điểm dự phòng, nên một giao dịch không bao giờ được ghi nhận là «đã chấm» khi chưa chấm (RSK-01). Môi trường demo nén mốc bằng `GRAPH_DELAYED_MARK_MS` và `GRAPH_DELAYED_MARK_168_MS` của worker.

### 15.3 Luồng dữ liệu

```mermaid
flowchart LR
    E[TransferCompleted] --> C[risk consumer]
    C --> F[Đọc fact SQL và snapshot event]
    C --> V[Đọc cấu hình v7: model, ngưỡng, mốc]
    F & V --> S[Model chấm một điểm 0–100]
    S --> D[Lưu risk_decisions + feature_snapshot]
    D -->|điểm ≥ 50| FL[fraud_flags nguồn MODEL + audit]
    E --> G[graph-events → worker-graph: Neo4j]
    G -->|mốc 24h / 168h| S2[Model chấm lại]
    S2 -->|điểm ≥ 50| FL
    FL --> OP[UC-10 nhân viên review, kết luận cả đường dây]
```

### 15.4 Đánh giá

| Hạng mục | Nội dung |
|---|---|
| **Bộ dữ liệu** | Dữ liệu tổng hợp: 717.661 giao dịch ở holdout `dbs-ml-v5` (generator tách khỏi người viết model), có nhãn gian lận theo kịch bản và nhóm gian lận cố ý khó (`HN_FAMILY_LOOP`) |
| **Kết quả holdout (chạy đúng một lần)** | Cờ trên 1.000 giao dịch: 14,54 (t=0), 14,81 (24 giờ), 15,90 (168 giờ, tích lũy), cùng chỉ tiêu ≤ 20; recall 1,0000 ở cả ba mốc; `HN_FAMILY_LOOP` bị cờ 32/162, 44 và 47 |
| **Chỉ số vận hành** | Thời gian giao dịch → cờ p95 < 5 giây (SLO ở §14); đo tải AWS ở [báo cáo 11](components/load-tests/11-ket-qua-do-tai-v2-2026-12-06.md) |
| **Chống tự chấm bài** | ADR-19 từng ghi NO-GO (21,39 cờ/1.000) trước khi thêm lớp đồ thị; holdout chỉ chạy một lần sau khi chốt model; nêu rõ giới hạn của dữ liệu tổng hợp |

### 15.5 Guardrails và chi phí

- **Human-in-the-loop:** hệ thống không tự khóa tài khoản; chỉ nhân viên khóa (từng tài khoản hoặc cả đường dây), mọi hành động có nhật ký.
- **Quyền:** nhân viên xem/kết luận cờ, kiểm toán viên chỉ đọc, khách không thấy cờ (BR-13).
- **Dữ liệu:** không ghi số tài khoản đầy đủ hay thông tin cá nhân vào log của consumer hay vào Redis; không gửi dữ liệu giao dịch ra ngoài.
- **Xử lý tiền khi gian lận thật:** ngoài phạm vi v1; hướng mở rộng là giao dịch `REVERSAL` mới qua sổ cái.
- **Chi phí:** không gọi dịch vụ ngoài; chi phí là CPU worker, truy vấn DB và task `worker-graph` kèm Neo4j.

---

## 16. NFR được đáp ứng thế nào

| NFR (BRD Phần 2 §4) | Cơ chế kiến trúc | Mục |
|---|---|---|
| NFR-COR-01 Không mất / nhân đôi tiền | Một transaction; mã yêu cầu cùng transaction; khóa hàng theo thứ tự | 6.1 |
| NFR-COR-02 Bất biến sổ cái | Bút toán kép; `CHECK` trên số dư; tài khoản SYSTEM; job đối soát | 8.2 |
| NFR-COR-03 Hạn mức đúng khi đồng thời | Sync guard sau `FOR UPDATE` | 6.1 |
| NFR-PERF-01, 02 Latency | Đường đồng bộ ngắn; tác vụ phụ bất đồng bộ; không gọi dịch vụ ngoài trong request chuyển tiền | 6.1, 10 |
| NFR-SCAL-01 120 RPS | API stateless scale ngang; pool kết nối có giới hạn; Redis giảm tải đọc lặp | 4, 9, 13 |
| NFR-SCAL-02 Tài khoản nóng | Khóa hàng giữ ngắn (transaction chỉ vài câu lệnh); đo riêng bằng load test | 6.1 |
| NFR-AVL-01 99,9% | RDS Multi-AZ, ≥ 2 task trên 2 AZ, health check ALB, Redis có replica | 13.1 |
| NFR-REC-01, 02 RPO / RTO | RDS PITR + snapshot; Redis không cần khôi phục | 8.1 |
| NFR-SEC-01 Cách ly khách | Ownership check ở service; mã yêu cầu theo user; 404 cho tài nguyên không thuộc mình | 7, 12 |
| NFR-SEC-02 Thu hồi ngay | `sessions_revoked_at` + cache Redis | 6.2 |
| NFR-SEC-03…06 | TLS, KMS, Secrets Manager, IAM role riêng, rate limit Redis + WAF | 12 |
| NFR-AUD-01, 02 | Nhật ký trong transaction; chỉ INSERT; `correlationId` xuyên suốt | 8, 14 |
| NFR-OBS-01, 02 | Log JSON có `correlationId`; dashboard; alarm | 14 |
| NFR-FRD-01…03 | Outbox poll ≤ 1 giây; SQS; feature SQL và bộ đánh giá riêng; chỉ tiêu vẫn cần đo thực tế | 10, 15 |
| NFR-MNT-01, 02 | CI/CD tự động; ECS rolling update; rollback bằng task definition | 13.3 |
| NFR-COST-01 | Cấu hình dev/production; dựng/xóa theo giờ; tránh NAT | 13.2 |

## 17. Demo bắt buộc

| Demo đề bài | Cách làm | Tiêu chí chấp nhận |
|---|---|---|
| **Concurrent transfer** | Nạp tiền qua API; N luồng chuyển chéo nhau gồm một tài khoản nóng; kiểm tra bất biến sau khi chạy | AC-5.6, 5.9 |
| **Duplicate request** | Gửi cùng mã yêu cầu nhiều lần, **song song** | AC-5.3, 5.4, 5.5 |
| **Failure / recovery** | Kill task giữa lệnh (đã chạy trên cloud: [Demo 3 phần E](demos/demo-3-failure-recovery.md#e-dừng-task-api-giữa-lệnh-chuyển-tiền-ac-510-dbs-185)); kill worker rồi bật lại, outbox xử lý bù; consumer lỗi → DLQ; **tắt Redis giữa load test, bất biến vẫn đúng** (kịch bản từng bước: [demo-3-failure-recovery.md](demos/demo-3-failure-recovery.md); bốn sự cố bất đồng bộ chạy lặp lại được, local và cloud: [async-incident-scenarios.md](runbooks/async-incident-scenarios.md); đọc và redrive DLQ: [runbook](runbooks/dlq-redrive.md)) | AC-5.10 |
| **Security & audit review** | A truy cập dữ liệu B → 404 và có nhật ký; dùng lại mã yêu cầu của B không lộ gì; **khóa tài khoản → request kế tiếp bị từ chối**; kiểm toán viên chỉ đọc; truy vết một giao dịch theo `correlationId` (kịch bản từng bước và lệnh chạy bộ test: [demo-4-security-audit.md](demos/demo-4-security-audit.md); luồng nối cả chuỗi đăng ký → chuyển → cờ → review → tra `correlationId` cho buổi giữa kỳ, local và cloud: [demo-midterm-end-to-end.md](demos/demo-midterm-end-to-end.md)) | AC-5.8, 8.1, 8.2, 11.1 |
| **Load test** | k6 ở 12 → 60 → 120 RPS + tài khoản nóng; stress vượt 120 RPS tìm điểm gãy; đo tải SQL feature (đo thật ở [báo cáo 11](components/load-tests/11-ket-qua-do-tai-v2-2026-12-06.md): 250 RPS đạt NFR) | NFR-PERF, SCAL |

## 18. Architecture Decision Records

Tối thiểu 3 ADR theo đề bài; nhóm có **21 ADR** (18 `Accepted`, 1 `Accepted (NO-GO)`, 2 `Superseded`; bảng dưới; [ADR-14](adr/0014-fraud-rules-external-ai.md) thay thế phần học tham số `v2` / ONNX `v3` của [ADR-08](adr/0008-fraud-detection-architecture.md), rồi bị ADR-16 thay).

| # | Quyết định | Phương án so sánh | Driver |
|---|---|---|---|
| [ADR-01](adr/0001-modular-monolith-worker.md) | Modular monolith + worker | Monolith thuần · Microservices | D-1, D-8 |
| [ADR-02](adr/0002-postgresql-ledger.md) | PostgreSQL làm sổ cái | DynamoDB · MongoDB | D-1, D-2 |
| [ADR-03](adr/0003-sync-transfer-async-outbox-sqs.md) | Chuyển tiền đồng bộ, tác vụ phụ bất đồng bộ (outbox + SQS) | Full async / saga · Đồng bộ toàn bộ | D-4, D-5 |
| [ADR-04](adr/0004-row-locking-read-committed.md) | Khóa `FOR UPDATE` theo thứ tự id ở READ COMMITTED | Optimistic version · SERIALIZABLE | D-1 |
| [ADR-05](adr/0005-idempotency-in-postgres.md) | Idempotency trong Postgres, scope theo user, `ON CONFLICT DO NOTHING` | Redis · Không idempotency | D-2 |
| [ADR-06](adr/0006-cognito-ecs-fargate.md) | Cognito; ECS Fargate | JWT tự quản; EKS | D-8 |
| [ADR-07](adr/0007-nestjs-typeorm-explicit-sql.md) | NestJS/TypeScript và tầng truy cập dữ liệu | Spring Boot · FastAPI; TypeORM vs Kysely vs Prisma | D-8 |
| [ADR-08](adr/0008-fraud-detection-architecture.md) | Fraud bất đồng bộ: 6 luật (`v1`; sáu luật đã bị ADR-21 bỏ, nguyên tắc chấm sau commit giữ nguyên); phần `v2`/`v3` (ONNX) được thay thế bởi [ADR-14](adr/0014-fraud-rules-external-ai.md) | Chặn đồng bộ · Chỉ luật tĩnh · Microservice Python riêng · Không phát hiện | D-4 |
| [ADR-09](adr/0009-funding-system-account.md) | Nạp tiền qua tài khoản SYSTEM, đi qua sổ cái | Sửa số dư trực tiếp · Không có nạp tiền | D-1 |
| [ADR-10](adr/0010-fargate-egress-public-subnet.md) | Egress mạng cho Fargate | NAT Gateway · VPC endpoints · Public subnet + security group | D-8 |
| [ADR-11](adr/0011-aws-managed-session-based.md) | Cloud managed services | VPS tự quản · Kết hợp | D-7, D-8 |
| [ADR-12](adr/0012-redis-valkey-node.md) | Redis (Valkey) cho rate limit, mốc thu hồi, bộ đếm, cấu hình; **không** cache số dư | Không cache · Bộ nhớ từng task · Cache cả số dư; Serverless vs node | D-6, D-4 |
| [ADR-13](adr/0013-one-app-app-role.md) | **Một ứng dụng, một image, chạy theo `APP_ROLE`** (`api` / `worker` / `both`) | Hai app riêng (`apps/api`, `apps/worker`) · Hai repo | D-8 |
| [ADR-14](adr/0014-fraud-rules-external-ai.md) | ~~Luật R1–R6 kết hợp API AI ngoài tiến trình~~ **Superseded bởi ADR-16 (2026-11-28)**: Luật R1–R6 kết hợp API AI ngoài tiến trình có kiểm soát (`rule_only` / `rules_with_external_ai`, bỏ hướng ONNX `v3`) | Giữ ONNX in-process · Chỉ luật tĩnh · Gọi LLM đồng bộ | D-4 |
| [ADR-15](adr/0015-web-frontend.md) | Giao diện web là app tĩnh React + Vite gọi `/v1` có sẵn | Render phía server · Giữ dòng lệnh | Giao diện |
| [ADR-16](adr/0016-rules-only-scoring.md) | **Chấm điểm chỉ bằng R1–R6**, bỏ API AI bên ngoài (thay ADR-14); phần chấm bằng sáu luật đã được ADR-21 thay | Giữ AI tắt mặc định | D-4 |
| [ADR-17](adr/0017-deferred-credit-donation-accounts.md) | Tài khoản nhận ủng hộ (`deferred_credit`): lệnh vào chỉ khóa người gửi, worker ghi có theo lô | Chia số dư thành ngăn · N tài khoản thu hộ | NFR-SCAL-02 |
| [ADR-18](adr/0018-transaction-pin.md) | Mã PIN giao dịch 6 chữ số, kiểm trong transaction riêng trước lệnh; 5 lần sai khóa 15 phút | OTP SMS · TOTP · Chỉ phiên đăng nhập | NFR-SEC |
| [ADR-19](adr/0019-ml-risk-scoring.md) | Model ML chấm giao dịch: **NO-GO** trên holdout (21,39 cờ/1.000, ngưỡng 20), giữ chạy bóng | Chỉ sáu luật · Luật cộng model · Chạy bóng | Fraud |
| [ADR-20](adr/0020-one-model-three-marks.md) | Một model chấm ở t=0 (tham khảo), 1 ngày và 7 ngày (mở cờ) — **Superseded bởi ADR-21** | Hai model · Một model hai mốc | Fraud |
| [ADR-21](adr/0021-one-score.md) | **Một điểm 0–100** ở ba mốc, cờ từ 50, mức cao từ 80; bỏ sáu luật và ba model cũ; bộ luật v7 `model_only` | Luật quyết định, model tham khảo · Cột luật 0/1 làm đặc trưng | Fraud |

## 19. Tech stack

| Mảng | Lựa chọn | Ghi chú |
|---|---|---|
| Runtime / ngôn ngữ | Node.js LTS + TypeScript (strict) | Một ngôn ngữ cho API và worker |
| Framework | NestJS 11, **một app** chạy theo `APP_ROLE` (ADR-13) | Mỗi thư mục trong `src/modules/` = một module ở mục 5; ranh giới do eslint ép |
| Truy cập DB | TypeORM (kết nối, pool, migration) + **SQL tường minh trong `QueryRunner`** | Cần `ON CONFLICT`, `FOR UPDATE`, thứ tự khóa. Thực tế hiện nay mọi truy vấn là SQL tường minh, chưa có entity; Kysely là phương án thay thế (ADR-07) |
| Migration | TypeORM migrations, expand → migrate → contract | Bước riêng trong pipeline |
| Redis | `ioredis` + storage Redis cho `@nestjs/throttler` | Timeout ngắn, circuit breaker, mọi key có TTL |
| Cấu hình | `@nestjs/config` + **Joi validate lúc khởi động** | Thiếu/sai biến → app từ chối chạy; staging và production bắt buộc TLS tới Postgres và Redis |
| Validation | `class-validator` + `ValidationPipe` (whitelist) | |
| Lỗi | `ProblemDetailsFilter` (RFC 7807) + enum `ErrorCode` | Mục 7.1 |
| Transaction | `TransactionService` / `withTransaction` | READ COMMITTED; tự chạy lại khi deadlock (3 lần, backoff + jitter); callback phải chạy lại được an toàn |
| API doc | `@nestjs/swagger` | Artifact API Specification của P2 |
| Auth | Cognito JWT (JWKS) + guard vai trò + mốc thu hồi + ownership check | |
| Queue | `@aws-sdk/client-sqs`, long polling | |
| Resilience | `opossum` (circuit breaker), retry có backoff | Cho Redis và notification |
| Log / metric | Nest `Logger` qua `nestjs-pino` (JSON, redaction, HTTP correlation); `prom-client` hoặc CloudWatch EMF (metric dự kiến), `@nestjs/terminus` (health đã có) | |
| Test | Jest + Supertest + **Testcontainers (Postgres, Valkey thật)** | Test đồng thời không được mock DB |
| Load test | k6 | |
| CI/CD, IaC | GitHub Actions, Terraform | |

**Lưu ý với Node/TypeScript khi xử lý tiền:**
- Driver `pg` trả `BIGINT` dạng **string**. Tiền luôn là `bigint`/string ở domain, API và event; không dùng `number` có phần thập phân.
- Node là single-thread, nhưng đúng-sai của đồng thời nằm ở **khóa trong DB**, không ở code ứng dụng hay Redis. Nhiều task chạy song song vẫn an toàn nhờ `FOR UPDATE`.
- Retry có giới hạn khi deadlock `40P01` hoặc lỗi tuần tự hóa `40001`; mất kết nối và hết thời gian trả 503 kèm `Retry-After`, không retry (`common/utils/pg-error.util.ts`).

## 20. Câu hỏi đã chốt

| # | Câu hỏi | Kết luận |
|---|---|---|
| 1 | Deadline chính thức của P1–P5? | Theo lịch giảng viên; ghi ở [deliverables](deliverables/README.md) |
| 2 | TypeORM hay Kysely? | TypeORM + SQL tường minh cho luồng tiền ([ADR-07](adr/0007-nestjs-typeorm-explicit-sql.md)) |
| 3 | NAT, VPC endpoints hay public subnet? | Public subnet, security group chỉ nhận từ ALB ([ADR-10](adr/0010-fargate-egress-public-subnet.md)) |
| 4 | ElastiCache Serverless hay node? | Node `cache.t4g.micro`, cluster mode tắt ([ADR-12](adr/0012-redis-valkey-node.md)) |
| 5 | Cloud có credit hay VPS? | AWS, `ap-southeast-1`, dựng/xóa theo phiên ([ADR-11](adr/0011-aws-managed-session-based.md)) |
| 6 | Giá trị tham số | Hạn mức 50 triệu/lần, 200 triệu/ngày; rate limit 10 lệnh chuyển/phút/khách, 100 yêu cầu/phút/IP; access token 15 phút; giữ mã yêu cầu 7 ngày; tham số luật `v1` ở docs/BRD.md Phần 2 §2.1 |

## 21. Lịch sử thay đổi

| Phiên bản | Thay đổi chính |
|---|---|
| v0.1 | Bản nháp đầu: modular monolith, Postgres, outbox, fraud rule-based |
| v0.2 | Tài khoản SYSTEM + nạp tiền; sync guard sau `FOR UPDATE`; idempotency theo user với `ON CONFLICT`; bỏ trạng thái FAILED; audit chỉ trong transaction; event có ảnh chụp; cấu hình dev/production |
| v0.3 | Thêm Redis với 4 mục đích, danh sách không cache, chế độ khi Redis lỗi |
| 1.0 | Sửa luồng sự kiện: mỗi consumer một queue SQS riêng (một queue chung chỉ giao mỗi message cho một consumer). Tách bộ tài liệu thành 01 Business → 02 Requirements & Domain → 03 Architecture. Thêm architecture drivers, C4 mức 1–3, bảng API, so sánh database, bảng NFR → cơ chế. Thu hồi phiên chuyển sang mốc `sessions_revoked_at` trong DB (Redis chỉ cache). Tách `fraud_flags` và `fraud_rule_hits` |
| 1.1 | Khởi tạo code tại `backend/`. **Một app chạy theo `APP_ROLE`** thay cho hai app `apps/api` + `apps/worker` (ADR-13); gộp `risk-admin` + `risk-scoring` thành module `risk`, `outbox-relay` thành module `outbox`. Thêm validate cấu hình lúc khởi động (production bắt buộc TLS), `TransactionService` có retry deadlock, enum `ErrorCode` + định dạng lỗi RFC 7807 (mục 7.1), lỗi DB tạm thời → 503 + `Retry-After`, ranh giới module do eslint ép. Lệnh bị REJECTED trả 422 problem+json thay vì `{status: REJECTED}` vì trường `status` của RFC 7807 là mã HTTP |
| **1.2** | Đồng bộ với database-design: tên cột `from_account_id`/`to_account_id`, `balance_after`, bỏ `users.role` (vai trò lấy từ nhóm Cognito), `fraud_rule_hits.weight` thay `rule_version`, bỏ index `transfers(to_account, …)`. Event `TransferCompleted` thêm `sameOwner`, `fromUserId`, `toUserId`. Relay outbox là ngoại lệ của quy tắc "không gọi SQS trong transaction". Chi phí egress gồm VPC endpoint. Nêu giới hạn hàng `funding` khi nạp tiền. Staging cũng bắt buộc TLS |
| **1.3** | Thêm bảng tra use case và 4 sơ đồ người dùng đi qua các thành phần ở mục 6: UC-5 đầu-cuối (6.3), UC-3 (6.4), UC-10 (6.5), UC-8 (6.6). UC-11 giữ nguyên ở 6.2 |
| **1.4** | Lấp các khoảng trống trước khi implement: endpoint tra cứu tài khoản cho nhân viên (§7, §6.4), mã `FLAG_ALREADY_REVIEWED` (§7.1), key `cfg:risk:latest` (§9), ghi chú sự kiện không phát ở v1 (§10), tạo dòng `users` và tài khoản nhân viên (§12) |
| **1.5** | Đồng bộ với ADR-08 mới: chi phí fraud (§15.5), dòng ADR-08 ở bảng ADR, thêm `GET /v1/operator/fraud-flags/{transferId}` vào bảng API (§7) |
| **1.6** | Chốt toàn bộ giả định: viết ADR-01…07, 09…12 và chuyển 13 ADR sang Accepted. Task ECS ở public subnet (§13, ADR-10); Redis node cố định (§9, ADR-12); `TransferRejected` không phát ở v1, `occurredAt = transfers.created_at` (§10); tham số SQS và relay (§10); vai trò từ `cognito:groups`, xác thực local (§12); health check ALB và worker (§4, §13.3); SLO chính thức kèm ngưỡng alarm (§14); câu hỏi mở chuyển thành bảng kết luận (§20) |
| **1.7** | Thêm quy tắc §6.1: `TRANSFER` vào tài khoản SYSTEM bị từ chối `ACCOUNT_NOT_ACTIVE`, từ tài khoản SYSTEM thì không qua được kiểm tra sở hữu (404 kèm `DENIED`) |
| **1.8** | Đồng bộ với code trên `main` `aeee9c9` (CHORE-20261107-repo-audit): dòng Status ghi module đã có code, Owner là Dev; ghi ADR-14 Proposed ở bảng thuộc tính và §18; thêm `GET /v1/identity/me` vào §7; §5 ghi chú sơ đồ là kiến trúc đích, relay và notification chưa có code |
| **1.9** | DBS-82: sync guard tách thành `SyncGuardService.checkGuards`; thứ tự lý do từ chối ở §6.1 và bảng API `/v1/transfers` đổi cho khớp BRD (ACTIVE → hạn mức lần → hạn mức ngày → đủ số dư), trước đó §6.1 ghi "đủ số dư" trước hạn mức |
| **1.10** | DBS-87: hợp đồng UC-6 (`/v1/accounts/{id}/transactions`: cursor, bộ lọc, chỉ lệnh hoàn tất) và UC-7 (`/v1/transfers/{id}`: người gửi/nhận, REJECTED không lộ đích) trong bảng API §7 |
| **1.11** | DBS-88: hợp đồng `GET /v1/operator/accounts` (tham số `q`, 4 trường, audit bằng vân tay) ở §7; sơ đồ UC-3 (§6.4) ghi rõ nội dung audit |
| **1.12** | DBS-89 & CHORE-20261108: R-1 (§9.1) ghi rõ khóa theo phút, thứ tự middleware/guard, `TRUST_PROXY_HOPS`, `rate_limited_total`; bảng API `POST /v1/transfers` có 429; chấp nhận ADR-14 (bỏ hướng ONNX `v3` của ADR-08, chuyển sang `R1–R6` + API AI ngoài tiến trình) |
| **1.13** | Kế hoạch UI chặng A: số tài khoản 12 chữ số, `GET /v1/accounts/lookup` (mã `ACCOUNT_NOT_FOUND`, giới hạn riêng 20/khách/phút), thêm trường số tài khoản vào view tài khoản, lịch sử và trạng thái lệnh (bảng API §7 và §7.1) |
| **1.14** | Kế hoạch UI chặng B: `GET /v1/notifications` cho khách (bảng API §7); `dbs_api` đọc được `notification_log`, index `(user_id, occurred_at, id)` |
| **1.15** | Kế hoạch UI chặng H: khối Web client (file tĩnh, không service mới) ở C4 mức 2 theo [ADR-15](adr/0015-web-frontend.md) |
| **1.16** | Giao diện v2 chặng 1: thông báo có chi tiết giao dịch, bộ lọc, đã đọc; thêm `POST /v1/notifications/read` (bảng API §7) |
| **1.17** | Giao diện v2 chặng 2: hạn mức còn lại, tổng tiền vào ra, người nhận gần đây, lọc chiều ở lịch sử (bảng API §7) |
| **1.18** | Giao diện v2 chặng 3: cờ gian lận có số tiền, tên và số tài khoản hai bên; thêm `GET /v1/operator/fraud-flags/summary` (bảng API §7) |
| **1.19** | Đối chiếu với ADR-17…21 (2026-12-06): §15 viết lại cho một điểm 0–100 ở ba mốc; container `worker-graph` + Neo4j (§4); §6.3, §6.5, §7 bỏ luật R1–R6; §14 đếm lại alarm (21 trên dashboard thay cho 22); §18 đủ 21 ADR |
