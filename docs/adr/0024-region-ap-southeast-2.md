# ADR-24: Chuyển vùng AWS từ ap-southeast-1 sang ap-southeast-2

- Trạng thái: Accepted
- Ngày: 2026-12-15
- Người quyết định: techlead

## Bối cảnh

Hạ tầng dev cũ (account `516807978519`) đã hủy ngày 2026-12-07. Demo cần dựng lại trên một account AWS mới (Free plan, credit 100 USD). Account mới thuộc một AWS Organization có Service Control Policy `explicit deny` mọi lời gọi tới S3, EC2, ECR, RDS, ElastiCache, ELB, ECS, KMS, CloudWatch Logs, WAF và Service Quotas ở `ap-southeast-1`, kể cả sau khi nâng lên Paid plan. SCP nằm ngoài account nên không sửa được từ đây. Ở `ap-southeast-2` các dịch vụ trên đều dùng được; `bootstrap` tạo thành công bucket state ở đó.

## Quyết định

- Vùng mặc định của mọi stack (`bootstrap`, `envs/dev/*`, `envs/prod/session`) là `ap-southeast-2`; AZ của VPC là `ap-southeast-2a` và `ap-southeast-2b`. Tên bucket state là `dbs-tfstate-<account-id>-ap-southeast-2`.
- Các script có ghim vùng (`verify-clean.sh`, `verify-kms.sh`, `demo-token.sh`, script đo tải) và mặc định `AWS_REGION` của backend, workflow CI/CD đổi theo. Biến Actions `AWS_REGION` ghi đè mặc định của workflow.
- Phần còn lại đã đi qua `var.region` (env task, log, IAM, KMS `ViaService`), CA RDS là bundle toàn cầu, nên không đổi.
- Số đo, giá và báo cáo trước ngày này (đo tải, chi phí) là của `ap-southeast-1` và giữ nguyên làm lịch sử; không quy đổi sang Sydney.

## Hệ quả

- Giá Sydney cao hơn Singapore (chưa tra bảng giá, không dùng con số cũ cho ước tính mới).
- Quota Fargate mặc định của account mới là 6 vCPU: kiểm trước khi bật nhiều task.
- Test Python của `infra/scripts/tests` chỉ chạy trên Linux (CI); máy dev Windows không chạy được.
- Nếu SCP được nới để cho phép `ap-southeast-1`, quay lại là đổi các mặc định trên, không đổi kiến trúc.
