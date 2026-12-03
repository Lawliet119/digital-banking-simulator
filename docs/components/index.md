# Components — Mục lục

> **Status:** Draft · **Owner:** cả nhóm · **Verified against code:** một phần; phần code đã có của từng thành phần ghi ở dòng Status của concept brief tương ứng (outbox có writer và relay, notification có consumer ghi log; consumer và scoring của risk chưa có) · **Cập nhật:** 2026-11-07

Mỗi **component** (module code, hạ tầng, bộ dữ liệu, kịch bản test) có một thư mục. Dùng mục lục này để tìm nhanh component nào làm việc gì, rồi mở docs của nó.
Khác biệt giữa component và module: xem [glossary](_shared/glossary.md).

## Business modules (code trong `backend/src/modules/`)

| Component | Purpose | Key features | Owner | Docs |
|---|---|---|---|---|
| **`ledger`** | Nơi duy nhất được đổi số dư: nạp tiền, chuyển tiền, chống trùng, hạn mức, đối soát. | Bút toán kép, một transaction, idempotency theo user, khóa theo thứ tự id, sync guard, lưu REJECTED, đối soát. | Dev | [01](ledger/01-concept-brief.md) |
| **`accounts`** | Hồ sơ khách hàng, tài khoản, trạng thái khóa. | Onboarding, mở tài khoản (tối đa 3), xem số dư, khóa/mở khóa kèm thu hồi phiên, lockForUpdate/applyBalanceChange cho ledger. | Dev | [01](accounts/01-concept-brief.md) |
| **`identity`** | Ai đang gọi và được làm gì: JWT Cognito, vai trò, thu hồi phiên, rate limit. | Verify JWT bằng JWKS, guard theo nhóm customer/operator/auditor/admin, mốc thu hồi phiên, rate limit Redis fail-open. | Dev | [01](identity/01-concept-brief.md) |
| **`risk`** | Phát hiện giao dịch đáng ngờ bằng 6 luật, gắn cờ có giải thích, nhân viên review. | 6 luật R1–R6 hàm thuần, chấm điểm bất đồng bộ, cờ + giải thích, review một lần, cấu hình luật có phiên bản. | #4 | [01](risk/01-concept-brief.md) · [02](risk/02-architecture.md) · [fraud guide](risk/FRAUD_DETECTION_GUIDE.md) · [số đo B0](risk/05-evaluation-b0-baseline.md) · [cổng AI](risk/06-evaluation-ai-gate.md) · [chỉnh luật](risk/07-tuning-rules.md) · [đóng băng cấu hình](risk/09-freeze-rule-config.md) · [đặc trưng ML](risk/10-ml-features.md) · [đánh giá model ML](risk/10-ml-evaluation.md) · [model chạy bóng](risk/11-ml-shadow.md) · [lớp đồ thị G0](risk/12-graph-layer-g0.md) |
| **`audit`** | Nhật ký bất biến: ai làm gì, khi nào, trên đối tượng nào; tra cứu cho kiểm toán viên. | `AuditService.record` trong transaction, fail-closed, chỉ INSERT, tra cứu theo người/hành động/thời gian/correlationId. | Dev | [01](audit/01-concept-brief.md) |
| **`outbox`** | Đưa sự kiện từ bảng outbox ra các queue, ít nhất một lần, kèm khung consumer idempotent. | Relay SKIP LOCKED, bảng định tuyến, mỗi consumer một queue + DLQ, processed_events, event contract. | Dev | [01](outbox/01-concept-brief.md), [Demo 3](../demos/demo-3-failure-recovery.md) |
| **`notification`** | Nhận sự kiện và gửi thông báo; v1 chỉ ghi log (giả lập). | Consumer notification-events, idempotent, retry có backoff, circuit breaker, không lộ lý do gian lận. | Dev | [01](notification/01-concept-brief.md) |
| **`health`** | Probe sức khỏe cho load balancer: `/health/live`, `/health/ready`. | Liveness, readiness kiểm tra PostgreSQL (đã có). Redis báo degraded chứ không down (chưa có, DBS-78). | Dev | [01](health/01-concept-brief.md) |

## Platform (hạ tầng, pipeline, quan sát)

| Component | Purpose | Key features | Owner | Docs |
|---|---|---|---|---|
| **`platform-infra`** | Hạ tầng AWS bằng Terraform: VPC, ECS Fargate, RDS, ElastiCache, SQS, Cognito, WAF, KMS. | Hai cấu hình dev/prod, tách phần giữ lại và phần dựng/xóa theo giờ, không NAT Gateway, Multi-AZ khi demo HA. | #5 | [01](platform-infra/01-concept-brief.md), [02](platform-infra/02-capacity-cost.md) |
| **`ci-cd`** | Từ commit tới cloud: lint, test, build một image, quét, đẩy ECR, deploy, rollback. | Lint → typecheck → unit → e2e (Testcontainers) → build → quét lỗ hổng/secret → ECR; OIDC; migration bước riêng. | #5 (deploy, quét); Dev (job test) | [01](ci-cd/01-concept-brief.md) |
| **`observability`** | SLI/SLO, log JSON có correlationId, dashboard và alarm. | SLI chính, dashboard, alarm (error rate, latency, DLQ > 0, đối soát lệch, Redis), log cấu trúc. | #5 | [01](observability/01-concept-brief.md) |

## Quality (dữ liệu đánh giá, load test)

| Component | Purpose | Key features | Owner | Docs |
|---|---|---|---|---|
| **`fraud-dataset`** | Generator dữ liệu giao dịch tổng hợp có nhãn gian lận để đánh giá các luật. | ~100k giao dịch, ~1% gian lận, hard negatives, 8 kịch bản (thêm 4 kịch bản rửa tiền theo cấu trúc khi `--structured`, [03](fraud-dataset/03-ml-dataset.md)), chia tune/holdout theo khách hàng. | Dev | [01](fraud-dataset/01-concept-brief.md) |
| **`load-tests`** | Kịch bản k6 và kiểm tra bất biến để chứng minh hiệu năng và tính đúng. | baseline, hot-account, duplicate, stress, rate-limit; kiểm tra bất biến sau mỗi lần chạy. | #5 chạy, Dev viết script | [01](load-tests/01-concept-brief.md) |

## Dùng chung

- [`_shared/api-design.md`](_shared/api-design.md) — thiết kế REST API: quy ước HTTP, headers, DTO request/response, phân trang cursor, bảng `errorCode` chuẩn RFC 7807/9457 cho toàn bộ 18 endpoints.
- [`_shared/database-design.md`](_shared/database-design.md) — thiết kế DB: bảng, ràng buộc, index, quyền, vòng đời dữ liệu, migration.
- [`_shared/event-contract.md`](_shared/event-contract.md) — hình dạng sự kiện và bảng định tuyến.
- [`_shared/glossary.md`](_shared/glossary.md) — thuật ngữ kiến trúc.

## Quy ước

- Mỗi component có **một** `01-concept-brief` (giải thích ý tưởng, nguồn cho P1). Thiết kế chi tiết nằm ở [docs/03](../03_HIGH_LEVEL_ARCHITECTURE.md), [`database-design`](_shared/database-design.md) và [`event-contract`](_shared/event-contract.md); riêng `risk` có thêm `02-architecture` vì phần chấm điểm có phiên bản quá dài để đặt trong docs/03. Không tạo thêm file docs theo component: thiết kế, test case và kết quả của từng task nằm ở [`docs/features/`](../features/README.md); giới hạn đã biết ghi vào mục "Giới hạn" của bản nộp P4/P5.
- Mỗi file có dòng **Status** đầu file: `Draft | Accepted | Implemented`, owner, ngày cập nhật, đã đối chiếu với code chưa.
- **Một sự thật, một chỗ:** xem bảng ở [docs/README.md](../README.md).
- Đổi thiết kế thì cập nhật file ở đây **trong cùng PR**.
