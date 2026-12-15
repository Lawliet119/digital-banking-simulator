# Engine workflow low-code (ADR-25, bản thiết kế)

Ngày 2026-12-15. Trạng thái: **chờ duyệt spec**, chưa có dòng code sản phẩm nào.
Mockup các màn hình: `ui-mockup/workflow-screens.html` (cùng thư mục với các mockup cũ, ngoài repo).

## 1. Mục tiêu và phạm vi

Đưa các nghiệp vụ nhạy cảm cần người duyệt ra khỏi code cứng, chuyển sang **workflow low-code**: một đồ thị node do admin dựng trên canvas, hệ thống chạy từng node, các bước cần người thì thành task giao đích danh.

Bản này làm đúng hai workflow, nhưng engine tổng quát để thêm workflow thứ ba mà không sửa engine:

| Workflow | Ai start | Có duyệt? | Kết quả |
| --- | --- | --- | --- |
| Tạo tài khoản nhân viên (`create-staff`) | chỉ `admin` | không | tạo người dùng Cognito với role `operator`, `auditor` hoặc `admin` (không `customer`); operator phải gán loại **maker** hoặc **checker**; mật khẩu tạm gửi về email |
| Nạp tiền tại quầy (`counter-deposit`) | operator loại **maker** (người nhận thông tin của khách) | chỉ khi số tiền vượt ngưỡng nạp (`DEPOSIT_APPROVAL_THRESHOLD`, hiện 100 triệu), do operator loại **checker** được chỉ định duyệt | ghi có vào tài khoản khách |

Quyết định của chủ dự án (2026-12-15):

1. Operator có hai loại do **admin gán lúc tạo tài khoản**: **maker** (start workflow) và **checker** (duyệt task). Loại không đổi được sau khi tạo (muốn đổi thì tạo tài khoản mới). Đây là thuộc tính `staff_directory.kind` trong DB, không phải nhóm Cognito; không có luồng cấp quyền riêng và không cần admin thứ hai. Phần `checker_grants` của nhánh `feat/checker-entitlement` bị bỏ khỏi phạm vi này.
2. Maker start và **chỉ định đích danh** một checker duyệt (ô chọn chỉ liệt kê checker). Không có "Available to Claim".
3. Workflow thay hẳn đường nạp tiền cũ, ngưỡng 100 triệu vẫn giữ (đưa vào workflow bằng node `Guard`).
4. Tạo tài khoản nhân viên không cần admin thứ hai duyệt. Rủi ro được chấp nhận: một admin có thể tự cấp admin cho người khác; mọi lần tạo đều ghi audit.
4b. Tài khoản mới nhận **mật khẩu tạm qua email** và **bị bắt đổi mật khẩu ở lần đăng nhập đầu**; cả hai do Cognito làm (xem mục 7), hệ thống không bao giờ nhìn thấy mật khẩu tạm.
5. Giữ Cognito làm nơi xác thực; hệ thống chỉ kiểm tra token và đọc role.
6. Canvas tự vẽ bằng SVG, không thêm thư viện.

Ngoài phạm vi: đổi loại maker/checker sau khi tạo, gửi lại mật khẩu tạm, màn danh sách nhân viên, mở khóa tài khoản và duyệt cấu hình rủi ro (vẫn là maker-checker cũ), loop, song song, hẹn giờ, SLA, "Available to Claim", dry-run, gọi URL tùy ý.

## 2. Mô hình dữ liệu (một migration)

- `workflow_definitions(id, key unique, name, description, start_roles text[], start_kind maker|checker|null, created_by, created_at)`.
- `workflow_versions(id, definition_id, version int, status draft|published|inactive, graph jsonb, created_by, created_at, published_at)`.
  - Tối đa **một** bản `published` mỗi workflow (chỉ mục duy nhất một phần).
  - Trigger chặn sửa `graph` khi `status <> 'draft'`; chuyển trạng thái chỉ theo chiều `draft → published → inactive`.
  - Không xóa dòng (`forbid_mutation` như các bảng bằng chứng khác).
- `workflow_instances(id, version_id, started_by uuid → users, status, input jsonb, context jsonb, current_node, idempotency_key, error_code, created_at, finished_at)`; trạng thái `RUNNING | WAITING | COMPLETED | REJECTED | FAILED`. Unique `(started_by, idempotency_key)`.
- `workflow_tasks(id, instance_id, node_id, assignee_id uuid → users, status OPEN|DONE, decision approved|rejected, note, created_at, decided_at)`. Ràng buộc: `assignee_id <> instance.started_by` (người duyệt khác người start), `decision` bắt buộc khi `DONE`, quyết định một lần (trigger như `decide_once`).
- `workflow_steps(id, instance_id, node_id, node_type, outcome, error_code, at)` chỉ thêm, không sửa.
- `staff_directory(user_id uuid → users unique, email, role, kind maker|checker|null, created_via_instance uuid null, created_at)`: danh bạ nhân viên của hệ thống, nguồn cho ô chọn người duyệt và cho việc kiểm tra loại. Ràng buộc CHECK: `role = 'operator'` thì `kind` bắt buộc, vai trò khác thì `kind` rỗng. Bảng **chỉ thêm, không sửa** (`dbs_api` không có `UPDATE`), nên loại không đổi được sau khi tạo. Bảng `users` giữ nguyên (không email, không role); role vẫn chỉ nằm ở nhóm Cognito trong token, còn loại maker/checker được tra từ bảng này mỗi lần start hoặc duyệt (đóng băng tài khoản hay thu hồi có hiệu lực ngay).
- Nhân viên không có dòng trong `staff_directory` (vd. tài khoản tạo ngoài workflow mà seed chưa ghi) **không start và không duyệt được**: lỗi `STAFF_NOT_REGISTERED` (403), đóng theo mặc định.
- Migration gieo sẵn hai định nghĩa và bản `published` v1 của từng cái (xem mục 4), để hệ thống chạy được ngay sau `migration:run`.
- Quyền DB: `dbs_api` chỉ `INSERT/SELECT`, và `UPDATE` đúng các cột trạng thái cần thiết; `dbs_readonly` chỉ `SELECT`.

## 3. Đồ thị và node

`graph = { nodes: [{ id, type, label, position: {x, y}, config }], edges: [{ id, from, to, label }] }`.

| Node | Config | Nhãn cạnh ra |
| --- | --- | --- |
| `start` | `fields`: danh sách `{ key, label, type, required, requiredIf?, options?, staffFilter? }`; `type` thuộc `text, email, money, account_number, select, staff`; `requiredIf` đồng thời quyết định trường có hiện ra hay không; `staffFilter` là `{ role, kind }` cho trường `staff` | `next` |
| `guard` | `{ left, op, right }`, `op` thuộc `> >= < <= == !=` | `true`, `false` |
| `human` | `{ title, assignee: <key của trường kiểu staff>, requireNote }` | `approved`, `rejected` |
| `api` | `{ action, params }` | `success`, `failure` |
| `end` | `{ result: completed|rejected|failed }` (`failed` đánh dấu instance `FAILED` kèm `error_code` của hành động vừa lỗi) | không có |

Giá trị `left`, `right`, `params` là hằng hoặc tham chiếu `{{key}}` tới trường đầu vào, hoặc biến hệ thống `{{limits.depositApprovalThreshold}}`, `{{actor}}`. So sánh kiểu `money` dùng `BigInt` đơn vị nhỏ nhất, không dùng số thực.

**Kiểm tra khi publish (cũng là nút "Kiểm tra" trên canvas):** đúng một `start`; không có chu trình; mọi node tới được ít nhất một `end`; mọi node (trừ `end`) có đủ cạnh ra theo bảng trên; mọi tham chiếu `{{key}}` trỏ tới trường có thật; `human.assignee` trỏ tới trường kiểu `staff`; `api.action` có trong danh sách hành động; tham số bắt buộc của hành động có mặt. Lỗi trả về kèm `nodeId` để canvas tô đỏ đúng node.

## 4. Hành động `api` và hai workflow dựng sẵn

Danh sách hành động cố định trong code (không cho URL tùy ý), mỗi hành động có lược đồ tham số, role được phép khai báo và cách ghi audit.

- **`create_staff_account { email, role, kind? }`**: kiểm tra `role ∈ {operator, auditor, admin}`, email hợp lệ, `kind` bắt buộc khi và chỉ khi `role = operator`; gọi `UserDirectory.createUser` (Cognito `AdminCreateUser` với `email_verified = true`, `DesiredDeliveryMediums = EMAIL`, để Cognito tự sinh mật khẩu tạm và gửi thư; rồi `AdminAddUserToGroup`); sau đó ghi `users` (`ON CONFLICT (cognito_sub) DO NOTHING`) và `staff_directory` (kèm `kind`) trong cùng transaction của bước. Nếu thêm vào nhóm lỗi thì bù trừ bằng `AdminDeleteUser`, tránh người dùng không nhóm bị kẹt. Email đã có trong `staff_directory` thì rẽ `failure` với mã `STAFF_ALREADY_EXISTS`.
- **`deposit { accountNumber, amount, note? }`**: gọi đúng `DepositService` hiện có (sổ cái, hạn mức mỗi giao dịch, kiểm tra tài khoản ACTIVE, outbox giữ nguyên), khóa idempotency `wf:<instanceId>:<nodeId>` nên chạy lại không bao giờ ghi có hai lần. Người thực hiện ghi trong sổ cái là người start khi không có duyệt, và là người duyệt khi đi qua `human` (như `postApproved` hiện tại). Vượt hạn mức hoặc tài khoản không hợp lệ thì rẽ `failure` với mã lỗi của sổ cái.

**`create-staff`**: `start (email, role, kind requiredIf role = operator) → api create_staff_account → end(completed)`; cạnh `failure` đi tới `end(failed)`.

**`counter-deposit`**: `start (accountNumber, amount, note, approver requiredIf amount > ngưỡng, staffFilter {operator, checker}) → guard (amount > {{limits.depositApprovalThreshold}})`.
- `false → api deposit`.
- `true → human "Duyệt nạp tiền" → approved: api deposit; rejected: end(rejected)`.
- Cạnh `failure` của cả hai node `api deposit` đi tới `end(failed)`.

## 5. Chạy workflow (engine)

- `start`: kiểm tra role của người gọi so với `start_roles` và loại so với `start_kind` (deposit: operator loại maker), kiểm tra đầu vào theo `fields` (kể cả `requiredIf`), tạo instance **ghim `version_id` đang published**; khóa idempotency ở header `Idempotency-Key`.
- Engine chạy trong một transaction, khóa dòng instance `FOR UPDATE`, đi qua `start`/`guard`/`api` cho tới khi gặp `human` (tạo task, instance `WAITING`) hoặc `end` (instance `COMPLETED` hoặc `REJECTED`). Mỗi node ghi một dòng `workflow_steps`.
- Duyệt task: chỉ người được giao (so `assignee_id` với người gọi), task đang `OPEN`, quyết định một lần; sau khi ghi quyết định engine chạy tiếp theo cạnh `approved` hoặc `rejected`. Người duyệt phải là operator loại checker (`ASSIGNEE_NOT_CHECKER`, 422) và không bao giờ là người start (kiểm tra ở lúc start, ràng buộc CHECK ở DB).
- Hành động ngoài (Cognito) chạy trong transaction của bước; nếu lỗi, transaction bị hủy và instance được ghi `FAILED` (kèm `error_code`) ở một transaction riêng. Hành động sổ cái chạy cùng transaction với bước nên nguyên tử với việc ghi bước.
- Bản `published` mới không ảnh hưởng instance đang chạy (đã ghim phiên bản).

## 6. API

Dành cho nhân viên (mọi role nhân viên, kiểm tra thêm theo từng điểm):

- `GET /v1/workflows/startable` trả các workflow `published` mà role của tôi được start.
- `POST /v1/workflows/{key}/start` (header `Idempotency-Key`, body `{ input }`) → `202` + `{ instanceId, status }`.
- `GET /v1/workflow-instances` (chỉ lượt tôi start hoặc có task của tôi) và `GET /v1/workflow-instances/{id}` (đầu vào, dòng thời gian các bước, task đang mở).
- `GET /v1/workflow-tasks?status=open|done` (chỉ task giao cho tôi) và `GET /v1/workflow-tasks/{id}`; trường `account_number` trong dữ liệu được làm giàu bằng **tên chủ tài khoản đã che** theo ADR-22 để người duyệt biết mình đang duyệt cho ai.
- `POST /v1/workflow-tasks/{id}/decide { decision, note? }`.
- `GET /v1/workflow-staff?role=operator&kind=checker` trả `{ userId, email }` từ `staff_directory` cho ô chọn người duyệt (không gồm chính tôi); `GET /v1/workflow-staff/me` trả `{ role, kind }` của tôi để giao diện biết hiện menu nào.

Dành cho `admin`:

- `GET|POST /v1/admin/workflows`, `GET /v1/admin/workflows/{id}/versions`.
- `POST /v1/admin/workflows/{id}/versions { fromVersionId? }` tạo draft (trống hoặc sao chép).
- `GET|PUT /v1/admin/workflow-versions/{id}` (chỉ sửa được `draft`), `POST .../validate`, `POST .../publish`, `POST .../deactivate`.

Audit mới: `workflow.start`, `workflow.task.decide`, `workflow.version.create`, `workflow.version.publish`, `workflow.version.deactivate`, `staff.create`. Mã lỗi mới: `WORKFLOW_NOT_STARTABLE` (403), `WORKFLOW_INPUT_INVALID` (422), `WORKFLOW_VALIDATION_FAILED` (422, kèm `nodeId`), `WORKFLOW_VERSION_LOCKED` (409), `TASK_NOT_ASSIGNEE` (403), `TASK_ALREADY_DECIDED` (409), `TASK_SELF_ASSIGN` (422), `ASSIGNEE_NOT_CHECKER` (422), `STAFF_NOT_REGISTERED` (403), `STAFF_ALREADY_EXISTS` (409).

## 7. Cognito và hạ tầng

- Cổng `UserDirectory` (module identity) chỉ có `createUser({ email, role }) → { sub }`. Bản Cognito dùng `AdminCreateUser`, `AdminAddUserToGroup`, `AdminDeleteUser`; bản local sinh `sub` mới như mô tả bên dưới.
- **Mật khẩu tạm và đổi mật khẩu lần đầu do Cognito làm**: người dùng tạo bằng `AdminCreateUser` có trạng thái `FORCE_CHANGE_PASSWORD`, Cognito gửi thư chứa mật khẩu tạm (hiệu lực mặc định 7 ngày, chính sách mật khẩu của pool áp dụng cho mật khẩu mới), và lần đăng nhập đầu trả thử thách `NEW_PASSWORD_REQUIRED`. Trang đăng nhập hiện có đã xử lý thử thách này (`cognito-source.ts`, chế độ `new-password`), nên không phải viết thêm. Mật khẩu tạm không đi qua hệ thống, không vào log, không vào `workflow_instances.input` hay `workflow_steps`. Thư dùng mẫu mặc định của Cognito (hạn mức gửi mặc định của Cognito, đủ cho đồ án); tùy chọn Việt hóa mẫu thư là thay đổi Terraform ở stack base, **không apply** khi chưa được cho phép.
- Giới hạn đã biết: nếu thư không tới, chưa có chức năng gửi lại trong phạm vi này.
- Chế độ local không gửi thư: `createUser` local chỉ sinh `sub`, ghi `users` và `staff_directory`, rồi in ra `sub` để lấy token bằng `npm run auth:dev-token`.
- IAM cho role API (`dev` và `prod`): ba hành động trên, chỉ trên user pool này. Terraform và `terraform test` được viết nhưng **không apply** khi chưa được chủ dự án cho phép.
- Người dùng tạo ngoài workflow (script seed, tài khoản demo) được script ghi `users` và `staff_directory` (kèm `kind`) cùng lúc; nếu không thì họ bị `STAFF_NOT_REGISTERED`.
- Rủi ro đã biết: nếu ai đó đổi nhóm của người dùng trực tiếp trên Cognito thì `staff_directory.role` lệch; quyền thật vẫn theo token nên không có lỗ hổng, chỉ lệch ô chọn.
- Chi phí: thêm người dùng Cognito chỉ tính MAU khi họ đăng nhập; không dịch vụ AWS mới.

## 8. Giao diện

Menu bên trái có nhóm **Workflow** (bấm để xổ xuống):
- **My Tasks** (chỉ checker), kèm huy hiệu số task đang mở.
- **Start Flow** (maker và admin).
- **Workflow Builder** (chỉ admin).

Màn hình (đủ trong mockup): Start Flow (danh sách workflow được start và các lượt tôi đã chạy), biểu mẫu start (form tạo nhân viên: ô "Loại operator" chỉ hiện khi vai trò là operator), chi tiết lượt chạy với dòng thời gian, My Tasks (hai tab `Của tôi` và `Đã xử lý`, lọc theo trạng thái và workflow), chi tiết task (dữ liệu, tên chủ tài khoản che, lý do, nút Duyệt / Từ chối), Workflow Builder (danh sách), phiên bản (draft, published, inactive), canvas.

Canvas SVG: bảng node bên trái, canvas ở giữa (kéo node, kéo từ cổng ra sang cổng vào để nối, nhãn trên cạnh, zoom, vừa khung), panel thuộc tính bên phải theo node đang chọn, thanh trên cùng có tên workflow, trạng thái phiên bản, `Kiểm tra`, `Lưu nháp`, `Publish`. Bản đã published hiển thị chỉ đọc. Không có văn bản giải thích trong giao diện.

Tuyến: `/workflow/tasks`, `/workflow/tasks/:id`, `/workflow/start`, `/workflow/start/:key`, `/workflow/runs/:id`, `/workflow/builder`, `/workflow/builder/:id/versions`, `/workflow/builder/versions/:versionId`.

## 9. Gỡ đường cũ (PR W3)

- Gỡ `POST /v1/operator/deposits`, trang "Nạp tiền", và đường nạp qua `approval_requests` (loại `DEPOSIT`). Dòng lịch sử cũ giữ nguyên làm bằng chứng; `DepositService` giữ, vì `deposit` action dùng nó.
- Trang "Chờ duyệt" và các endpoint approvals còn lại chỉ phục vụ `UNLOCK`.
- Những nơi đang dùng endpoint nạp tiền làm fixture phải chuyển: e2e Playwright, harness tải (`load-tests`), `infra/scripts/seed-cloud.sh`, các db-spec. Chúng gọi thẳng `DepositService` hoặc helper test, không đi qua workflow.
- Cập nhật `docs/03_HIGH_LEVEL_ARCHITECTURE.md`, `docs/deliverables/openapi.json`, `frontend/src/api/schema.d.ts`, và thêm `docs/adr/0025-workflow-engine.md`.

## 10. Kiểm thử

- Đơn vị: kiểm tra đồ thị (từng luật ở mục 3), bộ đánh giá `Guard` (đặc biệt `money` với `BigInt`), thay thế `{{...}}`, lược đồ tham số hành động.
- DB-spec: hai workflow chạy tới `COMPLETED`; `counter-deposit` ≤ ngưỡng đi thẳng, > ngưỡng dừng ở task và chỉ người được giao duyệt được; người duyệt trùng người start bị từ chối ở cả service lẫn DB; duyệt hai lần → 409; instance đã ghim phiên bản nên publish bản mới không đổi lượt đang chạy; trigger chặn sửa `graph` của bản đã published; `deposit` chạy lại cùng instance không ghi có hai lần; `create_staff_account` lỗi nhóm thì bù trừ; phân quyền (operator không start `create-staff`, không vào builder; checker không start nạp tiền; chọn operator loại maker làm người duyệt bị `ASSIGNEE_NOT_CHECKER`; nhân viên không có dòng `staff_directory` bị `STAFF_NOT_REGISTERED`); `staff_directory` không sửa được `kind` sau khi tạo và CHECK `operator ⇒ kind`; mật khẩu tạm không xuất hiện trong `input`, `context`, `workflow_steps` hay log.
- e2e Playwright: admin dựng và publish một workflow trên canvas; operator start nạp tiền > ngưỡng, operator khác duyệt ở My Tasks, số dư khách tăng.
- Test thủ công thật trên local trước khi đẩy mỗi PR.

## 11. Tách PR

- **W1**: migration, engine, hai hành động, `UserDirectory` + Terraform IAM (không apply), API start/task, màn Start Flow và My Tasks, menu Workflow, ADR-25, seed.
- **W2**: Workflow Builder (danh sách, phiên bản, canvas, validate, publish).
- **W3**: gỡ đường nạp tiền cũ và chuyển các fixture.

Mỗi PR xanh CI mới sang PR sau. PR B (che PII nâng cao) và PR C (OTP email > 10 triệu) làm riêng sau các PR này.
