# outbox — Concept Brief

> **Status:** Implemented · **Owner:** Dev · **Verified against code:** schema outbox/processed, writer trong transaction và relay (consumer của risk chưa có)

## Component

| | |
|---|---|
| **Slug** | `outbox` |
| **Loại** | Hạ tầng sự kiện · module backend |
| **Chạy ở** | Writer: `api` + `worker`; relay: `worker` |
| **Use case / NFR** | — (hạ tầng cho UC-9, thông báo) |
| **Sở hữu bảng** | `outbox_events`, `processed_events` (mọi module ghi sự kiện qua `OutboxWriter.add`) |
| **Task trong roadmap** | Task 4 của roadmap cũ (đã xóa ngày 2026-11-07); việc đang làm xem bảng task trên board và [docs/features](../../features/README.md) |

## Vấn đề

Sự cố sau commit không được làm mất sự kiện, và ghi sự kiện không được làm chậm hay hỏng giao dịch (D-4, D-5 trong docs/03).

## Ý tưởng

- Sự kiện ghi vào `outbox_events` cùng transaction với nghiệp vụ; relay lấy theo lô bằng `FOR UPDATE SKIP LOCKED` và gửi tới **mọi** queue quan tâm theo bảng định tuyến.
- `OutboxWriter.add` kiểm event chung và snapshot JSON trước INSERT; schema sai làm transaction thất bại có chủ ý. Context correlation hiện có phải nhất quán với event. Writer không gửi queue; producer chịu trách nhiệm lấy `TransferCompleted.occurredAt` từ DB.
- Mỗi consumer một queue SQS + một DLQ riêng, để lỗi của consumer này không chặn consumer kia.
- Consumer idempotent bằng `processed_events(consumer, event_id)` ghi cùng transaction với tác động.
- Gửi message **sau** commit; xóa message **sau** khi ghi DB xong.

## Ngoài phạm vi (v1)

- SNS fan-out (phương án thay thế, xem ADR-03).
- SQS FIFO, event streaming.

## Liên kết

- Thiết kế cấp hệ thống: [docs/03](../../03_HIGH_LEVEL_ARCHITECTURE.md) — §10 Bất đồng bộ: outbox và event; §11 Xử lý sự cố.
- Nghiệp vụ, yêu cầu và mô hình miền: [docs/BRD.md](../../BRD.md).
- Demo 3 (failure / recovery: relay và worker chết, gửi bù, không trùng; consumer lỗi → DLQ): [docs/demos/demo-3-failure-recovery.md](../../demos/demo-3-failure-recovery.md).
- Đọc và redrive DLQ: [docs/runbooks/dlq-redrive.md](../../runbooks/dlq-redrive.md).
- Quy tắc code và những điều phải giữ: [`backend/src/modules/outbox/README.md`](../../../backend/src/modules/outbox/README.md).
- Giao diện và mốc: Task 4 của roadmap cũ (đã xóa); việc đang làm xem bảng task trên board và [docs/features](../../features/README.md). Thiết kế chi tiết nằm ở các mục docs/03 nêu trên (không có file 02 riêng).
