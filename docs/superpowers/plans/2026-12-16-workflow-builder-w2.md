# Workflow Builder (W2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (inline). Steps use checkbox (`- [ ]`) syntax.

**Goal:** Admin dựng, kiểm tra, publish và ngừng workflow trên giao diện: danh sách workflow, phiên bản (draft, published, inactive), canvas SVG tự vẽ.

**Architecture:** API admin mới trong module `workflow` (service + controller riêng, dùng lại `validateGraph` và `ActionCatalogService` của W1). Đồ thị draft lưu `jsonb` ở `workflow_versions` (DB đã chặn sửa bản published và ép thứ tự draft → published → inactive). Frontend: logic đồ thị thuần ở `lib/workflow-graph.ts` có test; canvas SVG không thêm thư viện.

**Tech Stack:** NestJS 11 + TypeORM (SQL thô), PostgreSQL 17, React 19 + react-router + TanStack Query, vitest (môi trường node, không có testing-library).

**Spec:** `docs/superpowers/specs/2026-12-15-workflow-engine-design.md` (§3 kiểm tra đồ thị, §6 API admin, §8 giao diện, §11 W2), mockup `C:\Users\ADMIN\orca\workspaces\digital-banking-simulator\ui-mockup\workflow-screens.html` (màn builder, versions, canvas). ADR: `docs/adr/0025-workflow-engine.md`.

## Global Constraints

- Trả lời, tài liệu, nhãn giao diện bằng tiếng Việt; **giao diện không có văn bản giải thích** (không panel hướng dẫn, mẹo, mô tả dài).
- Canvas vẽ bằng SVG tay, **không thêm thư viện**; màu chủ đạo `#0b7fb8`, đậm `#08608c`, nền nhạt `#e6f3fa`.
- Module `workflow` chỉ import module khác qua `@modules/<name>`; không import tương đối ra ngoài module.
- Audit metadata chỉ nhận khóa `id, reason, count, closedBy`; không ghi đồ thị, email, tên vào audit.
- Mọi route mới `@Roles('admin')`; mọi mã lỗi mới phải vào `ErrorCode`, docs/03 §7.1, `ROUTE_SPECIFIC` của `test/db/openapi-completeness.db-spec.ts`, và `docs/deliverables/openapi.json` (xuất bằng `OPENAPI_UPDATE=1 npx jest --config ./test/jest-db.js test/db/openapi-completeness`) rồi `cd frontend && npm run api:types`.
- Chạy db-spec liên quan role/append-only **tuần tự** (`--runInBand`): các suite chia sẻ role toàn cụm, chạy song song sẽ tranh chấp.
- Mỗi commit có dòng `Techlead waiver: 5 phase và 4 gate, feature doc, test thủ công, plan trước khi chạm code` và hai trailer `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`, `Claude-Session: https://claude.ai/code/session_01GKkjjDJW4V73Ur4JeHrU1R`. Commit chậm (hook): chạy nền, kiểm bằng `git log`.
- Không đụng `~/.aws`, không terraform apply; local cô lập AWS (`unset AWS_PROFILE; export AWS_CONFIG_FILE=/tmp/no-aws-config AWS_SHARED_CREDENTIALS_FILE=/tmp/no-aws-creds AWS_EC2_METADATA_DISABLED=true`).
- Windows/Git Bash: Node 24 bằng `export PATH="$(cygpath -u "$APPDATA/fnm/node-versions/v24.22.2/installation"):$PATH"; hash -r`; db-spec cần `DATABASE_URL=postgres://banking:banking_local_only@localhost:55441/postgres`.

## Review Focus

1. Publish bản mới khi đã có bản published: bản cũ thành `inactive` và bản mới `published` trong **một** transaction; hai admin publish cùng lúc → đúng một thắng, người kia 409 `WORKFLOW_VERSION_LOCKED` (không 500 do vi phạm chỉ mục duy nhất) (Task 2).
2. Lưu đồ thị cho bản đã published/inactive → 409 `WORKFLOW_VERSION_LOCKED`, kể cả khi gửi đúng đồ thị cũ (Task 2).
3. Publish đồ thị chưa hợp lệ → 422 `WORKFLOW_VALIDATION_FAILED` kèm `issues[]` có `nodeId`, bản vẫn là draft (Task 2).
4. Đồ thị quá lớn (hơn 50 node, hơn 200 cạnh, hơn 256 KiB JSON), id trùng, node thiếu `position` số hữu hạn, `config` không phải object: 422 khi lưu, không bao giờ vào DB (Task 1, 2).
5. Khóa trường start trùng biến hệ thống (`actor`, `limits.*`) hoặc có dấu chấm: validator từ chối, vì sẽ che khuất tham chiếu hệ thống (Task 1).
6. Node không tới được từ Start: validator báo `UNREACHABLE_NODE` (Task 1).
7. Ngừng (deactivate) bản published duy nhất: workflow biến khỏi `GET /v1/workflows/startable`, nhưng lượt đang chờ vẫn duyệt xong (đã ghim phiên bản) (Task 2).
8. Chỉ admin: operator, auditor, customer đều 403 ở mọi route admin mới (Task 2).

## File Structure

- Tạo `backend/src/modules/workflow/admin/admin-workflow.service.ts`: danh sách, tạo workflow, phiên bản, lưu draft, validate, publish, deactivate.
- Tạo `backend/src/modules/workflow/admin/admin-workflow.controller.ts` và `admin-workflow.dto.ts`.
- Tạo `backend/src/modules/workflow/graph/graph-shape.ts`: kiểm hình dạng và giới hạn kích thước khi lưu draft (hàm thuần).
- Sửa `graph/graph.validator.ts` (khóa trường, tới được từ Start), `workflow.module.ts`, `src/common/errors/error-code.enum.ts`, audit registry (`audit.registry.ts`, `audit-target.guard.ts` + spec).
- Tạo `frontend/src/lib/workflow-graph.ts` (+ test): thao tác đồ thị thuần.
- Tạo `frontend/src/features/workflow/builder/BuilderListPage.tsx`, `VersionsPage.tsx`, `CanvasPage.tsx`, `NodePanel.tsx`, `GraphCanvas.tsx`.
- Sửa `frontend/src/routes.tsx`, `components/Layout.tsx`, `lib/audit.ts`, `styles.css`.

---

### Task 1: Kiểm tra đồ thị chặt hơn và hình dạng khi lưu draft

**Files:**
- Create: `backend/src/modules/workflow/graph/graph-shape.ts`, `graph-shape.spec.ts`
- Modify: `backend/src/modules/workflow/graph/graph.validator.ts`, `graph.validator.spec.ts`

**Interfaces:**
- Produces: `parseGraphShape(raw: unknown): { ok: true; graph: WorkflowGraph } | { ok: false; code: 'MALFORMED' | 'TOO_LARGE'; detail: string }`: giới hạn 50 node, 200 cạnh, 256 KiB khi `JSON.stringify`; node cần `id` (chuỗi `^[a-z0-9_]{1,40}$`, duy nhất), `type` thuộc `NodeType`, `label` chuỗi ≤ 80 ký tự, `position {x,y}` số hữu hạn trong ±100000, `config` là object thường; cạnh cần `id` duy nhất, `from`, `to` chuỗi, `label` thuộc `EdgeLabel`. Không kiểm đồ thị đầy đủ (draft được phép dở dang).
- Produces: `validateGraph` thêm mã `UNREACHABLE_NODE` (nodeId) và `BAD_FIELD_KEY` (nodeId của Start, `detail` = khóa): khóa trường start phải khớp `^[a-zA-Z][a-zA-Z0-9]{0,39}$` và không được là `actor`, `limits`, `input`, `context`.

- [ ] **Step 1: Viết `graph-shape.spec.ts` (đỏ):** đồ thị hợp lệ qua; 51 node → `TOO_LARGE`; id trùng, id có ký tự lạ, `position.x = NaN`/`Infinity`, `config` là mảng hoặc `null`, nhãn cạnh lạ, `__proto__` làm khóa → `MALFORMED`; chuỗi JSON vượt 256 KiB → `TOO_LARGE`.
- [ ] **Step 2: Viết thêm test cho `validateGraph` (đỏ):** node cô lập không nối từ Start → `UNREACHABLE_NODE`; khóa trường `actor`, `a.b`, `1x` → `BAD_FIELD_KEY`; seed `create-staff` và `counter-deposit` vẫn không có lỗi.
- [ ] **Step 3: Chạy, thấy đỏ:** `npx jest --config ./test/jest-unit.js src/modules/workflow/graph` → FAIL.
- [ ] **Step 4: Cài `parseGraphShape` và hai luật mới** theo Interfaces. `UNREACHABLE_NODE`: duyệt từ node `start` theo cạnh `from → to`, mọi node không thăm tới bị báo.
- [ ] **Step 5: Chạy xanh:** cùng lệnh Step 3; `npx tsc --noEmit -p tsconfig.json`; eslint thư mục graph.
- [ ] **Step 6: Commit** `feat(workflow): kiểm tra hình dạng đồ thị khi lưu draft, khóa trường và node không tới được`.

---

### Task 2: API admin cho workflow và phiên bản

**Files:**
- Create: `backend/src/modules/workflow/admin/admin-workflow.service.ts`, `admin-workflow.controller.ts`, `admin-workflow.dto.ts`, `backend/test/db/workflow-admin.db-spec.ts`
- Modify: `workflow.module.ts`, `src/common/errors/error-code.enum.ts`, `src/modules/audit/audit.registry.ts`, `audit-target.guard.ts` (+ spec liệt kê loại target), `test/db/openapi-completeness.db-spec.ts` (`ROUTE_SPECIFIC`), `docs/03_HIGH_LEVEL_ARCHITECTURE.md` (§7 bảng route, §7.1 bảng mã lỗi), `docs/deliverables/openapi.json`, `frontend/src/api/schema.d.ts`, `src/modules/workflow/README.md`.

**Interfaces:**
- Consumes: `validateGraph(graph, catalog)`, `parseGraphShape`, `ActionCatalogService` (cần thêm `list(): { name: string; requiredParams: string[] }[]`), `TransactionService.run`, `AuditService.record`.
- Produces (routes, tất cả `@Roles('admin')`, mảng thuần cho danh sách):
  - `GET /v1/admin/workflows` → `[{ id, key, name, description, startRoles, startKind, publishedVersion: number|null, createdAt }]`.
  - `POST /v1/admin/workflows { key, name, description?, startRoles, startKind? }` → 201 `{ id, versionId }`: tạo định nghĩa cùng bản draft v1 gồm một node `start` (không trường) và một node `end(completed)` chưa nối. `key` theo `^[a-z0-9][a-z0-9-]{0,62}$`; `startRoles` ⊆ `operator, auditor, admin`, không rỗng; `startKind` chỉ cho `operator`. Trùng key → 409 `WORKFLOW_KEY_TAKEN`.
  - `GET /v1/admin/workflows/{id}/versions` → `[{ id, version, status, createdAt, publishedAt, createdBy }]` (`createdBy` là email trong `staff_directory` hoặc `null`).
  - `POST /v1/admin/workflows/{id}/versions { fromVersionId? }` → 201 `{ id, version }`: bản draft mới (số phiên bản kế tiếp), đồ thị sao chép từ `fromVersionId` hoặc bản published hiện tại hoặc rỗng (start + end).
  - `GET /v1/admin/workflow-versions/{id}` → `{ id, definitionId, workflowKey, workflowName, version, status, graph }`.
  - `PUT /v1/admin/workflow-versions/{id} { graph }` → 200 `{ id }`: chỉ `draft`; shape sai 422 `WORKFLOW_VALIDATION_FAILED` (`issues:[{code:'MALFORMED'|'TOO_LARGE'}]`); không phải draft 409 `WORKFLOW_VERSION_LOCKED`.
  - `POST /v1/admin/workflow-versions/{id}/validate` → 200 `{ issues: GraphIssue[] }` (không ghi gì; rỗng là hợp lệ).
  - `POST /v1/admin/workflow-versions/{id}/publish` → 200 `{ id, version }`: một transaction, khóa dòng version `FOR UPDATE`, validate (lỗi → 422 `WORKFLOW_VALIDATION_FAILED` kèm `issues`), đổi bản `published` cũ (nếu có) sang `inactive` rồi bản này sang `published` kèm `published_at`; không phải draft → 409 `WORKFLOW_VERSION_LOCKED`.
  - `POST /v1/admin/workflow-versions/{id}/deactivate` → 200 `{ id }`: chỉ `published` → `inactive`, ngược lại 409 `WORKFLOW_VERSION_LOCKED`.
  - `GET /v1/admin/workflow-actions` → `[{ name, requiredParams }]` (cho ô chọn hành động của node API).
- Produces (mã lỗi mới): `WORKFLOW_VALIDATION_FAILED` 422, `WORKFLOW_VERSION_LOCKED` 409, `WORKFLOW_KEY_TAKEN` 409. Không tìm thấy workflow/phiên bản: 404 `WORKFLOW_NOT_FOUND` (đã có).
- Produces (audit): action `workflow.version.create` (cả bản v1 lúc tạo workflow và mỗi draft mới), `workflow.version.publish`, `workflow.version.deactivate`; loại target mới `workflow_version` (id là UUID). Lưu draft (`PUT`) không ghi audit (draft chưa là bằng chứng).

- [ ] **Step 1: Viết `test/db/workflow-admin.db-spec.ts` (đỏ)** theo mẫu `workflow-engine.db-spec.ts` (`startDepositApp(db.url,{workflow:true})`, token admin qua `app.issuer.token('admin',{sub})`, người dùng đầu tiên tạo bằng một request). Các test: tạo workflow và thấy draft v1; trùng key 409; tạo draft từ bản published (đồ thị sao chép đúng, số phiên bản tăng); `PUT` draft đúng và sai hình dạng; `PUT` bản published → 409 kể cả gửi lại đúng đồ thị cũ (Review Focus 2); `validate` trả `issues` cho draft dở dang và `[]` cho bản sao của `counter-deposit`; `publish` đồ thị sai → 422 và vẫn draft (3); `publish` bản sao của `counter-deposit` → bản cũ `inactive`, bản mới `published`, `GET startable` vẫn có `counter-deposit` (1); hai `publish` đồng thời của hai draft → một 200, một 409 và chỉ một bản published (1); `deactivate` bản published duy nhất → `startable` mất workflow, instance đang chờ vẫn duyệt xong (7); operator/auditor/customer 403 ở mọi route (8); audit có `workflow.version.create/publish/deactivate`, không lộ đồ thị.
- [ ] **Step 2: Chạy, thấy đỏ:** `npx jest --config ./test/jest-db.js test/db/workflow-admin` → FAIL (404 route).
- [ ] **Step 3: Cài service, controller, DTO** theo Interfaces. Publish: `SELECT ... FOR UPDATE` dòng version rồi dòng published cũ của cùng định nghĩa; bắt `23505` của chỉ mục duy nhất một phần thành 409 `WORKFLOW_VERSION_LOCKED`. Thêm mã lỗi, audit action/target (kể cả test liệt kê target), `list()` cho catalog, đăng ký vào `workflow.module.ts`. Kiểu phản hồi dùng `@ApiProperty` có `example` đầy đủ (TC-137-02) và `nullable` đúng.
- [ ] **Step 4: Chạy xanh** Step 2, thêm `test/db/workflow-engine`, `test/db/workflow-schema` (tuần tự).
- [ ] **Step 5: Đồng bộ tài liệu:** docs/03 §7 (9 dòng route, roles `admin`), §7.1 (3 mã lỗi), `ROUTE_SPECIFIC`; `OPENAPI_UPDATE=1 npx jest --config ./test/jest-db.js test/db/openapi-completeness`; chạy lại không cờ → xanh; `cd frontend && npm run api:types`.
- [ ] **Step 6: Commit** `feat(workflow): API admin cho workflow, phiên bản, kiểm tra và publish`.

---

### Task 3: Logic đồ thị phía frontend (hàm thuần)

**Files:**
- Create: `frontend/src/lib/workflow-graph.ts`, `frontend/src/lib/workflow-graph.test.ts`

**Interfaces:**
- Consumes: kiểu `Schemas['…']` sinh ở Task 2 (phiên bản chi tiết có `graph` kiểu mở); định nghĩa kiểu cục bộ `Graph`, `GraphNode`, `GraphEdge`, `NodeType` y hệt backend (`graph.types.ts`).
- Produces (tất cả bất biến, trả đồ thị mới): `OUT_LABELS: Record<NodeType, string[]>`; `addNode(g, type, at: {x:number;y:number}): Graph` (id mới `<type>_<n>` không trùng; nhãn mặc định tiếng Việt: `Bắt đầu`, `Điều kiện`, `Duyệt`, `Hành động`, `Kết thúc`; config mặc định theo loại; không cho thêm node `start` thứ hai: trả nguyên g); `moveNode(g, id, at)`; `removeNode(g, id)` (xóa luôn cạnh liên quan; không xóa node `start`); `connect(g, from, label, to): Graph` (thay cạnh cùng `from`+`label` nếu đã có; từ chối nối `end`, nối vào `start`, nối vào chính nó: trả nguyên g); `disconnect(g, edgeId)`; `updateNode(g, id, patch: {label?: string; config?: unknown})`; `nodeBox(node): {x,y,w,h}` (w 168, h 60); `portOut(node, label): {x,y}` (cổng ra xếp dọc theo cạnh phải, theo thứ tự `OUT_LABELS`) và `portIn(node): {x,y}` (giữa cạnh trái); `edgePath(from:{x,y}, to:{x,y}): string` (đường cong bezier `M … C …`); `fitView(g, size:{w:number;h:number}): {scale:number; tx:number; ty:number}` (scale trong 0.25..1.5, đồ thị rỗng → `{scale:1,tx:0,ty:0}`); `clampScale(s:number): number`.

- [ ] **Step 1: Viết `workflow-graph.test.ts` (đỏ):** `addNode` không nhân đôi `start` và sinh id không trùng khi đã có `guard_1`; `removeNode` xóa cạnh liên quan và từ chối xóa `start`; `connect` thay cạnh cùng cổng, từ chối nối vào `start`, vào chính nó, từ `end`; `portOut` của `guard` cho hai tọa độ khác nhau theo thứ tự `true`, `false`; `fitView` đưa mọi node vào khung và kẹp scale; đồ thị rỗng.
- [ ] **Step 2: Chạy, thấy đỏ:** `cd frontend && npx vitest run src/lib/workflow-graph.test.ts`.
- [ ] **Step 3: Cài `workflow-graph.ts`** theo Interfaces; không dùng `Math.random`/thời gian (id sinh từ bộ đếm).
- [ ] **Step 4: Chạy xanh:** cùng lệnh; `npx tsc --noEmit`; `npx eslint src`; `npx prettier --check src`.
- [ ] **Step 5: Commit** `feat(workflow): hàm thuần dựng đồ thị cho canvas`.

---

### Task 4: Màn Workflow Builder, Phiên bản và Canvas

**Files:**
- Create: `frontend/src/features/workflow/builder/BuilderListPage.tsx`, `VersionsPage.tsx`, `CanvasPage.tsx`, `GraphCanvas.tsx`, `NodePanel.tsx`
- Modify: `frontend/src/routes.tsx`, `frontend/src/components/Layout.tsx`, `frontend/src/lib/audit.ts`, `frontend/src/api/problem.ts`, `frontend/src/styles.css`

**Interfaces:**
- Consumes: routes admin ở Task 2 qua `api.GET/POST/PUT`; hàm thuần Task 3; `PageHead`, `Tag`, `ErrorBanner`, `Field`, `formatDateTime`, `useApi`, `call`.
- Produces (UI):
  - Menu: nhóm **Workflow** của admin thêm `Workflow Builder` (`/workflow/builder`), sau `Start Flow`.
  - Tuyến, bảo vệ `only('admin', …)`: `/workflow/builder`, `/workflow/builder/:id/versions`, `/workflow/builder/versions/:versionId`.
  - `BuilderListPage`: bảng `Tên | Mã | Ai được start | Bản published | Tạo lúc`; nút `Tạo workflow` mở hộp thoại (key, tên, mô tả, vai trò start, loại operator khi vai trò là operator); bấm hàng mở danh sách phiên bản.
  - `VersionsPage`: bảng `Phiên bản | Trạng thái | Tạo bởi | Tạo lúc` với nút `Mở` (canvas), `Bản nháp mới` (từ bản hiện có), `Ngừng` cho bản published.
  - `CanvasPage`: thanh trên có tên workflow, thẻ trạng thái phiên bản, `Kiểm tra` (hiện danh sách lỗi, bấm một lỗi chọn đúng node), `Lưu nháp`, `Publish` (đồ thị chưa lưu thì lưu trước; lỗi 422 hiện `issues`); bản không phải draft chỉ đọc (ẩn mọi nút sửa, không kéo, không nối).
  - `GraphCanvas` (SVG): node là hình chữ nhật bo góc theo màu từng loại, cổng ra ở cạnh phải theo `OUT_LABELS`, cổng vào ở cạnh trái; kéo node (pointer events); kéo từ cổng ra thả lên node đích để nối (đường tạm khi kéo); nhãn trên cạnh; chọn cạnh rồi phím Delete để xóa; zoom bằng con lăn và nút `+`, `−`; nút `Vừa khung` dùng `fitView`; cuộn nền để pan.
  - `NodePanel` (bên phải): Start là bảng trường (khóa, nhãn, kiểu, bắt buộc, `requiredIf`, `options`, `staffFilter`) kèm `+ Trường`; Guard (`left`, `op`, `right`); Human (`title`, `assignee` chọn trong các trường kiểu `staff`, `requireNote`); Api (`action` chọn từ `GET /v1/admin/workflow-actions`, bảng tham số có hàng cho mọi `requiredParams`); End (`result`).
  - Bảng node bên trái: nút thêm Guard, Human, API, End.
  - Nhãn audit mới: `workflow.version.create` `Tạo phiên bản workflow`, `workflow.version.publish` `Publish phiên bản workflow`, `workflow.version.deactivate` `Ngừng phiên bản workflow`; thông báo lỗi tiếng Việt cho `WORKFLOW_VALIDATION_FAILED`, `WORKFLOW_VERSION_LOCKED`, `WORKFLOW_KEY_TAKEN`.

- [ ] **Step 1: Cài `BuilderListPage`, `VersionsPage`, tuyến và menu**, rồi chạy `npx tsc --noEmit` để kiểu từ `schema.d.ts` khớp.
- [ ] **Step 2: Cài `GraphCanvas` và `CanvasPage`** dùng hàm Task 3; toàn bộ tính tọa độ và thay đổi đồ thị đi qua `workflow-graph.ts` (component chỉ nối sự kiện).
- [ ] **Step 3: Cài `NodePanel`** theo Interfaces; lỗi nhập (khóa trường sai mẫu) hiện ngay dưới ô, không cho lưu.
- [ ] **Step 4: Thêm nhãn audit, thông báo lỗi, CSS** (bám mockup; chỉ lớp CSS còn thiếu).
- [ ] **Step 5: Chạy xanh:** `npx vitest run`, `npx tsc --noEmit`, `npx eslint .`, `npx prettier --check .` trong `frontend/`.
- [ ] **Step 6: Commit** `feat(workflow): màn Workflow Builder, phiên bản và canvas SVG`.

---

### Task 5: Tài liệu và kiểm chứng thật

**Files:**
- Modify: `docs/adr/0025-workflow-engine.md` (mục cập nhật W2), `docs/03_HIGH_LEVEL_ARCHITECTURE.md` (§7.2: builder), `backend/src/modules/workflow/README.md`

- [ ] **Step 1: Cập nhật ADR-25 và docs/03 §7.2:** builder đã có; hành động vẫn là danh sách cố định; một bản published mỗi workflow; định nghĩa (`start_roles`, `start_kind`) không sửa được sau khi tạo (DB không cấp UPDATE: ghi là giới hạn đã biết); `Cài đặt` của mockup không làm.
- [ ] **Step 2: Chạy toàn bộ kiểm tra liên quan:** `npx jest --config ./test/jest-unit.js src/modules/workflow src/modules/audit src/modules/identity`; `npx jest --config ./test/jest-db.js --runInBand test/db/workflow test/db/openapi-completeness test/db/db-roles test/db/append-only`; frontend `npx vitest run`.
- [ ] **Step 3: Chạy thật ở local** (DB tạm `wfrun2` trên container `dbs-pg-test`, backend `AUTH_MODE=local` cổng 3010 với `ts-node`, `vite` cổng 5173 với `DBS_API_URL=http://127.0.0.1:3010`, Chrome qua Playwright `chromium.launch({channel:'chrome'})` import bằng URL `file:///…/frontend/node_modules/@playwright/test/index.mjs`): admin tạo workflow `demo-flow`, dựng `start → api create_staff_account → end`, bấm `Kiểm tra` thấy lỗi khi còn thiếu cạnh, sửa tới khi hợp lệ, `Publish`; bản `counter-deposit` sao chép thành draft v2, đổi ngưỡng so sánh trong node Guard, publish; v1 thành inactive; chụp màn hình các bước. Dọn: dừng đúng tiến trình mình đã bật theo id, `DROP DATABASE`.
- [ ] **Step 4: Commit** `docs(workflow): ADR-25 và tài liệu cho Workflow Builder`; `git status` sạch; `git log --oneline origin/main..HEAD`.
- [ ] **Step 5: Push nhánh, mở PR, chờ CI xanh rồi merge** theo yêu cầu của chủ dự án trong phiên này (squash, như ruleset của `main`); PR body có `Techlead waiver: …`, dòng `🤖 Generated with [Claude Code](https://claude.com/claude-code)` và dòng URL phiên.

---

## Self-review (đã chạy)

- **Spec coverage:** §6 admin API → Task 2 (thêm `GET /v1/admin/workflow-actions` cho ô chọn hành động, và `WORKFLOW_KEY_TAKEN`; mã `TASK_SELF_ASSIGN` của spec không thuộc W2); §8 builder/versions/canvas → Task 4; §3 kiểm tra đồ thị → Task 1; §10 kiểm thử → từng task. `Cài đặt` (sửa `start_roles`/`start_kind`) ngoài phạm vi vì `dbs_api` không có UPDATE trên `workflow_definitions`.
- **Quét bước:** mỗi bước có lệnh hoặc chữ ký; không còn "TBD".
- **Nhất quán kiểu:** `OUT_LABELS`, `NodeType`, `EdgeLabel`, `GraphIssue`, `parseGraphShape`, `WorkflowGraph` dùng cùng tên ở mọi task; id node hạt giống (`start`, `big`, `approve`, …) không đổi.
- **Review Focus:** mỗi dòng 1–8 có test ở Task 1 hoặc 2.
- **Tỉ lệ:** kế hoạch dài hơn mức thân hàm cần vì tám lớp kiểm thử; không có thân hàm viết sẵn.
