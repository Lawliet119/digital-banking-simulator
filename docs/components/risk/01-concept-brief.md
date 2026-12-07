# risk — Concept Brief

> **Status:** Accepted · **Owner:** #4 · Cập nhật 2026-12-07 theo [ADR-21](../../adr/0021-one-score.md): một điểm 0–100 do model chấm ở ba mốc. Các bản trước (sáu luật `R1–R6`, API AI ngoài, chạy bóng) là lịch sử, xem [ADR-08](../../adr/0008-fraud-detection-architecture.md), [ADR-14](../../adr/0014-fraud-rules-external-ai.md), [ADR-16](../../adr/0016-rules-only-scoring.md), [ADR-19](../../adr/0019-ml-risk-scoring.md), [ADR-20](../../adr/0020-one-model-three-marks.md).

## Component

| | |
|---|---|
| **Slug** | `risk` |
| **Loại** | 🟠 Supporting · module backend (phần AI/Data) |
| **Chạy ở** | `api` (review cờ, đồ thị, cấu hình) **và** `worker` (chấm điểm t=0) **và** `worker-graph` (đồ thị, chấm lại mốc 24 giờ và 168 giờ) |
| **Use case / NFR** | UC-9, UC-10, UC-11 (khóa đường dây), UC-12; NFR-FRD-01…03 |
| **Sở hữu bảng** | `risk_rule_sets`, `risk_decisions`, `fraud_flags`, `delayed_risk_scores`, `graph_alerts`, `graph_alert_reviews`; `fraud_rule_hits` chỉ còn dữ liệu cũ |
| **Task trong roadmap** | Xem bảng task trên board và [docs/features](../../features/README.md) |

## Vấn đề

Giao dịch đáng ngờ chỉ được phát hiện qua báo cáo hôm sau, lúc tiền đã đi xa (P-5 trong docs/BRD.md); báo nhầm lại gây hại thật cho khách.

## Ý tưởng

- Sau mỗi giao dịch chuyển tiền hoàn tất (`TransferCompleted`), worker chấm **một điểm 0–100** bằng model `lgbm-v5-20261205-s20261206` chạy trong tiến trình (28 cột đặc trưng); từ 50 là cờ, từ 80 là mức Cao. Model chấm lại ở mốc 24 giờ và 168 giờ khi đã có thêm đặc trưng đồ thị (Neo4j, ở `worker-graph`); cùng ngưỡng cho ba mốc.
- Cấu hình bất biến theo phiên bản (`risk_rule_sets`, hiện là phiên bản 7, `model_only`): model, ngưỡng, mốc. Không còn luật cứng, không còn dịch vụ AI ngoài, dữ liệu giao dịch không rời hệ thống.
- Đặc trưng đọc online từ view `v_transfer_facts` (SQL là nguồn chính) kết hợp ảnh chụp trong sự kiện; điểm kèm ba lý do chính (nhãn tiếng Việt) và điểm từng mốc làm giải thích.
- Hệ thống chỉ gắn cờ (`OPEN`); chỉ nhân viên vận hành review và quyết định khóa tài khoản, từng tài khoản hoặc cả đường dây ở màn đồ thị. Khách hàng không bao giờ thấy cờ (BR-13).
- Mỗi cờ ghi nguồn `MODEL`, mốc đã mở (`ml_mark_hours` 0, 24, 168) và phiên bản cấu hình đã dùng.

## Quyết định liên quan (Accepted)

- [ADR-21](../../adr/0021-one-score.md): một điểm 0–100, bỏ sáu luật và ba model cũ, bộ luật v7. Thay [ADR-20](../../adr/0020-one-model-three-marks.md) (một model ba mốc, luật vẫn quyết định). [ADR-19](../../adr/0019-ml-risk-scoring.md) ghi NO-GO của model đầu tiên (21,39 cờ trên 1.000, ngưỡng 20) và là lý do cần lớp đồ thị.
- [ADR-12](../../adr/0012-redis-valkey-node.md): Redis cache chỉ số phiên bản cấu hình; đặc trưng đọc SQL vì thứ tự giao sự kiện không bảo đảm đủ dữ kiện đã commit.
- [ADR-13](../../adr/0013-one-app-app-role.md): `worker-graph` là cùng image với `WORKER_JOBS=graph`, đúng một task vì mỗi task có đồ thị riêng.

## Ngoài phạm vi (v1)

- Chặn đồng bộ giao dịch vì "đáng ngờ" hoặc giữ tiền chờ duyệt (`HELD`).
- Tự động khóa tài khoản hoặc tự động đảo giao dịch (`REVERSAL`).
- Dữ liệu thiết bị, IP, vị trí địa lý.
- Huấn luyện lại model tự động từ dữ liệu trong DB (hoãn 2026-12-04; model huấn luyện ngoài và đóng gói theo image).
- Dịch vụ AI bên ngoài.

## Liên kết

- Thiết kế cấp hệ thống: [docs/03](../../03_HIGH_LEVEL_ARCHITECTURE.md) — §15 Kiến trúc phát hiện gian lận; §9 Redis; §10 Outbox và event.
- Nghiệp vụ, yêu cầu và mô hình miền: [docs/BRD.md](../../BRD.md).
- Quy tắc code và những điều phải giữ: [`backend/src/modules/risk/README.md`](../../../backend/src/modules/risk/README.md).
- Thiết kế chi tiết của module: [`02-architecture.md`](02-architecture.md).
- Số đo và đánh giá hiện hành: [báo cáo kỹ thuật](../../deliverables/technical-report.md), [báo cáo 11](../load-tests/11-ket-qua-do-tai-v2-2026-12-06.md).
- Lịch sử thí nghiệm: các tài liệu đánh số cùng thư mục (`04`…`15`) và [`FRAUD_DETECTION_GUIDE.md`](FRAUD_DETECTION_GUIDE.md); chúng mô tả hướng đã đi qua, không phải thiết kế hiện hành.
