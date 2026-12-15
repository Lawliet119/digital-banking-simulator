# Engine workflow, PR W1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Engine workflow (dữ liệu, bộ thông dịch, hai hành động), API cho nhân viên, màn Start Flow và My Tasks, hai workflow dựng sẵn chạy được từ đầu đến cuối.

**Architecture:** Module mới `backend/src/modules/workflow` (SQL tường minh, ADR-07). Đồ thị JSON lưu trong `workflow_versions`, instance ghim phiên bản, engine chạy trong một transaction cho tới khi gặp `human` hoặc `end`. Hành động `api` là danh sách cố định trong code; `deposit` gọi `DepositService` của module ledger, `create_staff_account` gọi cổng `UserDirectory` của module identity. Giao diện thêm nhóm menu Workflow xổ xuống.

**Tech Stack:** NestJS 11, TypeORM (SQL thô), Postgres 17, Jest (unit + db-spec), React 19, react-router 7, TanStack Query, vitest, Cognito (`@aws-sdk/client-cognito-identity-provider`).

**Spec:** `docs/superpowers/specs/2026-12-15-workflow-engine-design.md`. Mockup: `C:\Users\ADMIN\orca\workspaces\digital-banking-simulator\ui-mockup\workflow-screens.html`. W2 (Workflow Builder) và W3 (gỡ đường nạp tiền cũ) là kế hoạch riêng, **ngoài** kế hoạch này.

## Global Constraints

- Trả lời và viết tài liệu bằng tiếng Việt; mã lỗi, tên cột, tên hàm bằng tiếng Anh.
- Chạy Node 24 (`export PATH="$(cygpath -u "$APPDATA/fnm/node-versions/v24.22.2/installation"):$PATH"; hash -r` trong mỗi lệnh Bash).
- Việc cục bộ cách ly AWS: `AWS_CONFIG_FILE=/tmp/no-aws-config AWS_SHARED_CREDENTIALS_FILE=/tmp/no-aws-creds AWS_EC2_METADATA_DISABLED=true`, không đọc `~/.aws`. **Không apply Terraform và không gọi AWS thật.**
- Ranh giới module (eslint ép): module khác chỉ import qua `@modules/<tên>` (`index.ts`); không đọc/ghi bảng của module khác; cần dữ liệu thì gọi hàm module đó export, truyền `EntityManager`. `users` thuộc identity, `accounts` thuộc accounts, `idempotency_keys`/sổ cái thuộc ledger.
- Tiền là chuỗi số nguyên VND, so sánh bằng `BigInt`, không bao giờ `Number`.
- Mọi route có `@Roles(...)` (test `roles-app` bắt thiếu). Mọi mã lỗi mới khai báo ở `ErrorCode` và `@ApiErrorCodes`; `docs/03_HIGH_LEVEL_ARCHITECTURE.md` mục 7.1 và `docs/deliverables/openapi.json` + `frontend/src/api/schema.d.ts` phải khớp (test `openapi-completeness`).
- Giao diện không có văn bản giải thích (không panel hướng dẫn, mô tả dài); nhãn tiếng Việt như mockup.
- Mật khẩu tạm không bao giờ vào `input`, `context`, `workflow_steps`, audit hay log.
- Commit theo từng task, thông điệp tiếng Việt, kết thúc bằng `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>` và dòng `Techlead waiver: <ràng buộc đã bỏ qua>`. Không push `main`.
- DB-spec chạy với `DATABASE_URL=postgres://banking:banking_local_only@localhost:55441/postgres` (container `dbs-pg-test`, đã có sẵn nếu còn chạy; nếu không: `docker run -d --name dbs-pg-test -e POSTGRES_USER=banking -e POSTGRES_PASSWORD=banking_local_only -p 55441:5432 postgres:17`). Lệnh: `npx jest --config ./test/jest-db.js <đường dẫn>`.

## Review Focus

Các đầu vào mà spec ngầm hiểu nhưng không task nào "hiển nhiên" kiểm tra; mỗi dòng có test ở task sở hữu:

1. Số tiền viết kiểu `0100000000`, `1.000`, `1e8`, `-5`, `0`, số vượt `bigint` bài toán: chỉ chấp nhận `^[1-9][0-9]{0,17}$`, còn lại 422 `WORKFLOW_INPUT_INVALID` (Task 2, Task 6).
2. Khóa lạ trong `input` (`__proto__`, `constructor`, trường không khai báo) và chuỗi dài hơn giới hạn: 422, không bao giờ lọt vào `context` (Task 2).
3. Gửi lại cùng `Idempotency-Key` khi start (nhấn hai lần): trả đúng instance cũ, không tạo instance thứ hai, không ghi có hai lần (Task 6).
4. Hai người duyệt cùng lúc một task, hoặc duyệt task của instance không còn `WAITING`: đúng một người thắng, người còn lại nhận 409 (Task 6).
5. Số tài khoản không tồn tại, hoặc tài khoản bị khóa: nhánh `failure` với mã lỗi rõ ràng, instance `FAILED`, **không** 500 và không để lại tiền treo (Task 5, Task 6).
6. Email có hoa/thường lẫn lộn hoặc khoảng trắng: chuẩn hóa chữ thường, hai lần tạo cùng email thì lần sau `STAFF_ALREADY_EXISTS` (Task 5).
7. Người start và người duyệt là cùng một người (kể cả khác hoa/thường email không liên quan; so theo `users.id`): 422 ngay lúc start (Task 6).

## File Structure

Backend (tất cả mới, trừ chỗ ghi "sửa"):

- `src/database/migrations/<timestamp>-AddWorkflowEngine.ts`: bảng, ràng buộc, trigger, quyền, hạt giống hai workflow.
- `src/modules/workflow/graph/graph.types.ts`, `expression.ts`, `input-validator.ts`, `graph.validator.ts`: thuần túy, không DB.
- `src/modules/workflow/actions/action.ts`, `create-staff.action.ts`, `deposit.action.ts`, `catalog.ts`.
- `src/modules/workflow/staff/staff-directory.service.ts`.
- `src/modules/workflow/engine/workflow-engine.ts`: chạy đồ thị.
- `src/modules/workflow/workflow.service.ts`, `workflow.controller.ts`, `workflow.dto.ts`, `workflow.module.ts`, `index.ts`, `README.md`.
- `src/modules/identity/user-directory.ts` (cổng + bản Cognito + bản local), sửa `identity.module.ts`, `index.ts`, `identity.service.ts` (thêm `ensureUser`).
- Sửa: `src/modules/index.ts`, `src/modules/ledger/deposit.service.ts` (thêm `postForWorkflow`), `ledger/index.ts`, `ledger.module.ts` (export), `src/modules/audit/audit.registry.ts`, `src/common/errors/error-code.enum.ts`, `src/scripts/dev-auth.ts`, `package.json` (+ `@aws-sdk/client-cognito-identity-provider`).

Frontend: `src/features/workflow/{StartFlowPage,StartFormPage,RunPage,MyTasksPage,TaskPage}.tsx`, `src/lib/workflow.ts`; sửa `src/components/Layout.tsx`, `src/routes.tsx`, `src/lib/audit.ts`, `src/api/schema.d.ts` (sinh).

Hạ tầng và tài liệu: `infra/terraform/envs/{dev,prod}/session/iam.tf` (+ test dev), `infra/scripts/seed-cognito.sh` hoặc script seed cloud (ghi `staff_directory`), `docs/adr/0025-workflow-engine.md`, `docs/adr/README.md`, `docs/03_HIGH_LEVEL_ARCHITECTURE.md`, `backend/src/modules/README.md`.

---

### Task 1: Migration và ràng buộc DB

**Files:**
- Create: `backend/src/database/migrations/1795000050000-AddWorkflowEngine.ts` (timestamp lớn hơn migration mới nhất trên `main`; kiểm tra `ls src/database/migrations | tail -1` rồi cộng)
- Test: `backend/test/db/workflow-schema.db-spec.ts`

**Interfaces:**
- Produces (bảng, đúng tên cột của spec §2): `workflow_definitions(id, key unique, name, description, start_roles text[], start_kind text null, created_by uuid null, created_at)`, `workflow_versions(id, definition_id, version int, status, graph jsonb, created_by uuid null, created_at, published_at)`, `workflow_instances(id, version_id, started_by uuid, status, input jsonb, context jsonb, current_node text null, idempotency_key text, error_code text null, created_at, finished_at)`, `workflow_tasks(id, instance_id, node_id, assignee_id uuid, status, decision, note, created_at, decided_at)`, `workflow_steps(id, instance_id, node_id, node_type, outcome, error_code, at)`, `staff_directory(user_id uuid unique, email, role, kind, created_via_instance uuid null, created_at)`.
- Produces (hạt giống): definition `create-staff` (`start_roles={admin}`, `start_kind=null`) và `counter-deposit` (`start_roles={operator}`, `start_kind='maker'`), mỗi cái có bản `published` v1 với `graph` như spec §4. Id node cố định để service tham chiếu: `create-staff`: `start`, `create`, `ok`, `err`; `counter-deposit`: `start`, `big`, `approve`, `pay_approved`, `pay_direct`, `ok`, `rejected`, `err`. Nhãn cạnh đúng bảng spec §3. Người tạo (`created_by`) null vì là hạt giống.

- [ ] **Step 1: Viết `workflow-schema.db-spec.ts` (đỏ).** Dùng `createTempDatabase` + chạy migration như các db-spec khác (mẫu: `test/db/maker-checker.db-spec.ts`). Các `it` (tên bắt đầu `TC-WF-`): (a) sau migration có đúng hai definition và mỗi cái đúng một version `published`; (b) mỗi `graph` hạt giống có một `start` và `end`, mọi node (trừ `end`) có đủ cạnh ra theo nhãn của loại node; (c) chèn version thứ hai `published` cho cùng definition → lỗi `23505`; (d) `UPDATE workflow_versions SET graph=...` trên bản `published` → lỗi (trigger), trên `draft` → được; (e) `workflow_tasks` với `assignee_id` bằng `started_by` của instance → lỗi (CHECK qua trigger hoặc ràng buộc, xem Step 3); (f) quyết định lần hai cho một task → lỗi; (g) `staff_directory` chèn `role='operator'` không có `kind` → lỗi, `role='admin'` có `kind='maker'` → lỗi; (h) role `dbs_api` không `UPDATE` được `staff_directory` và không `DELETE` được bảng nào trong sáu bảng; (i) `down()` từ chối khi đã có dòng `workflow_instances` (như `AddCheckerEntitlement` của nhánh WIP: `git show e64b89dc:backend/src/database/migrations/1795000044000-AddCheckerEntitlement.ts` để lấy mẫu `forbid_mutation`, trigger quyết-định-một-lần và cách `down()` từ chối).
- [ ] **Step 2: Chạy, thấy đỏ.** `npx jest --config ./test/jest-db.js test/db/workflow-schema` → FAIL (chưa có bảng).
- [ ] **Step 3: Viết migration `AddWorkflowEngine1795000050000`.** Thêm: CHECK trạng thái (`workflow_versions.status IN ('draft','published','inactive')`; `workflow_instances.status IN ('RUNNING','WAITING','COMPLETED','REJECTED','FAILED')`; `workflow_tasks.status IN ('OPEN','DONE')`, `decision IN ('approved','rejected')` và `status='DONE' ⇔ decision IS NOT NULL AND decided_at IS NOT NULL`); chỉ mục duy nhất một phần `workflow_versions(definition_id) WHERE status='published'`; duy nhất `(definition_id, version)`, `(started_by, idempotency_key)` trên instance; chỉ mục `workflow_tasks(assignee_id, status)`; trigger chặn sửa `graph` khi `OLD.status <> 'draft'` và chặn đổi trạng thái ngược chiều; trigger "task chỉ được quyết một lần" và trigger kiểm tra `assignee_id <> instance.started_by` khi INSERT task; `staff_directory` CHECK `(role='operator') = (kind IS NOT NULL)` và `kind IN ('maker','checker')`, `role IN ('operator','auditor','admin')`; `forbid_mutation()` cho DELETE/TRUNCATE sáu bảng; `GRANT SELECT,INSERT` cho `dbs_api` (cộng `UPDATE` chỉ trên các cột trạng thái cần của `workflow_instances`, `workflow_tasks`, và `UPDATE(status, published_at)` + `UPDATE(graph)` của `workflow_versions`), `GRANT SELECT` cho `dbs_readonly`; `staff_directory` chỉ `INSERT,SELECT`; `down()` từ chối khi có dòng bằng chứng. Gieo hạt giống hai workflow như Interfaces.
- [ ] **Step 4: Chạy, thấy xanh.** Cùng lệnh Step 2 → PASS. Chạy thêm `migration-revert.db-spec` và `db-roles.db-spec` (từng file một) để chắc không phá.
- [ ] **Step 5: Commit** `feat(workflow): bảng engine workflow, danh bạ nhân viên và hạt giống hai workflow`.

---

### Task 2: Biểu thức, kiểm tra đầu vào, so sánh Guard (thuần túy)

**Files:**
- Create: `backend/src/modules/workflow/graph/graph.types.ts`, `expression.ts`, `input-validator.ts`
- Test: `backend/src/modules/workflow/graph/expression.spec.ts`, `input-validator.spec.ts`

**Interfaces:**
- Produces (`graph.types.ts`): `type NodeType='start'|'guard'|'human'|'api'|'end'`; `type EdgeLabel='next'|'true'|'false'|'approved'|'rejected'|'success'|'failure'`; `const OUT_LABELS: Record<NodeType, EdgeLabel[]>` (`start:['next'] guard:['true','false'] human:['approved','rejected'] api:['success','failure'] end:[]`); `type FieldType='text'|'email'|'money'|'account_number'|'select'|'staff'`; `interface StartField{key:string;label:string;type:FieldType;required:boolean;requiredIf?:{field:string;op:'=='|'!=';value:string}|{field:string;op:'>';value:string};options?:string[];staffFilter?:{role:'operator';kind:'maker'|'checker'}}`; `interface GuardConfig{left:string;op:'>'|'>='|'<'|'<='|'=='|'!=';right:string}`; `interface HumanConfig{title:string;assignee:string;requireNote:boolean}`; `interface ApiConfig{action:string;params:Record<string,string>}`; `interface EndConfig{result:'completed'|'rejected'|'failed'}`; `interface GraphNode{id:string;type:NodeType;label:string;position:{x:number;y:number};config:unknown}`; `interface GraphEdge{id:string;from:string;to:string;label:EdgeLabel}`; `interface WorkflowGraph{nodes:GraphNode[];edges:GraphEdge[]}`.
- Produces (`expression.ts`): `interface Scope{input:Record<string,string>;limits:{depositApprovalThreshold:string};actor:string}`; `resolveRef(value:string,scope:Scope):string` (chuỗi không có `{{}}` là hằng; `{{key}}` lấy `scope.input[key]`; `{{limits.depositApprovalThreshold}}`; `{{actor}}`; khóa không tồn tại ném `ExpressionError('UNKNOWN_REF')`); `evaluateGuard(config:GuardConfig,scope:Scope):boolean` (cả hai vế khớp `^-?[0-9]+$` thì so bằng `BigInt`; `==`/`!=` với chuỗi thường so chuỗi; toán tử thứ tự mà vế không phải số nguyên ném `ExpressionError('GUARD_NOT_NUMERIC')`); `class ExpressionError extends Error{code:string}`; `refsIn(value:string):string[]` (liệt kê khóa tham chiếu để validator kiểm tra).
- Produces (`input-validator.ts`): `validateStartInput(fields:StartField[],raw:unknown,ctx:{staffLookup:(userId:string,filter:{role:'operator';kind:'maker'|'checker'})=>Promise<boolean>;starterId:string;limits:Scope['limits']}):Promise<{ok:true;input:Record<string,string>}|{ok:false;issues:{field:string;code:string}[]}>`. Quy tắc: `raw` phải là object thường; khóa không khai báo → lỗi (kể cả `__proto__`, `constructor`); `text` NFC, trim, 1..200 ký tự, không ký tự điều khiển; `email` chữ thường, trim, ≤254, regex đơn giản `^[^\s@]+@[^\s@]+\.[^\s@]+$`; `money` khớp `^[1-9][0-9]{0,17}$`; `account_number` đúng 12 chữ số (bỏ khoảng trắng trước khi kiểm); `select` nằm trong `options`; `staff` là UUID, qua `staffLookup`, khác `starterId`; `required` và `requiredIf` (điều kiện đánh giá trên các trường đã chuẩn hóa; `>` so sánh `BigInt`); trường không bắt buộc mà vắng thì không có trong kết quả.

- [ ] **Step 1: Viết `expression.spec.ts` (đỏ).** Test: `resolveRef('{{amount}}', scope)` trả giá trị; `resolveRef('{{nope}}')` ném `UNKNOWN_REF`; `evaluateGuard({left:'{{amount}}',op:'>',right:'{{limits.depositApprovalThreshold}}'})` với `amount='100000001'`, ngưỡng `'100000000'` → `true`; với `'100000000'` → `false` (biên); `'9007199254740993' > '9007199254740992'` → `true` (chứng minh dùng BigInt); `'abc' > '1'` ném `GUARD_NOT_NUMERIC`; `'a' == 'a'` → `true`.
- [ ] **Step 2: Viết `input-validator.spec.ts` (đỏ).** Test theo Review Focus 1, 2, 6: các chuỗi tiền `'0100000000','1.000','1e8','-5','0',''` đều bị từ chối với `code:'INVALID_MONEY'`; `{"__proto__":{}}` và khóa lạ bị từ chối với `UNKNOWN_FIELD`; email `'  Quang.LE@DBS.local '` → `'quang.le@dbs.local'`; chuỗi 201 ký tự bị từ chối; `requiredIf amount > ngưỡng` làm `approver` bắt buộc khi `amount='100000001'` và không bắt buộc khi `'100000000'`; `staffLookup` trả `false` → `STAFF_NOT_ALLOWED`; `staff` trùng `starterId` → `SELF_ASSIGN`.
- [ ] **Step 3: Chạy, thấy đỏ.** `npx jest --config ./test/jest-unit.js src/modules/workflow/graph` → FAIL.
- [ ] **Step 4: Cài `graph.types.ts`, `expression.ts`, `input-validator.ts`** theo Interfaces. Dùng `String.prototype.normalize('NFC')`; kiểm tra object thường bằng `Object.getPrototypeOf(raw) === Object.prototype`; tạo kết quả bằng `Object.create(null)` rồi sao ra object thường để không dính prototype.
- [ ] **Step 5: Chạy, thấy xanh.** Cùng lệnh Step 3 → PASS; `npm run typecheck`.
- [ ] **Step 6: Commit** `feat(workflow): biểu thức, so sánh Guard bằng BigInt và kiểm tra đầu vào start`.

---

### Task 3: Kiểm tra đồ thị khi publish

**Files:**
- Create: `backend/src/modules/workflow/graph/graph.validator.ts`
- Test: `backend/src/modules/workflow/graph/graph.validator.spec.ts`

**Interfaces:**
- Consumes: `WorkflowGraph`, `OUT_LABELS`, `refsIn`, `StartField` (Task 2); `interface ActionCatalog{has(name:string):boolean;requiredParams(name:string):string[]}` (Task 5 sẽ cài; ở đây test dùng bản giả).
- Produces: `interface GraphIssue{code:string;nodeId?:string;message:string}`; `validateGraph(graph:WorkflowGraph,catalog:ActionCatalog):GraphIssue[]` (rỗng nghĩa là hợp lệ). Mã: `NO_START`, `MANY_START`, `CYCLE`, `UNREACHABLE_END`, `MISSING_EDGE` (kèm nhãn thiếu), `DUPLICATE_EDGE`, `UNKNOWN_REF`, `ASSIGNEE_NOT_STAFF_FIELD`, `UNKNOWN_ACTION`, `MISSING_PARAM`, `DANGLING_EDGE`, `EDGE_FROM_END`.

- [ ] **Step 1: Viết spec (đỏ).** Một hàm dựng đồ thị hợp lệ nhỏ (start→api→end hai nhánh) rồi mỗi `it` làm hỏng đúng một chỗ và kỳ vọng đúng một mã kèm `nodeId`: thêm cạnh quay lại tạo chu trình → `CYCLE`; xóa cạnh `failure` → `MISSING_EDGE`; hai start → `MANY_START`; node không tới được end (cạnh đi vào vòng lặp không thoát không phải chu trình, dùng node cô lập) → `UNREACHABLE_END`; `params` chứa `{{khongco}}` → `UNKNOWN_REF`; `human.assignee` trỏ trường kiểu `text` → `ASSIGNEE_NOT_STAFF_FIELD`; action lạ → `UNKNOWN_ACTION`; thiếu tham số bắt buộc → `MISSING_PARAM`; cạnh trỏ node không có → `DANGLING_EDGE`. Thêm test: hai đồ thị hạt giống của migration Task 1 (đọc từ `src/database/migrations` bằng cách export hằng `SEED_GRAPHS` từ một file nhỏ `workflow-seed.graphs.ts` mà migration cũng dùng) đều trả `[]`.
- [ ] **Step 2: Chạy, thấy đỏ.** → FAIL.
- [ ] **Step 3: Cài `validateGraph`.** Phát hiện chu trình bằng DFS ba màu; tới-được-end bằng duyệt ngược từ các node `end`. Chuyển hạt giống graph của migration sang `workflow-seed.graphs.ts` (Task 1 sửa lại import) để test và migration dùng một nguồn.
- [ ] **Step 4: Chạy, thấy xanh;** chạy lại `workflow-schema.db-spec` để chắc migration vẫn gieo đúng.
- [ ] **Step 5: Commit** `feat(workflow): kiểm tra đồ thị khi publish`.

---

### Task 4: Cổng UserDirectory và danh bạ nhân viên

**Files:**
- Create: `backend/src/modules/identity/user-directory.ts`, `backend/src/modules/workflow/staff/staff-directory.service.ts`
- Modify: `backend/src/modules/identity/identity.module.ts`, `identity/index.ts`, `identity/identity.service.ts`, `backend/package.json` + `package-lock.json`, `backend/src/scripts/dev-auth.ts`
- Test: `backend/src/modules/identity/user-directory.spec.ts`, `backend/test/db/staff-directory.db-spec.ts`

**Interfaces:**
- Produces (identity): `abstract class UserDirectory{abstract createUser(input:{email:string;role:'operator'|'auditor'|'admin'}):Promise<{sub:string}>}`; `class CognitoUserDirectory(poolId:string|undefined)` dùng `AdminCreateUserCommand` với `UserAttributes:[email, email_verified='true']`, `DesiredDeliveryMediums:['EMAIL']` (không đặt `MessageAction`, không đặt `TemporaryPassword`, để Cognito tự sinh và gửi), rồi `AdminAddUserToGroupCommand`; lỗi thêm nhóm thì `AdminDeleteUserCommand` bù trừ rồi ném lại; `UsernameExistsException` → ném `UserDirectoryError('ALREADY_EXISTS')`. `class LocalUserDirectory` sinh `randomUUID()` làm `sub`, không gọi mạng. `class UserDirectoryError extends Error{code:'ALREADY_EXISTS'|'PROVIDER_FAILED'}`. `IdentityService.ensureUser(manager:EntityManager,sub:string):Promise<string>` trả `users.id` (dùng câu `INSERT … ON CONFLICT DO NOTHING RETURNING id` hiện có ở `identity.service.ts` dòng 16, rồi `SELECT` khi trả về rỗng). Provider theo chế độ: `authConfig` local → `LocalUserDirectory`, ngược lại `CognitoUserDirectory(env.COGNITO_USER_POOL_ID)`; `IdentityModule` export `UserDirectory`. Có thể lấy khung provider từ nhánh WIP: `git show e64b89dc:backend/src/modules/identity/identity.module.ts` và `…/user-directory.ts` (chỉ giữ `createUser`, bỏ `operators`/`find`).
- Produces (workflow): `class StaffDirectoryService{insert(manager,row:{userId:string;email:string;role:'operator'|'auditor'|'admin';kind:'maker'|'checker'|null;viaInstance:string|null}):Promise<void>; find(manager,userId:string):Promise<{email:string;role:string;kind:'maker'|'checker'|null}|undefined>; findByEmail(manager,email:string):Promise<{userId:string}|undefined>; list(manager,filter:{role:'operator';kind:'maker'|'checker'},excludeUserId:string):Promise<{userId:string;email:string}[]>}` (SQL tường minh trên `staff_directory`).
- Modify `dev-auth.ts`: lệnh tạo token dev nhận thêm `--kind maker|checker` cho role `operator` và ghi dòng `users` + `staff_directory` vào DB đang dùng nếu có `DATABASE_URL`; nếu không có `DATABASE_URL` thì in nhắc lệnh SQL tương đương. (Đọc `dev-auth.ts` để theo đúng cách nó nhận tham số hiện tại.)

- [ ] **Step 1: Viết `user-directory.spec.ts` (đỏ).** Với client Cognito giả (inject `CognitoIdentityProviderClient` giả bằng `aws-sdk-client-mock` nếu repo đã dùng, nếu chưa thì gói `send` bằng một đối tượng giả có cùng chữ ký): `createUser` gửi `AdminCreateUserCommand` có `DesiredDeliveryMediums=['EMAIL']`, `email_verified='true'`, **không có** `TemporaryPassword` và `MessageAction`; sau đó `AdminAddUserToGroupCommand` đúng nhóm; khi thêm nhóm lỗi thì có `AdminDeleteUserCommand` và lỗi được ném lại; `UsernameExistsException` → `UserDirectoryError('ALREADY_EXISTS')`; `LocalUserDirectory.createUser` trả `sub` là UUID và không gọi mạng.
- [ ] **Step 2: Viết `staff-directory.db-spec.ts` (đỏ).** `insert` rồi `find`/`findByEmail`/`list` (loại `excludeUserId`, lọc đúng `kind`); chèn trùng email (so không phân biệt hoa/thường) → lỗi duy nhất (thêm chỉ mục duy nhất `lower(email)` trong migration Task 1 nếu chưa có: **quay lại sửa migration Task 1**); `IdentityService.ensureUser` gọi hai lần trả cùng `users.id`.
- [ ] **Step 3: Chạy, thấy đỏ.** Unit: `npx jest --config ./test/jest-unit.js src/modules/identity/user-directory`; db: `npx jest --config ./test/jest-db.js test/db/staff-directory`.
- [ ] **Step 4: Cài các lớp ở Interfaces;** thêm dependency `npm i @aws-sdk/client-cognito-identity-provider` ở `backend/`.
- [ ] **Step 5: Chạy xanh;** `npm run typecheck` và `npm run lint:check` (eslint ép ranh giới module: `workflow` chỉ gọi `IdentityService`/`UserDirectory` qua `@modules/identity`).
- [ ] **Step 6: Commit** `feat(workflow): cổng UserDirectory, ensureUser và danh bạ nhân viên`.

---

### Task 5: Hành động `create_staff_account` và `deposit`

**Files:**
- Create: `backend/src/modules/workflow/actions/action.ts`, `create-staff.action.ts`, `deposit.action.ts`, `catalog.ts`
- Modify: `backend/src/modules/ledger/deposit.service.ts`, `ledger/index.ts`, `ledger/ledger.module.ts` (export `DepositService`)
- Test: `backend/test/db/workflow-actions.db-spec.ts`

**Interfaces:**
- Produces (`action.ts`): `interface ActionContext{manager:EntityManager;instanceId:string;nodeId:string;starterId:string;starterRoles:Role[];approverId:string|null;correlationId:string}`; `type ActionResult={ok:true;output?:Record<string,string>}|{ok:false;errorCode:string}`; `interface WorkflowAction{readonly name:string;readonly requiredParams:string[];run(ctx:ActionContext,params:Record<string,string>):Promise<ActionResult>}`. `catalog.ts`: `@Injectable() class ActionCatalogService implements ActionCatalog{has(name):boolean;requiredParams(name):string[];get(name):WorkflowAction}` đăng ký đúng hai hành động.
- Produces (ledger): `DepositService.postForWorkflow(manager:EntityManager,input:{actor:string;instanceId:string;nodeId:string;toId:string;amount:Money;correlationId:string}):Promise<{transferId:string|null;errorCode:string|null}>`: kiểm `DEPOSIT_LIMIT_PER_TX` (vượt → `{errorCode:'DEPOSIT_LIMIT_EXCEEDED'}`, ghi audit từ chối như `deposit()` hiện tại), `claimKey(manager, actor, 'wf:<instanceId>:<nodeId>', hash)` (đã có khóa thì ném `Error('Workflow step was already posted')`), rồi `post(...)` hiện có; tài khoản không ACTIVE (`rejected`) → `{transferId, errorCode:'ACCOUNT_NOT_ACTIVE'}`. **Không** lọc ngưỡng 100 triệu ở đây (nhánh `Guard` của workflow đã làm việc đó). Export `DepositService` qua `ledger/index.ts` và `LedgerModule.exports`.
- Behaviour `create_staff_account`: params `email, role, kind?`; chuẩn hóa email chữ thường; `role` ∈ `operator|auditor|admin`; `kind` bắt buộc khi và chỉ khi `role='operator'` (sai → `{ok:false,errorCode:'INVALID_PARAMS'}`); email đã có trong `staff_directory` → `{ok:false,errorCode:'STAFF_ALREADY_EXISTS'}` (không gọi Cognito); gọi `UserDirectory.createUser`; `UserDirectoryError('ALREADY_EXISTS')` → `STAFF_ALREADY_EXISTS`; `PROVIDER_FAILED` → `{ok:false,errorCode:'STAFF_PROVIDER_FAILED'}`; thành công: `IdentityService.ensureUser(manager, sub)` rồi `StaffDirectoryService.insert(...)` (kèm `viaInstance: ctx.instanceId`), audit `staff.create` (target `staff`, id = `users.id`, metadata chỉ gồm `role`, `kind`; **không email, không mật khẩu**), trả `{ok:true}`.
- Behaviour `deposit`: params `accountNumber, amount, note?`; `accountIdByNumber(manager, accountNumber)` (từ `@modules/accounts`) không thấy → `{ok:false,errorCode:'ACCOUNT_NOT_FOUND'}`; người thực hiện = `ctx.approverId ?? ctx.starterId`; kết quả `errorCode` của `postForWorkflow` chuyển thành `{ok:false,errorCode}`; `note` không đi vào sổ cái (chỉ nằm trong `workflow_instances.input`).

- [ ] **Step 1: Viết `workflow-actions.db-spec.ts` (đỏ).** Dựng app test như `test/db/operator-deposits.db-spec.ts` (đọc nó để lấy cách tạo tài khoản khách, tài khoản funding và số dư). Test: `deposit` thành công tăng số dư tài khoản đích đúng `amount` và giảm tài khoản funding, `transfers.actor` là người start khi `approverId=null` và là người duyệt khi có; chạy `deposit` hai lần cùng `instanceId+nodeId` → lần hai ném lỗi (không ghi có hai lần); số tài khoản lạ → `ACCOUNT_NOT_FOUND`, số dư không đổi; tài khoản `LOCKED` → `ACCOUNT_NOT_ACTIVE`; số tiền trên `DEPOSIT_LIMIT_PER_TX` → `DEPOSIT_LIMIT_EXCEEDED`; `create_staff_account` với `LocalUserDirectory`: có dòng `users` và `staff_directory` đúng `kind`, email chuẩn hóa chữ thường, gọi lần hai cùng email (khác hoa/thường) → `STAFF_ALREADY_EXISTS`, `role='admin'` kèm `kind` → `INVALID_PARAMS`, bản ghi audit `staff.create` không chứa email; với `UserDirectory` giả ném `PROVIDER_FAILED` → `STAFF_PROVIDER_FAILED` và không có dòng nào được ghi.
- [ ] **Step 2: Chạy, thấy đỏ.** `npx jest --config ./test/jest-db.js test/db/workflow-actions` → FAIL.
- [ ] **Step 3: Cài `postForWorkflow`** (tách phần kiểm hạn mức của `deposit()` thành hàm riêng dùng chung để khỏi lặp), các lớp hành động và `ActionCatalogService`. Thêm hành động audit `staff.create` và target type `staff` vào `audit.registry.ts` (và `workflow.start`, `workflow.task.decide`, target types `workflow_instance`, `workflow_task` để Task 6 dùng; test registry trong `audit` có thể cần cập nhật số lượng).
- [ ] **Step 4: Chạy xanh;** chạy thêm `operator-deposits.db-spec` và `maker-checker.db-spec` để chắc `deposit()` hiện có không đổi hành vi (hàm dùng chung được tách ra).
- [ ] **Step 5: Commit** `feat(workflow): hai hành động tạo nhân viên và nạp tiền, DepositService.postForWorkflow`.

---

### Task 6: Engine, dịch vụ start/duyệt và API

**Files:**
- Create: `backend/src/modules/workflow/engine/workflow-engine.ts`, `workflow.service.ts`, `workflow.controller.ts`, `workflow.dto.ts`, `workflow.module.ts`, `index.ts`, `README.md`
- Modify: `backend/src/modules/index.ts` (đăng ký `WorkflowModule` vào `apiModules`), `src/common/errors/error-code.enum.ts`, `modules.spec.ts` (thêm test như dòng `accounts`), `modules/README.md` (thêm hàng bảng)
- Test: `backend/test/db/workflow-engine.db-spec.ts`, `backend/test/roles-app.e2e-spec.ts` (đã có; chạy lại)

**Interfaces:**
- Consumes: `validateStartInput`, `evaluateGuard`, `resolveRef` (Task 2); `validateGraph` không dùng ở W1 (chỉ publish ở W2); `ActionCatalogService` (Task 5); `StaffDirectoryService` (Task 4); `TransactionService`; `AuditService.record(manager, {actor, role, action, outcome:'SUCCESS', target:{type,id}, correlationId, metadata})`; `limitsConfig.deposit.approvalThreshold`.
- Produces (engine): `class WorkflowEngine{run(manager:EntityManager,instanceId:string,ctx:{correlationId:string;approverId:string|null;starterRoles:Role[]}):Promise<void>}`: khóa instance `FOR UPDATE`, đọc `graph` của `version_id`, bắt đầu từ `current_node` (hoặc node `start`), lặp: `start` → ghi bước, đi cạnh `next`; `guard` → `evaluateGuard`, đi `true`/`false`; `api` → `catalog.get(action).run`, đi `success`/`failure`, lưu `error_code` của lần lỗi gần nhất vào biến cục bộ; `human` → chèn `workflow_tasks(OPEN)` cho `assignee` đã chuẩn hóa trong `input`, đặt instance `WAITING`, `current_node`, dừng; `end` → đặt `COMPLETED`/`REJECTED`/`FAILED` (`failed` ghi `error_code`), `finished_at=clock_timestamp()`, dừng. Mỗi node ghi một dòng `workflow_steps`. Mọi lỗi hạ tầng (ném) thì transaction rollback và `WorkflowService` ghi `FAILED` ở transaction riêng.
- Produces (service, chữ ký chính): `start(user:CurrentUserInfo,key:string,idemKey:string,rawInput:unknown,correlationId:string):Promise<{instanceId:string;status:string}>`; `startable(user):Promise<{key:string;name:string;version:number;fields:StartField[]}[]>`; `listInstances(user)`, `getInstance(user,id):Promise<InstanceDetailDto>`; `listTasks(user,query:{status:'open'|'done'}):Promise<TaskListDto>`, `getTask(user,id):Promise<TaskDetailDto>` (kèm tên chủ tài khoản **đã che** bằng cách dùng bộ che tên hiện có của ADR-22 — tìm hàm trong `accounts/account-query.service.ts` hoặc `operator-account-search.service.ts` và export nó qua `@modules/accounts` nếu chưa có; lấy chủ tài khoản qua `AccountHolderReader.holdersOf`), `decide(user,taskId:string,body:{decision:'approved'|'rejected';note?:string},correlationId):Promise<{instanceStatus:string}>`; `staffForPicker(user,query:{role:'operator';kind:'maker'|'checker'}):Promise<{userId:string;email:string}[]>`; `me(user):Promise<{role:string;kind:'maker'|'checker'|null}>`.
- Quy tắc service: `start` kiểm `start_roles` của definition chứa một role của user **và** (nếu `start_kind` khác null) `staff_directory.kind` của user bằng `start_kind`; không có dòng `staff_directory` (với role cần) → 403 `STAFF_NOT_REGISTERED`; sai → 403 `WORKFLOW_NOT_STARTABLE`; đầu vào sai → 422 `WORKFLOW_INPUT_INVALID` (kèm danh sách `issues`); `Idempotency-Key` bắt buộc (400 `IDEMPOTENCY_KEY_REQUIRED`, như `operator-deposits.controller.ts`), trùng `(started_by, idempotency_key)` thì trả instance cũ; chèn instance rồi `engine.run`; `human` chọn người duyệt phải là operator `checker` (đã qua `staffLookup` ở `validateStartInput` bằng `staffFilter`; engine kiểm lại khi tạo task: sai kind → `FAILED` với `ASSIGNEE_NOT_CHECKER`). `decide`: khóa task rồi instance `FOR UPDATE`, task phải `OPEN` (nếu không 409 `TASK_ALREADY_DECIDED`), người gọi phải là `assignee_id` (nếu không 403 `TASK_NOT_ASSIGNEE`), ghi quyết định, gọi `engine.run` với `approverId=user.userId` khi `approved`. Mỗi `start` và `decide` ghi audit `workflow.start` / `workflow.task.decide` (metadata: `workflow` key, `decision`; không ghi `input`).
- Produces (HTTP, đúng spec §6, `@Roles('operator','admin')`; tất cả `@ApiErrorCodes`): `GET /v1/workflows/startable`, `POST /v1/workflows/:key/start` (202), `GET /v1/workflow-instances`, `GET /v1/workflow-instances/:id`, `GET /v1/workflow-tasks?status=`, `GET /v1/workflow-tasks/:id`, `POST /v1/workflow-tasks/:id/decide`, `GET /v1/workflow-staff?role=operator&kind=checker`, `GET /v1/workflow-staff/me`. `ErrorCode` mới: `WORKFLOW_NOT_STARTABLE`(403), `WORKFLOW_INPUT_INVALID`(422), `TASK_NOT_ASSIGNEE`(403), `TASK_ALREADY_DECIDED`(409), `ASSIGNEE_NOT_CHECKER`(422), `STAFF_NOT_REGISTERED`(403), `STAFF_ALREADY_EXISTS`(409). Bảng cuối `docs/03` mục 7.1 và cột `ROUTE_SPECIFIC` của `test/db/openapi-completeness.db-spec.ts` cập nhật tương ứng.

- [ ] **Step 1: Viết `workflow-engine.db-spec.ts` (đỏ).** Dựng app test (mẫu `deposit-app.ts`, thêm `WorkflowModule` và `IdentityModule` với `LocalUserDirectory`). Test: (a) `create-staff`: admin start với `{email, role:'operator', kind:'checker'}` → `COMPLETED`, có dòng `staff_directory`, 4 dòng `workflow_steps` theo thứ tự `start, create, ok`; (b) `counter-deposit` số tiền bằng ngưỡng → đi nhánh `false`, `COMPLETED`, số dư tăng, không có task; (c) số tiền ngưỡng+1 với `approver` là checker → `WAITING`, đúng một task `OPEN` giao người đó, số dư chưa đổi; checker duyệt → `COMPLETED`, số dư tăng, `transfers.actor` là checker; (d) checker từ chối → `REJECTED`, số dư không đổi; (e) Review Focus 3: hai `POST start` cùng `Idempotency-Key` → cùng `instanceId`, một instance, một lần ghi có; (f) Review Focus 4: hai lệnh `decide` song song (hai lời gọi `Promise.all`) → một 200 và một 409, ghi có đúng một lần; `decide` lần ba vào task đã `DONE` → 409; (g) người khác (không phải assignee) `decide` → 403; (h) maker chọn chính mình làm người duyệt → 422 `WORKFLOW_INPUT_INVALID`; chọn một operator loại `maker` → 422; (i) checker gọi `POST start counter-deposit` → 403 `WORKFLOW_NOT_STARTABLE`; operator không có dòng `staff_directory` → 403 `STAFF_NOT_REGISTERED`; operator gọi `create-staff` → 403; (j) Review Focus 5: số tài khoản không tồn tại → instance `FAILED` với `error_code='ACCOUNT_NOT_FOUND'`, 202 vẫn trả (instance tạo rồi hỏng), HTTP lấy lại thấy `FAILED`; tài khoản `LOCKED` → `ACCOUNT_NOT_ACTIVE`; (k) Review Focus 1: `amount:'0100'`→ 422; (l) `GET /v1/workflow-tasks?status=open` của checker chỉ thấy task của mình, tên chủ tài khoản trong chi tiết task đã che (không chứa tên đầy đủ); (m) bản `published` mới của `counter-deposit` (chèn bằng SQL, đổi trạng thái bản cũ `inactive`) không đổi instance đang `WAITING` (nó hoàn tất theo đồ thị cũ).
- [ ] **Step 2: Chạy, thấy đỏ.**
- [ ] **Step 3: Cài engine, service, controller, DTO (class-validator như `deposit.dto.ts`), module và đăng ký.** Mọi truy vấn là SQL tường minh qua `manager.query`; nhớ rằng `manager.query` của `UPDATE … RETURNING` trả `[rows, count]` trong driver này (đã gặp ở nhánh WIP).
- [ ] **Step 4: Chạy xanh;** chạy `test/db/openapi-completeness.db-spec.ts` sau Step 5, `modules.spec.ts` (unit), `test/roles-app.e2e-spec.ts` (`npx jest --config ./test/jest-e2e.js test/roles-app`), `npm run typecheck`, `npm run lint:check`.
- [ ] **Step 5: Xuất OpenAPI từ backend của chính nhánh này** (không từ backend đang chạy ở :3000): build `npx nest build`, chạy `node dist/main.js` trên cổng riêng (`PORT=3002`, DB tạm, `AUTH_MODE=local`), `npm run openapi:export -- --url http://127.0.0.1:3002/docs-json`, rồi `cd ../frontend && npm run api:types`; cập nhật `docs/03` (hàng route, hàng mã lỗi) cho tới khi `openapi-completeness` xanh.
- [ ] **Step 6: Commit** `feat(workflow): engine, dịch vụ start/duyệt và API nhân viên`.

---

### Task 7: Hạ tầng IAM và dữ liệu mồi (không apply)

**Files:**
- Modify: `infra/terraform/envs/dev/session/iam.tf`, `infra/terraform/envs/prod/session/iam.tf`, `infra/terraform/envs/dev/session/tests/session.tftest.hcl`, `infra/scripts/seed-cognito.sh` (và script seed cloud nếu tài khoản demo được ghi `users` ở đó: `grep -rn "INSERT INTO users" infra/scripts` để tìm)

**Interfaces:**
- Produces (Terraform): `aws_iam_role_policy.api_user_directory` (tên policy `manage-staff-users`) gắn `aws_iam_role.task` ở dev và prod: một statement `Allow` các hành động `cognito-idp:AdminCreateUser`, `cognito-idp:AdminAddUserToGroup`, `cognito-idp:AdminDeleteUser`, `Resource = arn:aws:cognito-idp:${var.region}:${var.account_id}:userpool/${local.base.cognito_user_pool_id}`; role API vẫn không có quyền SQS. Cập nhật câu chú thích "Không có quyền nào" ở hai file `iam.tf` và hai assert TC-120-01 (danh sách policy không được trỏ role api) cho khớp, thêm assert mới kiểm đúng ba hành động, đúng một statement, đúng ARN pool.
- Produces (seed): sau khi tạo mỗi người dùng demo trên Cognito, script ghi `users` (`cognito_sub`) và `staff_directory` (email, role, `kind`: operator demo đầu tiên là `maker`, thêm một operator `checker`), và tạo một admin thứ hai nếu cần. Đọc script để theo đúng cách nó biết `sub`.

- [ ] **Step 1: Sửa hai `iam.tf` và test dev** như Interfaces.
- [ ] **Step 2: Chạy test Terraform dev:** `cd infra/terraform/envs/dev/session && TF_DATA_DIR=/tmp/tfdata-ds terraform init -backend=false -input=false && TF_DATA_DIR=/tmp/tfdata-ds terraform fmt -check -recursive . && TF_DATA_DIR=/tmp/tfdata-ds terraform test` → tất cả PASS. Nếu máy không có `terraform`, ghi rõ ở báo cáo là chưa chạy được và để CI kiểm. **Không `terraform apply`.**
- [ ] **Step 3: Sửa script seed** và kiểm bằng `bash -n infra/scripts/seed-cognito.sh` (cú pháp) cùng đọc lại logic; không chạy với AWS thật.
- [ ] **Step 4: Commit** `feat(infra): quyền quản lý người dùng nhân viên cho role api và seed danh bạ nhân viên`.

---

### Task 8: Giao diện Start Flow và My Tasks

**Files:**
- Create: `frontend/src/features/workflow/StartFlowPage.tsx`, `StartFormPage.tsx`, `RunPage.tsx`, `MyTasksPage.tsx`, `TaskPage.tsx`, `frontend/src/lib/workflow.ts`
- Modify: `frontend/src/components/Layout.tsx`, `frontend/src/routes.tsx`, `frontend/src/lib/audit.ts`, `frontend/src/styles.css` (chỉ lớp CSS thiếu so với mockup)
- Test: `frontend/src/lib/workflow.test.ts`, `frontend/src/features/workflow/StartFormPage.test.tsx` (theo mẫu test hiện có trong `frontend/src`)

**Interfaces:**
- Consumes: kiểu từ `src/api/schema.d.ts` (sinh ở Task 6): `Schemas['…']` cho startable, instance, task; client `call(api.GET(...))`, `useApi()`, `PageHead`, `Tag`, `ErrorBanner`, `formatDateTime`, `POLL_INTERVAL_MS` như `features/staff/ApprovalsPage.tsx`.
- Produces (`lib/workflow.ts`): `visibleFields(fields:StartFieldDto[],values:Record<string,string>):StartFieldDto[]` (áp dụng `requiredIf` để ẩn/hiện, ví dụ ô "Loại operator" chỉ hiện khi `role == operator`, ô "Người duyệt" chỉ hiện khi `amount > ngưỡng`); `stripMoney(input:string):string` (bỏ dấu chấm/khoảng trắng); `STATUS_LABEL`, `taskStatusTone`. Nhãn tiếng Việt như mockup (`Chờ duyệt`, `Đã duyệt`, `Từ chối`, `Hoàn tất`, `Lỗi`, `Đang chờ duyệt`).
- Produces (UI): `Layout.tsx` thêm kiểu `LinkGroup{label:string;icon:IconName;children:Link[]}` và mục **Workflow** xổ xuống (mặc định mở, nhớ trạng thái trong state; mục con đang chọn tô nền chính như mockup): operator **maker** → `Start Flow`; operator **checker** → `My Tasks` kèm huy hiệu số task `OPEN` (truy vấn `GET /v1/workflow-tasks?status=open` với `refetchInterval: POLL_INTERVAL_MS`); admin → `Start Flow`. Loại operator lấy từ `GET /v1/workflow-staff/me`. Tuyến (đúng spec §8): `/workflow/start`, `/workflow/start/:key`, `/workflow/runs/:id`, `/workflow/tasks`, `/workflow/tasks/:id`, bảo vệ bằng `only(...)` như các tuyến admin hiện có; maker/checker chỉ vào đúng tuyến của mình (kiểm bằng `me.kind`). Form start dựng từ `fields` của `startable` (ô `staff` gọi `GET /v1/workflow-staff?role=operator&kind=checker`), gửi `Idempotency-Key` mới mỗi lần mở form. Chi tiết task có ô ghi chú và hai nút Duyệt / Từ chối.

- [ ] **Step 1: Viết `lib/workflow.test.ts` (đỏ).** `visibleFields` ẩn `kind` khi `role='auditor'` và hiện khi `role='operator'`; ẩn `approver` khi `amount='100000000'` và hiện khi `'100000001'` (so `BigInt`); `stripMoney('250.000.000')` → `'250000000'`.
- [ ] **Step 2: Viết `StartFormPage.test.tsx` (đỏ)** theo mẫu test component có sẵn: render form với `fields` của nạp tiền, nhập số tiền vượt ngưỡng thì ô Người duyệt xuất hiện; nhấn Bắt đầu gọi POST với body đã `stripMoney` và có header `Idempotency-Key`.
- [ ] **Step 3: Chạy, thấy đỏ.** `cd frontend && npm test -- --run workflow` (xem script `test` trong `package.json`; vitest).
- [ ] **Step 4: Cài `lib/workflow.ts`, các trang, nhóm menu, tuyến, nhãn audit** (`workflow.start`: 'Bắt đầu workflow', `workflow.task.decide`: 'Quyết định task', `staff.create`: 'Tạo tài khoản nhân viên') theo Interfaces, bám mockup (cùng cấu trúc bảng, bộ lọc, tab "Của tôi" / "Đã xử lý").
- [ ] **Step 5: Chạy xanh,** thêm `npm run typecheck` và `npm run lint` (eslint + prettier) trong `frontend/`.
- [ ] **Step 6: Commit** `feat(workflow): màn Start Flow, My Tasks và menu Workflow`.

---

### Task 9: Tài liệu, ADR-25 và kiểm chứng thật

**Files:**
- Create: `docs/adr/0025-workflow-engine.md`
- Modify: `docs/adr/README.md`, `docs/03_HIGH_LEVEL_ARCHITECTURE.md`, `backend/src/modules/workflow/README.md` (bản đầy đủ), tài liệu role (`database-design` §13 điểm 15: loại maker/checker là thuộc tính DB, role vẫn chỉ ở token)

- [ ] **Step 1: Viết ADR-25 bằng tiếng Việt** (bối cảnh, quyết định, hệ quả, phương án đã loại: engine ngoài, luồng viết cứng; quyết định của chủ dự án trong spec §1; rủi ro đã biết: admin tự cấp admin, thư mật khẩu tạm không có chức năng gửi lại, `staff_directory.role` có thể lệch Cognito; ghi chú bản địa là bản mô phỏng). Thêm hàng vào `docs/adr/README.md`.
- [ ] **Step 2: Cập nhật `docs/03`** (bảng route, ma trận role, mã lỗi) cho khớp mã. Chạy lại `openapi-completeness` và bộ db-spec liên quan của Task 1, 5, 6; chạy toàn bộ unit: `npm test` trong `backend/` và `frontend/`.
- [ ] **Step 3: Chạy cả ứng dụng ở local** (backend `AUTH_MODE=local` trên cổng riêng + vite dev, DB tạm, token dev cho `admin`, hai `operator` (maker, checker)): dùng công cụ trình duyệt để (a) đăng nhập admin, Start Flow → Tạo tài khoản nhân viên với operator checker, kiểm danh bạ; (b) đăng nhập maker, Start Flow → Nạp tiền > 100 triệu chọn checker; (c) đăng nhập checker, My Tasks → duyệt; (d) kiểm số dư. Chụp màn hình các bước. Dọn tiến trình và DB tạm khi xong.
- [ ] **Step 4: Commit** `docs(workflow): ADR-25 và tài liệu route/lỗi`; kiểm `git status` sạch; `git log --oneline origin/main..HEAD`.
- [ ] **Step 5: Hỏi người dùng trước khi push** và mở PR (CLAUDE.md và quy tắc dự án: không push `main`; techlead được miễn gate nhưng việc push/PR vẫn theo yêu cầu của người dùng). PR body gồm `Techlead waiver: …` và dòng `🤖 Generated with [Claude Code](https://claude.com/claude-code)`.

---

## Self-review (đã chạy)

- **Spec coverage:** §2 → Task 1 (+ chỉ mục email Task 4); §3 → Task 2, 3; §4 → Task 1 (hạt giống), Task 5; §5 → Task 6; §6 → Task 6; §7 → Task 4 (cổng), Task 7 (IAM, seed); §8 → Task 8; §10 → test trong từng task; §11 W1 → toàn bộ; §9 (gỡ đường cũ) và builder → W3, W2 (ngoài kế hoạch, ghi rõ ở đầu). Các API admin của builder (`/v1/admin/workflows…`) không nằm trong W1.
- **Quét bước:** các bước đều có lệnh hoặc chữ ký; không còn "TBD". Hai chỗ cố ý để implementer tra mã (tên bộ che tên ADR-22; cách `dev-auth.ts` nhận tham số) đã ghi đường dẫn file cần đọc.
- **Nhất quán kiểu:** `StartField`, `GuardConfig`, `ActionContext`, `ActionResult`, `StaffDirectoryService`, `postForWorkflow` dùng cùng tên ở mọi task; id node hạt giống (`big`, `approve`, `pay_approved`, `pay_direct`) cố định ở Task 1 và dùng ở Task 6.
- **Review Focus:** mỗi dòng 1–7 có test ở Task 2, 5 hoặc 6.
- **Tỉ lệ:** kế hoạch dài hơn spec do bảy lớp kiểm thử, nhưng thân hàm không được viết sẵn.
