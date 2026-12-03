# Lớp đồ thị (Neo4j), chặng G1–G3: Docker, schema, bộ nạp, 5 đặc trưng Cypher và 3 luật cảnh báo

> **Status:** Implemented (chặng G1–G3; chặng G0 xem [`12-graph-layer-g0.md`](12-graph-layer-g0.md))

Chặng G1 dựng hạ tầng cục bộ Neo4j 5 Community, schema/index, bộ nạp hàng loạt từ `edges.csv` và bộ nạp lại (`reload`) phân trang theo khóa từ view `v_graph_edges` của PostgreSQL. Chặng G2 cài đặt đủ 5 đặc trưng đồ thị bằng Cypher ở chế độ batch (`queries.csv` → `features.csv`), khớp từng byte với `docs/components/risk/graph-sample/expected.csv`. Chặng G3 cài đặt 3 luật cảnh báo bảo thủ (`LAYERING_CYCLE` = 80, `SMURF_GATHER` = 70, `PASS_THROUGH` = 40) cùng bản đối chiếu trong bộ nhớ, bảo đảm 0 cảnh báo trên `HN_FAMILY_LOOP` và 150 cạnh nhiễu nền, kèm lệnh đo tốc độ `graph:bench`. Lớp đồ thị vẫn nằm ngoài đường chuyển tiền; khi `NEO4J_URI` để trống, toàn bộ hệ thống chạy bình thường mà không chạm Neo4j.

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

- **Unit (`unit`):** `neo4j-loader.spec.ts` (schema DDL, giữ số nguyên 64-bit > 2^53, `UNWIND`/`MERGE`, phân trang khóa không `OFFSET`, báo lỗi lệch đếm, nạp luồng CSV, CLI parser) và `neo4j.config.spec.ts`.
- **Tích hợp thật (`e2e` trên CI):** `backend/test/services/graph-g1-loader.services-spec.ts` chạy trên Neo4j 5.26 Community + PostgreSQL 17 thật (idempotency của schema và `loadEdgesCsv` trên 176 cạnh mẫu, kiểm 0 thuộc tính định danh, `reloadFromPostgres` đúng bộ lọc ca 9 và khớp số cạnh).
