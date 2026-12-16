# Khóa xem xét và khóa thật Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Mọi lần khóa tài khoản khách đi qua workflow `fraud-review`: maker khóa xem xét, checker được chỉ định chọn Khóa thật (vĩnh viễn) hoặc Bỏ khóa; không còn đường khóa hay mở trực tiếp.

**Architecture:** Khóa xem xét là `status = LOCKED` + `lock_reason = 'UNDER_REVIEW'` + `review_instance_id`. Ba hành động mới trong catalog của engine gọi một service ở module accounts; engine kiểm "không lượt nào kết thúc khi còn giữ khóa xem xét"; một trigger trên `accounts` là chốt cuối.

**Tech Stack:** NestJS + TypeORM + PostgreSQL 17, Jest db-spec, React + Vite + TanStack Query, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-16-fraud-review-lock-design.md`

## Global Constraints

- Nhánh `feat/workflow-fraud-review-lock` từ `edb9961e`. Không push, không mở PR, không merge khi chưa hỏi.
- `git add` theo đường dẫn cụ thể. Không đưa `.editorconfig` (đang bị xóa) và `ml/.editorconfig` (chưa track) vào commit nào.
- Mỗi commit kết thúc bằng hai dòng: `Techlead waiver: 5 phase và 4 gate, feature doc, test thủ công, plan trước khi chạm code` và `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`. `git commit` chạy `run_in_background`.
- Mỗi lệnh Bash bắt đầu bằng: `export PATH="$(cygpath -u "$APPDATA/fnm/node-versions/v24.22.2/installation"):$PATH"; hash -r; unset AWS_PROFILE; export AWS_CONFIG_FILE=/tmp/no-aws-config AWS_SHARED_CREDENTIALS_FILE=/tmp/no-aws-creds AWS_EC2_METADATA_DISABLED=true`.
- DB test: Postgres 17 Docker cổng 55441, `DATABASE_URL=postgres://banking:banking_local_only@localhost:55441/postgres`. Db-spec về role hoặc append-only chạy `--runInBand`.
- Không apply Terraform, không dùng AWS, không đụng `~/.aws`.
- Mọi route hoặc mã lỗi thêm/bớt: đồng bộ `ErrorCode`, `docs/03`, `ROUTE_SPECIFIC` trong `openapi-completeness.db-spec.ts`, `docs/deliverables/openapi.json` (`OPENAPI_UPDATE=1`), `npm run api:types`, trong cùng task.
- UI không có văn bản giải thích. Response và event cho khách không bao giờ chứa `lock_reason` (BR-13).
- Tên cố định: key `fraud-review`; hành động `review_lock`, `confirm_lock`, `release_lock`; lý do `UNDER_REVIEW`; cột `accounts.review_instance_id`; mã lỗi mới `WORKFLOW_REVIEW_UNRESOLVED` (422).
- Mã lỗi của hành động (ghi vào `workflow_steps.error_code`, không phải HTTP): `ACCOUNT_NOT_FOUND`, `ACCOUNT_ALREADY_LOCKED`, `ACCOUNT_NOT_UNDER_REVIEW`, `HUMAN_DECISION_REQUIRED`.

## Review Focus

1. Hai maker start trên cùng tài khoản cùng lúc: đúng một lượt `WAITING`, lượt kia `FAILED` với `ACCOUNT_ALREADY_LOCKED`, một event outbox. (Task 3)
2. Checker bấm Khóa thật và Bỏ khóa đồng thời: một 200, một 409 `TASK_ALREADY_DECIDED`, trạng thái tài khoản khớp bên thắng. (Task 3)
3. Maker mất response rồi gửi lại cùng `Idempotency-Key`: cùng `instanceId`, không có lần khóa hay event thứ hai. (Task 3)
4. Redis chết đúng lúc publish thu hồi phiên sau commit: khóa vẫn giữ, token cũ của khách vẫn 401. (Task 3)
5. Khách có một tài khoản đang xem xét và một tài khoản khóa thật: màn hiện "đã khóa", và Bỏ khóa tài khoản thứ nhất không gỡ chặn. (Task 5)

---

### Task 1: Chứng minh lỗ hổng trên code hiện tại

**Files:**
- Create: `backend/test/db/fraud-lock-bypass.db-spec.ts`

**Interfaces:**
- Produces: hai test `TC-FR-01`, `TC-FR-02`, viết dạng `it`, commit dạng `it.failing`; Task 4 đổi lại thành `it`.

- [ ] **Step 1: Dựng container Postgres 17 cổng 55441 nếu chưa có**, ghi lại là mình dựng để xóa ở Task 8.
- [ ] **Step 2: Viết hai test** (harness theo `operator-account-status.db-spec.ts`):

```ts
it('TC-FR-01 một operator không tự mở được tài khoản đã khóa CONFIRMED_FRAUD', async () => {
  // fixture: khách + tài khoản ACTIVE; bật fourEyesUnlock như production
  await lockReq(id, { reason: 'CONFIRMED_FRAUD' });
  await lockReq(id, { reason: 'OPERATOR_LOCK' });
  await unlockReq(id, { reason: 'OPERATOR_UNLOCK' });
  expect(await statusOf(id)).toBe('LOCKED');
});

it('TC-FR-02 dbs_api không hạ được lý do của khóa thật và không mở được nó', async () => {
  // tài khoản LOCKED / CONFIRMED_FRAUD, kết nối bằng role dbs_api
  await expect(asApi(`UPDATE accounts SET lock_reason = 'OPERATOR_LOCK' WHERE id = $1`)).rejects.toMatchObject({ code: '42501' });
  await expect(asApi(`UPDATE accounts SET status = 'ACTIVE', lock_reason = NULL WHERE id = $1`)).rejects.toMatchObject({ code: '42501' });
  expect(await rowOf(id)).toEqual({ status: 'LOCKED', lockReason: 'CONFIRMED_FRAUD' });
});
```

- [ ] **Step 3: Chạy trên code chưa sửa.** `npm run test:db -- --runInBand --runTestsByPath test/db/fraud-lock-bypass.db-spec.ts`. Expected: 2 FAIL; TC-FR-01 nhận `"ACTIVE"`. Lưu output vào ledger.
- [ ] **Step 4: Đổi hai test thành `it.failing`, chạy lại.** Expected: PASS (2 expected failures).
- [ ] **Step 5: Commit** `test(accounts): chứng minh một operator tự mở được khóa gian lận`

---

### Task 2: Engine: người quyết định, việc sau commit, nhãn nút

**Files:**
- Modify: `backend/src/modules/workflow/actions/action.ts`, `engine/workflow-engine.ts`, `workflow.service.ts`, `workflow.dto.ts`
- Modify: `backend/src/modules/workflow/graph/graph.types.ts`, `graph/graph.validator.ts`
- Test: `backend/src/modules/workflow/graph/graph.validator.spec.ts`, `backend/test/db/workflow-engine.db-spec.ts`

**Interfaces:**
- Produces:
  - `ActionContext.deciderId: string | null` — assignee của node Human đã quyết định gần nhất, cả `approved` lẫn `rejected`. `approverId` giữ nguyên nghĩa.
  - `ActionContext.afterCommit(effect: () => Promise<void>): void`
  - `RunContext.afterCommit: (effect: () => Promise<void>) => void`; `WorkflowService.start` và `decide` tạo danh sách mới trong mỗi lần thử của `tx.run` và chỉ chạy danh sách của lần thử đã commit.
  - `HumanConfig.approveLabel?: string`, `HumanConfig.rejectLabel?: string` (1..40 ký tự nếu có)
  - `TaskDetailDto.approveLabel: string | null`, `TaskDetailDto.rejectLabel: string | null`

- [ ] **Step 1: Test đỏ.**
  - validator: Human với `approveLabel: ''` hoặc dài 41 ký tự cho issue `BAD_CONFIG` ở node đó; với `'Khóa thật'` / `'Bỏ khóa'` cho `[]`.
  - db-spec `TC-WF-130`: publish thẳng vào DB test một bản có Human mang hai nhãn, `GET /v1/workflow-tasks/:id` trả `approveLabel: 'Khóa thật'`, `rejectLabel: 'Bỏ khóa'`; task của `counter-deposit` trả `null` cho cả hai.
- [ ] **Step 2: Chạy, thấy FAIL.**
- [ ] **Step 3: Implement** theo Interfaces. `parseGraphShape` giữ nguyên `config` nên không cần sửa.
- [ ] **Step 4: Chạy** `npm test -- graph` và `npm run test:db -- --runTestsByPath test/db/workflow-engine.db-spec.ts`. Expected: PASS, kể cả toàn bộ TC-WF cũ.
- [ ] **Step 5: Đồng bộ OpenAPI** (DTO đổi) và commit `feat(workflow): người quyết định, việc sau commit và nhãn nút theo node`

---

### Task 3: Ba hành động và workflow `fraud-review`

**Files:**
- Create: `backend/src/database/migrations/1795000051000-AddFraudReviewLock.ts`
- Create: `backend/src/modules/accounts/account-review-lock.service.ts`
- Create: `backend/src/modules/workflow/actions/{review-lock,confirm-lock,release-lock}.action.ts`
- Modify: `backend/src/database/seeds/workflow-seed.graphs.ts`, `actions/catalog.ts`, `workflow.module.ts`, `engine/workflow-engine.ts`
- Modify: `backend/src/modules/accounts/{accounts.module.ts,index.ts,suspended-customer.guard.ts}`, `backend/src/modules/audit/audit.types.ts`, `backend/src/common/errors/error-code.enum.ts`
- Test: Create `backend/test/db/fraud-review-workflow.db-spec.ts`

**Interfaces:**
- Consumes: `deciderId`, `afterCommit` từ Task 2.
- Produces:
  - `AccountReviewLockService.review(manager, p: {accountNumber: string; instanceId: string; actor: string; correlationId: string; afterCommit: RunContext['afterCommit']}): Promise<ActionResult>`
  - `AccountReviewLockService.confirm(manager, p: {accountNumber; instanceId; actor; correlationId}): Promise<ActionResult>`
  - `AccountReviewLockService.release(manager, p: {accountNumber; instanceId; actor; correlationId}): Promise<ActionResult>`
  - `FRAUD_REVIEW_GRAPH: SeedGraph`; node id `start, lock, decide, confirm, release, locked, released, err`; field `accountNumber` (account_number), `checker` (staff, checker), `note` (text, không bắt buộc).
  - `AuditReason.UNDER_REVIEW`, `ErrorCode.WORKFLOW_REVIEW_UNRESOLVED`
- Migration (phần chưa có trigger): tạo lại `accounts_lock_reason_check` thêm `UNDER_REVIEW`; cột `review_instance_id uuid` FK `workflow_instances(id)`; `GRANT UPDATE (review_instance_id)` cho `dbs_api`; gieo definition `fraud-review` + version 1 published. `down` từ chối khi còn dòng `UNDER_REVIEW` hoặc còn instance của `fraud-review`.

- [ ] **Step 1: Test đỏ** trong `fraud-review-workflow.db-spec.ts` (helper `person`, `start`, `decide` như `workflow-engine.db-spec.ts`):
  - `TC-FR-10` start: 202 `WAITING`; tài khoản `LOCKED`/`UNDER_REVIEW`/`review_instance_id = instanceId`; một task OPEN của checker; `sessions_revoked_at` không null; token cũ của khách 401 `SESSION_REVOKED`; một `AccountStatusChanged` LOCKED; cờ OPEN vẫn OPEN.
  - `TC-FR-11` approved: instance `COMPLETED`; `LOCKED`/`CONFIRMED_FRAUD`/`review_instance_id` null; cờ gửi và cờ nhận thành `CONFIRMED_FRAUD` với `reviewed_by` = checker; audit `account.lock` actor = checker; không có event outbox mới.
  - `TC-FR-12` rejected: instance `REJECTED`; `ACTIVE`, `lock_reason` null; cờ vẫn OPEN; audit `account.unlock` actor = checker (không phải maker); một event ACTIVE.
  - `TC-FR-13` start trên tài khoản đã LOCKED, lặp với `CONFIRMED_FRAUD`, `OPERATOR_LOCK`, `NULL`, `UNDER_REVIEW` của lượt khác: `FAILED` + `ACCOUNT_ALREADY_LOCKED`, dòng `accounts` không đổi.
  - `TC-FR-14` đồ thị publish thẳng `start → review_lock → release_lock → end` (không Human): start trả 422 `WORKFLOW_REVIEW_UNRESOLVED`, tài khoản `ACTIVE`, không có instance nào được lưu.
  - `TC-FR-15` đồ thị `start → review_lock → human → end` (cả hai nhánh tới end, không confirm/release): `decide` trả 422 `WORKFLOW_REVIEW_UNRESOLVED`, task vẫn OPEN.
  - `TC-FR-16` người không phải assignee bấm: 403 `TASK_NOT_ASSIGNEE`; maker tự chọn mình làm checker: 422.
  - `TC-FR-17` = Review Focus 1: `Promise.all` hai start từ hai maker.
  - `TC-FR-18` = Review Focus 2: `Promise.all` approved và rejected trên một task.
  - `TC-FR-19` = Review Focus 3: start hai lần cùng `Idempotency-Key`.
  - `TC-FR-20` = Review Focus 4: stub `IdentityService.publishRevocation` ném lỗi; start vẫn 202 và token cũ vẫn 401.
- [ ] **Step 2: Chạy, thấy FAIL** (chưa có workflow `fraud-review`).
- [ ] **Step 3: Implement.** Service khóa dòng `FOR NO KEY UPDATE OF a` như `operator-account-status.service.ts:50`; `confirm` chạy `AccountLockHooks` với `AuditReason.CONFIRMED_FRAUD`. `confirm`/`release` action trả `HUMAN_DECISION_REQUIRED` khi `deciderId` null và dùng `deciderId` làm actor. Bất biến nằm ở `WorkflowEngine.run`: trước mọi lần trả trạng thái cuối, `SELECT 1 FROM accounts WHERE review_instance_id = $1`, có dòng thì ném `UnprocessableEntityException` mã `WORKFLOW_REVIEW_UNRESOLVED`. Guard SQL thêm `UNDER_REVIEW` vào danh sách chặn.
- [ ] **Step 4: Chạy** file mới + `workflow-engine.db-spec.ts` + `npm test`. Expected: PASS.
- [ ] **Step 5: Đồng bộ mã lỗi mới và commit** `feat(workflow): workflow fraud-review với khóa xem xét, khóa thật, bỏ khóa`

---

### Task 4: Gỡ đường cũ và đặt trigger

**Files:**
- Modify: `backend/src/database/migrations/1795000051000-AddFraudReviewLock.ts`
- Modify: `backend/src/modules/accounts/{operator-accounts.controller.ts,approval-requests.ts,operator-account-status.dto.ts,index.ts,accounts.module.ts,README.md}`
- Delete: `backend/src/modules/accounts/operator-account-status.service.ts`, `operator-account-status.reason.spec.ts` (phần còn dùng cho deferred-credit ở lại trong dto)
- Delete: `backend/src/modules/ledger/{operator-approvals.controller.ts,approvals.service.ts}` và DTO chỉ hai file này dùng
- Modify: `backend/src/modules/risk/{graph-alerts-http.controller.ts,graph-alerts-http.service.ts,graph-alerts-http.dto.ts,flag-closing.ts}`
- Modify: `backend/src/config/{validation.schema.ts,limits.config.ts}`, env example
- Create: `backend/test/support/account-lock.ts`
- Modify: các db-spec, services-spec và support đang gọi `/lock`, `/unlock` (grep `"/lock\|/unlock\|fourEyesUnlock\|lock-preview"` trong `backend/`); Delete `backend/test/db/maker-checker.db-spec.ts` phần UNLOCK (giữ phần cấu hình rủi ro nếu có)

**Interfaces:**
- Produces (`test/support/account-lock.ts`):
  - `putUnderReview(runner, accountId): Promise<void>` — ACTIVE → UNDER_REVIEW
  - `lockForever(runner, accountId): Promise<void>` — ACTIVE → UNDER_REVIEW → CONFIRMED_FRAUD
  - `lockLegacy(runner, accountId, reason: string | null): Promise<void>` — trạng thái từ trước PR, bằng `SET LOCAL session_replication_role = replica`
  - `releaseForTest(runner, accountId): Promise<void>` — cùng cách, về ACTIVE
- Trigger `accounts_lock_transition`: `BEFORE UPDATE OF status, lock_reason ... FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.lock_reason IS DISTINCT FROM NEW.lock_reason)`, cho qua đúng ba chuyển ở spec §2, còn lại `RAISE ... USING ERRCODE = '42501'`.

- [ ] **Step 1: Đổi TC-FR-01 và TC-FR-02 về `it`.** TC-FR-01 dựng khóa thật bằng workflow, gọi hai route cũ và expect 404 cho cả hai, rồi expect `LOCKED`. Chạy: TC-FR-01 và TC-FR-02 FAIL.
- [ ] **Step 2: Thêm test trigger** `TC-FR-03` (bảng mọi cặp chuyển: 3 cặp được, các cặp còn lại 42501, gồm `ACTIVE → LOCKED/CONFIRMED_FRAUD` và `NULL → UNDER_REVIEW`) và `TC-FR-04` (cập nhật `balance` của tài khoản khóa thật vẫn chạy). Chạy, thấy FAIL.
- [ ] **Step 3: Implement** trigger và gỡ route, service, hàng chờ UNLOCK, `reopen`, `lock-preview`, `reopenLockClosedFlags`, `FOUR_EYES_UNLOCK`. `ApprovalRequestStore` chỉ còn phần `RISK_CONFIG`.
- [ ] **Step 4: Chuyển test cũ.** Test chỉ cần trạng thái dùng helper. Test kiểm hành vi của route đã gỡ thì xóa, trừ những điều còn đúng (thu hồi phiên, outbox không lộ lý do, 403 route, tương quan `correlationId`) thì chuyển sang chạy qua workflow. `TC-M10-P7-01` viết lại: dữ liệu cũ bằng `lockLegacy`, và khóa lại để đổi lý do bị 42501.
- [ ] **Step 5: Chạy toàn bộ** `npm run lint:check`, `npm run typecheck`, `npm test`, `npm run test:e2e`, `npm run test:db`, `npm run test:services`. Expected: PASS.
- [ ] **Step 6: Đồng bộ OpenAPI, `ROUTE_SPECIFIC`, `docs/03`, `npm run api:types`; commit** `feat(accounts)!: gỡ khóa và mở khóa trực tiếp, trigger giữ khóa thật vĩnh viễn`

---

### Task 5: 403 cho khách biết đang xem xét hay đã khóa

**Files:**
- Modify: `backend/src/modules/accounts/suspended-customer.guard.ts`, `backend/src/common/openapi/*` nếu schema lỗi cần khai trường mới
- Modify: `frontend/src/api/client.ts`, `frontend/src/auth/AuthProvider.tsx`, `frontend/src/components/SuspendedScreen.tsx`
- Test: `backend/test/db/fraud-review-workflow.db-spec.ts`, `frontend/src/api/client.test.ts`, `frontend/e2e/suspended.spec.ts`

**Interfaces:**
- Produces: body 403 `ACCOUNT_SUSPENDED` có `suspension: 'UNDER_REVIEW' | 'LOCKED'`; `LOCKED` khi có bất kỳ khóa chặn nào không phải `UNDER_REVIEW`. Frontend: `suspensionOf(response: Response): Promise<'UNDER_REVIEW' | 'LOCKED' | null>` thay `isSuspension`; thiếu trường thì là `LOCKED`. `AuthState.suspended: false | 'UNDER_REVIEW' | 'LOCKED'`.
- Chữ trên màn: `UNDER_REVIEW` → tiêu đề "Tài khoản đang được xem xét", nội dung "Tài khoản của bạn đang bị tạm khóa để phục vụ điều tra. Vui lòng liên hệ tổng đài 1900 0000 hoặc quầy giao dịch gần nhất."; `LOCKED` → tiêu đề "Tài khoản đã bị khóa", nội dung "Vui lòng liên hệ tổng đài 1900 0000 hoặc quầy giao dịch gần nhất."

- [ ] **Step 1: Test đỏ.** db-spec `TC-FR-30` chỉ xem xét → `UNDER_REVIEW`; `TC-FR-31` sau Khóa thật → `LOCKED`; `TC-FR-32` = Review Focus 5; `TC-FR-33` body không khớp `/lock_reason|lockReason|FRAUD/`. vitest: ba nhánh của `suspensionOf`.
- [ ] **Step 2: Chạy, thấy FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Chạy lại, PASS; commit** `feat(accounts): màn khách phân biệt đang xem xét và đã khóa`

---

### Task 6: Giao diện nhân viên

**Files:**
- Delete: `frontend/src/features/staff/{AccountStatusPanel.tsx,ApprovalsPage.tsx,LockReasonFields.tsx,lock-reason.ts,lock-reason.test.ts,ring-lock.ts,ring-lock.test.ts}` (phần còn nơi khác dùng thì giữ)
- Rename: `RingLockPanel.tsx` → `RingActions.tsx`
- Create: `frontend/src/features/staff/ReviewLockButton.tsx`
- Modify: `frontend/src/features/staff/{OperatorAccountsPage.tsx,FraudFlagDetailPage.tsx,GraphAlertsPage.tsx,flag-lock.ts}`, `frontend/src/routes.tsx`, `frontend/src/components/Layout.tsx`
- Modify: `frontend/src/features/workflow/{StartFormPage.tsx,TaskPage.tsx}`, `frontend/src/features/workflow/builder/NodePanel.tsx`
- Test: `frontend/e2e/{fraud-review.spec.ts (mới),flag-lock.spec.ts,ring-lock.spec.ts,staff.spec.ts,suspended.spec.ts,support.ts}`; Delete `frontend/e2e/maker-checker.spec.ts`

**Interfaces:**
- Consumes: `TaskDetailDto.approveLabel/rejectLabel` (Task 2), workflow `fraud-review` (Task 3).
- Produces: `<ReviewLockButton accountNumber={string} status={'ACTIVE' | 'LOCKED'} />` hiện "Khóa xem xét" chỉ khi `useStaffMe` là maker và `status === 'ACTIVE'`, link tới `/workflow/start/fraud-review?accountNumber=<số>`. `StartFormPage` lấy giá trị đầu từ query param trùng `key` của field, chỉ với field `account_number`.

- [ ] **Step 1: Viết e2e đỏ** `fraud-review.spec.ts` chạy stack thật: maker bấm "Khóa xem xét" từ trang tài khoản → form đã có số → chọn checker → Bắt đầu; khách thấy "Tài khoản đang được xem xét"; checker mở My Tasks thấy nút "Khóa thật" và "Bỏ khóa"; bấm "Bỏ khóa" → khách dùng app được; lượt hai bấm "Khóa thật" → khách thấy "Tài khoản đã bị khóa" và trang tài khoản không còn nút nào để mở.
- [ ] **Step 2: Chạy, thấy FAIL.**
- [ ] **Step 3: Implement.** `RingActions` còn: link cờ, "Bỏ qua đường dây", và "Đã xem xét" (`POST .../review` với `REVIEWED`), hai nút sau chỉ khi alert `OPEN`. `TaskPage` dùng nhãn từ DTO, null thì "Duyệt"/"Từ chối". `NodePanel` thêm hai ô "Nút duyệt", "Nút từ chối" cho node Human. Không thêm chữ giải thích.
- [ ] **Step 4: Viết lại các e2e cũ** theo UI mới. Chạy `npm run lint`, `npm run typecheck`, `npm test`, `npm run test:e2e` trong `frontend/`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): khóa tài khoản qua workflow fraud-review`

---

### Task 7: Script và harness

**Files:**
- Modify: `infra/scripts/drill-revocation-cloud.mjs`, `infra/scripts/tests/{drill-fake-backend.mjs,drill-revocation-cloud.test.mjs}`, `infra/scripts/seed-staff-directory.sh` (nếu chưa gieo đủ một maker và một checker)
- Delete: `backend/test/manual/maker-checker.manual.mjs`

- [ ] **Step 1: Sửa test của drill trước**: fake backend phục vụ start + decide thay cho lock/unlock; drill khóa bằng maker start và trả tài khoản đích về `ACTIVE` bằng checker `rejected`. Chạy `node --test infra/scripts/tests/drill-revocation-cloud.test.mjs`, thấy FAIL.
- [ ] **Step 2: Sửa drill.** Bước "mở khóa tài khoản còn LOCKED" lúc prepare chỉ gỡ được khóa xem xét (quyết định `rejected` trên task mở); gặp khóa thật thì dừng với thông báo cần khách khác. Cần hai token operator: maker và checker.
- [ ] **Step 3: Chạy lại, PASS.** `grep -rn "/unlock\|accounts/.*/lock"` ngoài `docs/` và `node_modules`: chỉ còn test 404 của TC-FR-01.
- [ ] **Step 4: Commit** `test(infra): drill thu hồi phiên khóa qua workflow`

Drill chạy với AWS thật không nằm trong plan này.

---

### Task 8: Tài liệu, kiểm thật, review

**Files:**
- Create: `docs/adr/0026-fraud-review-lock.md`; Modify: `docs/adr/README.md`, `docs/adr/0022-maker-checker-pii-masking.md`, `docs/adr/0025-workflow-engine.md`
- Modify: UC-11 và FR-ACC-03 (grep tìm file), `docs/03_HIGH_LEVEL_ARCHITECTURE.md`, `docs/components/_shared/{api-design.md,database-design.md}`, `backend/src/modules/workflow/README.md`, `docs/security/threat-model.md`

- [ ] **Step 1: Viết ADR-26 và cập nhật tài liệu**, gồm bước kiểm trước deploy (`UNLOCK` PENDING = 0, có maker và checker) và bốn giới hạn ở spec §9.
- [ ] **Step 2: Chạy đủ bộ test backend và frontend** như Task 4 Step 5 và Task 6 Step 4.
- [ ] **Step 3: Chạy thật trên stack local**, Playwright `chromium.launch({channel:'chrome'})`: hai nhánh Khóa thật và Bỏ khóa từ đầu tới cuối; chụp màn task và hai biến thể màn khách vào scratchpad.
- [ ] **Step 4: Một lần review toàn nhánh** (`git diff edb9961e...HEAD`), sửa lỗi tìm được.
- [ ] **Step 5: Commit** `docs(workflow): ADR-26 khóa xem xét và khóa thật`
- [ ] **Step 6: Dọn**: dừng backend, vite, `docker rm -f` container mình dựng, drop DB tạm, cập nhật memory, xóa workspace plan.
- [ ] **Step 7: Báo cáo** "Rulings I made" và "Deferred minors"; hỏi riêng về push và mở PR.
