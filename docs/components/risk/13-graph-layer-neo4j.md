# Lớp đồ thị (Neo4j), chặng G1–G5: Docker, nạp dữ liệu, 5 đặc trưng, cảnh báo, đồng bộ và chấm điểm trễ 24 giờ

> **Status:** Implemented (chặng G1–G5; chặng G0 xem [`12-graph-layer-g0.md`](12-graph-layer-g0.md))

> **Cập nhật 2026-12-05 ([ADR-21](../../adr/0021-one-score.md)):** lớp đồ thị vẫn cung cấp 5 đặc trưng, nhưng người dùng của chúng nay là model một điểm chấm ở t=0 (đồ thị `NaN`), 24 giờ và 168 giờ; phần «chấm điểm trễ 24 giờ» bên dưới là mô tả của chặng G5 (một mốc, model `lgbm-v2`, chạy bóng). Hiện hành: [15-delayed-ml-flags](15-delayed-ml-flags.md).

Chặng G1 dựng hạ tầng cục bộ Neo4j 5 Community, schema/index, bộ nạp hàng loạt từ `edges.csv` và bộ nạp lại (`reload`) phân trang theo khóa từ view `v_graph_edges` của PostgreSQL. Chặng G2 cài đặt đủ 5 đặc trưng đồ thị bằng Cypher ở chế độ batch (`queries.csv` → `features.csv`), khớp từng byte với `docs/components/risk/graph-sample/expected.csv`. Chặng G3 cài đặt 3 luật cảnh báo bảo thủ (`LAYERING_CYCLE` = 80, `SMURF_GATHER` = 70, `PASS_THROUGH` = 40) cùng bản đối chiếu trong bộ nhớ, bảo đảm 0 cảnh báo trên `HN_FAMILY_LOOP` và 150 cạnh nhiễu nền, kèm lệnh đo tốc độ `graph:bench`. Chặng G4 bổ sung hàng đợi `graph-events`, consumer `graph-sync`, bảng `graph_alert_reviews` chỉ-thêm và API cho nhân viên. Chặng G5 hoàn thiện chế độ online (`GraphFeatureService`, p95 < 1 giây) và công việc chấm điểm trễ mốc 24 giờ (`DelayedGraphScoringService`) ghi vào `graph_features` và bảng chỉ-thêm `delayed_risk_scores` mà không sửa `risk_decisions` hay `fraud_flags`. Lớp đồ thị vẫn nằm ngoài đường chuyển tiền; khi `NEO4J_URI` để trống, toàn bộ hệ thống chạy bình thường mà không chạm Neo4j.

## Thành phần

| Thành phần | Đường dẫn | Vai trò |
|---|---|---|
| Docker Compose (profile `graph`) | `docker-compose.yml` | Bật Neo4j 5.26 Community cục bộ (`docker compose --profile graph up -d neo4j`) |
| Cấu hình môi trường | `backend/src/config/neo4j.config.ts`, `validation.schema.ts` | Biến `NEO4J_URI` (tùy chọn), `NEO4J_USER`, `NEO4J_PASSWORD`, `NEO4J_DATABASE` |
| Client Bolt | `backend/src/modules/risk/graph/neo4j/neo4j-client.ts` | Kết nối `neo4j-driver`, giữ nguyên số nguyên 64-bit không mất độ chính xác |
| Schema DDL | `backend/src/modules/risk/graph/neo4j/neo4j-schema.ts` | Ràng buộc duy nhất `Account.id`, index `SENT.transferId` và `SENT.at` (chạy lặp idempotent) |
| Bộ nạp (G1) | `backend/src/modules/risk/graph/neo4j/neo4j-loader.ts` | Nạp luồng `edges.csv`, nạp lại từ `v_graph_edges` phân trang khóa `(at_ms, transfer_id)` (không `OFFSET`), đối chiếu đếm cạnh |
| Lệnh nạp CLI (G1) | `backend/src/scripts/graph-load.ts` (`npm run graph:load`) | Chạy `--csv <edges.csv>` hoặc `--reload` |
| Năm đặc trưng Cypher (G2) | `backend/src/modules/risk/graph/neo4j/neo4j-features.ts` | Truy vấn gộp 5 đặc trưng theo lô (`UNWIND` + `CALL {}`), cửa sổ 7 ngày, thứ tự `(at, transferId)`, so 1% bằng số nguyên 64-bit |
| Lệnh batch CLI (G2) | `backend/src/scripts/graph-features.ts` (`npm run graph:features`) | Chạy luồng `--queries <queries.csv> --output <features.csv>` |
| Ba luật cảnh báo (G3) | `backend/src/modules/risk/graph/graph-alerts.ts`, `neo4j/neo4j-alerts.ts` | `LAYERING_CYCLE` (80), `SMURF_GATHER` (70), `PASS_THROUGH` (40); điểm cố định theo mẫu chỉ dùng để xếp và gộp cảnh báo trong worker, cột `graph_alerts.score` vẫn ghi, nhưng API và giao diện không còn trả hay hiện (ML M10: điểm duy nhất là điểm model); cả quét toàn đồ thị và quét tăng dần theo 1 giao dịch cho G4 |
| Lệnh benchmark CLI (G3) | `backend/src/scripts/graph-bench.ts` (`npm run graph:bench`) | Đo tốc độ batch (mục tiêu ≥ 100 tx/s) và đếm cảnh báo theo mẫu |
| Đồng bộ liên tục (G4) | `backend/src/modules/risk/graph/graph-sync.consumer.ts`, `infra/local/elasticmq.conf` | Hàng đợi `graph-events` + DLQ, consumer `graph-sync` đọc qua `v_graph_edges`, nạp `MERGE` vào Neo4j và ghi cảnh báo vào `graph_alerts` |
| Xử lý cảnh báo chỉ-thêm (G4) | migration `1795000028000-AddGraphAlertReviews`, `graph-alerts-http.*` | Bảng `graph_alert_reviews` chỉ-thêm giữ nguyên `graph_alerts`; API `GET /v1/operator/graph-alerts` và `POST /v1/operator/graph-alerts/{alertId}/review`; `GET …/{alertId}/lock-preview` cho form khóa đường dây (BL-469) |
| Đặc trưng online (G5) | `backend/src/modules/risk/graph/graph-feature.service.ts` | Tính 5 đặc trưng trực tuyến cho 1 giao dịch hoặc theo lô, đo độ trễ (`risk_graph_feature_ms`, mục tiêu p95 < 1 giây) và ghi idempotent vào `graph_features` |
| Chấm điểm trễ mốc 24 giờ (G5) | `delayed-graph-scoring.service.ts`, migration `1795000029000-AddDelayedRiskScores` | Quét định kỳ trong worker các giao dịch ≥ 24 giờ qua `v_graph_edges`, tính `graph_features` tại `t + 24h`, gọi scorer 20 đặc trưng (M7) ghi bóng vào `delayed_risk_scores` chỉ-thêm |

## Tách worker và Neo4j (BL-460)

Một image, hai service worker, chọn việc bằng `WORKER_JOBS` (`backend/src/common/app-role/app-role.ts`, `runsJob()`):

| Service | `WORKER_JOBS` | Việc | Số task |
|---|---|---|---|
| `worker` | `core` | outbox relay, chấm điểm rủi ro, thông báo, đối soát sổ cái, ghi có trễ | tự co giãn 2–4 (`worker_max_count`) |
| `worker-graph` | `graph` | graph-sync, chấm lại ở mốc 24 giờ và 168 giờ, gauge `graph_delayed_oldest_due_age_seconds`; Neo4j là container phụ chỉ nghe loopback | đúng 1 (mỗi task có một đồ thị riêng) |

- **Bật.** `graph_enabled = true` thêm service `worker-graph`. Cỡ task theo `worker_graph_profile`: `standard` (1 vCPU / 3 GB), `large` (2 / 6) hoặc `xlarge` (4 vCPU / 12 GB, Neo4j heap 4g, page cache 2g). Cỡ task `worker`: `worker_cpu`, `worker_memory`.
- **Biến môi trường.**
  - `SQS_GRAPH_QUEUE_URL` có ở **cả hai** service: relay nằm trong job `core` và chỉ gửi bản sao vào hàng đồ thị khi biến này có. Thiếu nó ở `worker` thì đồ thị ngừng nhận cạnh mà không lỗi nào báo.
  - `NEO4J_URI`, mốc chấm lại và `NEO4J_READ_TIMEOUT_MS` chỉ có ở `worker-graph`.
  - `worker-graph` vẫn cần hai URL hàng đợi `risk` và `notification` vì Joi bắt buộc chúng với mọi `APP_ROLE=worker`.
- **Trần kết nối RDS** tính thêm một task `worker-graph`.
- **Deploy.** `deploy.sh` lăn `worker-graph` sau `worker` bằng cùng hàm và cùng bước kiểm không còn task cũ (BL-188). `DEPLOY_WORKER_GRAPH=0` chỉ bỏ bước này. Quyền deploy thêm service và family `dbs-worker-graph` (`base/deploy_role.tf`).
- **Alarm.** `dbs-dev-graph-delayed-due-age` chỉ có số đo từ `worker-graph`; dashboard `dbs-dev-infra` vẽ CPU và bộ nhớ của service này.
- **Kiểm cục bộ.** Với `APP_ROLE=worker`, `WORKER_JOBS=graph` chỉ chạy `GraphSyncConsumer` và `DelayedGraphScoringService`; `WORKER_JOBS=core` chạy relay, chấm điểm, thông báo và đối soát; không đặt thì chạy cả hai.

## Lưu ý Neo4j Community Edition

Neo4j 5 Community chỉ hỗ trợ ràng buộc duy nhất trên nút (`Account.id`), không hỗ trợ relationship uniqueness constraint (tính năng Enterprise). Do đó cạnh `:SENT` dùng index `sent_transfer_id_idx` kết hợp `MERGE (s)-[e:SENT {transferId: row.transferId}]->(r)` để đảm bảo nạp lặp nhiều lần không tạo cạnh trùng. Không có trường định danh nào (không `customer_id`, họ tên, CCCD) được ghi vào Neo4j.

## Chạy thử cục bộ

```bash
docker compose --profile graph up -d neo4j
cd backend
NEO4J_URI=bolt://localhost:7687 NEO4J_USER=neo4j NEO4J_PASSWORD=neo4j_local_only \
  npm run graph:load -- --csv ../docs/components/risk/graph-sample/edges.csv --clear
```

## Kiểm tra

- **Unit (`unit`):** `neo4j-loader.spec.ts`, `neo4j-features.spec.ts`, `graph-alerts.spec.ts`, `graph-bench.spec.ts`, `graph-sync.consumer.spec.ts`, `graph-alerts-http.service.spec.ts`, `graph-feature.service.spec.ts`, `delayed-graph-scoring.service.spec.ts`, `neo4j.config.spec.ts`.
- **Tích hợp thật (`e2e` trên CI):** `graph-g1-loader.services-spec.ts` (G1), `graph-g2-features.services-spec.ts` (G2, khớp 100% `expected.csv`), `graph-g3-alerts.services-spec.ts` (G3, 0 cảnh báo trên `HN_FAMILY_LOOP`), `graph-g4-sync.services-spec.ts` (G4, đồng bộ & cách ly lỗi AC #7), `graph-g5-online.services-spec.ts` (G5, online p95 < 1 giây AC #6 và chấm điểm trễ 24 giờ).

## Chạy trên AWS dev và tự phục hồi (2026-12-04)

- Neo4j là container phụ trong task worker (`graph_enabled = true` ở stack `session`), chỉ nghe `127.0.0.1`, không volume. Vì mỗi task có đồ thị riêng nên chỉ chạy một worker.
- Neo4j trống hoặc thiếu giao dịch thì worker tự nạp lại từ `v_graph_edges`. Cảnh báo của những giao dịch xảy ra lúc Neo4j chết không được dò lại.
- Relay gửi `graph-events` sau hai queue chính. Gửi lỗi thì chỉ ghi cảnh báo, không giữ sự kiện lại.
- `GRAPH_DELAYED_MARK_MS` đổi mốc chấm ML (mặc định 24 giờ, production không cho đổi). Model được huấn luyện ở mốc 24 giờ, nên mốc ngắn chỉ để demo.

## Đồ thị dày làm truy vấn không dừng (BL-458, đo cục bộ 2026-12-05)

Đợt đo tải 04/12 dùng ba khách chuyển vòng A → B → C → A, 24 lệnh/giây. Sau vài phút đồ thị có hàng chục nghìn cạnh song song giữa ba đỉnh, và worker đứng ở đúng 50 % CPU (một trong hai vCPU) trong khoảng 15 phút mà không ghi gì.

`backend/scripts/measure-dense-graph.ts` dựng lại hai đồ thị trên một Neo4j 5.26 dùng một lần (Docker, heap 1 GB, page cache 512 MB) rồi đo truy vấn đặc trưng ở mốc 24 giờ và ba truy vấn luật cảnh báo trên 5 đến 20 giao dịch mới nhất:

| Đồ thị | Số cạnh | Đặc trưng ở mốc 24 giờ (p50 / p95) | Luật cảnh báo (p50 / p95) | Quá giờ |
|---|---:|---|---|---:|
| `ring3` (3 khách, như 04/12), giới hạn 2 s | 200 | 3.453 ms (đã bị dừng) | 2.547 ms (đã bị dừng) | 5/5 |
| `ring3`, giới hạn 2 s | 1.000 | 2.545 ms | 3.453 ms | 5/5 |
| `ring3`, giới hạn 2 s | 3.000 | 3.448 ms | 2.549 ms | 5/5 |
| `population` (8.000 khách, mỗi khách 4 người nhận) | 10.000 | 52 / 56 ms | 52 / 55 ms | 0/20 |
| `population` | 50.000 | 58 / 67 ms | 52 / 105 ms | 0/20 |
| `population` | 100.000 | 248 / 273 ms | 60 / 69 ms | 0/20 |

- **Ba khách.** Chỉ 200 cạnh đã đủ để một truy vấn chạy quá 2 giây. Luật chu trình dùng đường đi độ dài 3–5 cạnh, nên số đường đi có thể tăng theo lũy thừa của số cạnh song song giữa ba đỉnh (đây là suy ra từ truy vấn, chưa đo riêng). Ở 2.000 và 10.000 cạnh với giới hạn 10 s, mỗi truy vấn đều chạm giới hạn nên lượt đo 20 giao dịch không xong trong 300 s và bị dừng; chưa có số p50 cho hai cỡ này.
- **Dân số thật.** Cùng số cạnh nhưng trải trên 8.000 khách thì mỗi truy vấn chỉ mất khoảng 50–270 ms. Truy vấn đặc trưng chậm dần theo số cạnh (52 → 248 ms từ 10.000 đến 100.000 cạnh), cần theo dõi ở quy mô lớn hơn.
- **Hệ quả với kế hoạch.**
  - Lượt đo 04/12 là ca xấu nhất do chính mô hình tải cũ tạo ra, không đại diện cho dữ liệu thật.
  - Giới hạn thời gian của BL-458 chặn được ca đó. Gom cạnh song song (mục 7.5 của bàn giao) vẫn đáng làm cho trường hợp một cặp tài khoản chuyển cho nhau rất nhiều lần.
- **Giới hạn của phép đo.** Máy cục bộ, không cạnh tranh CPU với worker; 5 mẫu mỗi dòng của `ring3` vì mỗi mẫu chạm giới hạn thời gian; số đo AWS nằm ở báo cáo 11.

### Truy vấn mule song song trên cạnh song song (BL-458, 7.5 một phần, đo cục bộ 2026-12-05)

Hai hình dạng thêm vào `measure-dense-graph.ts` cho kịch bản KB-04 và KB-04b: `pair` (một nguồn chuyển cho một đích, 24 lệnh/giây, như KB-04b) và `hotmerchant` (8.000 khách trả một tài khoản thương nhân, thương nhân gom về một tài khoản mỗi 50 giao dịch). Giới hạn 10 s, 20 mẫu là các giao dịch mới nhất.

| Đồ thị | Số cạnh | Đặc trưng ở mốc 24 giờ (p50 / p95), **trước** | **Sau** | Quá giờ trước → sau |
|---|---:|---|---|---:|
| `pair` | 5.000 | 2.429 / 10.523 ms | 53 / 90 ms | 2/20 → 0/20 |
| `pair` | 20.000 | 10.488 / 11.394 ms | 65 / 79 ms | 20/20 → 0/20 |
| `hotmerchant` | 20.000 | 93 / 110 ms | 51 / 55 ms | 0/20 → 0/20 |
| `population` | 20.000 | không đo trước | 49 / 51 ms | 0/20 |

- **Thủ phạm là truy vấn mule song song, không phải chu trình hay lan tỏa.** Với `pair` 20.000 cạnh, chạy riêng từng truy vấn cho thấy dwell 2,6 s, chu trình 3,5 s, lan tỏa 2,4 s (đã gồm thời gian mở `cypher-shell`, chưa tách riêng), còn mule song song 44 s. `PROFILE` cho thấy 200 triệu lượt truy cập cơ sở dữ liệu: với mỗi trong 20.000 cạnh `S → M`, kế hoạch quét theo khoảng chỉ mục `SENT(at)` qua mọi cạnh có thời điểm lớn hơn `a.at` rồi mới lọc theo `M`.
- **Cách sửa.** Gom các cạnh `S → M` của cùng một `M` (`collect(a)`), mở các cạnh ra khỏi `M` đúng một lần, rồi kiểm điều kiện thứ tự và 24 giờ bằng `any(a IN ins ...)`. `b.at + 0 <= asOf` giữ chỉ mục khoảng ngoài kế hoạch. Ý nghĩa đặc trưng không đổi: đếm `M` phân biệt theo từng `D`, lấy số lớn nhất, giữ khi ≥ 2.
- **Kiểm giá trị không đổi.** `TC-458-20..22` (`backend/test/services/graph-g2-parallel-edges.services-spec.ts`) so Cypher với bộ tham chiếu trong bộ nhớ (`GraphIndex`) trên đồ thị có cạnh song song và nhiều cạnh cùng mili giây, cả hai mốc 24 và 168 giờ, và đòi có ít nhất 4 dòng có mule > 0 để phép so không rỗng. `TC-G2-01..04`, `TC-G3-01..03`, `TC-G4`, `TC-G5` và `TC-M7-01` vẫn xanh trên Neo4j thật.
- **Còn lại, chưa làm.** `ring3` (ba khách chuyển vòng) vẫn vượt giới hạn ở truy vấn chu trình `[:SENT*1..5]`, nên 7.5 chưa xong. Hình dạng này đại diện cho mô hình tải cũ, không phải KB-04 hay KB-04b; chạy lại `ring3` sau thay đổi này chưa xong trong 200 s.
- **Giới hạn của phép đo.** Máy cục bộ, một Neo4j dùng một lần, mẫu 20 giao dịch, chưa chạy trên AWS. `hotmerchant` có một lần luật cảnh báo quá giờ ở 20.000 cạnh (1/20, 10,4 s) cả trước và sau thay đổi; truy vấn luật cảnh báo chưa được sửa.
