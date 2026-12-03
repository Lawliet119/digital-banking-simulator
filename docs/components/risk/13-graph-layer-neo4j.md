# Lớp đồ thị (Neo4j), chặng G1: Docker, schema và bộ nạp

> **Status:** Implemented (chặng G1; chặng G0 xem [`12-graph-layer-g0.md`](12-graph-layer-g0.md))

Chặng G1 dựng hạ tầng cục bộ Neo4j 5 Community, schema/index, bộ nạp hàng loạt từ `edges.csv` và bộ nạp lại (`reload`) phân trang theo khóa từ view `v_graph_edges` của PostgreSQL. Lớp đồ thị vẫn nằm ngoài đường chuyển tiền; khi `NEO4J_URI` để trống, toàn bộ hệ thống chạy bình thường mà không chạm Neo4j.

## Thành phần

| Thành phần | Đường dẫn | Vai trò |
|---|---|---|
| Docker Compose (profile `graph`) | `docker-compose.yml` | Bật Neo4j 5.26 Community cục bộ (`docker compose --profile graph up -d neo4j`) |
| Cấu hình môi trường | `backend/src/config/neo4j.config.ts`, `validation.schema.ts` | Biến `NEO4J_URI` (tùy chọn), `NEO4J_USER`, `NEO4J_PASSWORD`, `NEO4J_DATABASE` |
| Client Bolt | `backend/src/modules/risk/graph/neo4j/neo4j-client.ts` | Kết nối `neo4j-driver`, giữ nguyên số nguyên 64-bit không mất độ chính xác |
| Schema DDL | `backend/src/modules/risk/graph/neo4j/neo4j-schema.ts` | Ràng buộc duy nhất `Account.id`, index `SENT.transferId` và `SENT.at` (chạy lặp idempotent) |
| Bộ nạp | `backend/src/modules/risk/graph/neo4j/neo4j-loader.ts` | Nạp luồng `edges.csv`, nạp lại từ `v_graph_edges` phân trang khóa `(at_ms, transfer_id)` (không `OFFSET`), đối chiếu đếm cạnh |
| Lệnh CLI | `backend/src/scripts/graph-load.ts` (`npm run graph:load`) | Chạy `--csv <edges.csv>` hoặc `--reload` |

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
