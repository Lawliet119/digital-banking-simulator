# W3: Gỡ đường nạp tiền cũ — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Workflow `counter-deposit` là đường nạp tiền duy nhất: gỡ `POST /v1/operator/deposits`, trang "Nạp tiền" và nhánh `DEPOSIT` của `approval_requests`, mà không mất độ phủ test của sổ cái.

**Architecture:** Chuyển người dùng của route cũ trước, xóa route sau cùng, nên commit nào cũng xanh. Test chạy trong tiến trình nạp tiền bằng `DepositService.postForWorkflow`; thứ chỉ nói HTTP (seed, load-tests, Playwright, script cloud, test chạy trên container) start workflow `counter-deposit` bằng một operator maker.

**Tech Stack:** NestJS 11, TypeORM, PostgreSQL 17, Jest + supertest, React + Vite, Playwright, Node 24, k6 harness (`.cjs`).

**Spec:** `docs/superpowers/specs/2026-12-15-workflow-engine-design.md` §9, §10; `docs/adr/0025-workflow-engine.md`.

Gốc: `origin/main` `f8ac977a` (sau #335). Nhánh: `feat/workflow-w3-remove-legacy-deposit`.

---

## Quyết định cần duyệt

1. **Client HTTP nạp tiền qua workflow.** Spec §9 viết fixture "gọi thẳng `DepositService` hoặc helper test, không đi qua workflow". Điều này chỉ làm được cho test chạy trong tiến trình. Seed, load-tests, Playwright, `incident-cloud.sh` và `api-shutdown` chỉ có HTTP, nên chúng sẽ gọi `POST /v1/workflows/counter-deposit/start`. Hệ quả: operator mà chúng dùng **phải là maker trong `staff_directory`** (local: một lệnh `auth:dev-token -- --kind maker`; cloud: chạy `seed-staff-directory.sh` trước seed và trước đo tải). Phương án loại: mở một route nạp riêng cho test, vì đó lại là đường nạp tiền thứ hai.
2. **Dòng `DEPOSIT` cũ trong `approval_requests`: ẩn, không sửa.** Trang "Chờ duyệt" chỉ liệt kê `UNLOCK`; approve/reject một id `DEPOSIT` trả 404. Không migration, không xóa hàng. Dòng nào còn `PENDING` lúc deploy sẽ nằm yên vĩnh viễn, nên nếu có thì xử lý trước khi deploy. Phương án loại: giữ nút "Từ chối" cho dòng cũ (giữ lại nửa nhánh code đang cần gỡ).
3. **Sửa luôn lỗi replay của `start` (nợ từ W1), làm đầu tiên.** Hiện gửi lại cùng `Idempotency-Key` sau khi admin publish bản mới hoặc ngừng workflow thì nhận 422/404 thay vì lượt đã tạo. Đây thành đường nạp tiền duy nhất và seed dựa vào replay theo key.
4. **`docs/deliverables/P3-rollback-drill/drill.sh` không chuyển.** Nó là bằng chứng của buổi diễn tập đã nộp; chỉ thêm một dòng đầu file ghi rằng nó gọi route đã gỡ ở W3.
5. **Phần chạy trên AWS chỉ sửa code, không chạy.** `incident-cloud.sh` và nhánh cloud của load-tests sẽ được bàn giao với nhãn "chưa kiểm trên AWS". `seed-cloud.sh` không gọi route cũ nên **không sửa** (nó chạy `seed-core`); chỉ có thêm điều kiện ở điểm 1.

Rủi ro còn lại sau W3, không xử lý trong PR này: admin bấm ngừng `counter-deposit` thì hệ thống không còn cách nạp tiền nào cho tới khi publish lại.

## Global Constraints

- Không xóa hay sửa hàng dữ liệu lịch sử. Không migration mới.
- Giữ `DepositService.postForWorkflow`. Không giữ `deposit()` hay `postApproved()` chỉ để phục vụ test.
- Không đụng nhánh `UNLOCK`, `RISK_CONFIG`, route lock/unlock (PR fraud làm sau).
- Nhãn audit cũ ở `frontend/src/lib/audit.ts` giữ nguyên.
- Giao diện không thêm văn bản giải thích.
- Tài liệu lịch sử (`docs/features/*`, ADR cũ, plan W1/W2) không sửa.
- Client HTTP chỉ coi là nạp xong khi `status === 'COMPLETED'`. 202 với trạng thái khác là lỗi.
- Môi trường mỗi lệnh: `export PATH="$(cygpath -u "$APPDATA/fnm/node-versions/v24.22.2/installation"):$PATH"; hash -r`, và `unset AWS_PROFILE; export AWS_CONFIG_FILE=/tmp/no-aws-config AWS_SHARED_CREDENTIALS_FILE=/tmp/no-aws-creds AWS_EC2_METADATA_DISABLED=true`.
- DB test: Postgres 17 Docker cổng 55441, `DATABASE_URL=postgres://banking:banking_local_only@localhost:55441/postgres`. Chạy db-spec theo nhóm; spec về role/append-only chạy `--runInBand`.
- Mỗi commit: dòng `Techlead waiver: 5 phase và 4 gate, feature doc, test thủ công, plan trước khi chạm code` và trailer `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.
- Không push, không mở PR, không merge khi chưa hỏi.

## Review Focus

1. Gửi lại cùng key sau khi admin publish bản mới hoặc ngừng workflow: phải nhận lượt cũ, tiền vào một lần. (Task 1: TC-WF-120, TC-WF-121)
2. Tài khoản bị khóa **sau** khi maker gửi và **trước** khi checker duyệt: lượt `FAILED`, số dư không đổi, có transfer `REJECTED`. (Task 5: TC-WF-122)
3. Client HTTP nhận 202 nhưng lượt đang chờ duyệt hoặc `FAILED`: phải dừng với lỗi, không chạy tiếp với tài khoản rỗng. (Task 7, Task 8: test của client)
4. Seed chạy bằng operator chưa đăng ký maker: lỗi phải nêu đúng lệnh đăng ký, không chuyển tiền nào. (Task 7: TC-70-08)
5. Test đếm request theo IP hoặc theo key (rate-limit, dedup-cleanup, db-roles): bỏ một request nạp qua HTTP làm lệch số đếm và có thể cho test xanh sai. Giữ nguyên ngưỡng mà test chứng minh, sửa số request chuẩn bị. (Task 3)

## Quy trình cho mỗi task

Chạy test của task, `npm run typecheck` và `npm run lint:check` ở package bị chạm, rồi mới commit. `git commit` chạy nền và kiểm bằng `git log`.

---

### Task 1: `start` trả lượt cũ khi gửi lại cùng key

**Files:**
- Modify: `backend/src/modules/workflow/workflow.service.ts` (`start`, `findByKey`)
- Test: `backend/test/db/workflow-engine.db-spec.ts`

**Interfaces:** API không đổi. Khi `findByKey` có kết quả, chuẩn hóa input theo `fieldsOf` của graph thuộc **phiên bản đã ghim** và trả `answer(replay)` trước khi tra bản published. Khác input hoặc khác workflow key vẫn là 422 `IDEMPOTENCY_KEY_REUSED`.

- [ ] **Step 1: Viết hai test đỏ**
  - `TC-WF-120 a retry after a new version is published answers with the first instance`: start 5000000 với key K; publish bản 2 có thêm một trường text `required: true`; start lại cùng K cùng input → `status` 202, `body.instanceId` bằng lần đầu, số dư `'5000000'`; cùng K với amount `'6000000'` → 422 `IDEMPOTENCY_KEY_REUSED`.
  - `TC-WF-121 a retry after the workflow is deactivated answers with the first instance`: start với K; chuyển bản published sang `inactive`; start lại cùng K → 202 cùng `instanceId`; key mới → 404 `WORKFLOW_NOT_FOUND`.
- [ ] **Step 2: Chạy** `npm run test:db -- workflow-engine` → hai test mới FAIL (422 và 404).
- [ ] **Step 3: Sửa `start` và `findByKey`.**
- [ ] **Step 4: Chạy lại** → PASS cả file.
- [ ] **Step 5: Commit** `fix(workflow): gửi lại cùng Idempotency-Key trả lượt đã tạo`

### Task 2: Helper nạp tiền cho test, chuyển db-spec nhóm sổ cái

**Files:**
- Create: `backend/test/support/fund.ts`
- Modify (`backend/test/db/`): `daily-limit`, `daily-debit-counter-flow`, `midnight-boundary`, `sync-guard`, `rejected-transfers`, `customer-transfers`, `idempotency-rollback`, `transfer-concurrency`, `transfer-status`, `transaction-history`, `transaction-pin`, `reconciliation-intentional-mismatch` (đuôi `.db-spec.ts`)

**Interfaces:**
- Produces:
  ```ts
  export async function fundAccount(
    app: DepositApp,
    accountId: string,
    amount: string,
    options?: { operatorSub?: string; correlationId?: string },
  ): Promise<{ transferId: string; correlationId: string; operatorId: string }>
  ```
  Tạo dòng `users` cho operator nếu chưa có (FK của `transfers` và `idempotency_keys`), gọi `postForWorkflow` trong `TransactionService.run` với `instanceId` ngẫu nhiên và `nodeId: 'fixture'`. Ném lỗi nếu `errorCode` khác null.

- [ ] **Step 1: Viết helper, chuyển `daily-limit` trước.** Chạy `npm run test:db -- daily-limit` → PASS, cùng số test như trước khi sửa.
- [ ] **Step 2: Chuyển 11 file còn lại.** Chỉ đổi phần chuẩn bị dữ liệu, không đổi assertion nào về transfer. Assertion nào nói về chính response của lệnh nạp thì ghi lại và chuyển ở Task 5.
- [ ] **Step 3: Chạy cả 12 file, hai lượt 6 file** → PASS, số test không giảm.
- [ ] **Step 4: Commit** `test(ledger): db-spec nhóm sổ cái nạp tiền qua postForWorkflow`

### Task 3: Chuyển fixture còn lại chạy trong tiến trình

**Files:**
- Modify (`backend/test/db/`): `account-bulkhead`, `account-lookup`, `account-reads`, `customer-insights`, `db-roles`, `deferred-credit`, `donation-summary`, `funds`, `notification-detail`, `operator-account-search`, `operator-account-status`
- Modify (`backend/test/support/`): `db-role-permissions.ts`, `dedup-cleanup.ts`, `risk-consumer.ts`, `session-revocation.ts`
- Modify (`backend/test/services/`): `outbox-relay`, `outbox-relay-faults`, `rate-limit`, `redis-slow-transfer`

**Interfaces:** Consumes `fundAccount` (Task 2). `riskFixtures(...).deposit(accountId, amount)` giữ chữ ký, đổi ruột.

- [ ] **Step 1: Chuyển 11 db-spec**, chạy theo hai nhóm; `db-roles` chạy riêng `--runInBand` → PASS.
- [ ] **Step 2: Chuyển 4 file support**, chạy các spec import chúng (tìm bằng Grep theo tên file support) → PASS. `dedup-cleanup`: key do helper tạo có tiền tố `wf:`, assertion dọn key phải vẫn thấy đúng key đó.
- [ ] **Step 3: Chuyển 4 services-spec**, chạy `npm run test:services -- <tên>` từng file → PASS. `rate-limit`: xem Review Focus 5.
- [ ] **Step 4: Commit** `test: fixture trong tiến trình không còn gọi route nạp cũ`

### Task 4: Test hành vi HTTP đang mượn route nạp làm mẫu

**Files:**
- Create: `backend/test/support/counter-deposit.ts`
- Modify: `backend/test/db/{auth-attacks,denied-load,money-flow,openapi-export}.db-spec.ts`, `backend/test/security/security-boundaries.db-spec.ts`, `backend/test/services/{correlation-chain,metrics-chain,api-shutdown}.services-spec.ts`
- Modify (chuỗi route trong unit): `emf.spec.ts`, `audit-target.guard.spec.ts`, `audit.service.spec.ts`, `roles.guard.spec.ts`, `ledger-posting.service.spec.ts`, comment trong `role-denial-audit.ts`

**Interfaces:**
- Produces:
  ```ts
  type Query = (sql: string, args?: unknown[]) => Promise<unknown>;
  export function registerMaker(query: Query, sub: string): Promise<{ id: string }>;
  export function startCounterDeposit(
    url: string, token: string, accountNumber: string, amount: string,
    options?: { key?: string; headers?: Record<string, string> },
  ): Promise<{ status: number; body: { instanceId?: string; status?: string; errorCode?: string }; headers: Record<string, string> }>;
  export function accountNumberOf(query: Query, accountId: string): Promise<string>;
  ```

Route thay thế theo mục đích của từng test:

| Test đang chứng minh | Route mới |
|---|---|
| 401/403, chỉ operator, audit `DENIED` | `POST /v1/operator/accounts/:id/deferred-credit/enable` (operator-only, PR fraud không gỡ) |
| Token giả/hết hạn không tạo ra tiền | `POST /v1/workflows/counter-deposit/start` với maker đã đăng ký |
| Correlation id từ request tới outbox; luồng tiền trọn vẹn (`money-flow`) | `startCounterDeposit` |
| Nhãn `Route` của metric | `/v1/workflows/:key/start` |
| Request đang chạy khi API tắt (`api-shutdown`) | `startCounterDeposit` trên container |
| Chuỗi mẫu trong unit spec | `/v1/workflows/:key/start` |

- [ ] **Step 1: Viết helper, chuyển nhóm unit và chạy** `npm test -- emf audit-target audit.service roles.guard ledger-posting` → PASS.
- [ ] **Step 2: Chuyển 5 db-spec** (`startDepositApp(..., { workflow: true })` nơi cần), chạy từng file → PASS.
- [ ] **Step 3: Chuyển 3 services-spec**, chạy từng file → PASS.
- [ ] **Step 4: Commit** `test: test hành vi HTTP dùng route workflow và route operator còn sống`

### Task 5: Chuyển test của chính nghiệp vụ nạp tiền

**Files:**
- Create: `backend/test/db/deposit-posting.db-spec.ts`
- Delete: `backend/test/db/operator-deposits.db-spec.ts`
- Modify: `backend/test/db/maker-checker.db-spec.ts`, `backend/test/db/workflow-engine.db-spec.ts`

Từng case cũ đi đâu:

| Case cũ | Sau W3 |
|---|---|
| TC-60-01 bút toán kép, audit, outbox, key lưu kết quả | port, gọi `postForWorkflow` |
| TC-60-02 SYSTEM được âm, không áp hạn mức nguồn | port |
| TC-60-03 đích LOCKED / không tồn tại / SYSTEM | port: `errorCode` `ACCOUNT_NOT_ACTIVE`, transfer `REJECTED` |
| TC-60-04 auth và DTO | đã có: TC-WF-110, 112, 116 |
| TC-60-05 key bắt buộc, giới hạn 128 | TC-WF-106 + port ca 128/129 ký tự qua route start |
| TC-60-06 đồng thời | port ca 10 lệnh khác instance không mất tiền; ca cùng key: TC-WF-105; ca cùng step: TC-WF-82 |
| TC-79-05 replay 201, khác body 422 | đã có: TC-WF-105, 119 |
| TC-79-06 replay lệnh bị từ chối | port qua HTTP: cùng `instanceId`, `FAILED`, một transfer `REJECTED` |
| Fault `it.each` (audit, outbox, ledger lỗi) và TC-60-07b | port: transaction rollback, không còn transfer/key |
| TC-60-09b UPDATE key cuối lỗi | port |
| TC-60-10 lock timeout 503, retry cùng key | port qua HTTP route start |
| TC-60-11 trên 2^53, tràn dung lượng | port |
| TC-60-12 thiếu tài khoản funding → 500 | port |
| TC-60-13 OpenAPI | `openapi-completeness` của route start |
| MC-01 ngưỡng và trần | đã có: TC-WF-102, 118 |
| MC-02 chờ duyệt rồi ghi sổ | đã có: TC-WF-103 |
| MC-03 không tự duyệt | đã có: TC-WF-109 + trigger trong `workflow-schema` |
| MC-04 hai checker cùng duyệt | đã có: TC-WF-107 |
| MC-05 dòng đã quyết định không đổi qua SQL | giữ, chèn dòng bằng SQL thay vì qua route |
| MC-06, MC-07 (nửa UNLOCK) | giữ nguyên |
| MC-07 (nửa nạp vào tài khoản bị khóa giữa chừng) | test mới TC-WF-122 |

- [ ] **Step 1: Viết `deposit-posting.db-spec.ts`**, giữ mã TC cũ trong tên test; `checkLedgerInvariants` PASS sau mỗi test. Chạy → PASS.
- [ ] **Step 2: Thêm TC-WF-122**: start trên ngưỡng, `UPDATE accounts SET status='LOCKED'`, checker approve → instance `FAILED` với `errorCode` `ACCOUNT_NOT_ACTIVE`, số dư `'0'`, đúng một transfer `REJECTED`. Chạy → PASS. Nếu FAIL thì đó là lỗi engine: dừng, dùng `superpowers:systematic-debugging`.
- [ ] **Step 3: Gọn `maker-checker.db-spec.ts`** theo bảng, xóa `operator-deposits.db-spec.ts`. Chạy `npm run test:db -- maker-checker` → PASS.
- [ ] **Step 4: Commit** `test(ledger): chuyển test nạp tiền sang postForWorkflow và workflow`

### Task 6: e2e Playwright qua workflow

Spec §10 đòi e2e nạp qua workflow nhưng trên main chưa có test nào chạm Start Flow hay My Tasks.

**Files:**
- Modify: `frontend/dev/dev-auth-plugin.ts` và test của nó, `frontend/e2e/support.ts`, `frontend/e2e/{staff,demo,maker-checker}.spec.ts`
- Create: `frontend/e2e/counter-deposit.spec.ts`

**Interfaces:**
- `parseDevTokenQuery` nhận thêm `kind` tùy chọn, chỉ `maker` | `checker`, chỉ khi `role=operator`; `tokenCommand(role, sub, kind?)` nối `--kind <kind>`. Đăng ký vào `staff_directory` cần `DATABASE_URL` trong env của Vite (job CI đã có).
- `tokenFor(request, role, sub, kind?)`; `deposit(request, accountId, amount)` giữ tên, tạo maker mới, đọc số tài khoản, start workflow và `expect(status).toBe('COMPLETED')`.

- [ ] **Step 1: Test đỏ cho plugin**: `kind=maker` hợp lệ; `kind=boss` và `role=customer&kind=maker` trả `{ error }`. Sửa plugin → `npm test -- dev-auth-plugin` PASS.
- [ ] **Step 2: Viết `counter-deposit.spec.ts`**, hai test: (a) maker nạp 3.000.000 qua Start Flow, API khách trả số dư `['3000000']`; (b) maker nạp 150.000.000 chọn checker, số dư còn `['0']`, checker duyệt ở My Tasks, số dư `['150000000']`.
- [ ] **Step 3: Bỏ phần trùng**: xóa "stage F: the operator deposits" và test nạp đầu tiên của `maker-checker.spec.ts`; G2 trong `demo.spec.ts` nạp qua helper, giữ assertion thông báo của khách.
- [ ] **Step 4: Chạy** `npm run test:e2e` với backend `APP_ROLE=both` local → PASS; `npm run check:invariants` → PASS.
- [ ] **Step 5: Commit** `test(e2e): nạp tiền qua Start Flow và My Tasks`

### Task 7: Seed qua workflow

**Files:**
- Create: `backend/src/scripts/seed-deposit.ts`
- Modify: `backend/src/scripts/{seed-core,seed-demo,seed-fund}.ts`, `backend/scripts/seed-ml-marks.mjs`, `backend/test/db/seed-rerun.db-spec.ts`, `backend/README.md`

**Interfaces:**
- Produces: `counterDeposit(baseUrl: string, token: string, account: { accountNumber: string }, amount: string, idempotencyKey: string): Promise<{ instanceId: string }>`. Ném `SeedError` khi `status !== 'COMPLETED'`; khi 403 `STAFF_NOT_REGISTERED`, message chứa `npm run auth:dev-token -- --role operator --kind maker --sub <sub>` và tên script cloud.
- `SeedDepositResult.transferId` đổi thành `instanceId`, báo cáo in mã lượt.
- Seed vẫn không ghi DB.

- [ ] **Step 1: Sửa `seed-rerun.db-spec.ts` trước** (maker đăng ký bằng `registerMaker`), thêm `TC-70-08 stops with the registration command when the operator is not a maker` (assert message chứa `--kind maker`, `transferCount` là 0) và một ca server trả `WAITING`/`FAILED` → seed ném lỗi. Chạy → FAIL.
- [ ] **Step 2: Viết client, chuyển bốn script.** Chạy `npm run test:db -- seed` → PASS.
- [ ] **Step 3: Chạy thật local** trên DB tạm: đăng ký maker `demo-operator`, chạy seed hai lần → lần hai mọi lệnh nạp `skipped`, `check:invariants` PASS.
- [ ] **Step 4: Cập nhật mục seed trong `backend/README.md`, commit** `chore(seed): nạp tiền mẫu qua workflow counter-deposit`

### Task 8: Harness đo tải và script sự cố

**Files:**
- Create: `load-tests/lib/counter-deposit.cjs`
- Modify: `load-tests/{prepare,prepare-fan-in,prepare-population}.cjs`, `load-tests/lib/fraud-patterns.cjs`, `load-tests/test/{fraud-injection,prepare-fan-in}.test.mjs`, `load-tests/README.md`, `infra/scripts/incident-cloud.sh`, header `docs/deliverables/P3-rollback-drill/drill.sh`

**Interfaces:**
- Produces: `counterDeposit(call, baseUrl, token, account, amount, key)` với `account: { accountNumber: string }` và `call(baseUrl, path, token, { method, body, key }) => Promise<{ status, json }>`; ném khi HTTP khác 202 hoặc `json.status !== 'COMPLETED'`.

- [ ] **Step 1: Test đỏ trong `fraud-injection.test.mjs`**: fake trả `{ status: 202, json: { instanceId, status: 'COMPLETED' } }` cho route start, assert `body.input.amount === '13000000'`; thêm ca `status: 'WAITING'` phải reject. Chạy `node --test load-tests/test/fraud-injection.test.mjs` → FAIL.
- [ ] **Step 2: Viết client, chuyển bốn chỗ gọi.** Kiểm mọi số tiền chuẩn bị ≤ 100.000.000 (hiện lớn nhất 50 triệu; `senderDeposit` tính động nên thêm assert ở client).
- [ ] **Step 3: Chạy các file `load-tests/test/*.test.mjs` mà CI chạy, cộng `fraud-injection`** → PASS.
- [ ] **Step 4: `incident-cloud.sh`**: lấy số tài khoản của `ACC1` bằng token customer1, gọi route start, dừng nếu không `COMPLETED`. Kiểm bằng `bash -n`. Không chạy.
- [ ] **Step 5: Commit** `chore(load): harness và script sự cố nạp tiền qua workflow`

### Task 9: Gỡ trang "Nạp tiền"

**Files:**
- Delete: `frontend/src/features/staff/DepositPage.tsx`
- Modify: `frontend/src/routes.tsx`, `frontend/src/components/Layout.tsx`, comment trong `frontend/src/lib/idempotency.ts`

- [ ] **Step 1: Xóa trang, route, link menu.** Grep `DepositPage|operator/deposit'` trong `frontend/src` → không còn kết quả. Helper hay CSS chỉ trang này dùng thì xóa cùng.
- [ ] **Step 2: Chạy** `npm run typecheck && npm run lint && npm test && npm run build` → PASS.
- [ ] **Step 3: Commit** `feat(frontend): gỡ trang Nạp tiền cũ`

### Task 10: Gỡ route và nhánh DEPOSIT

**Files:**
- Delete: `backend/src/modules/ledger/operator-deposits.controller.ts`, `backend/src/modules/ledger/deposit.dto.ts`
- Modify: `backend/src/modules/ledger/{ledger.module,deposit.service,approvals.service,operator-approvals.controller}.ts`, `backend/src/modules/accounts/approval-requests.ts`, `backend/test/db/{maker-checker,openapi-completeness}.db-spec.ts`, `backend/test/manual/maker-checker.manual.mjs`, `frontend/src/features/staff/ApprovalsPage.tsx`
- Regenerate: `docs/deliverables/openapi.json`, `frontend/src/api/schema.d.ts`

**Interfaces:**
- `DepositService` còn: `postForWorkflow` và phần private nó dùng.
- `ApprovalRequestStore.list` lọc `r.kind = 'UNLOCK'`; `insert` nhận `kind: 'UNLOCK'`; `ApprovalRequestDto.kind` enum `['UNLOCK']`.
- `ApprovalsService.decide`: mọi kind khác `UNLOCK` → 404 như `RISK_CONFIG` hiện nay.

- [ ] **Step 1: Hai test đỏ trong `maker-checker.db-spec.ts`**
  - `W3-01 the old deposit route is gone`: operator `POST /v1/operator/deposits` → 404, số transfer không đổi.
  - `W3-02 a historical DEPOSIT request is neither listed nor decidable`: chèn dòng `DEPOSIT` `PENDING` bằng SQL; `GET /v1/operator/approvals` không chứa id đó; approve và reject đều 404; dòng vẫn `status = 'PENDING'`, `checker_user_id IS NULL`.
- [ ] **Step 2: Chạy** → cả hai FAIL.
- [ ] **Step 3: Gỡ code.** Bỏ mục allowlist của route cũ trong `openapi-completeness`; phần nạp trong script manual chuyển sang route start.
- [ ] **Step 4: Sinh lại hợp đồng**: `OPENAPI_UPDATE=1 npm run test:db -- openapi-export` rồi `npm run api:types` ở frontend. `ApprovalsPage`: `KIND` còn `UNLOCK`, bỏ nhánh hiển thị số tiền.
- [ ] **Step 5: Chạy** backend typecheck, lint, unit, `test:db -- maker-checker openapi`; frontend typecheck, lint, test → PASS.
- [ ] **Step 6: Commit** `feat(ledger)!: gỡ POST /v1/operator/deposits và nhánh DEPOSIT của maker-checker`

### Task 11: Tài liệu

**Files:** `docs/03_HIGH_LEVEL_ARCHITECTURE.md`, `docs/components/_shared/api-design.md`, `backend/src/modules/ledger/README.md`, `backend/src/modules/workflow/README.md`, `docs/demos/{demo-4-security-audit,demo-midterm-end-to-end}.md`, `docs/runbooks/rollback.md`, `docs/security/threat-model.md`, `docs/adr/0025-workflow-engine.md`

- [ ] **Step 1: Sửa các chỗ mô tả hệ thống hiện tại** sang route start. ADR-25 thêm mục `## Cập nhật 2026-12-16: gỡ đường nạp cũ (PR W3)` gồm: thứ đã gỡ, dòng `DEPOSIT` cũ xử lý ra sao, điều kiện maker cho seed và đo tải, rủi ro khi ngừng `counter-deposit`.
- [ ] **Step 2: Grep** `operator/deposits` toàn repo → chỉ còn trong tài liệu lịch sử, `drill.sh`, ADR cũ và test `W3-01`.
- [ ] **Step 3: Commit** `docs(workflow): đồng bộ tài liệu sau khi gỡ đường nạp cũ`

### Task 12: Kiểm toàn nhánh và dọn

- [ ] **Step 1:** backend unit, typecheck, lint, build; db-spec toàn bộ chia nhóm; services-spec từng file; frontend typecheck, lint, test, build; Playwright.
- [ ] **Step 2: Chạy tay trên Chrome local:** maker nạp dưới ngưỡng, maker nạp trên ngưỡng, checker duyệt, khách thấy số dư; menu không còn "Nạp tiền"; "Chờ duyệt" vẫn mở khóa được.
- [ ] **Step 3: Một lần review toàn nhánh**, sửa phát hiện hợp lệ.
- [ ] **Step 4: Dọn:** dừng backend và Vite do phiên này bật, `docker rm -f` container do phiên này dựng, drop DB tạm, cập nhật memory `project-dbs-workflow-engine.md`.
- [ ] **Step 5: Báo cáo** kèm "Rulings I made", "Deferred minors", phần chưa kiểm trên AWS, rồi hỏi riêng quyền push và mở PR.
