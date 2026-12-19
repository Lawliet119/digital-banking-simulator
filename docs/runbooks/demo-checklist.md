# Checklist trước và sau demo (môi trường dev trên AWS)

> **Status:** Active (diễn tập trọn từ trống ngày 2026-11-29 với image `3e076adb`, có web) · **Vai:** #5 Platform & Ops · **Nguồn:** [DBS-139](../features/DBS-139-dev-env-rebuild-demo-checklist.md), cập nhật cho giao diện v2 · Các bước dựng: [infra/terraform/README.md](../../infra/terraform/README.md#dựng-từ-trạng-thái-trống-và-đo-thời-gian-dbs-139) · Kịch bản trình bày: [demo-v2-web.md](../demos/demo-v2-web.md)

Mục tiêu: demo trên giao diện web không vấp lỗi hạ tầng. Làm theo thứ tự; mỗi dòng có lệnh kiểm và kết quả mong đợi. Mọi lệnh chạy từ gốc repo với profile admin (`AWS_PROFILE=dbs` hoặc `dbs-admin`, tùy máy). Thời gian trong ngoặc là **số đo của buổi diễn tập 2026-11-29**.

## 0. Một ngày trước

- [ ] CI `Image` trên `main` xanh và ECR có image của SHA sẽ demo: `aws ecr describe-images --repository-name dbs-api --image-ids imageTag=<sha-40-ky-tu>` thoát 0. Không có image thì không dựng được task (BL-247).
- [ ] Budget alarm còn: `aws budgets describe-budgets --account-id <id> --query 'Budgets[].BudgetName'` thấy `My Monthly Cost Budget`.
- [ ] `bash infra/scripts/verify-clean.sh` thoát 0 (khởi đầu sạch). Thấy tài nguyên ngoài dự án thì ghi nhận, đừng xóa nếu không chắc.
- [ ] Ảnh QR CCCD mẫu cho phần đăng ký: `cd frontend && npm run id-card:samples` (ghi vào `frontend/id-card-samples/`, gitignored): ba thẻ hợp lệ, một thẻ chưa đủ 18 tuổi, một thẻ sai năm sinh, một mã QR không phải CCCD. Mỗi lần chạy sinh số thẻ mới (một thẻ chỉ mở được một khách), nên chạy lại nếu đã dùng thẻ đó trên DB đang chạy. Chép vào điện thoại hoặc để sẵn trong một thư mục dễ chọn.
- [ ] Một hộp thư thật bạn mở được trong lúc demo (Cognito gửi mã xác nhận về email khi đăng ký) và một số di động dạng `09xxxxxxxx`.

## 1. Dựng (T − 45 phút, ≈ 14 phút máy chạy)

Bật tối đa 90 phút cho một phiên; chi phí ≈ 0,09 USD/giờ chưa có task, ≈ 0,14 USD/giờ khi api và worker chạy, CloudFront gần như 0 ở lưu lượng demo (ADR-11).

Biến của `session` (ghi vào một file `demo.tfvars` ngoài repo, **dùng lại đúng file này cho mọi `plan`, `apply`, `destroy`**):

```hcl
account_id           = "<account-id>"
state_bucket         = "dbs-tfstate-<account-id>-ap-southeast-2"
image_tag            = "<sha-40-ky-tu>"
desired_count        = 0      # bước 1d đổi thành 1
worker_desired_count = 0      # bước 1d đổi thành 1
web_enabled          = true
waf_enabled          = false  # bắt buộc khi bật web: WAF đếm IP của CloudFront, không phải IP người dùng
graph_enabled         = true   # service worker-graph (Neo4j cạnh nó): cảnh báo rửa tiền và cờ ML sau giao dịch
graph_delayed_mark_ms = 180000 # chấm ML sau 3 phút thay vì 24 giờ, chỉ để demo
```

`graph_enabled` cần queue `graph-events` ở stack `base`: lần đầu chạy `terraform apply` ở `envs/dev/base` trước (thêm 2 queue, 2 alarm và sửa policy SQS). Bật nó thêm một service `worker-graph` (đúng một task, 1 vCPU / 3 GB, Neo4j chạy cạnh; thêm khoảng 0,06 USD/giờ); service `worker` vẫn chạy được nhiều task. Sau lần `terraform apply` đầu, `deploy.sh` lăn cả hai service. Giao diện vẫn ghi «t+24h» cho cờ ML.

RDS, Valkey để mặc định (`db.t4g.micro` Single-AZ, không replica): đủ cho demo, rẻ nhất. Không thêm `api_extra_environment` (chỉ dùng khi đo tải).

- [ ] **1a.** Tài khoản và vùng đúng: `aws sts get-caller-identity`, `ap-southeast-2`.
- [ ] **1b.** `terraform -chdir=infra/terraform/envs/dev/session plan -var-file=<demo.tfvars> -out=demo.tfplan`, đọc kết quả: **75 thêm, 0 đổi, 0 xóa**, không có `aws_nat_gateway`, không VPC endpoint (4 giây); rồi `terraform … apply demo.tfplan` (**8 phút 52 giây**; RDS và Valkey lâu nhất).
- [ ] **1c.** Role DB rồi migration: `bash infra/scripts/db-roles.sh` (**54 giây**, log «Đã đặt LOGIN và mật khẩu cho dbs_api, dbs_worker, dbs_migrator»), `IMAGE_TAG=<sha> bash .github/scripts/migrate.sh` (**53 giây**, «Migration xong»).
- [ ] **1d.** Đổi `desired_count = 1`, `worker_desired_count = 1` trong `demo.tfvars`, `apply` lại (**10 giây**, 2 đổi); `/health/ready` qua ALB trả 200 sau **37 giây**. Service mới tạo ở phiên này dùng đúng `image_tag`, không cần `deploy.sh`.
- [ ] **1e.** Seed dữ liệu demo (**60 giây** kể cả lấy token), mục 4.
- [ ] **1f.** Đẩy web: `AWS_PROFILE=<profile> bash infra/scripts/deploy-web.sh` (**51 giây**: build, kiểm bản build không có đăng nhập dev, đẩy S3, ghi `config.json`, xóa cache CloudFront). Link: `terraform -chdir=infra/terraform/envs/dev/session output -raw web_url` (dạng `https://<id>.cloudfront.net`, đổi mỗi lần dựng lại).

**Cạm bẫy khi chạy từ Git Bash trên Windows** (đều gặp thật):

| Lệnh | Cần | Nếu thiếu |
|---|---|---|
| `db-roles.sh`, `migrate.sh`, `pgss.sh` | `python3` trên PATH (shim trỏ `python`), `TMPDIR` dạng `F:/...`, `PYTHONUTF8=1` | `aws.exe` không đọc được `/tmp` của MSYS; lỗi mã hóa tiếng Việt |
| `pgss.sh`, lệnh có tên log group `/dbs/...` | `MSYS_NO_PATHCONV=1` | Git Bash đổi `/dbs/dev/api` thành đường dẫn Windows, script báo «Log … chưa đủ» |
| `deploy-web.sh` | **không** đặt `MSYS_NO_PATHCONV=1` | `terraform.exe -chdir=/c/...` không tìm thấy thư mục, script báo «Stack session chưa bật web» dù web đã có |
| `seed-cognito.sh`, `demo-token.sh` | chạy trong Linux (container hoặc WSL) | `aws.exe` không đọc `file:///dev/stdin`; trên Windows lấy token theo mục 4 |

## 2. Dịch vụ nào bật

| Dịch vụ | Phải bật | Vì sao | Kiểm |
|---|---|---|---|
| RDS `dbs-dev` | có | sổ cái, outbox | `aws rds describe-db-instances --db-instance-identifier dbs-dev --query 'DBInstances[0].DBInstanceStatus'` = `available` |
| ElastiCache `dbs-dev` | có | thu hồi phiên, rate limit, cache cấu hình (chết thì hệ thống vẫn chạy: `degraded`) | `aws elasticache describe-replication-groups --replication-group-id dbs-dev --query 'ReplicationGroups[0].Status'` = `available` |
| ALB `dbs-dev` | có | API (CloudFront chuyển `/v1`, `/health` tới cổng 80 kèm header bí mật; gọi thẳng thì HTTPS tự ký: `curl -k`) | `curl -sk -o /dev/null -w '%{http_code}\n' https://<alb>/health/live` = 200 |
| CloudFront + S3 web | có | giao diện | `curl -s -o /dev/null -w '%{http_code}\n' <web_url>/welcome` = 200; `<web_url>/health/ready` = 200; `<web_url>/v1/accounts` = 401 |
| ECS `api` | có (1 task) | API | `aws ecs describe-services --cluster dbs-dev --services api --query 'services[0].[runningCount,desiredCount]'` = 1 1 |
| ECS `worker` | có (1 task) | outbox relay, chấm điểm, thông báo, đối soát | như trên cho `worker`; log `/dbs/dev/worker` có dòng khởi động |
| Cognito, SQS, ECR, secret, KMS | đã giữ lại ở `base` | không tính tiền đáng kể | pool `dbs` còn; app client chỉ có `dbs-app` |

## 3. Kiểm health (theo thứ tự)

- [ ] `<web_url>/health/ready` = 200 (đi qua CloudFront tới ALB), thân có `redis: up`.
- [ ] Header bảo mật của web có mặt: `curl -sI <web_url>/welcome` thấy `Content-Security-Policy`, `Strict-Transport-Security`.
- [ ] Log api không có `Application startup failed`: `aws logs tail /dbs/dev/api --since 10m`.
- [ ] Worker: `aws logs tail /dbs/dev/worker --since 10m` không có lỗi; `dbs-dev-risk-events-dlq` và `dbs-dev-notification-events-dlq` có 0 message.
- [ ] (Tùy chọn) Bất biến sổ cái: task ECS chạy một lần `node dist/scripts/invariants/invariants.js` (`backend/README.md` §9, BL-128) cho `PASS`. Buổi diễn tập 2026-11-29 không chạy bước này; bản tóm tắt của `seed-cloud.sh` đã in «total ledger balance = 0», và đợt đo tải cùng ngày chạy checker sau cả năm lượt.

## 4. Seed

- [ ] **Luật chấm điểm đang chạy là version 2 (luật đã tune, ML M0), nhạy hơn bản đầu:** từ lệnh chuyển **thứ ba** của một người gửi trong 10 phút, luật R1 đã đủ 40 điểm (ngưỡng MEDIUM) và tạo cờ. Demo hay thử tay mà một khách chuyển liên tiếp ba lần sẽ thấy cờ nhiều hơn trước (số cờ ước tăng từ 2,19 lên 5,04 trên 1.000 giao dịch). Kịch bản demo cờ (một lệnh lớn từ tài khoản mới: R3 + R6 = 65) không đổi.

- [ ] **Mã PIN giao dịch (ADR-18).** Ba khách demo do `seed-cloud.sh` đăng ký qua API đều có PIN `482915` (hằng `SAMPLE_TRANSACTION_PIN` trong `backend/src/common/id-card/id-card-sample.ts`; kịch bản chạy tay đổi bằng `TRANSACTION_PIN`). Khách đăng ký tay trên web tự đặt PIN. DB của phiên dựng lại từ trống nên **mọi người dùng thật, kể cả tài khoản gmail của bạn, phải đăng ký lại và đặt PIN mới**; DB cũ từ trước ADR-18 không có PIN thì chuyển tiền trả `TRANSACTION_PIN_NOT_SET`.
- [ ] Tài khoản demo (operator, operator2 là maker thứ hai, auditor, admin và ba khách customer1..3) có trong Cognito: `bash infra/scripts/seed-cognito.sh --dry-run`, chỉ chạy thật khi thiếu (trong Linux). Mật khẩu nằm ở secret `dbs/dev/demo-accounts`; **đọc trên máy của bạn, không chiếu lên màn hình**.
- [ ] **Nạp tiền tay trên web** cần bảng kê mệnh giá có tổng đúng bằng số tiền (ví dụ 21.000.000 ₫ = 42 tờ 500.000 ₫).
- [ ] **Trước khi seed:** operator demo phải là maker trong `staff_directory`, vì tiền nạp đi qua workflow `counter-deposit` (ADR-25); thiếu thì `seed-cloud.sh` dừng với `STAFF_NOT_REGISTERED`. `COGNITO_USER_POOL_ID=<id> bash infra/scripts/seed-staff-directory.sh` in SQL ra stdout; chạy SQL đó trên DB của phiên bằng role ghi được (xem header của script). DB dựng lại từ trống thì làm lại mỗi phiên. Bước này chưa chạy thử trên AWS.
- [ ] **Tra soát (ADR-28):** tạo checker (workflow "Tạo tài khoản nhân viên") **trước** khi seed thì seed mới để sẵn một yêu cầu trong My Tasks của maker; chưa có checker thì seed bỏ qua bước này. Luồng: khách mở biên lai → "Tra soát" → maker xử lý tra soát (điều tra và liên hệ người nhận trên một form) → checker kết luận → maker trả lời → khách thấy câu trả lời.
- [ ] Dữ liệu demo: `bash infra/scripts/seed-cloud.sh` (task ECS `dbs-seed` trong VPC gọi thẳng task api, BL-252): 3 khách (Nguyễn Minh Anh, Trần Thu Hà, Nguyễn Văn Bình), 4 lệnh nạp, 2 lệnh chuyển, «total ledger balance = 0». Trên Windows, lấy token trước bằng Node rồi seed (không cần Docker): client `dbs-app` cho phép `USER_PASSWORD_AUTH`.

  ```bash
  CID=$(terraform -chdir=infra/terraform/envs/dev/base output -raw cognito_client_id)
  COGNITO_CLIENT_ID=$CID node infra/scripts/loadgen-tokens.mjs "$TMPDIR/seed-tokens.json"
  eval "$(node -e 'const t=require(process.argv[1]),c=t.customers;console.log(`export DBS_OPERATOR_TOKEN=${t.operator} DBS_CUSTOMER_1_TOKEN=${c["demo-customer-minh-anh"]} DBS_CUSTOMER_2_TOKEN=${c["demo-customer-thu-ha"]} DBS_CUSTOMER_3_TOKEN=${c["demo-customer-van-binh"]}`)' "$TMPDIR/seed-tokens.json")"
  rm -f "$TMPDIR/seed-tokens.json"
  bash infra/scripts/seed-cloud.sh
  ```

  Token sống 15 phút và hiện trong `ecs describe-tasks` của task seed khoảng một giờ (đã chấp nhận ở BL-252). Không in, không dán token vào chat hay ghi chú.
- [ ] Cảnh demo quỹ và chống gian lận, chạy **sau** `seed-cloud.sh` và `deploy-web.sh`: quỹ mẫu có 4 người ủng hộ, vòng xoay tiền 3 người, gom tiền qua 5 tài khoản trung gian. Tạo 15 người dùng Cognito tạm, dùng `dbs-app` (token sống 15 phút, chạy ngay sau khi tạo). Script tự chờ khi gặp giới hạn 100 yêu cầu/phút.

  ```bash
  export COGNITO_USER_POOL_ID=$(terraform -chdir=infra/terraform/envs/dev/base output -raw cognito_user_pool_id)
  export COGNITO_CLIENT_ID=$(terraform -chdir=infra/terraform/envs/dev/base output -raw cognito_client_id)
  WEB=$(terraform -chdir=infra/terraform/envs/dev/session output -raw web_url)
  node infra/scripts/loadgen-fanin-users.mjs create 13 "$TMPDIR/demo-users.json"
  (cd backend && npm run --silent seed:demo -- --url "$WEB" --tokens "$TMPDIR/demo-users.json")
  rm -f "$TMPDIR/demo-users.json"
  ```

  Kết quả: trang Quỹ có «Quỹ Từ thiện Mẫu»; trang Cảnh báo rửa tiền có một vòng xoay tiền và một nhóm gom tiền; khoảng 3,5 phút sau có thêm cờ ML. Không thấy cảnh báo sau 1 phút thì xem log `/dbs/dev/worker` (dòng `Graph copies skipped`, stream `neo4j/`). Sau demo, khi đã xóa khách đăng ký thử (mục 6): `node infra/scripts/loadgen-fanin-users.mjs delete`.
- [ ] Seed chỉ chạy trên DB mới của phiên (BL-213). Đã chạy thử luồng chuyển tiền trên DB này thì seed sẽ dừng và báo số dư lệch kế hoạch: dựng lại phiên, đừng sửa tay.

## 5. Chạy thử trước khi trình bày (T − 15 phút)

- [ ] Mở `<web_url>` trên trình duyệt sẽ chiếu, đăng nhập lần lượt bốn vai ở bốn tab (token nằm trong `sessionStorage`, mỗi tab một phiên): `customer1` (Minh Anh), `operator`, `auditor`, `admin`. Mỗi vai thấy đúng menu của mình.
- [ ] Đi nhanh một lượt kịch bản [demo-v2-web.md](../demos/demo-v2-web.md) phần A tới C với một thẻ mẫu, **rồi chạy lại `npm run id-card:samples`** để có thẻ mới cho lúc trình bày thật. Buổi diễn tập 2026-11-29 chạy trọn 14 bước (đăng ký QR kể cả hai ca lỗi, nạp, chuyển, thông báo, cờ R3 + R6 = 65 xuất hiện sau dưới 1 giây, review, khách không thấy cờ, tra mã truy vết, khóa và thu hồi phiên, mở khóa, cấu hình luật) qua CloudFront, 0 lỗi 5xx.
- [ ] Đừng bấm tải lại trang liên tục: API giới hạn 100 yêu cầu/phút/IP; các trang danh sách tự cập nhật mỗi 10 giây.

## 6. Sau demo (ngay, không để qua đêm)

- [ ] Xóa khách đã đăng ký thử trong lúc demo khỏi Cognito (pool ở `base`, không mất khi `destroy`): `aws cognito-idp admin-delete-user --user-pool-id <pool> --username <email>`; liệt kê bằng `aws cognito-idp list-users --user-pool-id <pool> --query 'Users[].Attributes[?Name==\`email\`].Value' --output text`, giữ sáu tài khoản demo.
- [ ] `terraform destroy` stack `session` với đúng `demo.tfvars` lúc dựng, không `-target` (lần đo 2026-11-29 với web: **8 phút 9 giây**, CloudFront lâu nhất).
- [ ] `bash infra/scripts/verify-clean.sh` thoát 0. Thấy `FAIL eni-available` hoặc `rds-automated-backup` ngay sau destroy là tạm thời: đợi vài phút, chạy lại. Thoát 2 nghĩa là chưa kiểm được: không kết luận sạch.
- [ ] Phần giữ lại còn nguyên và gần như miễn phí: VPC, ECR, Cognito, SQS, KMS, secret, log group.
- [ ] Ngày hôm sau ghi chi phí thật của phiên (Cost Explorer trễ tới 24 giờ): `python3 infra/scripts/cost-report.py`.
