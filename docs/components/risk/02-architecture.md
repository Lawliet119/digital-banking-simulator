# risk — Architecture

> **Trạng thái:** theo [ADR-21](../../adr/0021-one-score.md) (Accepted 2026-12-05): một điểm 0–100 do model chấm ở ba mốc. Bản viết lại ngày 2026-12-07 cho khớp mã sau ML M10; các bản trước (sáu luật R1–R6, API AI ngoài, chạy bóng) nằm ở [ADR-08](../../adr/0008-fraud-detection-architecture.md), [ADR-14](../../adr/0014-fraud-rules-external-ai.md), [ADR-16](../../adr/0016-rules-only-scoring.md), [ADR-19](../../adr/0019-ml-risk-scoring.md), [ADR-20](../../adr/0020-one-model-three-marks.md) và các tài liệu đánh số cùng thư mục (lịch sử thí nghiệm, không phải thiết kế hiện hành). Quy tắc code phải giữ: [`backend/src/modules/risk/README.md`](../../../backend/src/modules/risk/README.md).

## 1. Cấu trúc

| Thành phần | Chạy ở | Trách nhiệm |
|---|---|---|
| `RiskWorkerModule`, `RiskScoringConsumer` | `worker` (`WORKER_JOBS=core`) | Nhận `TransferCompleted` qua `risk-events`; dedup, chấm mốc t=0, lưu một quyết định bất biến, cờ và audit trong một transaction; không chặn giao dịch đã hoàn tất |
| `OnlineFeatureProvider`, `TransferFacts` | worker | Đọc đặc trưng từ view `v_transfer_facts` theo event-time mili giây (SQL là nguồn chính, không tin bộ đếm Redis), kết hợp ảnh chụp trong sự kiện (`fromBalanceBefore`, `fromAccountCreatedAt`) |
| `ml/ml-features.ts`, `ml/one-score.ts` (`scoreAtMark`), `MlModelRegistry` | worker và `worker-graph` | Ghép 28 cột, chạy model `lgbm-v5-20261205-s20261206` (suy luận TypeScript trong tiến trình), trả một điểm 0–100, mức, xác suất và ba cột đóng góp mạnh nhất (nhãn tiếng Việt, `ml/explain.ts`) |
| `RuleSetRepository` | worker, api | Chọn phiên bản lớn nhất trong `risk_rule_sets` (hiện là 7, `model_only`: model, ngưỡng, mốc); cache chỉ số phiên bản ở Redis, lỗi hoặc miss đọc PostgreSQL |
| `GraphSyncConsumer`, `GraphFeatureService`, `DelayedGraphScoringService`, `graph-alerts` | `worker-graph` (`WORKER_JOBS=graph`, đúng 1 task, Neo4j cùng task) | Đồng bộ `graph-events` vào Neo4j; tính đặc trưng đồ thị; chấm lại giao dịch ở mốc 24 giờ và 168 giờ khi đến hạn; sinh cảnh báo đồ thị |
| `FraudHttpModule`, `fraud-http.*` | api/both | List, chi tiết, review cờ cho operator; audit fail-closed; không phục vụ customer |
| `graph-alerts-http.*` | api/both | Danh sách và hồ sơ cảnh báo đồ thị, xem trước và thực hiện kết luận cả đường dây (khóa, bỏ qua, mở lại) |
| `FraudLockListener`, `flag-closing.ts` | api/both | Khóa tài khoản với lý do `CONFIRMED_FRAUD` tự đóng các cờ OPEN liên quan, mỗi cờ một dòng audit `fraud_flag.review` |
| `RiskConfigHttpModule` | api/both | UC-12: đọc và tạo phiên bản cấu hình chấm điểm (admin), danh sách model |

Không còn `ScoringService`, các luật `rules/r1…r6`, `RiskAiService`, `AiGate`, chạy bóng (`ml-shadow`) và ba model cũ: đã xóa ở ML M10, migration và dữ liệu cũ giữ nguyên. Pipeline huấn luyện nằm ngoài ứng dụng (thư mục `ml/`); model đóng gói theo image.

## 2. Dữ liệu

### 2.1 Bảng sở hữu

| Đối tượng | Bất biến chính |
|---|---|
| `risk_rule_sets` | Phiên bản bất biến (chỉ thêm). Phiên bản 1–6 là luật cũ giữ làm lịch sử; phiên bản 7 (`mode: model_only`) mang model, ngưỡng mở cờ 50, ngưỡng mức cao 80 và ba mốc |
| `risk_decisions` | Tối đa một quyết định bất biến mỗi TRANSFER, kể cả điểm thấp; `rule_score` là điểm 0–100, kèm xác suất, ba cột mạnh nhất và `feature_snapshot` (đặc trưng ML và bảy cột thô) |
| `fraud_flags` | Một cờ mỗi giao dịch khi điểm ≥ 50; `source = MODEL`, `ml_mark_hours` ∈ {0, 24, 168}; cờ giữ điểm và mức của chính mốc đã mở nó; review một lần |
| `delayed_risk_scores` | Điểm của từng mốc chấm lại (24 giờ, 168 giờ), cột `score` thêm ở ML M10 |
| `graph_alerts`, `graph_alert_reviews` | Cảnh báo đường dây và kết luận (`REVIEWED`, `DISMISSED`, `REOPENED`), bảng kết luận chỉ-thêm |
| `fraud_rule_hits` | Chỉ còn dữ liệu của cờ cũ (nguồn `RULES`); cờ `MODEL` không ghi bảng này |

### 2.2 Cách chấm

Một model cho cả ba mốc, cùng ngưỡng: điểm < 50 không mở cờ, từ 50 là cờ mức Trung bình, từ 80 là mức Cao. Mốc t=0 chạy ngay ở consumer. Mốc 24 giờ và 168 giờ chạy ở `worker-graph` khi giao dịch đến hạn (môi trường demo nén mốc bằng `GRAPH_DELAYED_MARK_MS` và `GRAPH_DELAYED_MARK_168_MS`); mỗi mốc có thể mở một cờ mới và ghi điểm của mốc. Model hoặc đặc trưng lỗi ở t=0 thì ném lỗi: không ghi gì, message thử lại rồi vào DLQ, không có điểm dự phòng.

### 2.3 Truy cập và hiệu năng

Worker đọc `v_transfer_facts`, không đọc trực tiếp bảng chuyển tiền; các cửa sổ tính theo `occurredAt`, SQL aggregate đọc fact đã commit nên kết quả không phụ thuộc thứ tự giao sự kiện. Redis chỉ cache chỉ số phiên bản cấu hình. Số đo hiện hành: thời gian giao dịch → cờ và chấm lại mốc 24 giờ, 168 giờ ở [báo cáo 11](../load-tests/11-ket-qua-do-tai-v2-2026-12-06.md) (chấm lại đạt 100%, độ trễ p95 khoảng 29 giây).

## 3. Interface công khai

### 3.1 Export qua `index.ts`

`RiskWorkerModule` chỉ vào worker/both; API review đăng ký ở api/both. Không module tiền nào gọi trực tiếp `risk`: giao tiếp qua outbox, `risk-events` và `graph-events`.

### 3.2 Sự kiện nhận vào

`risk-events`: `TransferCompleted`, chỉ chấm `TRANSFER`, không chấm `DEPOSIT`. `graph-events`: bản sao `TransferCompleted` cho lớp đồ thị (chỉ khi session bật graph). Sự kiện không hợp lệ hoặc lỗi model/đặc trưng được retry rồi DLQ theo cấu hình queue.

### 3.3 Endpoint HTTP (role `api`, hợp đồng đầy đủ ở [openapi.json](../../deliverables/openapi.json))

| Method và path | Vai trò | Hành vi |
|---|---|---|
| `GET /v1/operator/fraud-flags` | operator | Lọc `review_status`, `level`, `from`/`to`, `source`, `min_amount`/`max_amount`, `q`, `graph_alert` (mã cảnh báo đồ thị); phân trang cursor; audit truy cập |
| `GET /v1/operator/fraud-flags/summary` | operator | Số cờ theo trạng thái review |
| `GET /v1/operator/fraud-flags/:transferId` | operator | Một điểm, mức, nguồn, ba lý do chính (`topFeatures`), điểm từng mốc (`marks[]`, mốc chưa tới là `PENDING`), tối đa 10 movement gần nhất của tài khoản nguồn; audit |
| `POST /v1/operator/fraud-flags/:transferId/review` | operator | `CONFIRMED_FRAUD` hoặc `FALSE_POSITIVE`, ghi chú tùy chọn; lần hai hoặc đua thua trả 409 `FLAG_ALREADY_REVIEWED` |
| `GET /v1/operator/graph-alerts`, `/{alertId}` | operator | Danh sách và hồ sơ cảnh báo đồ thị (nút, cạnh theo thời gian, cờ liên quan) |
| `GET /v1/operator/graph-alerts/{alertId}/lock-preview` | operator | Xem trước «Khóa đường dây»: tài khoản, trạng thái, số cờ sẽ đóng |
| `POST /v1/operator/graph-alerts/{alertId}/review`, `/reopen` | operator | Kết luận một lần (`REVIEWED`, `DISMISSED`); mở lại alert sau khi mở khóa đường dây (BL-474) |
| `GET /v1/admin/risk-config`, `/versions`, `/versions/{version}`, `/ml-models`; `POST /v1/admin/risk-config/versions` | admin | UC-12: đọc, tạo phiên bản cấu hình chấm điểm (audit, một transaction), danh sách model |

Customer và auditor không gọi các endpoint này. Không trả snapshot đầu vào hay ghi chú review. Không phát event review ở v1.

## 4. Luồng nội bộ

### 4.1 Chấm điểm bất đồng bộ (UC-9)

```mermaid
sequenceDiagram
    participant L as Ledger / outbox
    participant Q as SQS risk-events, graph-events
    participant W as Risk worker (core)
    participant G as worker-graph + Neo4j
    participant D as PostgreSQL
    L->>Q: TransferCompleted
    Q->>W: TRANSFER
    W->>D: Dedup; version cấu hình; đặc trưng từ v_transfer_facts
    W->>W: Model chấm một điểm 0-100 (28 cột)
    W->>D: Transaction: claim quyết định, cờ MODEL (điểm ≥ 50) và audit
    W->>Q: Ack sau commit
    Q->>G: Bản sao cho lớp đồ thị
    G->>G: Đến hạn 24 giờ / 168 giờ: đặc trưng đồ thị, model chấm lại
    G->>D: delayed_risk_scores; cờ MODEL ở mốc nếu điểm ≥ 50; cảnh báo đồ thị
```

Chỉ một delivery thắng claim quyết định khi đua. Model hoặc đặc trưng lỗi không ghi quyết định, consumer retry.

### 4.2 Nhân viên review cờ (UC-10) và kết luận đường dây

`UPDATE ... WHERE review_status = 'OPEN'` và `AuditService.record` chạy trong cùng transaction. Cờ không tồn tại trả 404; cờ đã review hoặc đua thua trả 409. Audit ghi người thực hiện và kết luận bằng reason cố định, không ghi ghi chú. «Khóa đường dây» gọi lần lượt khóa từng tài khoản khách của alert (mỗi lệnh khóa `CONFIRMED_FRAUD` tự đóng các cờ OPEN liên quan, mỗi cờ một dòng audit `fraud_flag.review`) rồi chuyển alert sang `REVIEWED`; «Bỏ qua đường dây» chuyển alert sang `DISMISSED` và các cờ mở của đường dây sang `FALSE_POSITIVE`. Khóa với lý do khác `CONFIRMED_FRAUD` thì cờ giữ OPEN.

## 5. Phụ thuộc

- Outbox/SQS chuyển sự kiện; identity xác thực và phân quyền; audit ghi trong transaction; ledger cung cấp truy vấn lịch sử chỉ đọc.
- PostgreSQL lưu facts, quyết định, cờ; Redis chỉ cache chỉ số phiên bản cấu hình; Neo4j (cùng task `worker-graph`) cho đặc trưng đồ thị, không phải nguồn sự thật.
- Không có dịch vụ ngoài nào ở đường chấm điểm.

## 6. Phân quyền

API `dbs_api` đọc quyết định, facts và cờ, cập nhật các cột review được cấp; `dbs_worker` đọc facts qua view và ghi quyết định, cờ, điểm mốc, audit. Operator xem và review; khách không thấy cờ, và khách có tài khoản bị khóa nhận `403 ACCOUNT_SUSPENDED` ở mọi route khách.

## 7. Lỗi và sự cố

| Tình huống | Hành vi |
|---|---|
| Sự kiện trùng | Dedup sớm; claim ở database chặn quyết định, cờ, audit trùng |
| Model hoặc truy vấn đặc trưng lỗi ở t=0 | Không ack, không ghi quyết định; retry rồi DLQ (runbook redrive); không điểm dự phòng |
| Redis cấu hình lỗi | Đọc phiên bản và cấu hình từ PostgreSQL; đặc trưng vẫn đọc SQL |
| Neo4j lỗi hoặc `worker-graph` chết | Mốc 24/168 giờ không chấm; alarm `graph-delayed-due-age` (> 300 giây trong 3 trên 5 phút) báo; giao dịch t=0 không ảnh hưởng |
| Review trùng hoặc audit lỗi | 409 hoặc rollback fail-closed; không ghi đè kết luận |

Số đo và giới hạn đã biết (dữ liệu tổng hợp, một lượt mỗi bài): xem [báo cáo kỹ thuật](../../deliverables/technical-report.md) và [backlog](../../BACKLOG.md).
