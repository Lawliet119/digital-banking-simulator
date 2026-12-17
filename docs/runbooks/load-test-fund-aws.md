# Runbook đo lại tải quỹ ủng hộ (báo cáo 14)

> **Status:** Draft, **chưa chạy trên AWS** · **Áp dụng cho:** một phiên đo `fan-in` trên cấu hình cố định dưới đây, không tạo người dùng Cognito.
> **Trần chi phí:** 10 USD, gồm **0 USD Cognito**. **Hủy kể cả khi lượt đỏ.** k6 chỉ chạy trên máy tải EC2 trong VPC; số đo local không phải kết quả.

## 0. Trước khi `apply`

- [ ] Người duyệt chi phí đã đồng ý; đã kiểm ngân sách AWS và **không có stack `session` nào đang chạy** trên cùng state (apply sẽ đổi stack đó, destroy sẽ xóa nó).
- [ ] Image `dbs-api:<SHA40>` của commit cần đo đã có trên ECR. Dùng đúng tag này ngay lần `apply` đầu.
- [ ] `export AWS_PROFILE=<profile> AWS_REGION=ap-southeast-2`. `base` đã apply.
- [ ] Quota Fargate đủ 6 vCPU: `api` 4 × 0,5 + `worker` 3 × 0,5 + `worker-graph` 2 = 5,5.

## 1. Máy tải và bucket khóa công khai (rẻ, làm trước RDS)

`terraform init -backend-config=backend.hcl` ở cả hai stack (`backend.hcl` không commit; phiên đo dùng key riêng, xem [README Terraform](../../infra/terraform/README.md), mục máy chạy tải).

```bash
cd infra/terraform/envs/dev/loadgen
terraform apply -var="account_id=<id>" -var="state_bucket=<bucket>" \
  -var="instance_type=t3.large" -var="self_signed_jwks=true"
terraform output   # instance_id, bucket, public_ip, jwks_bucket, jwks_issuer_url
```

Nếu `apply` bị chặn ở bucket policy (Block Public Access cấp account): **dừng và hỏi**, không chuyển sang tạo người dùng Cognito.

Đẩy mã nguồn đúng commit và bootstrap:

```bash
git archive --format=tar.gz --add-virtual-file=COMMIT:"$(git rev-parse HEAD)" -o src.tgz HEAD
aws s3 cp src.tgz "s3://<loadgen-bucket>/src.tgz"
# qua SSM, root: tải src.tgz, chạy infra/scripts/loadgen-bootstrap.sh <loadgen-bucket>
```

## 2. Stack đo (`session`)

```bash
cd infra/terraform/envs/dev/session
terraform apply \
  -var="account_id=<id>" -var="state_bucket=<bucket>" -var="image_tag=<SHA40>" -var="node_env=staging" \
  -var="db_instance_class=db.m7g.large" -var="db_multi_az=true" \
  -var="redis_node_type=cache.t4g.micro" -var="redis_replicas=1" \
  -var="desired_count=4" -var="worker_desired_count=2" \
  -var="autoscaling_enabled=true" -var="api_max_count=4" -var="worker_max_count=3" \
  -var="graph_enabled=true" -var="worker_graph_profile=large" \
  -var="graph_delayed_mark_ms=180000" -var="graph_delayed_mark_168_ms=1260000" \
  -var="reconciliation_interval_ms=60000" \
  -var="waf_enabled=false" -var="web_enabled=false" \
  -var='api_extra_environment={"COGNITO_ISSUER":"<jwks_issuer_url>","RATE_LIMIT_REQUESTS_PER_IP_PER_MINUTE":"1000000"}'
```

Giới hạn **10 lệnh/phút/khách giữ nguyên**. Giới hạn theo IP nâng ngay từ đầu vì mọi request đi từ một máy.

`reconciliation_full_interval_ms` để mặc định (1 giờ): lượt đủ chỉ chạy lúc worker khởi động, nên lượt 30 phút chỉ đo đường cộng phần mới. Muốn có một lượt đủ rơi vào lúc tải thì đặt `600000` và ghi vào báo cáo.

```bash
bash infra/scripts/db-roles.sh
bash .github/scripts/migrate.sh
bash infra/scripts/load-maker.sh          # operator của token tự ký thành maker
```

## 3. Máy tải: token, kiểm, chuẩn bị

`/opt/loadgen/run.env` (mọi biến cho `run.cjs` phải `export`):

```bash
BUCKET=<loadgen-bucket>
BASE_URL=<url ALB>
DB_HOST=<địa chỉ RDS>
export LOAD_SELF_SIGNED=1 LOAD_POP_CLEAN=8000 LOAD_POP_AGENTS=0
export JWKS_BUCKET=<jwks_bucket> LOAD_TOKEN_ISSUER=<jwks_issuer_url>
export LOAD_TOKEN_CLIENT_ID=<cognito_client_id của base, api đang dùng>
export FANIN_DONORS=population FANIN_SPEND=0 FANIN_BACKGROUND=none
```

```bash
S=/opt/loadgen/src/infra/scripts/loadgen-run.sh
bash $S self-sign            # khóa, đẩy khóa công khai, ký token (làm được ngay sau bước 1 để thử bucket)
bash $S self-sign-check      # api nhận token: không 401
bash $S prepare-population   # dừng ngay ở khoản nạp đầu tiên nếu maker chưa đăng ký
bash $S prepare-fan-in
bash $S quiesce
```

## 4. Đo

```bash
FANIN_PLAN=short bash $S run fan-in      # 100 → 200 → 300, 7 phút: môi trường ổn chưa
bash $S quiesce
bash $S run fan-in                       # 30 phút, chỉ đánh vào quỹ
```

Kết luận theo từng pha từ `aggregate.json`, không theo mã thoát của k6 (pha dò 400 có thể làm đỏ dù 300 đạt). Mục tiêu pha 300: p95 < 300 ms, p99 < 1 s, lỗi < 0,1 %, tiền khớp từng đồng. Không đạt thì báo mức cao nhất giữ được.

Chỉ khi lượt chính đạt **và** còn dưới 10 USD, thêm 5 phút có nền (ghi nhận, không tính đạt/trượt):

```bash
FANIN_PLAN=hold300 FANIN_BACKGROUND=population bash $S run fan-in
```

## 5. Dọn (kể cả khi đỏ)

```bash
aws s3 sync "s3://<loadgen-bucket>/results/" ./load-results-fund/   # kéo bằng chứng về trước
# trên máy tải: bash $S self-sign-destroy
cd infra/terraform/envs/dev/session && terraform destroy <cùng bộ -var>
cd ../loadgen && terraform destroy <cùng bộ -var>
bash infra/scripts/verify-clean.sh        # phải exit 0
```
