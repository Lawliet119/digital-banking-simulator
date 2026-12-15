# risk 🟠 Supporting (điểm khác biệt) — #4

> **ADR-21 (Accepted, 2026-12-05):** chỉ còn **một điểm 0–100 do model chấm**, ở ba mốc (t=0, 24 giờ, 168 giờ). Sáu luật R1–R6, `ScoringService`, chế độ chạy bóng và ba model cũ đã bị xóa khỏi mã; luật trở thành sáu cột đặc trưng của model. Không gọi dịch vụ AI bên ngoài (ADR-16). Bộ luật 1–6 còn trong bảng `risk_rule_sets` làm lịch sử và bị `parseRuleSet` từ chối.

Chấm điểm: `OnlineFeatureProvider({ facts, perTxLimit })` đọc 5 SELECT từ `v_transfer_facts` theo event-time mili giây (SQL-authoritative, không tin coverage Redis); `ml/ml-features.ts` ghép 28 cột; `ml/one-score.ts` (`scoreAtMark`) chạy model `lgbm-v5-20261205-s20261206` rồi `ml/model-score.ts` đổi xác suất sang điểm 0–100 (cờ mở từ 50, mức HIGH từ 80). Lỗi SQL hoặc model ở t=0 được chuyển tới consumer để retry rồi vào DLQ, không ghi gì. `RuleSetRepository` chỉ cache **chỉ số** phiên bản (`cfg:risk:latest:v2`, chỉ đi tiến) trong Redis; nội dung luôn từ PostgreSQL (BL-208). Chi tiết: [ADR-21](../../../../docs/adr/0021-one-score.md), [chấm lại theo mốc](../../../../docs/components/risk/15-delayed-ml-flags.md).

**DBS-128 offline:** `new OfflineFeatureProvider(facts, perTxLimit)` nhận completed TRANSFER facts bất biến (`id`, `fromAccountId`, `toAccountId`, `createdAt`, `amount`); event phải khớp fact. Cần cấp đầy đủ lịch sử; ID trùng với cùng facts được gộp, khác facts bị từ chối. Provider không đọc nhãn, holdout hay gọi mạng.

Index account/pair, cửa sổ trượt và Fenwick tree cho median bigint: khởi tạo O(n log n), bộ nhớ O(n), extract O(log n). Cửa sổ theo SQL; `toFeatureSnapshot` (`features/feature-snapshot.ts`) dùng allowlist trường của sự kiện. [Bằng chứng DBS-128](../../../../docs/features/DBS-128-offline-features.md) gồm parity tổng hợp và chạy 100k, không chứng minh chất lượng model hay hiệu năng production.

Phát hiện giao dịch đáng ngờ; nhân viên review và quyết định.

|             |                                                                                                                                                             |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Use case    | UC-9 chấm điểm · UC-10 review cờ · UC-12 cấu hình chấm điểm                                                                                                      |
| Chạy ở      | **api** (controller review) **+ worker** (consumer chấm điểm); UC-12: API quản trị cấu hình ở api (`/v1/admin/risk-config`), chưa có giao diện web (BL-235) |
| Sở hữu bảng | `risk_rule_sets`, `risk_decisions`, `fraud_flags`, `delayed_risk_scores` (`fraud_rule_hits` chỉ còn dữ liệu lịch sử)                                         |

Migration DBS-58 tạo ba bảng ban đầu; `1795000037000-AddOneScoreModel` (ML M10) chèn bộ luật v7 (`mode: 'model_only'`), nên DB mới chấm bằng version 7 vì worker đọc version lớn nhất. API operator và worker không thay logic tiền; xem [kiến trúc](../../../../docs/components/risk/02-architecture.md).

## Phải giữ

- **Hệ thống chỉ gắn cờ, không tự khóa tài khoản.** Khách hàng không bao giờ thấy cờ.
- **Điểm của cờ là điểm của chính mốc đã mở nó** (`fraud_flags.source = 'MODEL'`, `ml_mark_hours` 0, 24 hoặc 168). Cờ mở ở t=0 có điểm bằng `risk_decisions.rule_score`; cờ mở ở 24 hoặc 168 giờ giữ điểm của mốc đó (trigger BL-223). Điểm từng mốc nằm ở `delayed_risk_scores.score`. Không có thành phần nào gọi mạng; cấu hình không nhận khối `ai`, `ml`, `delayedMl` hay `rules` mới.
- Mọi cửa sổ thời gian tính theo `occurredAt` của sự kiện, không theo giờ worker. Provider online cắt về mili giây.
- **Tuổi âm:** `fromAccountCreatedAt` sau `occurredAt` (đồng hồ lùi) được coi là tuổi 0 trong `feature_snapshot`, giao dịch vẫn được chấm; schema event không từ chối (BL-184 H8). Kiểm thời gian thực dùng `isRealUtcTime` của `@common/events`.
- Cột đặc trưng của luật cũ lấy **ảnh chụp** trong sự kiện (`fromBalanceBefore`, `fromAccountCreatedAt`), không đọc trạng thái hiện tại; chúng được giữ ở `feature_snapshot->'rule'` để chấm lại ở mốc sau (`NaN` lưu `null`).
- Consumer idempotent: ghi `processed_events` cùng transaction với cờ; khóa chính `fraud_flags(transfer_id)` chặn cờ trùng.
- **Consumer chỉ khởi động khi `runsWorkers()`** — instance `api` không bao giờ poll queue.
- Worker chạy bằng DB role `dbs_worker`: đọc giao dịch qua view `v_transfer_facts`, không đọc thẳng `transfers`; ghi decision, cờ/hit, processed event và audit theo grants, chỉ EXECUTE hàm gate.

## API quản trị cấu hình (`RiskConfigHttpModule`)

DBS-160 triển khai API quản trị cấu hình fraud có phiên bản cho `APP_ROLE=api` (`/v1/admin/risk-config`, chỉ vai `admin`):

- `GET /v1/admin/risk-config`: Đọc cấu hình hiện hành mới nhất (`version`, `config`, `createdBy`, `createdAt`).
- `GET /v1/admin/risk-config/versions?limit=50&before=10`: Danh sách phiên bản giảm dần, phân trang con trỏ `before`.
- `GET /v1/admin/risk-config/versions/:version`: Đọc chi tiết một phiên bản bất biến.
- `POST /v1/admin/risk-config/versions`: Tạo phiên bản mới tuần tự hóa qua advisory lock `(20261110, 160)` và ghi `audit_log` (`action: 'risk_config.create'`) nguyên tử trong cùng transaction. Chỉ nhận đúng ba khóa `mode`, `thresholds`, `model`, model phải là một file đóng gói trong bản build, rồi gọi `parseRuleSet`; API và worker dùng chung một bộ kiểm tra, không có danh sách miền giá trị thứ hai (BL-188, BL-208 #4).
- `GET /v1/admin/risk-config/ml-models`: danh mục model đóng gói, model đang chấm (ngưỡng mở cờ và mức cao) và số lần chấm.

## Export công khai (`index.ts`)

Module khác không gọi `risk` nội bộ. Giao tiếp nghiệp vụ qua sự kiện (queue `risk-events`) và HTTP API quản trị (`RiskConfigHttpModule`).

## Danh sách cờ cho giao diện (giao diện v2)

Danh sách và chi tiết cờ trả thêm `amount` (từ `v_transfer_facts`), `fromAccountNumber`, `fromOwnerName`, `toAccountNumber`, `toOwnerName` (qua `AccountHolderReader`). `GET /v1/operator/fraud-flags/summary` đếm cờ theo trạng thái review, audit `fraud_flag.search`. Chỉ vai `operator`; khách vẫn không có đường nào thấy cờ (AC-10.2).
