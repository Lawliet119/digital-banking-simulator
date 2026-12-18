# ADR-28: Khách gửi yêu cầu tra soát từ app, ngân hàng xử lý bằng workflow, không tự chuyển tiền

- Trạng thái: Accepted
- Ngày: 2026-12-18
- Người quyết định: techlead
- Quan hệ: dùng engine và một form xuyên suốt của [ADR-25](0025-workflow-engine.md); khóa tài khoản khi nghi lừa đảo vẫn đi qua [ADR-26](0026-fraud-review-lock.md)

## Bối cảnh

Khách chuyển nhầm, sai số tiền, hoặc bị lừa thì chưa có cách nào báo ngân hàng trong app. Thông tư 15/2024/TT-NHNN Điều 6 (đọc tại [văn bản hợp nhất 26/VBHN-NHNN](https://luatvietnam.vn/tai-chinh/van-ban-hop-nhat-26-vbhn-nhnn-2025-hop-nhat-thong-tu-quy-dinh-ve-cung-ung-dich-vu-thanh-toan-khong-dung-tien-mat-419248-d5.html)) yêu cầu nơi cung cấp dịch vụ nhận tra soát, khiếu nại của khách trong thời hạn **ít nhất 60 ngày** từ ngày phát sinh giao dịch. Hệ thống đã có engine workflow cho nhân viên, nhưng khách không được gọi API của nó.

## Quyết định

1. **Khách không "bấm start workflow".** Biên lai `/transfers/:id` của **người gửi** có nút "Tra soát"; form ngắn gồm lý do (chuyển nhầm, người nhận chưa nhận được, sai số tiền, nghi bị lừa đảo, khác), mô tả một dòng tối đa 200 ký tự và một tệp đính kèm tùy chọn. Server tự start workflow `dispute`.
2. **API riêng cho khách**: `GET`/`POST /v1/transfers/{id}/dispute` và `POST /v1/dispute-files`, `@Roles('customer')`. `/v1/workflows/*` và `/v1/workflow-*` vẫn đóng với khách. `customer` chỉ thêm vào `start_roles` bằng migration; API admin không tạo được workflow cho khách, và nhân viên không start được `dispute`.
3. **Điều kiện** (server kiểm trong transaction, có khóa theo giao dịch): lệnh của chính khách, chiều đi, loại `TRANSFER`, `COMPLETED`, trong `DISPUTE_WINDOW_DAYS` ngày (mặc định và tối thiểu 60); mỗi giao dịch **một yêu cầu đang mở** (409 `DISPUTE_ALREADY_OPEN`); bắt buộc `Idempotency-Key`. Người nhận và người ngoài nhận cùng một 404.
4. **Luồng**: maker xử lý tra soát → checker kết luận, bắt buộc ghi chú → maker trả lời khách. Bước xử lý là **một form** gồm hai khối "Điều tra" và "Liên hệ người nhận" (một nút Hoàn tất); lý do "chưa nhận được" không hỏi khối liên hệ. Bản đồ thị này publish bằng migration `1795000060000`; lượt đã chạy giữ bản cũ (hai bước riêng). Checker trả lại thì có thêm **một** vòng điều tra và kết luận; lần hai dù không đồng ý vẫn đi tới trả lời khách. Đồ thị không lặp vòng nên mỗi vòng là node riêng. Bước của maker không có nút từ chối: yêu cầu của khách không bao giờ đóng mà không có câu trả lời.
5. **Khách chỉ thấy** trạng thái ("Đang tra soát", "Đã trả lời"), lý do, mô tả của mình và nội dung trả lời. Không thấy ghi chú điều tra, phản hồi của người nhận hay tên nhân viên. Người nhận không thấy gì.
6. **Nhân viên thấy giao dịch** qua kiểu field `transfer_ref`: thời điểm, số tiền, người nhận (tên đã che), trạng thái, cờ gian lận; mỗi lần mở task có audit `workflow.transfer.read`. Nghi lừa đảo thì màn task dẫn sang workflow "Khóa tài khoản" sẵn có.
7. **Không có tiền di chuyển.** Không bút toán, không tự trừ tài khoản người nhận. Hoàn trả, nếu có, do người nhận tự chuyển.

## Phương án khác

- **Cho khách gọi thẳng API workflow chung**: ít code hơn, nhưng mở cả một bề mặt của nhân viên cho khách, và điều kiện theo giao dịch không có chỗ đặt. Không chọn.
- **Module tra soát riêng, bảng và trạng thái riêng**: phải làm lại giao việc, maker-checker, tệp, audit mà engine đã có. Không chọn.
- **Tự đảo bút toán khi checker đồng ý**: lấy tiền của người nhận không có chấp thuận của họ; cần cơ sở pháp lý và luật riêng cho sổ cái. Không chọn.

## Đánh đổi và hệ quả

- **Chưa đạt đủ Điều 6**, và đồ án không tuyên bố đạt:
  - Khoản 3a yêu cầu tối thiểu có tổng đài 24/7 có ghi âm và điểm giao dịch; ở đây chỉ có app.
  - Khoản 3c: phải tạm dừng cung cấp dịch vụ ngay khi khách báo nghi gian lận, mất; ở đây không tự khóa gì, nhân viên khóa qua ADR-26.
  - Khoản 3c: thời hạn trả lời khiếu nại (30 ngày làm việc) không được hệ thống theo dõi, nhắc hạn, và không hiện trên màn hình.
  - Khoản 6 (theo dõi tiến độ trực tuyến): khách chỉ thấy hai trạng thái.
  - Đoạn 5.3 của Điều 6 có chú thích sửa đổi bởi Thông tư 30/2025/TT-NHNN (hiệu lực 18/11/2025); **chưa đối chiếu được nội dung sửa**.
- Task tự giao chọn maker, checker theo số việc đang giữ; không có maker hoặc checker nào thì khách nhận 422 `WORKFLOW_NO_ASSIGNEE` và không có yêu cầu nào được tạo.
- Mô tả và nội dung trả lời bị giới hạn 200 ký tự một dòng như mọi ô `text` của engine.
- Muốn đổi các bước phải publish bản mới của `dispute`; form phải giữ các ô app khách dùng, publish kiểm điều này (`CUSTOMER_FORM`).
- **Trên AWS:** WAF phải miễn `POST /v1/dispute-files` như `/v1/workflow-files` (`SizeRestrictions_BODY`); code Terraform đã sửa, **chưa apply**.
- **Rollback:** hạ migration `1795000060000` rồi `1795000059000` trước khi quay về image trước tra soát; cả hai từ chối khi đã có lượt ghim vào bản của nó ([rollback](../runbooks/rollback.md)).

## Liên quan

- [ADR-25](0025-workflow-engine.md), [ADR-26](0026-fraud-review-lock.md)
- `backend/src/modules/workflow/dispute/`, migration `1795000059000-AddTransferDispute.ts` và `1795000060000-PublishDisputeOneStep.ts`, `backend/test/db/workflow-dispute.db-spec.ts`, `frontend/e2e/dispute.spec.ts`
