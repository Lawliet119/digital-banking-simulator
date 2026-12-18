# ADR-25: Engine workflow low-code cho tạo nhân viên và nạp tiền tại quầy

- Trạng thái: Accepted
- Ngày: 2026-12-15
- Người quyết định: techlead
- Bổ sung: workflow gieo sẵn thứ ba `fraud-review`, hành động khóa, `deciderId`, việc-sau-commit và nhãn nút quyết định ở [ADR-26](0026-fraud-review-lock.md)

## Bối cảnh

Hai nghiệp vụ nhạy cảm đang được viết cứng:

1. **Nạp tiền tại quầy trên ngưỡng** đi qua `approval_requests` (ADR-22): luồng "gửi, chờ người thứ hai duyệt, ghi sổ" nằm trong `DepositService` và `ApprovalsService`. Muốn đổi ngưỡng, thêm bước hoặc đổi người duyệt đều phải sửa code.
2. **Tài khoản nhân viên** do Terraform và script seed tạo, chưa có giao diện (docs/03 §12). Không có chỗ nào ghi nhân viên là người làm hay người duyệt.

Chủ dự án muốn một **workflow low-code**: luồng là một đồ thị node, hệ thống chạy từng node, bước cần người thì thành task giao đích danh. Đây là mô phỏng kiểu "My Tasks / Start Flow / Workflow Builder" của các hệ thống ngân hàng lõi, chỉ lấy phần workflow.

## Quyết định

### Engine trong chính ứng dụng, không dùng engine ngoài

Module `workflow` mới (`backend/src/modules/workflow`). Đồ thị lưu `jsonb` trong PostgreSQL, năm loại node: `start`, `guard`, `human`, `api`, `end`. Mỗi lượt chạy **ghim vào phiên bản đã publish lúc start**, nên publish bản mới không đổi lượt đang chờ. `human` tạo task giao đích danh cho một operator; `api` gọi một hành động trong **danh sách cố định trong code** (`create_staff_account`, `deposit`), không có URL tùy ý.

- Engine chạy trong **một transaction**, khóa dòng instance `FOR UPDATE`, đi tới chỗ phải chờ người hoặc tới `end`. Duyệt task cũng chạy engine trong transaction của quyết định, nên không có trạng thái "đã duyệt mà chưa có tiền".
- So sánh tiền ở node `guard` dùng `BigInt`, không dùng số thực.
- `deposit` gọi `DepositService.postForWorkflow` với khóa chống trùng `wf:<instanceId>:<nodeId>`: chạy lại không ghi có hai lần. Hạn mức mỗi giao dịch và trần nạp vẫn áp dụng.
- Bảng mới (migration `1795000050000`): `workflow_definitions`, `workflow_versions`, `workflow_instances`, `workflow_tasks`, `workflow_steps`, `staff_directory`. Chỉ thêm và đổi trạng thái theo chiều cho phép; trigger chặn sửa `graph` của bản đã publish, chặn người duyệt trùng người start, chặn quyết định hai lần, chặn `DELETE` và `TRUNCATE`.

### Loại maker/checker là thuộc tính trong DB, role vẫn ở token

Operator có hai loại do **admin gán lúc tạo tài khoản**: **maker** (start) và **checker** (duyệt). Loại nằm ở `staff_directory.kind`, không phải nhóm Cognito mới, và không đổi được sau khi tạo. Quyền thật vẫn theo nhóm trong token (database-design §13 điểm 15 giữ nguyên: không có `users.role`). Operator chưa có dòng trong `staff_directory` không start và không duyệt được (`STAFF_NOT_REGISTERED`, đóng theo mặc định).

### Hai workflow gieo sẵn (migration)

- **`create-staff`**: chỉ `admin` start; vai trò `operator`, `auditor` hoặc `admin` (không `customer`); `kind` bắt buộc khi và chỉ khi `role = operator`. Không cần admin thứ hai duyệt.
- **`counter-deposit`**: operator loại maker start và **chỉ định** một checker; ngưỡng `DEPOSIT_APPROVAL_THRESHOLD` (hiện 100 triệu) là node `guard`: không vượt ngưỡng thì ghi có ngay, vượt thì dừng ở task của checker. Workflow này **thay hẳn** đường nạp tiền cũ; việc gỡ đường cũ làm ở PR W3.

### Tạo người dùng qua Cognito, mật khẩu tạm do Cognito gửi

Cổng `UserDirectory` (module identity): bản Cognito gọi `AdminCreateUser` (`DesiredDeliveryMediums = EMAIL`, không đặt `TemporaryPassword`), `AdminAddUserToGroup`, và `AdminDeleteUser` để bù trừ khi thêm nhóm lỗi. Người dùng ở trạng thái `FORCE_CHANGE_PASSWORD`: Cognito tự sinh và gửi mật khẩu tạm, lần đăng nhập đầu bắt đổi mật khẩu (trang đăng nhập đã xử lý `NEW_PASSWORD_REQUIRED`). **Hệ thống không bao giờ thấy mật khẩu tạm.** Bản local chỉ sinh `sub` để lấy token dev.

Role API trên AWS có thêm đúng một policy `manage-staff-users` (ba hành động trên, chỉ trên user pool này); không có quyền SQS. Terraform và `terraform test` đã viết, **chưa apply**.

### Audit

`workflow.start`, `workflow.task.decide`, `staff.create` (bản builder sau này thêm `workflow.version.*`). Dòng audit chỉ mang `id` và `reason` theo khóa metadata cho phép: không chứa email, số tài khoản hay số tiền.

## Hệ quả

- Đổi ngưỡng, thêm bước duyệt hay đổi người duyệt không cần sửa code engine; thêm hành động mới phải sửa code (danh sách cố định) để builder không thể gọi thứ chưa được rà soát.
- Màn **Workflow Builder** (canvas SVG tự vẽ, không thêm thư viện) làm ở PR W2; PR W1 chạy được ngay nhờ hai bản published gieo sẵn.
- Thêm bảng mới và một nhóm màn hình; không thêm dịch vụ AWS, chi phí Cognito chỉ tính MAU khi người mới đăng nhập.

### Rủi ro đã biết, đã chấp nhận

- **Một admin có thể tự cấp admin cho người khác** (không duyệt hai người). Mọi lần tạo đều ghi audit `staff.create`.
- **Thư mật khẩu tạm không tới thì chưa có chức năng gửi lại** (hiệu lực 7 ngày); ngoài phạm vi bản này.
- `staff_directory.role` có thể lệch nếu ai đó đổi nhóm trực tiếp trên Cognito. Quyền thật theo token nên không có lỗ hổng, chỉ lệch ô chọn người duyệt.
- Tài khoản nhân viên tạo ngoài workflow (tài khoản demo) phải được script `infra/scripts/seed-staff-directory.sh` ghi vào `staff_directory`, nếu không sẽ bị `STAFF_NOT_REGISTERED`.

## Cập nhật 2026-12-16: Workflow Builder (PR W2)

Admin dựng, kiểm tra, publish và ngừng workflow trên giao diện (`/workflow/builder`), qua API `/v1/admin/workflow*` chỉ cho `admin`.

- **Lưu nháp chỉ kiểm tra hình dạng** (tối đa 50 node, 200 cạnh, khóa và kiểu dữ liệu hợp lệ, thuộc tính lạ bị bỏ); **kiểm tra và publish mới chạy `validateGraph`**. Bản nháp dở dang lưu được, bản publish luôn chạy được.
- **Mỗi workflow có tối đa một bản published.** Publish bản mới chuyển bản cũ sang `inactive` trong cùng transaction; index `workflow_versions_one_published` chặn hai lần publish đồng thời. Lượt đang chờ vẫn chạy theo bản đã ghim.
- **Hành động vẫn là danh sách cố định trong code**, và mỗi hành động khai ai được start workflow chứa nó: `create_staff_account` chỉ `admin`, `deposit` chỉ operator loại maker. Sai thì publish trả `ACTION_NOT_ALLOWED`; thêm tổ hợp mới phải sửa code.
- **Lưu nháp và publish mang theo `revision`** (md5 của đồ thị đã lưu, tùy chọn trong body): nháp đã bị người khác lưu lại từ lúc mở thì 409 `WORKFLOW_VERSION_LOCKED`. Màn canvas luôn gửi, nên không ghi đè và không publish đồ thị mà admin chưa thấy.
- **Chỉ publish được thứ các màn hiện có chạy được:** trường người duyệt của node Human phải lọc checker (chỉ checker có My Tasks), khóa trường không trùng tên thuộc tính của `Object.prototype`, và không tạo được workflow `start_kind = checker` (Start Flow chỉ mở cho admin và maker).
- **Trên màn hình** node `guard` hiện là **Rule** và node `api` hiện là **API**; `type` lưu trong đồ thị giữ nguyên.
- **Audit:** `workflow.version.create`, `workflow.version.publish`, `workflow.version.deactivate` (kể cả bản cũ bị thay khi publish), target `workflow_version`.

### Giới hạn đã biết của W2

- **`start_roles` và `start_kind` không sửa được sau khi tạo workflow**: role API không có `UPDATE` trên `workflow_definitions`. Màn "Cài đặt" của mockup không làm; chọn sai thì tạo workflow khác.
- **Một admin publish được bản `counter-deposit` không có Guard hoặc không có bước Human**, tức là bỏ bốn mắt cho tiền nạp tại quầy (trần mỗi lệnh nạp vẫn áp dụng). Chưa có duyệt hai người cho việc publish; dấu vết là audit `workflow.version.publish`.
- **Body lưu nháp chịu giới hạn JSON chung của ứng dụng (100 KB)**: lớn hơn thì 413, trước khi tới giới hạn 256 KiB của đồ thị.
- **Workflow chỉ cho `auditor` start thì chưa ai start được**: API start của nhân viên chỉ nhận operator và admin.

## Cập nhật 2026-12-16: gỡ đường nạp cũ (PR W3)

`counter-deposit` là đường nạp tiền duy nhất.

- **Đã gỡ:** `POST /v1/operator/deposits`, trang `/operator/deposit` và nhánh `DEPOSIT` của hàng chờ `/v1/operator/approvals`. `DepositService` chỉ còn `postForWorkflow`. Hàng chờ operator chỉ còn yêu cầu `UNLOCK`; hàng chờ cấu hình rủi ro không đổi.
- **Dữ liệu cũ giữ nguyên**, không xóa hay sửa dòng nào. Dòng `approval_requests` loại `DEPOSIT` (kể cả đang `PENDING` lúc deploy) không được liệt kê, duyệt hay từ chối (404) và không sinh tiền; khách cần nạp thì maker start một lượt mới. Audit và transfer cũ vẫn đọc được.
- **Kiểm trước khi deploy lên DB đang có dữ liệu:** `SELECT count(*) FROM approval_requests WHERE kind = 'DEPOSIT' AND status = 'PENDING';` phải bằng 0. Còn dòng nào thì duyệt hoặc từ chối bằng bản cũ trước, vì sau deploy dòng đó không hiện ở màn nào.
- **Seed, e2e và đo tải nạp qua route start.** Sub operator của chúng phải có trong `staff_directory` với loại maker (local: `auth:dev-token --kind maker`; AWS: `infra/scripts/seed-staff-directory.sh`), và số tiền nạp bằng máy phải không vượt ngưỡng duyệt, nếu không lượt chạy dừng chờ checker.
- **Start bị từ chối có audit.** 403 `WORKFLOW_NOT_STARTABLE` và `STAFF_NOT_REGISTERED` ném từ service nên không qua `RolesGuard`; service ghi cùng dòng `access.denied` / `DENIED` cho `POST /v1/workflows/:key/start` (BL-132), như route nạp cũ từng có. TC-WF-123.
- **Rủi ro đã biết:** admin ngừng `counter-deposit` hoặc publish một bản hỏng thì không còn đường nạp tiền nào cho tới khi publish lại một bản chạy được. Rollback code về trước PR này không cần migration.

## Cập nhật 2026-12-17: ngưỡng duyệt tính theo ngày

Ngưỡng so theo từng lượt thì chia nhỏ là lách được: ba lượt 84 triệu không cần checker. Ngưỡng nay áp cho **tổng nạp tại quầy trong ngày của một tài khoản**.

- **Còn lại hôm nay** = `DEPOSIT_APPROVAL_THRESHOLD` − các lệnh nạp đã ghi có từ 00:00 giờ Việt Nam (kể cả lệnh checker đã duyệt) − các lượt đang chờ duyệt nạp vào tài khoản đó, không âm. Lượt bị từ chối không tính.
- **Luật giữ ở hành động `deposit`, không ở đồ thị:** bước `deposit` chưa có quyết định duyệt phía trước mà vượt phần còn lại thì lỗi `DEPOSIT_APPROVAL_REQUIRED`. Bản admin tự publish thiếu Guard hay dùng Guard cũ cũng không lách được.
- **Đồng thời:** start của lượt có node `deposit` lấy `pg_advisory_xact_lock` theo số tài khoản trước khi kiểm form và giữ tới khi commit, kể cả lượt chỉ dừng chờ duyệt. Lượt thứ hai thấy task đang chờ của lượt thứ nhất.
- **Form và Guard dùng cùng một số:** tham chiếu `{{limits.depositApprovalRemaining}}`. `startable` trả `requiredIf.perAccount = true`, form hỏi `GET /v1/workflow-deposit-allowance` khi đã có số tài khoản. `counter-deposit` có bản published mới (migration `1795000052000`); lượt đang chờ vẫn chạy theo bản cũ.
- **Ghi chú** của node `deposit` (`params.note`) thành nội dung giao dịch, hiện ở lịch sử của khách. Tối đa 140 ký tự như nội dung chuyển khoản.

## Cập nhật 2026-12-17: field nghiệp vụ và thông tin cho checker

Ba workflow gài sẵn có bản published mới (migration `1795000053000`); lượt đang chờ vẫn chạy theo bản cũ.

- **`counter-deposit`** hỏi họ tên và CCCD người nộp (luôn), và nguồn tiền từ danh sách khi lượt thuộc diện phải duyệt (cùng điều kiện với ô "Người duyệt").
- **`fraud-review`** bắt buộc chọn lý do. Lý do "cờ gian lận" kèm một cờ và "rửa tiền" kèm một cảnh báo, server kiểm cờ hoặc cảnh báo đó thuộc đúng tài khoản (`INVALID_REFERENCE`); "công an yêu cầu" kèm số công văn. Lý do chỉ nằm trong dữ liệu của lượt chạy, khách không nhận (BR-13).
- **Ghi chú theo nhánh:** node `human` có thêm `requireApproveNote`. "Khóa thật" phải có ghi chú, "Bỏ khóa" thì không; `requireNote` vẫn là bắt buộc cho cả hai nhánh.
- **`create-staff`** hỏi họ tên, mã nhân viên, chi nhánh, lưu ở `staff_directory`. Mã nhân viên duy nhất, không phân biệt hoa thường.
- **Kiểu field mới:** `id_number` (CCCD), `fraud_flag`, `graph_alert`.
- **CCCD không lưu rõ:** `workflow_instances.input` giữ giá trị đã che (`••••••••4567`), giá trị thật được mã hóa như PII của khách (ADR-23) trong `workflow_instance_secrets` (chỉ thêm, `dbs_readonly` không có quyền). Chỉ checker của task còn mở thấy đủ 12 số; engine, audit và event chỉ thấy bản che.
- **Màn form và màn duyệt:** `GET /v1/workflow-account-context` trả chủ tài khoản đã che, cờ và cảnh báo cho form. `GET /v1/workflow-tasks/{id}` trả thêm `review` (số dư, 10 bút toán gần nhất, cờ, cảnh báo) chỉ cho người được giao task khi task còn mở.

## Cập nhật 2026-12-17: tệp đính kèm

`counter-deposit` và `fraud-review` có bản published mới (migration `1795000054000`); lượt đang chờ vẫn chạy theo bản cũ.

- **Kiểu field `file`:** giá trị là id của một tệp đã tải lên bằng `POST /v1/workflow-files`. Bắt buộc: giấy nộp tiền có chữ ký (luôn), chứng từ nguồn tiền (khi phải duyệt), đơn tố cáo (lý do khách tố cáo), công văn (lý do công an yêu cầu).
- **Giới hạn ở server:** PDF, PNG, JPEG, tối đa 5 MB; loại đọc từ byte đầu của tệp, không theo tên hay `Content-Type` client gửi.
- **Gắn một lần:** start gắn tệp vào lượt chạy trong cùng transaction. Chỉ tệp do chính người start tải lên và chưa gắn vào đâu; hai lượt tranh một tệp thì một lượt bị từ chối, không có tiền di chuyển. Sau khi gắn, trigger chặn sửa và xóa bản ghi.
- **Idempotency:** so tệp theo sha256, nên client thử lại và tải lại cùng nội dung vẫn nhận lại lượt cũ.
- **Đọc:** `GET /v1/workflow-files/{id}` chỉ cho người start và người được giao task của lượt, người khác 404. Mỗi lần tải có audit `workflow.file.download`.
- **Nơi lưu:** `WORKFLOW_FILES_BUCKET` thì S3 (task role chỉ có `PutObject`, `GetObject`); không có thì thư mục local, trừ `staging`/`production` là trả 503 `WORKFLOW_FILE_STORAGE_UNAVAILABLE` vì đĩa container mất theo task.
- **WAF:** common rule set không soi `POST /v1/workflow-files` (`SizeRestrictions_BODY` chặn body trên 8 KB); rate limit và known-bad-inputs vẫn áp dụng.
- **Tên tệp:** đuôi tên luôn theo loại đã nhận diện (`x.hta` chứa PDF thành `x.hta.pdf`), bỏ ký tự điều khiển và ký tự đổi chiều chữ, vì máy người duyệt chọn chương trình mở theo đuôi.
- **Chưa làm:** dọn tệp đã tải lên mà không gắn vào lượt nào, và quét mã độc.

### Deploy và rollback

- **Trước khi deploy** image có migration `1795000054000` lên một stack đang chạy: apply Terraform của `envs/*/session` (bucket, quyền task role, `WORKFLOW_FILES_BUCKET`, ngoại lệ WAF), rồi thử tải lên một tệp. Giấy nộp tiền là bắt buộc, nên thiếu kho tệp thì nạp tiền tại quầy dừng.
- **Không rollback image** về bản trước `1795000052000` sau khi các migration này đã chạy: ba migration publish graph mà code cũ không đọc được (`limits.depositApprovalRemaining`, kiểu field `id_number`, `file`), và `GET /v1/workflows/startable` của bản cũ trả 500 cho mọi nhân viên. Lỗi sau deploy thì sửa tiến (roll-forward). Down migration từ chối khi đã có lượt chạy ghim vào bản mới.

## Cập nhật 2026-12-18: bảng kê mệnh giá khi nạp tiền

`counter-deposit` có bản published mới (migration `1795000056000`); lượt đang chờ vẫn chạy theo bản cũ.

- **Kiểu field `cash_count`:** cấu hình có `matches`, khóa của một ô `money` bắt buộc trong cùng form; sai thì không publish được. Ô "Bảng kê tiền" bắt buộc, ngay sau số tiền.
- **Giá trị:** chuỗi `500000:10,100000:2`, tờ lớn trước, chỉ mệnh giá có tờ; kiểu `input` của API không đổi. 9 mệnh giá từ 500.000 đến 1.000. Sai định dạng, mệnh giá lạ hoặc trùng, số tờ không phải số nguyên dương: `INVALID_CASH_COUNT`; tổng khác số tiền: `CASH_COUNT_MISMATCH`. Cộng bằng `BigInt`.
- **Số tiền lẻ dưới 1.000 đ** không đếm được nên nạp tiền tại quầy tự bị từ chối.
- **Chuẩn hóa trước khi lưu**, nên gửi lại cùng `Idempotency-Key` với thứ tự mệnh giá khác vẫn là một lệnh, còn đổi số tờ thì bị `IDEMPOTENCY_KEY_REUSED`.
- **Không sửa được sau khi tạo:** bảng kê nằm trong `workflow_instances.input`, `dbs_api` không có quyền `UPDATE` cột này (có test giữ).
- **Không làm:** quỹ giao dịch viên, bảng kê cho rút tiền, ô tích "đã đếm trước mặt khách" (giấy nộp tiền có chữ ký khách đã bắt buộc đính kèm).

### Deploy và rollback

- Migration chạy trước image: trong lúc image `api` cũ còn sống, form nạp tiền mới làm `GET /v1/workflows/startable` và nạp tiền lỗi vài phút. Deploy ngoài giờ nạp tiền.
- Rollback phải **hạ migration `1795000056000` trước** khi quay về image cũ. Down migration từ chối khi đã có lượt chạy ghim vào bản mới; khi đó admin mở bản trước trong Workflow Builder, tạo bản nháp từ nó và publish, rồi mới đổi image. Các lượt của bản mới đang chờ duyệt phải được duyệt hoặc từ chối trước.

## Cập nhật 2026-12-18: một form đi xuyên suốt các bước

Trước đây mọi ô được nhập lúc start, người duyệt chỉ đọc. Nhiều nghiệp vụ cần người sau điền tiếp vào chính hồ sơ đó.

- **Một form, không thêm loại node.** Mọi ô vẫn khai ở node Start. Node `human` có thêm `fills`: khóa các ô được điền ở bước đó. Ô không thuộc bước nào được điền lúc start. Ô đã điền thì các bước sau chỉ đọc. Đồ thị cũ không có `fills` chạy như trước.
- **Luật hai người nằm ở engine, không ở đồ thị.** Chỉ quyết định `approved` của một **checker khác người start** mới đặt `approverId`, `deciderId` và `decision`. Bước maker hoàn tất không phải là duyệt, nên `deposit`, `confirm_lock`, `release_lock` vẫn đòi checker dù bản admin tự publish đặt bước maker ngay trước.
- **Giao việc:** `assignee` là khóa một ô `staff` (chọn lúc trước đó) hoặc `auto:maker` / `auto:checker`. Giao tự động chọn người cùng loại đã giữ một bước của lượt, không có thì người ít việc đang mở nhất; không bao giờ là người start. Không còn ai nhận được thì từ chối `422 WORKFLOW_NO_ASSIGNEE` và không ghi gì, nên không có lượt treo. Start kiểm trước mọi bước giao tự động, kể cả bước ở nhánh có thể không đi tới.
- **Validator:** mỗi ô chỉ thuộc một bước (`FILL_TWICE`); ô mà Guard, `requiredIf` hay `assignee` dùng phải được điền trước đó trên mọi đường đi (`FIELD_NOT_FILLED_YET`, ô của một bước chỉ tính trên cạnh `approved`); tham số của node `api` chỉ trỏ tới ô của form start (`PARAM_FROM_STEP_FIELD`); bước giao cho maker phải có ô để điền (`MAKER_STEP_WITHOUT_FILLS`). Quy tắc "trường người duyệt phải lọc checker" của W2 bỏ đi: maker cũng có "Việc của tôi".
- **Dữ liệu:** `workflow_instances.input` giữ nguyên, không sửa sau khi tạo. Giá trị nhập ở bước nằm ở bảng chỉ thêm `workflow_task_inputs` (migration `1795000058000`, một dòng cho một task). Ô nhạy cảm (`id_number`) lưu bản che, giá trị thật mã hóa gắn với task, như ADR-23; `dbs_readonly` không có quyền. Giá trị nhập không vào log, audit hay outbox.
- **API:** `POST /v1/workflow-tasks/{id}/decide` nhận thêm `input`, chỉ gồm ô của bước đó, kiểm bằng đúng bộ kiểm của form start. Ô bắt buộc chỉ đòi khi `approved`; ô lạ là `422 WORKFLOW_INPUT_INVALID`. Tệp tải lên ở một bước phải do chính người được giao task tải, gắn vào lượt trong cùng transaction.
- **Màn hình:** màn việc hiện ô đã điền chỉ đọc và ô của bước để nhập; phần vẽ ô dùng chung với màn start. Builder có "Ô điền ở bước này" và cách giao việc.

### Giới hạn đã biết

- Trạng thái lượt chạy đang chờ vẫn ghi "Đang chờ duyệt" kể cả khi bước đang mở là bước maker điền.
- Một checker từ chối ở bước sau không xóa `approverId` của lần duyệt trước đó; hành động đặt sau nhánh `rejected` phải được admin xem kỹ (hành vi có từ trước).

### Deploy và rollback

- Migration chỉ thêm bảng, chạy trước image là an toàn.
- Rollback image khi chưa có bản publish nào dùng `fills` hay `auto:` thì không cần hạ migration. Đã publish bản như vậy thì image cũ không đọc đúng: ngừng bản đó (hoặc publish lại bản cũ) và xử lý hết lượt đang chờ trước.
- Hạ `1795000058000` từ chối khi bảng đã có dữ liệu.

## Các phương án đã loại

| Phương án | Vì sao loại |
|---|---|
| Engine ngoài (Camunda, Temporal, Step Functions) | Thêm dịch vụ và chi phí AWS cho hai luồng nhỏ; không nằm cùng transaction với sổ cái nên mất tính "duyệt và ghi tiền là một commit" |
| Giữ luồng viết cứng, chỉ thêm trang | Không đạt yêu cầu "low-code": đổi luồng vẫn phải sửa code |
| Loại maker/checker là nhóm Cognito mới | Phải sửa Terraform và chạm user pool; cần luồng cấp quyền riêng và admin thứ hai |
| Hàng đợi "Available to Claim" cho checker | Người duyệt không đích danh nên khó kiểm bốn mắt và khó biết ai chịu trách nhiệm; chọn chỉ định đích danh |
| URL tùy ý ở node `api` | Builder thành đường gọi dịch vụ bất kỳ từ role API |
