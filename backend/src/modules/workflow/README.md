# workflow

Engine workflow low-code (ADR-25): đồ thị node lưu trong DB, mỗi lượt chạy ghim vào phiên bản đã publish lúc start. Hai workflow gieo sẵn: `create-staff` (admin) và `counter-deposit` (operator maker start, checker được chỉ định duyệt trên ngưỡng `DEPOSIT_APPROVAL_THRESHOLD`).

- `graph/`: kiểu đồ thị, biểu thức `{{…}}`, so sánh Guard bằng `BigInt`, kiểm tra đầu vào form start, kiểm tra đồ thị trước khi publish. Hàm thuần, không đụng DB.
- `actions/`: danh sách hành động cố định (`create_staff_account`, `deposit`); builder không thêm được hành động.
- `engine/`: `WorkflowEngine.run` chạy từ node hiện tại tới chỗ phải chờ người hoặc tới End, trong transaction của người gọi.
- `staff/`: danh bạ nhân viên (`staff_directory`), chỉ thêm.
- `workflow.service.ts`, `workflow.controller.ts`: API của nhân viên (`/v1/workflows/*`, `/v1/workflow-*`).

Phụ thuộc: `accounts` (số tài khoản, tên chủ đã che), `audit`, `identity` (`UserDirectory`, `IdentityService`), `ledger` (`DepositService.postForWorkflow`). Không module nào khác phụ thuộc `workflow`.
