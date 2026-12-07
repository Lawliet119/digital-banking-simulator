# Deliverables P1–P5

> **Status:** Active · **Owner:** #2 (ghép và nộp) · **Verified against code:** n/a · **Cập nhật:** 2026-10-03

Năm bản nộp của môn học. Mỗi bản là **bản ghép trỏ về nguồn**, không viết lại: ai làm phần nào tự viết phần đó trong tài liệu nguồn, người dẫn dắt ghép và nộp. Deadline thật chờ giảng viên xác nhận; ngày dưới đây là dự kiến.

| Bản nộp | Chủ đề | Dẫn dắt | Tuần | Nguồn chính | Bản nộp / link |
|---|---|---|---|---|---|
| **P1** | Business & Architecture | #2 | 1 | [docs/BRD.md](../BRD.md), `components/*/01-concept-brief.md` | Bản ghép: [P1-business-architecture.md](P1-business-architecture.md) · _chưa nộp_ |
| **P2** | Application, Data & Integration | #1 | 2 | [docs/03](../03_HIGH_LEVEL_ARCHITECTURE.md), [ADR](../adr/README.md) (≥ 3), [OpenAPI](openapi.json), [database design](../components/_shared/database-design.md), [event contract](../components/_shared/event-contract.md) | [Bản ghép](P2-application-data-integration.md) + OpenAPI đã có · _chưa nộp; chờ rubric/deadline/link nộp_ |
| **P3** | Security & DevOps | #5 | 6 | `components/platform-infra`, `components/ci-cd` ([kết quả quét image và secret](../components/ci-cd/scan-results.md)), [threat model (STRIDE)](../security/threat-model.md), [ADR-06, 10, 11](../adr/README.md), demo rollback | Bản ghép: [P3-security-devops.md](P3-security-devops.md) |
| **P4** | Production Engineering | #6 | 8 | `components/observability`, `components/load-tests`, báo cáo load test, bảng sự cố, [SLO (docs/03 §14)](../03_HIGH_LEVEL_ARCHITECTURE.md), [capacity & cost](../components/platform-infra/02-capacity-cost.md) | Bản ghép: [P4-production-engineering.md](P4-production-engineering.md) (DBS-189) · _chưa nộp (việc của người)_ |
| **P5** | AI Engineering | #4 | 9 | `components/risk`, `components/fraud-dataset`, [FRAUD_DETECTION_GUIDE](../components/risk/FRAUD_DETECTION_GUIDE.md) §6, §9 (giới hạn) | _chưa nộp_ |

Bằng chứng (ảnh chụp, kết quả k6, log diễn tập) để cạnh bản nộp tương ứng khi có, rồi link từ bản nộp. [Bảng diễn tập sự cố P4](P4-incident-table.md) phân biệt bằng chứng local và cloud; bản P4 tổng hợp vẫn chưa nộp.

[Technical report toàn dự án](technical-report.md): bản tổng hợp kiến trúc, tính đúng của tiền, gian lận (ML một điểm + đồ thị), đo tải AWS v2 (Báo cáo 11), sự cố, chi phí và giới hạn; Phụ lục C liệt kê tài liệu còn lệch cần sửa. Trạng thái: bản nháp chờ techlead duyệt.

[Ghi chú câu bảo vệ 7 (HA và hồi phục) kèm bằng chứng](defense-q7-ha-recovery.md) (DBS-197): bảng sự cố, vì sao tiền không sai, giới hạn; chưa luyện với người khác, chưa có video.

[Video demo giữa kỳ](midterm-demo-video.md) (DBS-140): chỗ lưu link video và kiểm sau khi quay; **chưa quay** (cần người thật, BL-390), kịch bản quay ở [demo-midterm-recording.md](../demos/demo-midterm-recording.md).
