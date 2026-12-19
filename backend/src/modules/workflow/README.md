# workflow

Engine workflow low-code (ADR-25): đồ thị node lưu trong DB, mỗi lượt chạy ghim vào phiên bản đã publish lúc start. Bốn workflow gieo sẵn (`dispute` do khách start qua `dispute/`, ADR-28; ba workflow còn lại của nhân viên): `fraud-review` (operator maker khóa xem xét một tài khoản, checker được chỉ định chọn Khóa thật hoặc Bỏ khóa, ADR-26), `create-staff` (admin) và `counter-deposit` (operator maker start, checker được chỉ định duyệt trên ngưỡng `DEPOSIT_APPROVAL_THRESHOLD`). `counter-deposit` là đường nạp tiền duy nhất: seed, e2e và đo tải cũng nạp qua route start, nên token operator của chúng phải là maker trong `staff_directory`. `counter-deposit` hỏi bảng kê mệnh giá (kiểu ô `cash_count`): 9 mệnh giá, tổng phải bằng ô tiền mà `matches` trỏ tới, lưu chuỗi chuẩn `500000:10,100000:2` trong input của lượt chạy.

- `graph/`: kiểu đồ thị, biểu thức `{{…}}`, so sánh Guard bằng `BigInt`, kiểm tra đầu vào form start, kiểm tra đồ thị trước khi publish. Hàm thuần, không đụng DB.
- `actions/`: danh sách hành động cố định (`create_staff_account`, `deposit`, `review_lock`, `confirm_lock`, `release_lock`); builder không thêm được hành động. Lượt chạy không kết thúc được khi còn giữ khóa xem xét (`WORKFLOW_REVIEW_UNRESOLVED`).
- `engine/`: `WorkflowEngine.run` chạy từ node hiện tại tới chỗ phải chờ người hoặc tới End, trong transaction của người gọi.
- `staff/`: danh bạ nhân viên (`staff_directory`), chỉ thêm; chọn người cho bước giao tự động (`auto:maker`, `auto:checker`).
- `dispute/`: API tra soát của khách (ADR-28): điều kiện, một yêu cầu đang mở mỗi giao dịch, start workflow `dispute` thay khách; không ghi sổ.
- Một form đi qua các bước (ADR-25): node `human` khai `fills`; giá trị nhập ở bước lưu ở `workflow_task_inputs` (`task-inputs.ts`), `workflow_instances.input` không đổi. Chỉ quyết định `approved` của checker khác người start mới đặt `approverId`, `deciderId`, `decision`.
- Ô của một bước có thể khai `section`: màn task chia form thành các khối theo tiêu đề đó; khối mà mọi ô có điều kiện đều ẩn thì không hiện.
- `engine/progress.ts`: tiến độ của một lượt chạy (đã qua, đang chờ, phía trước nếu mọi bước được duyệt), trả ở `GET /v1/workflow-instances/{id}` và `GET /v1/workflow-tasks/{id}`. Dừng ở Guard chưa chạy vì chưa biết nhánh.
- `workflow.service.ts`, `workflow.controller.ts`: API của nhân viên (`/v1/workflows/*`, `/v1/workflow-*`).
- `admin/`: API của Workflow Builder (`/v1/admin/workflow*`, chỉ admin): workflow, phiên bản, lưu nháp, kiểm tra, publish, ngừng. Publish là nơi duy nhất chạy `validateGraph` với `start_roles`/`start_kind` của workflow, kể cả hành động nào được phép cho ai.

Phụ thuộc: `accounts` (số tài khoản, tên chủ đã che), `audit`, `identity` (`UserDirectory`, `IdentityService`), `ledger` (`DepositService.postForWorkflow`). Không module nào khác phụ thuộc `workflow`.
