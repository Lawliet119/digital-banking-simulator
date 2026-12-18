resource "aws_ecs_cluster" "main" {
  name = "dbs-dev"

  setting {
    name  = "containerInsights"
    value = var.container_insights
  }
}

# Biến môi trường mặc định của api; `api_extra_environment` (DBS-166) ghi đè hoặc thêm vài khóa cho đợt đo tải.
locals {
  api_base_environment = [
    { name = "NODE_ENV", value = var.node_env },
    { name = "APP_ROLE", value = "api" },
    # Sau CloudFront (web_enabled) có thêm một proxy trước ALB: web.tf.
    { name = "TRUST_PROXY_HOPS", value = var.web_enabled ? "2" : "1" },
    { name = "PORT", value = "3000" },
    { name = "AWS_REGION", value = var.region },
    { name = "LOG_LEVEL", value = "log" },
    # ADR-25: nơi giữ tệp đính kèm của workflow (workflow_files.tf); thiếu thì api trả 503 cho upload.
    { name = "WORKFLOW_FILES_BUCKET", value = aws_s3_bucket.workflow_files.bucket },
    { name = "COGNITO_USER_POOL_ID", value = local.base.cognito_user_pool_id },
    # ADR-27: địa chỉ gửi mã chuyển tiền (mail.tf).
    { name = "MAIL_FROM", value = var.mail_from_address },
    { name = "COGNITO_CLIENT_ID", value = local.base.cognito_client_id },
    { name = "COGNITO_ISSUER", value = local.base.cognito_issuer },
    # DBS-67: app ghép DATABASE_URL từ DB_* (env.bootstrap). CA bundle nằm trong image (Dockerfile).
    { name = "DB_HOST", value = aws_db_instance.main.address },
    { name = "DB_PORT", value = "5432" },
    { name = "DB_NAME", value = "dbs" },
    { name = "DATABASE_SSL", value = "true" },
    { name = "DATABASE_SSL_CA_PATH", value = "/etc/ssl/rds/global-bundle.pem" },
    # DBS-75: app ghép REDIS_URL = rediss://:<token>@REDIS_HOST:REDIS_PORT (env.bootstrap).
    { name = "REDIS_HOST", value = aws_elasticache_replication_group.main.primary_endpoint_address },
    { name = "REDIS_PORT", value = "6379" },
  ]

  api_environment = concat(
    [for e in local.api_base_environment : e if !contains(keys(var.api_extra_environment), e.name)],
    [for k, v in var.api_extra_environment : { name = k, value = v }],
  )
}

# Chỉ biến môi trường không bí mật (COGNITO_* là định danh công khai, không phải bí mật).
# DB_USER, DB_PASSWORD (role dbs_api, BL-103; DBS-67) và REDIS_AUTH_TOKEN (DBS-75) đi qua `secrets`, không viết thẳng; app ghép
# DATABASE_URL và REDIS_URL từ các phần (env.bootstrap). Thiếu chúng thì app staging từ chối khởi động,
# nên desired_count mặc định 0.
resource "aws_ecs_task_definition" "api" {
  family                   = "dbs-api"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = "512"
  memory                   = "1024"
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode([{
    name      = "api"
    image     = "${local.base.ecr_repository_url}:${var.image_tag}"
    essential = true

    portMappings = [{ containerPort = 3000, protocol = "tcp" }]

    environment = local.api_environment

    # Login của role dbs_api (db_roles.tf, BL-103), không phải master; ECS đọc khi task khởi động (execution
    # role, iam.tf). Đổi mật khẩu (db_role_password_version) thì task đang chạy giữ mật khẩu cũ: khởi động lại
    # task (xem README Terraform).
    secrets = [
      { name = "DB_USER", valueFrom = "${aws_secretsmanager_secret.db_role["api"].arn}:username::" },
      { name = "DB_PASSWORD", valueFrom = "${aws_secretsmanager_secret.db_role["api"].arn}:password::" },
      # Token mới mỗi phiên, ghi bởi redis.tf; ECS đọc lúc task khởi động.
      { name = "REDIS_AUTH_TOKEN", valueFrom = local.base.redis_auth_secret_arn },
      # Khóa HMAC của số CCCD (id_card.tf): api từ chối khởi động ở staging khi thiếu.
      { name = "ID_CARD_HMAC_KEY", valueFrom = aws_secretsmanager_secret.id_card_hmac.arn },
      # Khóa gốc của dữ liệu cá nhân mã hóa (pii.tf, ADR-23): api ở staging cũng từ chối khởi động khi thiếu.
      { name = "PII_ENCRYPTION_KEY", valueFrom = aws_secretsmanager_secret.pii_encryption.arn },
    ]

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = local.base.api_log_group_name
        "awslogs-region"        = var.region
        "awslogs-stream-prefix" = "api"
      }
    }
  }])

  # Secret của dbs_api, khóa HMAC và khóa PII phải có giá trị trước khi ECS dựng task đầu tiên.
  depends_on = [
    aws_secretsmanager_secret_version.db_role,
    aws_secretsmanager_secret_version.id_card_hmac,
    aws_secretsmanager_secret_version.pii_encryption,
  ]
}

# DBS-68: bước migration của pipeline. deploy.sh/migrate.sh đăng ký revision mới (chỉ đổi image) và chạy bằng
# `run-task` trước khi cập nhật service; không có service nên không có ignore_changes. DBS-120: execution role
# riêng (chỉ đọc secret của dbs_migrator), không task role vì migration không gọi API AWS nên container không cần
# credential. BL-103: kết nối bằng role dbs_migrator (chủ các bảng, có CREATE trên schema public và database), không
# bằng master; LOGIN và mật khẩu của role do task dbs-db-roles đặt trước migration đầu tiên (db_roles.tf).
# Chỉ cần DB_* và TLS: data-source.ts không đọc COGNITO_*, REDIS_URL hay APP_ROLE.
resource "aws_ecs_task_definition" "migrate" {
  family                   = "dbs-migrate"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = "256"
  memory                   = "512"
  execution_role_arn       = aws_iam_role.migrate_execution.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode([{
    name      = "migrate"
    image     = "${local.base.ecr_repository_url}:${var.image_tag}"
    essential = true

    # Đúng `npm run migration:run:prod`, không qua npm hay shell.
    command = ["node", "./node_modules/typeorm/cli.js", "-d", "dist/database/data-source.js", "migration:run"]

    environment = [
      { name = "NODE_ENV", value = var.node_env },
      { name = "AWS_REGION", value = var.region },
      { name = "DB_HOST", value = aws_db_instance.main.address },
      { name = "DB_PORT", value = "5432" },
      { name = "DB_NAME", value = "dbs" },
      { name = "DATABASE_SSL", value = "true" },
      { name = "DATABASE_SSL_CA_PATH", value = "/etc/ssl/rds/global-bundle.pem" },
    ]

    secrets = [
      { name = "DB_USER", valueFrom = "${aws_secretsmanager_secret.db_role["migrator"].arn}:username::" },
      { name = "DB_PASSWORD", valueFrom = "${aws_secretsmanager_secret.db_role["migrator"].arn}:password::" },
    ]

    # Stream thực tế: migrate/migrate/<task-id>; role deploy chỉ đọc được stream bắt đầu bằng migrate/.
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = local.base.api_log_group_name
        "awslogs-region"        = var.region
        "awslogs-stream-prefix" = "migrate"
      }
    }
  }])

  depends_on = [aws_secretsmanager_secret_version.db_role]
}

# BL-234: lăn tối đa 100%, tối thiểu khỏe 50%. Lúc deploy số task api không bao giờ vượt `desired_count`
# (mặc định của ECS là 200%: 6 task thành 12, `2 × 6 × 10 + 5 = 125 > 74` kết nối dùng được của
# db.t4g.micro). Vì thế (api + worker) × DATABASE_POOL_MAX + 5 ≤ kết nối dùng được giữ cả lúc deploy, chỉ
# cần tổng `desired_count + worker_desired_count` ≤ trần theo cỡ RDS (worker.tf, db_capacity.tf) như ở
# trạng thái ổn định.
#
# Cái giá: không còn task "mới chạy trước, cũ tắt sau". ECS tắt tối đa `desired_count − min` task cũ
# rồi mới bật task mới, nên lúc đó còn khoảng `min` task phục vụ (có ALB health check và grace 60 giây).
# ECS làm tròn lên số task khỏe tối thiểu và tròn xuống số task tối đa (docs AWS, "deploy by replacing
# tasks"): với `desired_count = 1`, 50% thành 1 task khỏe tối thiểu và tối đa 1, ECS không tắt cũng không
# bật được task nào và deploy kẹt. Với 1 task nên đặt tối thiểu 0%: task duy nhất bị tắt trước khi task
# mới chạy, dev mất phục vụ vài chục giây mỗi lần deploy (chấp nhận được ở dev, đã được techlead chốt).
# Từ 2 task trở lên 50% luôn tắt được ít nhất một task và vẫn còn task phục vụ.
#
# Circuit breaker và deploy.sh vẫn đúng: cả hai nhìn deployment PRIMARY (rolloutState, revision), không
# phụ thuộc phần trăm; breaker rollback bằng cùng cấu hình này nên rollback cũng không vượt `desired_count`.
resource "aws_ecs_service" "api" {
  name                               = "api"
  cluster                            = aws_ecs_cluster.main.id
  task_definition                    = aws_ecs_task_definition.api.arn
  desired_count                      = var.desired_count
  launch_type                        = "FARGATE"
  propagate_tags                     = "TASK_DEFINITION"
  health_check_grace_period_seconds  = 60
  deployment_maximum_percent         = 100
  deployment_minimum_healthy_percent = var.desired_count <= 1 ? 0 : 50

  # deploy.sh (DBS-38) đăng ký revision mới và đổi task_definition của service; Terraform không kéo về.
  # BL-417: sau lần tạo, số task do scalable target giữ (autoscaling.tf: min = desired_count); Terraform không kéo về.
  lifecycle {
    ignore_changes = [task_definition, desired_count]
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = local.base.public_subnet_ids
    security_groups  = [local.base.api_security_group_id]
    assign_public_ip = true
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.api.arn
    container_name   = "api"
    container_port   = 3000
  }

  # ECS từ chối tạo service khi target group chưa gắn với listener nào.
  depends_on = [aws_lb_listener.https]
}
