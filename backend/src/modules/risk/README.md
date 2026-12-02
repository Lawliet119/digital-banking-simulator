# risk 🟠 Supporting (điểm khác biệt) — #4

> **ADR-16 (Accepted, 2026-11-28):** chấm điểm chỉ bằng sáu luật R1–R6, không gọi dịch vụ AI bên ngoài (thay ADR-14). `risk_decisions.feature_snapshot` (11 đặc trưng luật đã thấy) được giữ làm dữ liệu cho model tự train sau này.

DBS-59 định nghĩa `RiskRule`/`FeatureProvider`. Sáu luật R1–R6 và `ScoringService` thuần, không gọi DB hay network. `OnlineFeatureProvider({ facts, perTxLimit })` đọc 5 SELECT từ `v_transfer_facts` theo event-time mili giây; R1/R5 aggregate SQL-authoritative, không tin coverage Redis. Lỗi SQL/luật được chuyển tới consumer để retry; R3/R6 dùng snapshot event. `RuleSetRepository` chỉ cache **chỉ số** phiên bản (`cfg:risk:latest:v2`, chỉ đi tiến) trong Redis; nội dung luật luôn từ PostgreSQL (BL-208). Năm SELECT chạy trong một transaction `REPEATABLE READ READ ONLY` (`TransferFacts.snapshot`, một connection, BL-187): chung một snapshot; đo cục bộ hot-account 18.000 fact p95 khoảng 46 ms ở 20 extract/giây, chưa đo trên RDS. Xem [DBS-109](../../../../docs/features/DBS-109-online-feature-provider.md), [DBS-111](../../../../docs/features/DBS-111-risk-scoring-consumer.md) và [regression thứ tự](../../../../docs/features/BUG-20261110-fraud-feature-order.md).

**DBS-128 offline:** `new OfflineFeatureProvider(facts, perTxLimit)` nhận completed TRANSFER facts bất biến (`id`, `fromAccountId`, `toAccountId`, `createdAt`, `amount`); event phải khớp fact. Cần cấp đầy đủ lịch sử; ID trùng với cùng facts được gộp, khác facts bị từ chối. Provider không đọc nhãn, holdout hay gọi mạng.

Index account/pair, cửa sổ trượt và Fenwick tree cho median bigint: khởi tạo O(n log n), bộ nhớ O(n), extract O(log n). Cửa sổ theo SQL; `toFeatureSnapshot` (`features/feature-snapshot.ts`) dùng allowlist 11 trường. [Bằng chứng DBS-128](../../../../docs/features/DBS-128-offline-features.md) gồm parity tổng hợp và chạy 100k, không chứng minh chất lượng model hay hiệu năng production.

Phát hiện giao dịch đáng ngờ; nhân viên review và quyết định.

|             |                                                                                                                                                             |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Use case    | UC-9 chấm điểm · UC-10 review cờ · UC-12 cấu hình luật                                                                                                      |
| Chạy ở      | **api** (controller review) **+ worker** (consumer chấm điểm); UC-12: API quản trị cấu hình ở api (`/v1/admin/risk-config`), chưa có giao diện web (BL-235) |
| Sở hữu bảng | `risk_rule_sets`, `risk_decisions`, `fraud_flags`, `fraud_rule_hits`                                                                                         |

Migration DBS-58 tạo ba bảng ban đầu và seed `rule_only` (version 1); migration `AddRuleSetV4` (ML M0) nạp thêm version 2 = luật đã tune `evaluation/configs/v4.json` (R1 `maxTransfers` 2, trọng số 40; R2 trọng số 5), nên DB mới chấm bằng version 2 vì worker đọc version lớn nhất; RSK-01 thêm decision. API operator và worker có trong nhánh này, không thay logic tiền; xem [kiến trúc](../../../../docs/components/risk/02-architecture.md).

## Phải giữ

- **Hệ thống chỉ gắn cờ, không tự khóa tài khoản.** Khách hàng không bao giờ thấy cờ.
- Điểm của cờ là tổng trọng số các luật trúng (`fraud_flags.score = risk_decisions.rule_score`, trigger BL-223). Không có thành phần nào gọi mạng; cấu hình luật không nhận khối `ai`.
- **Luật là hàm thuần** `evaluate(event, features, params)`: không gọi Redis hay DB. Đặc trưng đến từ `FeatureProvider` (online: SQL; offline: dữ liệu trong bộ nhớ) để dùng cùng code luật.
- Mọi cửa sổ thời gian tính theo `occurredAt` của sự kiện, không theo giờ worker. Provider online cắt về mili giây, nên R4 đầu-cuối có độ phân giải mili giây.
- **Luật tắt chỉ kiểm cấu hình** rồi trả `null`, không kiểm dữ liệu provider hay snapshot (BL-207(a)); tắt luật trong phiên bản mới cứu được consumer khi provider phát dữ liệu hỏng. Luật bật gặp dữ liệu hỏng thì ném lỗi, gồm R4 khi lệnh ngược không strictly trước event.
- **Tuổi âm:** `fromAccountCreatedAt` sau `occurredAt` (đồng hồ lùi) được coi là tuổi 0 ở R3 và trong `feature_snapshot`, giao dịch vẫn được chấm; schema event không từ chối (BL-184 H8). Kiểm thời gian thực dùng `isRealUtcTime` của `@common/events`.
- **Explanation R1–R6** dùng một định dạng chung (`rules/explanation-format.ts`): `20.000.000đ`, thập phân dấu phẩy, mọi phép chia làm tròn xuống.
- R3, R6 dùng **ảnh chụp** trong sự kiện (`fromBalanceBefore`, `fromAccountCreatedAt`), không đọc trạng thái hiện tại.
- Consumer idempotent: ghi `processed_events` cùng transaction với cờ; khóa chính `fraud_flags(transfer_id)` chặn cờ trùng.
- **Consumer chỉ khởi động khi `runsWorkers()`** — instance `api` không bao giờ poll queue.
- Worker chạy bằng DB role `dbs_worker`: đọc giao dịch qua view `v_transfer_facts`, không đọc thẳng `transfers`; ghi decision, cờ/hit, processed event và audit theo grants, chỉ EXECUTE hàm gate.

## API quản trị cấu hình (`RiskConfigHttpModule`)

DBS-160 triển khai API quản trị cấu hình fraud có phiên bản cho `APP_ROLE=api` (`/v1/admin/risk-config`, chỉ vai `admin`):

- `GET /v1/admin/risk-config`: Đọc cấu hình hiện hành mới nhất (`version`, `config`, `createdBy`, `createdAt`).
- `GET /v1/admin/risk-config/versions?limit=50&before=10`: Danh sách phiên bản giảm dần, phân trang con trỏ `before`.
- `GET /v1/admin/risk-config/versions/:version`: Đọc chi tiết một phiên bản bất biến.
- `POST /v1/admin/risk-config/versions`: Tạo phiên bản mới tuần tự hóa qua advisory lock `(20261110, 160)` và ghi `audit_log` (`action: 'risk_config.create'`) nguyên tử trong cùng transaction. Validate nghiêm ngặt khóa của R1–R6 và khối `ai` (nếu có), rồi gọi `parseRuleSet`; `parseRuleSet` hỏi từng luật chấp nhận tham số của nó (`config/rule-params.ts`, cả khi luật tắt), nên API và worker dùng chung một bộ kiểm tra, không có danh sách miền giá trị thứ hai (BL-188, BL-208 #4).

## Export công khai (`index.ts`)

Module khác không gọi `risk` nội bộ. Giao tiếp nghiệp vụ qua sự kiện (queue `risk-events`) và HTTP API quản trị (`RiskConfigHttpModule`).

## Danh sách cờ cho giao diện (giao diện v2)

Danh sách và chi tiết cờ trả thêm `amount` (từ `v_transfer_facts`), `fromAccountNumber`, `fromOwnerName`, `toAccountNumber`, `toOwnerName` (qua `AccountHolderReader`). `GET /v1/operator/fraud-flags/summary` đếm cờ theo trạng thái review, audit `fraud_flag.search`. Chỉ vai `operator`; khách vẫn không có đường nào thấy cờ (AC-10.2).
