# DBS-120: mỗi service một execution role (ECS agent dùng để kéo image, ghi log, đọc secret của chính service đó)
# và một task role (quyền của mã ứng dụng). App không gọi Secrets Manager hay KMS: secret đi vào container qua
# `secrets` của task definition, nên "đọc secret của mình" nằm ở execution role, task role không có quyền đó.
#
# | Role                      | Loại      | Dùng bởi                      |
# |---------------------------|-----------|-------------------------------|
# | dbs-dev-api-execution     | execution | dbs-api                       |
# | dbs-dev-api-task          | task      | dbs-api (không quyền nào)     |
# | dbs-dev-worker-execution  | execution | service worker (DBS-121)      |
# | dbs-dev-worker-task       | task      | service worker (DBS-121)      |
# | dbs-dev-migrate-execution | execution | dbs-migrate (không task role) |
# | dbs-dev-db-roles-execution | execution | dbs-db-roles (db_roles.tf, BL-103; duy nhất đọc secret master) |
# | dbs-dev-seed-execution    | execution | dbs-seed (BL-252, seed.tf; không task role, không đọc secret) |

locals {
  # Execution role: chỉ aws:SourceAccount (trang task execution role của ECS không nêu aws:SourceArn).
  ecs_execution_trust = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Condition = {
        StringEquals = { "aws:SourceAccount" = var.account_id }
      }
    }]
  })

  # Task role: thêm aws:SourceArn theo khuyến nghị chống confused deputy của ECS (chỉ nhận dạng wildcard).
  ecs_task_trust = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Condition = {
        StringEquals = { "aws:SourceAccount" = var.account_id }
        ArnLike      = { "aws:SourceArn" = "arn:aws:ecs:${var.region}:${var.account_id}:*" }
      }
    }]
  })

  # Kéo image dbs-api: GetAuthorizationToken không giới hạn được theo tài nguyên.
  pull_image_statements = [
    {
      Effect   = "Allow"
      Action   = "ecr:GetAuthorizationToken"
      Resource = "*"
    },
    {
      Effect = "Allow"
      Action = [
        "ecr:BatchGetImage",
        "ecr:GetDownloadUrlForLayer",
        "ecr:BatchCheckLayerAvailability",
      ]
      Resource = local.base.ecr_repository_arn
    },
  ]

  # kms:Decrypt đúng CMK, chỉ khi Secrets Manager gọi thay (secret mã hóa bằng CMK alias/dbs-dev).
  decrypt_via_secrets_manager = {
    Effect    = "Allow"
    Action    = "kms:Decrypt"
    Resource  = local.base.kms_key_arn
    Condition = { StringEquals = { "kms:ViaService" = "secretsmanager.${var.region}.amazonaws.com" } }
  }

  # Log group của worker do DBS-121 tạo ở base (cạnh /dbs/dev/api); lấy ARN từ output của base.
  worker_log_group_arn = local.base.worker_log_group_arn
}

# ---------- api ----------

resource "aws_iam_role" "execution" {
  name               = "dbs-dev-api-execution"
  assume_role_policy = local.ecs_execution_trust
}

# Policy theo từng tài nguyên thay cho AmazonECSTaskExecutionRolePolicy (cấp trên `*`).
# aws_cloudwatch_log_group.arn của provider 6 không có `:*`, nhưng action trên log stream cần nó.
resource "aws_iam_role_policy" "execution" {
  name = "pull-image-and-write-logs"
  role = aws_iam_role.execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(local.pull_image_statements, [
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${local.base.api_log_group_arn}:*"
      },
    ])
  })
}

# DBS-67, BL-103: đọc đúng secret của role dbs_api (db_roles.tf), không đọc secret master. ARN secret đổi mỗi phiên
# nên revision ECS của phiên cũ không dùng lại được.
resource "aws_iam_role_policy" "read_db_api_secret" {
  name = "read-db-api-secret"
  role = aws_iam_role.execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = aws_secretsmanager_secret.db_role["api"].arn
      },
      local.decrypt_via_secrets_manager,
    ]
  })
}

# DBS-75: AUTH token của Valkey (cùng CMK, kms:Decrypt ở read-db-api-secret đã đủ).
resource "aws_iam_role_policy" "read_redis_auth_secret" {
  name = "read-redis-auth-secret"
  role = aws_iam_role.execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "secretsmanager:GetSecretValue"
      Resource = local.base.redis_auth_secret_arn
    }]
  })
}

# Không có quyền SQS, không bao giờ (ADR-13: chỉ worker publish và consume); quyền Cognito chỉ để quản lý nhân viên và đọc email khách (ADR-27) của
# user pool này (`api_user_directory` bên dưới, ADR-25). Queue policy ở base/sqs.tf
# chặn thêm theo tên role: đổi tên ở đây thì phải sửa ở đó. Không gắn policy hay attachment nào (TC-120-02).
resource "aws_iam_role" "task" {
  name               = "dbs-dev-api-task"
  assume_role_policy = local.ecs_task_trust
}

# ADR-25: workflow "Tạo tài khoản nhân viên" gọi AdminCreateUser (Cognito tự sinh và gửi mật khẩu tạm), thêm vào nhóm,
# xóa người dùng vừa tạo nếu thêm nhóm lỗi, và đọc email của một người dùng để gửi mã chuyển tiền (ADR-27). Chỉ user pool này; không đọc danh sách, không đổi mật khẩu, không SQS.
resource "aws_iam_role_policy" "api_user_directory" {
  name = "manage-staff-users"
  role = aws_iam_role.task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["cognito-idp:AdminCreateUser", "cognito-idp:AdminAddUserToGroup", "cognito-idp:AdminDeleteUser", "cognito-idp:AdminGetUser"]
      Resource = "arn:aws:cognito-idp:${var.region}:${var.account_id}:userpool/${local.base.cognito_user_pool_id}"
    }]
  })
}

# ---------- worker (service do DBS-121 dựng) ----------

resource "aws_iam_role" "worker_execution" {
  name               = "dbs-dev-worker-execution"
  assume_role_policy = local.ecs_execution_trust
}

resource "aws_iam_role_policy" "worker_execution" {
  name = "pull-image-and-write-logs"
  role = aws_iam_role.worker_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(local.pull_image_statements, [
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${local.worker_log_group_arn}:*"
      },
    ])
  })
}

# Worker cần hai secret như api (DATABASE_URL và REDIS_URL bắt buộc ở mọi APP_ROLE): secret của role dbs_worker
# (BL-103, db_roles.tf) và token Valkey. Không đọc secret master.
resource "aws_iam_role_policy" "worker_read_secrets" {
  name = "read-db-worker-and-redis-auth-secrets"
  role = aws_iam_role.worker_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = "secretsmanager:GetSecretValue"
        Resource = [
          aws_secretsmanager_secret.db_role["worker"].arn,
          local.base.redis_auth_secret_arn,
        ]
      },
      local.decrypt_via_secrets_manager,
    ]
  })
}

# Quyền SQS: managed policy dbs-dev-worker-sqs ở base (DBS-73), đúng 2 queue và SendMessage vào 2 DLQ.
resource "aws_iam_role" "worker_task" {
  name               = "dbs-dev-worker-task"
  assume_role_policy = local.ecs_task_trust
}

resource "aws_iam_role_policy_attachment" "worker_sqs" {
  role       = aws_iam_role.worker_task.name
  policy_arn = local.base.worker_sqs_policy_arn
}

# ---------- migrate (dbs-migrate, không task role: migration không gọi API AWS) ----------

resource "aws_iam_role" "migrate_execution" {
  name               = "dbs-dev-migrate-execution"
  assume_role_policy = local.ecs_execution_trust
}

# Log về /dbs/dev/api, stream migrate/migrate/<task-id> (role deploy đọc migrate/*). CreateLogStream được kiểm
# theo ARN log group nên cấp trên cả group; PutLogEvents chỉ trên stream migrate/*.
resource "aws_iam_role_policy" "migrate_execution" {
  name = "pull-image-and-write-migrate-logs"
  role = aws_iam_role.migrate_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(local.pull_image_statements, [
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream"]
        Resource = "${local.base.api_log_group_arn}:*"
      },
      {
        Effect   = "Allow"
        Action   = ["logs:PutLogEvents"]
        Resource = "${local.base.api_log_group_arn}:log-stream:migrate/*"
      },
    ])
  })
}

# BL-103: migration chạy bằng role dbs_migrator (chủ các bảng), không bằng master.
resource "aws_iam_role_policy" "migrate_read_db_migrator_secret" {
  name = "read-db-migrator-secret"
  role = aws_iam_role.migrate_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = aws_secretsmanager_secret.db_role["migrator"].arn
      },
      local.decrypt_via_secrets_manager,
    ]
  })
}
