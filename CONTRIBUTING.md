# Quy tắc đóng góp

## 1. Luồng làm việc

```mermaid
flowchart LR
    I[Task DBS-n trên board] --> B[Tạo nhánh từ main] --> C[Code + test] --> P[Mở Pull Request] --> R{Dev khác review<br/>CI xanh?}
    R -- Chưa --> C
    R -- Đạt --> M[Squash merge vào main] --> D[Tự động deploy]
```

1. Mỗi việc là một **task `DBS-n`** trên board của nhóm. Việc không có trên board (lỗi phát hiện giữa chừng, dọn dẹp, sửa skill): hỏi người quản lý board có mã chưa; chưa có thì dùng key `<KIND>-YYYYMMDD-<slug>` với `KIND` là `BUG`, `CHORE`, `DOCS` hoặc `SKILL` (ví dụ `CHORE-20261107-repo-audit`), và dùng key này ở mọi chỗ ghi `DBS-<n>` bên dưới.
2. Tạo nhánh từ `main` theo quy tắc đặt tên bên dưới.
3. Chưa đưa gì lên GitHub trước gate G3. Sau G3 chỉ mở **Draft PR** khi người duyệt yêu cầu (để người khác thấy tiến độ); chuyển sang Ready for review sau gate G4.
4. **Một Dev khác review** trước khi merge và **CI phải xanh**. Ruleset của `main` bắt buộc PR, chỉ cho squash, chặn force push và xóa nhánh, nhưng **không ép số approval** (đặt 0): việc review là quy ước của nhóm, GitHub không chặn. Người mở PR không tự merge khi chưa có Dev khác để lại review. Bấm merge không được tính là review. Review chỉ được tính khi người review là Dev, không phải tác giả và không có commit trong PR.
5. Merge bằng **Squash and merge** để lịch sử `main` gọn.

**Không push thẳng vào `main`.**

## 1b. Quy ước board

Board của nhóm (Google Sheet, mỗi tuần một tab) là nơi duy nhất theo dõi việc. Mỗi task có mã `DBS-n`, vai làm, cột **Phụ thuộc** và DoD. Không ai chờ ai: task bị chặn thì làm task khác; chuyển Status khi bắt đầu làm.

| Khi | Đổi Status thành |
|---|---|
| Bắt đầu làm | `In Progress` |
| Draft PR (sau G3) | giữ `In Progress`, dán link PR vào cột Thực trạng |
| Ready for review (sau G4) | `In Review` |
| PR đã merge và DoD đạt | `Done` |
| PR đã merge tới `aeee9c9` (2026-11-07) và bullet DoD duy nhất chưa đạt là Dev review | `Done`, cột Thực trạng ghi "đã merge #N; DoD review chưa đạt (BL-160)". Còn bullet DoD khác chưa đạt (dòng BL ghi rõ DoD của task, hoặc bước test thủ công của task chưa chạy) thì giữ `In Review` và ghi từng mã BL; dòng BL chỉ bàn giao việc cho task hay vai khác thì không chặn `Done`. PR merge sau mốc này phải có review trước khi chuyển `Done` |

- Chỉ bắt đầu task khi mọi task ở cột Phụ thuộc đã `Done`, hoặc đã thống nhất interface với người làm task đó và người duyệt G1 đồng ý phạm vi thu hẹp. Nếu phạm vi thu hẹp rỗng, làm task bị chặn trước.
- Bị chặn quá một buổi làm việc thì báo ngay trong kênh chat, ghi rõ cần ai.
- Tên nhánh và tiêu đề PR có mã task, ví dụ `feat/DBS-79-idempotency-replay`.
- Đổi interface, schema, event hay biến môi trường mà người khác dùng thì báo trước và sửa tài liệu trong cùng PR.

## 2. Đặt tên nhánh

```
<loại>/DBS-<n>-<mô-tả-ngắn>
```

Việc không có mã board thì dùng key ở mục 1: `<loại>/<KIND>-YYYYMMDD-<slug>`, ví dụ `chore/CHORE-20261107-repo-audit`.

| Loại | Dùng khi | Ví dụ |
|---|---|---|
| `feat` | Tính năng mới | `feat/DBS-79-transfer-idempotency` |
| `fix` | Sửa lỗi | `fix/DBS-84-daily-limit-race` |
| `docs` | Tài liệu, ADR | `docs/DBS-201-sync-docs-with-code` |
| `infra` | Terraform, CI/CD | `infra/DBS-66-rds-module` |
| `test` | Chỉ thêm/sửa test | `test/DBS-99-concurrent-transfer` |
| `chore` | Việc lặt vặt | `chore/DBS-22-money-helpers` |

## 3. Commit message

Theo [Conventional Commits](https://www.conventionalcommits.org/):

```
<loại>(<module>): <mô tả ngắn, thể mệnh lệnh>
```

Ví dụ:
- `feat(ledger): lock accounts in id order before transfer`
- `fix(risk): count recipients per sliding window`
- `docs(adr): add ADR-05 idempotency in postgres`

Module: `ledger`, `accounts`, `identity`, `risk`, `audit`, `outbox`, `notification`, `health`, `common`, `config`, `database`, `redis`, `sqs`, `fraud-dataset`, `infra`, `ci`, `docs`.

## 3b. Làm task với AI agent

Mọi thay đổi code, test, migration, hạ tầng hay tài liệu đi qua skill [`dbs-delivering-task`](.claude/skills/dbs-delivering-task/SKILL.md): 5 phase (hiểu task, thiết kế, kế hoạch, implement và test kể cả **test thủ công**, tài liệu và bàn giao), 4 gate cần người duyệt (phạm vi, thiết kế, kế hoạch, bàn giao), một file `docs/features/DBS-<n>-<slug>.md` và ảnh chụp ở `docs/features/screenshots/DBS-<n>/` (việc không có mã board thì thay `DBS-<n>` bằng key ở mục 1). Không dùng AI thì đọc skill đó và làm theo bằng tay.

## 4. Định nghĩa "xong"

Một Pull Request chỉ được merge khi:

- [ ] Code chạy được ở local với `docker compose` + `npm run start:dev`
- [ ] `npm run lint:check && npm run typecheck && npm test && npm run test:e2e && npm run test:db` (trong `backend/`) đều xanh. Ngoại lệ duy nhất: test đỏ ở local chỉ vì môi trường máy (ví dụ sai phiên bản Node), CI trên `main` xanh, nguyên nhân đã tìm ra, và người duyệt G1 chấp nhận theo tên từng test; khi đó phải dán link lần chạy CI xanh của head PR. Ngoại lệ này không dùng cho test mà PR thêm hoặc sửa, không dùng cho test đường tiền, và Docker không chạy không phải lý do môi trường
- [ ] Có test cho logic mới; test liên quan đến tiền chạy trên **PostgreSQL thật** (Testcontainers), không mock
- [ ] CI xanh: đủ sáu check ở [mục 4b](#4b-đọc-kết-quả-ci-trên-github-actions)
- [ ] Không có secret trong code, log hay commit
- [ ] Nếu đổi thiết kế: cập nhật `docs/03` (hoặc `docs/BRD.md`, `_shared/database-design.md`, `_shared/event-contract.md`) và thêm ADR nếu là quyết định kiến trúc; xem [docs/README.md](docs/README.md)
- [ ] Nếu đổi API: OpenAPI (Swagger) được cập nhật và artifact `docs/deliverables/openapi.json` được xuất lại (`OPENAPI_UPDATE=1 npm run test:db -- test/db/openapi-completeness.db-spec.ts`; test đó đỏ nếu quên). Endpoint mới cũng phải có dòng ở bảng `docs/03` §7 (test `openapi-completeness` so hai bên)
- [ ] File `docs/features/DBS-<n>-<slug>.md` (hoặc `<KIND>-YYYYMMDD-<slug>.md`) đã đủ mục 1–9, test thủ công đã chạy (bước chưa chạy ghi rõ lý do), có ảnh chụp trong `docs/features/screenshots/DBS-<n>/`

## 4b. Đọc kết quả CI trên GitHub Actions

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) chạy khi mở, cập nhật hay mở lại PR và khi push vào `main`. Sáu job đầu chạy **song song**, mỗi job một lệnh chính trong `backend/`, nên một job đỏ không che job khác; bốn job sau (`image-scan`, `secret-scan`, `terraform`, `script-tests`) chạy song song với chúng ở gốc repo. Mỗi job tối đa 10 phút, trừ `e2e` tối đa 35 phút vì có bốn bước (xem bảng) và các job gốc repo có giới hạn riêng.

| Check trên PR (tên job) | Lệnh chạy lại ở local (trong `backend/`) | Đỏ khi |
|---|---|---|
| `lint` | `npm run lint:check` | eslint báo lỗi, gồm luật ranh giới module |
| `typecheck` | `npm run typecheck` | `tsc` báo lỗi kiểu |
| `unit` | `npm test`, rồi `node --test ../load-tests/fraud-dataset/generate.test.mjs` | một test `src/**/*.spec.ts` đỏ, hoặc test của generator fraud-dataset đỏ |
| `e2e` | `npm run test:e2e`; hai suite `test:db` (`testcontainers-sample`, `migration-revert`) trên Testcontainers khi bỏ `DATABASE_URL`; `npm run test:services` cho `sqs-adapter` và `redis-adapter` | một test e2e đỏ, hoặc một trong các suite Testcontainers đỏ (cần Docker) |
| `db` | `npm run test:db` (cần `docker compose up -d` và `DATABASE_URL`) | một test `test/db/*.db-spec.ts` đỏ, hoặc không nối được PostgreSQL (đỏ, không bao giờ bỏ qua); hoặc role không phải superuser, hay timezone không phải UTC |
| `build` | `npm run build` | `nest build` lỗi |
| `image-scan` | từ **gốc repo** (cần Docker): `docker build -t dbs-api:scan backend`, rồi `TRIVY_IMAGE=<image Trivy ghim digest trong ci.yml> bash .github/scripts/run-trivy.sh dbs-api:scan` | lỗ hổng HIGH/CRITICAL đã có bản sửa trong image, hoặc secret ở mọi mức; DB Trivy tải lỗi |
| `secret-scan` | từ **gốc repo**: `python3 .github/scripts/check-image-workflow.py`, `python3 .github/scripts/check-scan-exceptions.py`; gitleaks: xem đầu `.github/scripts/run-gitleaks.sh` | gitleaks báo secret trong lịch sử tới `HEAD` (kể cả đã revert); ngoại lệ thiếu lý do hoặc quá hạn; cờ hay thứ tự bước quét bị sửa |
| `terraform` | từ **gốc repo**: `terraform fmt -check -recursive infra/terraform`; rồi trong từng thư mục `infra/terraform/bootstrap`, `envs/dev/base`, `envs/dev/session`: `terraform init -backend=false -lockfile=readonly && terraform validate && terraform test` (không cần credential AWS) | file `.tf`/`.tftest.hcl` sai format; `validate` lỗi; một run trong `tests/*.tftest.hcl` đỏ; `.terraform.lock.hcl` không khớp provider đã khai báo (BL-028) |
| `script-tests` | từ **gốc repo**, chỉ Linux: `python3 <file>` cho từng `infra/scripts/tests/test_*.py` và `.github/scripts/tests/test_*.py` (cần bash, curl, jq, PyYAML) | một test script hạ tầng hoặc script CI đỏ (BL-101, BL-253) |

`terraform` và `script-tests` (BL-028) chạy ở gốc repo, tối đa 20 và 15 phút; `image-scan` và `secret-scan` (DBS-155) chạy ở gốc repo, tối đa 15 và 10 phút. **Từ 2026-11-14 ruleset `protect-main` bắt buộc cả mười check** (`lint`, `typecheck`, `unit`, `e2e`, `db`, `build`, `image-scan`, `secret-scan`, `terraform`, `script-tests`, nguồn GitHub Actions, không đòi nhánh cập nhật theo `main`, không đòi approval): một check đỏ hoặc chưa chạy thì PR không merge được; check đỏ vì hạ tầng (ví dụ Testcontainers) thì chạy lại job. Thiết kế và cờ: [feature doc DBS-155](docs/features/DBS-155-ci-image-secret-scan.md), kết quả: [scan-results](docs/components/ci-cd/scan-results.md). Base image `node:24-alpine` trong `backend/Dockerfile` ghim theo digest (BL-244): Dependabot mở PR đổi digest hằng tuần và `image-scan` chạy trên PR đó; cách nâng tay ở [scan-results](docs/components/ci-cd/scan-results.md#ghim-digest-base-image-bl-244). Khi một CVE mới làm check đỏ trên PR không liên quan: báo #5, sửa trước (nâng lockfile hoặc nâng digest base), chỉ khi chưa sửa được mới thêm ngoại lệ có lý do và hạn.

**Cách đọc khi có check đỏ:**
1. Cuối trang PR, ở khung kiểm tra, bấm **Details** cạnh check đỏ (hoặc mở tab **Checks** rồi chọn job). Bước đỏ tự mở sẵn trong log.
2. Đọc dòng lỗi đầu tiên: eslint ghi `file:dòng:cột` và tên luật; `tsc` ghi `file(dòng,cột): error TS…`; jest ghi `●` kèm tên test, giá trị mong đợi và nhận được.
3. Chạy đúng lệnh của job đó ở local (bảng trên), sửa, rồi push. CI chạy lại tự động và hủy lần chạy cũ của cùng PR; thấy lần cũ ghi "Cancelled" là bình thường.
4. Lỗi tạm thời (mạng, runner, không liên quan code): bấm **Re-run failed jobs** ở góc trên trang lần chạy; không đẩy commit rỗng.
5. Mọi job đỏ ngay bước `npm ci`: `package-lock.json` không khớp `package.json` hoặc không khớp phiên bản npm mới nhất của Node 24. Chạy `npm ci` ở local; nếu lỗi giống nhau thì cập nhật lockfile bằng `npm install`, commit lại.
6. PR **không có check nào**, hoặc các check hiện "Expected" mãi: PR đang xung đột với `main` (GitHub không chạy workflow khi PR xung đột). Gỡ xung đột rồi push.

**Quy tắc về tên job:** mười tên job ở trên (sáu job của `backend` cùng `image-scan`, `secret-scan`, `terraform`, `script-tests`) là tên mà required status checks của `main` khớp theo. Không đổi tên job mà không đổi ruleset cùng lúc, không đặt `paths:` ở trigger của `ci.yml`, và workflow khác không đặt job trùng một trong sáu tên. Action trong workflow ghim theo SHA commit; muốn nâng phiên bản thì đổi SHA và comment phiên bản cùng lúc.

## 5. Quy tắc bắt buộc khi làm với tiền

- Tiền là `bigint`/string (đơn vị đồng), **không bao giờ** dùng `number` có phần thập phân.
- Mọi thay đổi số dư đi qua `ledger`, trong **một transaction** do `TransactionService.run(...)` mở, kèm bút toán kép và nhật ký. Ngoại lệ duy nhất: tài khoản nhận ủng hộ (`deferred_credit`, [ADR-17](docs/adr/0017-deferred-credit-donation-accounts.md)), vế có được worker ghi theo lô trong transaction thứ hai qua `settle_pending_credits`; không thêm ngoại lệ khác nếu không có ADR.
- **Không gọi Redis, HTTP, SQS bên trong transaction.** Deadlock làm callback bị chạy lại, và lời gọi ngoài sẽ bị lặp; sự kiện đi qua bảng outbox. Ngoại lệ duy nhất: outbox relay (docs/03 §10).
- Không sửa, không xóa `ledger_entries` và `audit_log`.
- Không đưa số dư vào Redis.

Chi tiết: [docs/03_HIGH_LEVEL_ARCHITECTURE.md](docs/03_HIGH_LEVEL_ARCHITECTURE.md) mục 6 và 9.

## 5b. Quy tắc bắt buộc khi viết backend

- **Ranh giới module do eslint ép.** Import module khác chỉ qua `@modules/<tên>`; không với tay vào ruột module khác (cả `@modules/x/y` lẫn `../x/y`). Code dùng chung import qua `@common`, `@config`, `@database`, `@libs`. Xem [backend/src/modules/README.md](backend/src/modules/README.md).
- **Lỗi có mã ổn định.** Ném `HttpException` kèm `errorCode` (enum `ErrorCode`); test theo `errorCode`, không theo câu chữ của `detail`. Chỉ thêm mã mới khi client phải rẽ nhánh theo nó.
- **Biến môi trường mới:** khai báo trong schema (`config/validation.schema.ts`), đọc qua một file `*.config.ts`, thêm vào `env/.env.example`. Không đọc `process.env` rải rác trong code nghiệp vụ.
- **Comment giải thích *vì sao*,** không mô tả *làm gì*. Một ràng buộc hay một sự cố đã dẫn tới quyết định thì ghi lại ở đúng chỗ code.
- **Consumer phải idempotent** và **chỉ khởi động khi `runsWorkers()`**, để instance `api` không bao giờ poll queue.

## 6. Bảo mật repo

- **Không commit**: `.env`, key AWS, `*.tfvars`, `terraform.tfstate`, file `.pem`/`.key`. Các mẫu này đã có trong `.gitignore`. Ngoại lệ duy nhất: `ca.pem`, `other-ca.pem`, `server.pem`, `server.key` trong `backend/test/support/tls-fixtures/`, chỉ dùng cho test TLS, khóa CA đã hủy (xem README trong thư mục). Thêm ngoại lệ khác phải hỏi #5.
- Lỡ commit secret: **báo ngay cho #5**, thu hồi (rotate) key trước rồi mới xóa khỏi lịch sử git. Xóa commit thôi là chưa đủ vì key đã bị lộ.
- GitHub Actions kết nối AWS qua **OIDC**, không lưu access key trong GitHub Secrets.
- `secret-scan` quét **toàn bộ lịch sử tới `HEAD`** bằng gitleaks: secret đã revert trong PR vẫn đỏ; lỡ commit thì rotate rồi viết lại lịch sử nhánh. Ngoại lệ chỉ ở ba file gốc repo (`.gitleaks.toml` theo đường dẫn, `.gitleaksignore` theo fingerprint, `.trivyignore.yaml` cho Trivy), mỗi mục có lý do và hạn xem lại tối đa 90 ngày; `.github/scripts/check-scan-exceptions.py` kiểm. Gia hạn bằng PR có người review.
- Không dùng trigger `pull_request_target` cho workflow chạy code từ fork.

## 7. ADR

Mỗi quyết định kiến trúc quan trọng là một file trong `docs/adr/`, theo [mẫu](docs/adr/0000-template.md). ADR-01…13, 15 và 16 đã `Accepted`; ADR-14 đã bị ADR-16 thay thế (`Superseded`). Muốn đổi một quyết định thì viết ADR mới thay thế (trạng thái cũ thành `Superseded`), không sửa nội dung ADR cũ. Người duyệt gate phụ trong phiên làm task (skill, mục Extra gate) chấp nhận việc đổi quyết định, và một Dev khác review PR.
