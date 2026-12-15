# DBS-38: role cho workflow deploy.yml cập nhật service ECS bằng OIDC. Tách khỏi role đẩy image (oidc.tf)
# để mỗi role chỉ có quyền của việc mình làm.
# BL-105: job `deploy` của deploy.yml khai `environment: dev` (không có người duyệt). Khi job gắn environment,
# GitHub gửi `sub` = `<prefix repo>:environment:<tên>` (không còn `ref`), nên role này chỉ tin sub đó. Workflow
# khác chạy trên `main` (kể cả có `id-token`) có sub `...:ref:refs/heads/main` và không assume được role ghi ECS.
# Environment `dev` giới hạn nhánh triển khai ở nhánh được bảo vệ (main) phía GitHub.
resource "aws_iam_role" "github_deploy" {
  name                 = "dbs-github-deploy"
  max_session_duration = 3600

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRoleWithWebIdentity"
      Principal = { Federated = aws_iam_openid_connect_provider.github.arn }
      Condition = {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = local.github_deploy_sub
        }
      }
    }]
  })
}

locals {
  github_deploy_sub = "${var.github_oidc_sub_prefix}:environment:${var.github_deploy_environment}"
  ecs_service_arn   = "arn:aws:ecs:${var.region}:${var.account_id}:service/dbs-dev/api"
  ecs_task_def_arn  = "arn:aws:ecs:${var.region}:${var.account_id}:task-definition/dbs-api:*"
  # DBS-68: bước migration chạy task dbs-migrate một lần trong cluster dbs-dev. `ecs:cluster` nhận ARN, không phải tên.
  ecs_migrate_def_arn = "arn:aws:ecs:${var.region}:${var.account_id}:task-definition/dbs-migrate:*"
  ecs_cluster_arn     = "arn:aws:ecs:${var.region}:${var.account_id}:cluster/dbs-dev"
  ecs_tasks_arn       = "arn:aws:ecs:${var.region}:${var.account_id}:task/dbs-dev/*"
  ecs_cluster_only    = { ArnEquals = { "ecs:cluster" = local.ecs_cluster_arn } }
  # Role mà revision của dbs-api và dbs-migrate tham chiếu (envs/dev/session/iam.tf, DBS-120). dbs-migrate không
  # có task role; dbs-worker dùng hai role worker (DBS-121). Đổi danh sách này cần `apply base` trước lần deploy
  # kế tiếp.
  ecs_worker_service_arn = "arn:aws:ecs:${var.region}:${var.account_id}:service/dbs-dev/worker"
  ecs_worker_def_arn     = "arn:aws:ecs:${var.region}:${var.account_id}:task-definition/dbs-worker:*"
  # BL-460: service worker-graph (job graph và Neo4j), cùng role IAM với worker nên PassRole không đổi.
  ecs_worker_graph_service_arn = "arn:aws:ecs:${var.region}:${var.account_id}:service/dbs-dev/worker-graph"
  ecs_worker_graph_def_arn     = "arn:aws:ecs:${var.region}:${var.account_id}:task-definition/dbs-worker-graph:*"
  task_role_arns = [
    "arn:aws:iam::${var.account_id}:role/dbs-dev-api-execution",
    "arn:aws:iam::${var.account_id}:role/dbs-dev-api-task",
    "arn:aws:iam::${var.account_id}:role/dbs-dev-migrate-execution",
    "arn:aws:iam::${var.account_id}:role/dbs-dev-worker-execution",
    "arn:aws:iam::${var.account_id}:role/dbs-dev-worker-task",
  ]
}

resource "aws_iam_role_policy" "deploy" {
  name = "deploy-dbs-dev-api"
  role = aws_iam_role.github_deploy.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # AWS không hỗ trợ giới hạn theo tài nguyên cho ba action này.
        Effect = "Allow"
        Action = [
          "ecs:RegisterTaskDefinition",
          "ecs:DescribeTaskDefinition",
          "elasticloadbalancing:DescribeLoadBalancers",
        ]
        Resource = "*"
      },
      {
        Effect   = "Allow"
        Action   = ["ecs:DescribeServices", "ecs:UpdateService"]
        Resource = local.ecs_service_arn
      },
      {
        # DBS-121 (BL-242): service worker; deploy.sh lăn worker sau api (BL-248). Dùng DescribeServices (poll) và UpdateService.
        Effect   = "Allow"
        Action   = ["ecs:DescribeServices", "ecs:UpdateService"]
        Resource = local.ecs_worker_service_arn
      },
      {
        # BL-460: service worker-graph; deploy.sh lăn nó sau worker.
        Effect   = "Allow"
        Action   = ["ecs:DescribeServices", "ecs:UpdateService"]
        Resource = local.ecs_worker_graph_service_arn
      },
      {
        # Giữ tag chi phí (project/env/owner) của task definition mới (api, migrate và worker).
        Effect   = "Allow"
        Action   = ["ecs:TagResource"]
        Resource = [local.ecs_task_def_arn, local.ecs_migrate_def_arn, local.ecs_worker_def_arn, local.ecs_worker_graph_def_arn]
        Condition = {
          StringEquals = { "ecs:CreateAction" = "RegisterTaskDefinition" }
        }
      },
      {
        # DBS-68: --propagate-tags TASK_DEFINITION của run-task gắn tag chi phí cho task migration.
        Effect   = "Allow"
        Action   = ["ecs:TagResource"]
        Resource = local.ecs_tasks_arn
        Condition = {
          StringEquals = { "ecs:CreateAction" = "RunTask" }
        }
      },
      {
        Effect    = "Allow"
        Action    = ["ecs:RunTask"]
        Resource  = local.ecs_migrate_def_arn
        Condition = local.ecs_cluster_only
      },
      {
        Effect    = "Allow"
        Action    = ["ecs:StopTask"]
        Resource  = local.ecs_tasks_arn
        Condition = local.ecs_cluster_only
      },
      {
        Effect   = "Allow"
        Action   = ["ecs:DescribeTasks"]
        Resource = local.ecs_tasks_arn
      },
      {
        # ListTasks không hỗ trợ giới hạn theo tài nguyên: giới hạn bằng điều kiện cluster.
        Effect    = "Allow"
        Action    = ["ecs:ListTasks"]
        Resource  = "*"
        Condition = local.ecs_cluster_only
      },
      {
        # In log khi migration lỗi: chỉ stream migrate/*, không đọc được stream api/* (ARN log group không có `:*`).
        Effect = "Allow"
        Action = ["logs:GetLogEvents"]
        Resource = [
          "${aws_cloudwatch_log_group.api.arn}:log-stream:migrate/*",
          "${aws_cloudwatch_log_group.api.arn}:log-stream:migrate/*:*", # simulate-custom-policy chỉ khớp dạng có `:*` ở cuối
        ]
      },
      {
        Effect   = "Allow"
        Action   = ["iam:PassRole"]
        Resource = local.task_role_arns
        Condition = {
          StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" }
        }
      },
      {
        # Kiểm tag SHA có trên ECR trước khi đăng ký task definition.
        Effect   = "Allow"
        Action   = ["ecr:BatchGetImage"]
        Resource = aws_ecr_repository.api.arn
      },
    ]
  })
}
