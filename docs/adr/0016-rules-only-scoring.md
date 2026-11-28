# ADR-16: Chấm điểm gian lận chỉ bằng sáu luật, bỏ API AI bên ngoài

| | |
|---|---|
| Trạng thái | Accepted |
| Ngày | 2026-11-28 |
| Người viết | Dev |
| Người duyệt | Techlead |
| Quan hệ | Thay thế [ADR-14](0014-fraud-rules-external-ai.md) (phần adapter API AI và chế độ `rules_with_external_ai`); phần sáu luật R1–R6 của ADR-08/ADR-14 giữ nguyên |
| Liên quan | UC-9/10/12, AC-9.1, AC-10.1, AC-10.2, NFR-FRD-01…03, [ADR-03](0003-sync-transfer-async-outbox-sqs.md), [ADR-13](0013-one-app-app-role.md) |

## Bối cảnh

ADR-14 thêm một đường gọi API AI bên ngoài (OpenAI) sau sáu luật: gate ngân sách trên PostgreSQL (`ai_gate_*`), secret khóa API, chế độ `rules_with_external_ai` trong cấu hình luật, các cột AI của `risk_decisions`, metric và alarm fallback AI. Đường này luôn tắt mặc định (`RISK_AI_EGRESS_APPROVED=false`) và chưa từng bật ở môi trường dùng chung, nhưng vẫn là mã, test, hạ tầng và tài liệu phải bảo trì, và là một đường dữ liệu giao dịch đi ra ngoài hệ thống.

Nhóm quyết định thay hướng: thay vì gọi dịch vụ bên ngoài, sau này sẽ dùng một model ML tự train, chạy trong hệ thống, không gọi API ngoài. Model đó chưa có; trong lúc chờ, chấm điểm chỉ bằng sáu luật.

## Quyết định

Bỏ hẳn đường AI bên ngoài:

- **Mã:** xóa `modules/risk/ai` (gate, adapter OpenAI, memo), `RiskAiService`, cấu hình `RISK_AI_*` và `OPENAI_API_KEY`, các script `capture-ai`, `compare-modes`, `fraud-ai-evaluate` và công cụ đóng băng DBS-168 (gắn với capture AI). `ScoringService` trả `{ hits, score, level }` với `score` = tổng trọng số các luật trúng.
- **Cấu hình luật:** API từ chối khối `ai` và `mode` khác `rule_only`; phiên bản cũ còn `mode`/`ai` vẫn đọc được, hai khóa đó bị bỏ qua.
- **Dữ liệu (migration `RemoveExternalAi1795000017000`):** xóa `ai_gate_acquire`, `ai_gate_release`, ba bảng `ai_gate_*`; `risk_decisions` bỏ `mode` và mọi cột AI; bất biến điểm cờ thành `fraud_flags.score = risk_decisions.rule_score`. `rule_score` và `feature_snapshot` (các đặc trưng luật đã thấy) giữ lại: đó là dữ liệu huấn luyện cho model tự train sau này. `down` dựng lại các cột và gate.
- **API:** chi tiết cờ không còn `aiAssessment`; màn hình nhân viên không còn khối "Đánh giá AI".
- **Metric và hạ tầng:** `risk_decision_total` không còn nhãn (`[Role]`), `risk_flag_total` chỉ còn `RiskLevel`; bỏ `risk_ai_call_duration_ms`, alarm `risk-config-invalid` và `risk-ai-fallback-rate`, widget AI trên dashboard, biến `risk_ai_*` của session, policy đọc secret và secret `dbs/dev/openai-api-key` của base.

## Hệ quả

- Không còn dữ liệu giao dịch nào đi ra ngoài AWS để chấm điểm; worker không cần egress ngoài AWS.
- Ít mã, test và tài nguyên hơn; dashboard và alarm phản ánh đúng thứ đang chạy.
- Mất khả năng "AI tạo cờ khi luật không trúng" (chưa từng bật). Chất lượng phát hiện bằng đúng sáu luật, đo bằng `npm run evaluate-rules` trên tập tune.
- Khi có model tự train: thêm như một thành phần trong worker (không gọi mạng), đọc `feature_snapshot`, và một ADR mới quyết định cách cộng điểm và gate chất lượng.
- Tài liệu đánh giá AI cũ (`docs/components/risk/04`, `06`, `09`, báo cáo B2 của DBS-174) giữ nguyên làm lịch sử.
