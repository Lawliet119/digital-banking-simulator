# Runbook phiên đo tải AWS bản 2 (BL-464 · X6)

> **Áp dụng cho:** phiên đo báo cáo 11 và chương hiệu năng technical report theo đặc tả [2026-12-05-load-scenarios-v2.md](../plans/2026-12-05-load-scenarios-v2.md).
> **Nguyên tắc:** chỉ chạy khi cả phiên (~5 giờ) + hủy + `verify-clean` vừa một lần ngồi. **Hủy kể cả khi lượt đo đỏ.** Mọi lệnh `k6` chạy **trên máy tải EC2 `t3.large` trong VPC** qua SSM, tuyệt đối không chạy k6 từ máy cá nhân (§9.2).

## 0. Cổng trước khi `terraform apply` (§9.3)

- [ ] PR `feat/load-harness-v2` (P0-A..P0-I, X1..X6) đã xanh CI và merge vào `main`.
- [ ] Workflow `Image` của commit `main` đích đã build xong image `dbs-api:<SHA40>` trên ECR. **Dùng đúng `<SHA40>` ngay lần `apply` đầu** (đổi tag sau apply đầu dễ lệch task revision).
- [ ] KB-00 cục bộ đã đạt 0 lỗi, đủ 6 mẫu gian lận trong `injected.jsonl`, bất biến PASS, evaluator ra số.
- [ ] Techlead chốt ngày chạy và ngân sách (ước **8,3 USD**, chặn trên **17 USD**).
- [ ] Profile AWS tường minh: `export AWS_PROFILE=dbs` (không dùng `default`).

## 1. Kiểm tra Cognito trước khi dựng (A11)

```bash
export AWS_PROFILE=dbs
export REGION=ap-southeast-1
export COGNITO_USER_POOL_ID="<output base.cognito_user_pool_id>"

# Đếm pool trước phiên — kỳ vọng đúng 21 người dùng không tạm
node infra/scripts/loadgen-fanin-users.mjs count
```

Kiểm tra tier Cognito trên AWS Console (`Cognito -> User pools -> Pricing tier`): xác nhận 8.204 MAU nằm trong gói miễn phí 10.000 MAU hiện hành trước khi tạo user tạm.

## 2. Dựng máy tải EC2 trong VPC (`loadgen`, `t3.large`)

Dựng `loadgen` **trước** `session` để lấy `cognito_client_id` (`dbs-loadgen`, access token 240 phút) và `bucket_name`:

```bash
cd infra/terraform/envs/dev/loadgen
terraform apply \
  -var="account_id=<12-digit>" \
  -var="state_bucket=<tfstate-bucket>" \
  -var="instance_type=t3.large"
```

Ghi lại output: `instance_id`, `bucket_name`, `cognito_client_id`, `public_ip`.

## 3. Dựng stack đo (`session`, bộ `-var` đóng băng theo §5.1 và A5)

Lần `apply` đầu giữ giới hạn tốc độ **mặc định** để chạy KB-07 (chỉ ghi đè `COGNITO_CLIENT_ID` sang client `dbs-loadgen`):

```bash
cd infra/terraform/envs/dev/session
terraform apply \
  -var="account_id=<12-digit>" \
  -var="state_bucket=<tfstate-bucket>" \
  -var="image_tag=<SHA40>" \
  -var="node_env=staging" \
  -var="db_instance_class=db.m7g.xlarge" \
  -var="db_multi_az=true" \
  -var="redis_node_type=cache.t4g.small" \
  -var="redis_replicas=1" \
  -var="desired_count=4" \
  -var="worker_desired_count=2" \
  -var="worker_cpu=1024" \
  -var="worker_memory=2048" \
  -var="graph_enabled=true" \
  -var="worker_graph_profile=xlarge" \
  -var="graph_delayed_mark_ms=180000" \
  -var="graph_delayed_mark_168_ms=1260000" \
  -var="container_insights=enabled" \
  -var="waf_enabled=false" \
  -var="web_enabled=false" \
  -var='api_extra_environment={"COGNITO_CLIENT_ID":"<loadgen_cognito_client_id>"}'
```

## 4. Cấp quyền DB, migrate và kiểm `max_connections` (A6, X1)

```bash
# 4.1 Tạo LOGIN + mật khẩu cho dbs_api, dbs_worker, dbs_migrator, dbs_readonly (X1)
AWS_PROFILE=dbs bash infra/scripts/db-roles.sh

# 4.2 Chạy migration (bao gồm 1795000041000-AddReadonlyRole)
AWS_PROFILE=dbs bash .github/scripts/migrate.sh

# 4.3 Kiểm tra SHOW max_connections; trên db.m7g.xlarge (A6) và ghi vào báo cáo
# Nếu thực tế < 400 (map trong db_capacity.tf), cập nhật trước khi chạy KB-08.
AWS_PROFILE=dbs bash infra/scripts/pgss.sh snapshot pre-session
```

Kiểm tra nhanh `NODE_ENV=staging` trên task `worker-graph` (A9: `production` sẽ ép mốc về 24h/168h).

## 5. Chuẩn bị máy tải và dân số 8.204 người dùng (§5.2, §5.3, P0-I)

```bash
# 5.1 Bootstrap máy tải qua SSM (cài Node 24, k6 v2.3.0, tải mã nguồn lên /opt/loadgen/src)
# (theo infra/scripts/loadgen-bootstrap.sh và ghi /opt/loadgen/run.env gồm BUCKET, BASE_URL, DB_HOST, POP_TOKENS_S3_KEY)

# 5.2 Tạo 8.000 khách sạch + 200 tác nhân + 1 thương nhân + 3 nhân viên = 8.204 user Cognito tạm
COGNITO_USER_POOL_ID="$COGNITO_USER_POOL_ID" \
COGNITO_CLIENT_ID="<loadgen_cognito_client_id>" \
node infra/scripts/loadgen-fanin-users.mjs create-population 8000 200 /tmp/pop-tokens.json

aws s3 cp /tmp/pop-tokens.json "s3://<bucket>/tokens/pop-tokens.json" --only-show-errors
rm -f /tmp/pop-tokens.json

# 5.3 Trên máy tải (qua SSM): onboard qua API và ghi fixture 3 file (xóa token trên máy & S3 ngay sau khi xong)
# Lưu ý: prepare-population gửi hàng nghìn request từ một IP máy tải; cần tạm nâng RATE_LIMIT_REQUESTS_PER_IP_PER_MINUTE=1000000
# trước khi chạy prepare-population rồi hạ về mặc định (100) trước KB-07 (và chạy aws ecs update-service --task-definition mới,
# vì aws_ecs_service.api có lifecycle ignore_changes = [task_definition]).
# sudo -u ec2-user bash /opt/loadgen/src/infra/scripts/loadgen-run.sh prepare-population
```

## 6. Thứ tự chạy kịch bản trên máy tải (qua SSM)

Mỗi lệnh đều chạy qua `loadgen-run.sh run <scenario>` (ghi instance id/AZ, chạy `dbs_readonly` postflight + invariant checker, `aggregate-raw.cjs`, `flag-latency.cjs`, `eval-fraud.cjs`, đẩy kết quả lên S3). Chụp `pgss.sh` đầu và cuối mỗi plateau chính.

1. **KB-00 Smoke (2 RPS, 2 phút, có 6 mẫu gian lận):**
   `LOAD_INJECT_FRAUD=1 bash infra/scripts/loadgen-run.sh run v2-smoke`
   *(Cổng: 0 lỗi, đủ 6 mẫu trong `injected.jsonl`, `invariantExit=0`. Đỏ thì dừng và sửa.)*
2. **KB-07 Giới hạn tốc độ (chạy với giới hạn mặc định trước khi nâng IP):**
   `bash infra/scripts/loadgen-run.sh run rate-limit`
3. **Nâng duy nhất giới hạn theo IP lên 1.000.000** (giữ nguyên mặc định 10 lệnh/phút và 20 tra cứu/phút theo khách, §5.1):
   Chạy lại `terraform apply` ở `session` chỉ thêm `"RATE_LIMIT_REQUESTS_PER_IP_PER_MINUTE":"1000000"` vào `api_extra_environment`, sau đó chạy tường minh `aws ecs update-service --cluster dbs-dev --service api --task-definition <revision-mới>` (vì Terraform có `ignore_changes = [task_definition]`) và chờ service `api` ổn định đủ số task.
4. **KB-01 Làm ấm (60 RPS, 30 phút):**
   `bash infra/scripts/loadgen-run.sh run v2-warmup`
5. **KB-02 Tải bậc thang chính (12 → 60 → 120 RPS, 45 phút) + chèn gian lận + nhân viên đọc KB-12:**
   `LOAD_INJECT_FRAUD=1 LOAD_STAFF=1 bash infra/scripts/loadgen-run.sh run v2-baseline`
   - **Cửa sổ xả 25 phút không tải** (đợi mốc nén 168 giờ = 21 phút + biên 4 phút).
   - Chạy đo chấm lại (P0-H) và evaluator đầy đủ (P0-C) trên thư mục kết quả KB-02:
     `node load-tests/delayed-scoring.cjs <kb02-dir>`
     `node load-tests/eval-fraud.cjs <kb02-dir>`
   - **KB-12 pha review riêng (2 lượt/giây, sau khi xong cửa sổ xả):**
     `NODE_TLS_REJECT_UNAUTHORIZED=0 LOAD_FIXTURE=/opt/loadgen/results/fixture.json node load-tests/kb12-review.cjs <kb02-dir> --limit 100 --rate 2`
     *(Chỉ thêm `NODE_TLS_REJECT_UNAUTHORIZED=0` trên dev ALB chứng chỉ tự ký khi `K6_INSECURE_SKIP_TLS_VERIFY=true`.)*
6. *(Kiểm hạn token: nếu đã quá 3 giờ kể từ bước 5.2, cấp lại token trước các bài còn lại.)*
7. **KB-03 Biến thể ghi nặng W (120 RPS, 80/20, 15 phút):**
   `bash infra/scripts/loadgen-run.sh run v2-write-heavy`
8. **KB-04 Tài khoản nóng (20/s vào thương nhân M + nền 60 RPS, 15 phút) & KB-04b:**
   `bash infra/scripts/loadgen-run.sh run v2-hot-account`
   *(Đúng một lệnh điều khiển; đo thêm `tx_count_10m` thực tế theo A3.)*
   `bash infra/scripts/loadgen-run.sh run hot-account`
9. **KB-06 Trùng lặp (idempotency):**
   `bash infra/scripts/loadgen-run.sh quiesce && bash infra/scripts/loadgen-run.sh run duplicate`
10. **KB-08 Tìm điểm gãy (ramp 120 → 360 RPS, bật tự co giãn api 2–6 task):**
    `bash infra/scripts/loadgen-run.sh run v2-ramp`
11. **KB-09 Đột biến (12 → 240 → 12 RPS + 10 phút hồi phục):**
    `bash infra/scripts/loadgen-run.sh run v2-spike`

## 7. Thu thập bằng chứng và dọn dẹp bắt buộc (kể cả khi đỏ)

```bash
# 7.1 Kéo toàn bộ kết quả từ S3 và lịch sử alarm
aws s3 sync "s3://<bucket>/results/" "./load-results-v2/" --only-show-errors
aws cloudwatch describe-alarm-history --region "$REGION" --max-records 100 > ./load-results-v2/alarm-history.json

# 7.2 Xóa toàn bộ 8.204 người dùng Cognito tạm và kiểm pool về đúng 21 (P0-I)
COGNITO_USER_POOL_ID="$COGNITO_USER_POOL_ID" EXPECT_REMAINING=21 \
  node infra/scripts/loadgen-fanin-users.mjs delete-population
COGNITO_USER_POOL_ID="$COGNITO_USER_POOL_ID" \
  node infra/scripts/loadgen-fanin-users.mjs count

# 7.3 Hủy stack session rồi loadgen (luôn chạy kể cả khi lượt đo đỏ)
cd infra/terraform/envs/dev/session && terraform destroy -auto-approve <cùng bộ -var>
cd ../loadgen && terraform destroy -auto-approve -var="account_id=<12-digit>" -var="state_bucket=<tfstate-bucket>"

# 7.4 Xác minh tài khoản sạch không còn tài nguyên tính tiền
AWS_PROFILE=dbs bash infra/scripts/verify-clean.sh
```
