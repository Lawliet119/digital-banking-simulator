# Lớp đồ thị (Neo4j), chặng G1–G5: Docker, nạp dữ liệu, 5 đặc trưng, cảnh báo, đồng bộ và chấm điểm trễ 24 giờ

> **Status:** Implemented (chặng G1–G5; chặng G0 xem [`12-graph-layer-g0.md`](12-graph-layer-g0.md))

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
| Ba luật cảnh báo (G3) | `backend/src/modules/risk/graph/graph-alerts.ts`, `neo4j/neo4j-alerts.ts` | `LAYERING_CYCLE` (80), `SMURF_GATHER` (70), `PASS_THROUGH` (40); cả quét toàn đồ thị và quét tăng dần theo 1 giao dịch cho G4 |
| Lệnh benchmark CLI (G3) | `backend/src/scripts/graph-bench.ts` (`npm run graph:bench`) | Đo tốc độ batch (mục tiêu ≥ 100 tx/s) và đếm cảnh báo theo mẫu |
| Đồng bộ liên tục (G4) | `backend/src/modules/risk/graph/graph-sync.consumer.ts`, `infra/local/elasticmq.conf` | Hàng đợi `graph-events` + DLQ, consumer `graph-sync` đọc qua `v_graph_edges`, nạp `MERGE` vào Neo4j và ghi cảnh báo vào `graph_alerts` |
| Xử lý cảnh báo chỉ-thêm (G4) | migration `1795000028000-AddGraphAlertReviews`, `graph-alerts-http.*` | Bảng `graph_alert_reviews` chỉ-thêm giữ nguyên `graph_alerts`; API `GET /v1/operator/graph-alerts` và `POST /v1/operator/graph-alerts/{alertId}/review` |
| Đặc trưng online (G5) | `backend/src/modules/risk/graph/graph-feature.service.ts` | Tính 5 đặc trưng trực tuyến cho 1 giao dịch hoặc theo lô, đo độ trễ (`risk_graph_feature_ms`, mục tiêu p95 < 1 giây) và ghi idempotent vào `graph_features` |
| Chấm điểm trễ mốc 24 giờ (G5) | `delayed-graph-scoring.service.ts`, migration `1795000029000-AddDelayedRiskScores` | Quét định kỳ trong worker các giao dịch ≥ 24 giờ qua `v_graph_edges`, tính `graph_features` tại `t + 24h`, gọi scorer 20 đặc trưng (M7) ghi bóng vào `delayed_risk_scores` chỉ-thêm |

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
