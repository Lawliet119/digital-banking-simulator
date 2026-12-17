# Runbook đo lại tải quỹ ủng hộ (báo cáo 14)

> **Status:** Draft, **chưa chạy trên AWS** · **Áp dụng cho:** một phiên đo `fan-in` trên cấu hình cố định dưới đây, không tạo người dùng Cognito.
> **Trần chi phí:** 10 USD, gồm **0 USD Cognito**. **Hủy kể cả khi lượt đỏ.** k6 chỉ chạy trên máy tải EC2 trong VPC; số đo local không phải kết quả.

## 0. Trước khi `apply`

- [ ] Người duyệt chi phí đã đồng ý; đã kiểm ngân sách AWS và **không có stack `session` nào đang chạy** trên cùng state (apply sẽ đổi stack đó, destroy sẽ xóa nó).
- [ ] Image `dbs-api:<SHA40>` của commit cần đo đã có trên ECR. Workflow `Image` chỉ lấy được role AWS từ `main`: hoặc đo một commit đã merge, hoặc tự build và push tag bằng SHA của commit cần đo. Dùng đúng tag này ngay lần `apply` đầu.
- [ ] `aws s3control get-public-access-block --account-id <id>`: nếu cấp account đang chặn bucket policy công khai thì dừng và hỏi.
- [ ] `export AWS_PROFILE=<profile> AWS_REGION=ap-southeast-2`. `base` đã apply.
- [ ] Từ lúc `apply` `session` tới lúc hủy: **không merge vào `main`**. Workflow `Deploy` chạy sau mỗi image mới và sẽ đổi task definition giữa lượt đo.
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
  -var="reconciliation_interval_ms=60000" -var="reconciliation_full_interval_ms=300000" \
  -var="waf_enabled=false" -var="web_enabled=false" \
  -var='api_extra_environment={"COGNITO_ISSUER":"<jwks_issuer_url>","RATE_LIMIT_REQUESTS_PER_IP_PER_MINUTE":"1000000"}'
```

Giới hạn **10 lệnh/phút/khách giữ nguyên**. Giới hạn theo IP nâng ngay từ đầu vì mọi request đi từ một máy.

`reconciliation_full_interval_ms=300000`: cứ 5 phút có một lượt đọc cả sổ, nên mỗi pha 5 phút chịu đúng một lượt. Với mặc định của ứng dụng (1 giờ), số đo sẽ không gồm lượt đủ. Ghi giá trị này vào báo cáo.

```bash
bash infra/scripts/db-roles.sh
bash .github/scripts/migrate.sh
bash infra/scripts/load-maker.sh          # operator của token tự ký thành maker
bash infra/scripts/pgss.sh enable && bash infra/scripts/pgss.sh reset   # câu SQL nặng nhất cho báo cáo
```

## 3. Máy tải: token, thử vài khách, chuẩn bị

`/opt/loadgen/run.env` được đọc **sau** biến trên dòng lệnh, nên biến cần đổi giữa các lượt phải viết dạng `${BIEN:-mặc định}`, nếu không lệnh `BIEN=x bash …` bị ghi đè mà không báo gì. Mọi biến cho `run.cjs` phải `export`:

```bash
BUCKET=<loadgen-bucket>
BASE_URL=<url ALB>
DB_HOST=<địa chỉ RDS>
export JWKS_BUCKET=<jwks_bucket> LOAD_TOKEN_ISSUER=<jwks_issuer_url>
export LOAD_TOKEN_CLIENT_ID=<cognito_client_id của base, api đang dùng>
export LOAD_SELF_SIGNED=1 LOAD_POP_AGENTS=0 FANIN_DONORS=population FANIN_SPEND=0
export LOAD_POP_CLEAN="${LOAD_POP_CLEAN:-8000}"
export FANIN_BACKGROUND="${FANIN_BACKGROUND:-none}"
```

```bash
S=/opt/loadgen/src/infra/scripts/loadgen-run.sh
bash $S self-sign            # khóa, đẩy khóa công khai, ký token (chạy được ngay sau bước 1 để thử bucket)
bash $S self-sign-check      # api nhận token: khách 200, operator 403, không 401

# Thử đường đăng ký + mở tài khoản + nạp tại quầy với 6 khách (ít nhất 6). Không chạy được thì dừng và hỏi.
LOAD_POP_CLEAN=6 bash $S prepare-population

bash $S self-sign            # prepare đã xóa tệp token; khóa giữ nguyên
LOAD_POP_RESUME=1 bash $S prepare-population     # 8.000 khách; đứt giữa chừng thì self-sign rồi chạy lại đúng hai lệnh này
bash $S prepare-fan-in       # sau lệnh này không resume được nữa
bash $S quiesce
```

Đo thời gian lượt 8.000 khách và ghi vào báo cáo: đây là phần lớn thời gian RDS tính tiền ngoài lượt đo.

## 4. Đo

Chụp `pg_stat_statements` sát trước và sau mỗi lượt, từ máy vận hành: `bash infra/scripts/pgss.sh snapshot <file>`; hiệu hai ảnh: `python3 infra/scripts/pgss_delta.py <đầu> <cuối>`.

```bash
FANIN_PLAN=short bash $S run fan-in      # 100 → 200 → 300, 7 phút: môi trường ổn chưa
bash $S quiesce
bash $S run fan-in                       # 30 phút, chỉ đánh vào quỹ
```

Kết luận theo từng pha từ `aggregate.json`, không theo mã thoát của k6 (pha dò 400 có thể làm đỏ dù 300 đạt). Mục tiêu pha 300: p95 < 300 ms, p99 < 1 s, lỗi < 0,1 %, tiền khớp từng đồng. Không đạt thì báo mức cao nhất giữ được.

Chỉ khi lượt chính đạt **và** còn dưới 10 USD, thêm 5 phút có nền (ghi nhận, không tính đạt/trượt); đầu `run.log` phải cho thấy có nền:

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
aws s3api head-bucket --bucket dbs-loadgen-jwks-<id>-ap-southeast-2   # phải lỗi 404: verify-clean không xét S3
```
