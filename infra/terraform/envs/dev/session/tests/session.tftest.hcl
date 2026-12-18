mock_provider "aws" {}
mock_provider "tls" {}

variables {
  state_bucket = "dbs-tfstate-123456789012-ap-southeast-2"
  account_id   = "123456789012"
  image_tag    = "0000000000000000000000000000000000000000"
  # Ngày thật làm check "waf_off_date" báo lỗi; run nào kiểm cảnh báo thì tự đặt ngày đã qua.
  waf_off_date = "2099-01-01"
}

# mock_provider sinh ARN không hợp lệ; cấp ARN giả hợp lệ (và khác nhau giữa hai role) cho các tham chiếu chéo.
override_resource {
  target = aws_lb.main
  values = {
    arn = "arn:aws:elasticloadbalancing:ap-southeast-2:123456789012:loadbalancer/app/dbs-dev/0123456789abcdef"
  }
}

override_resource {
  target = aws_lb_target_group.api
  values = {
    arn = "arn:aws:elasticloadbalancing:ap-southeast-2:123456789012:targetgroup/dbs-dev-api/0123456789abcdef"
  }
}

override_resource {
  target = aws_acm_certificate.dev
  values = {
    arn = "arn:aws:acm:ap-southeast-2:123456789012:certificate/00000000-0000-0000-0000-000000000000"
  }
}

override_resource {
  target = aws_iam_role.execution
  values = {
    arn = "arn:aws:iam::123456789012:role/dbs-dev-api-execution"
  }
}

override_resource {
  target = aws_iam_role.task
  values = {
    arn = "arn:aws:iam::123456789012:role/dbs-dev-api-task"
  }
}

override_resource {
  target = aws_iam_role.worker_task
  values = {
    arn = "arn:aws:iam::123456789012:role/dbs-dev-worker-task"
  }
}

override_resource {
  target = aws_iam_role.worker_execution
  values = {
    arn = "arn:aws:iam::123456789012:role/dbs-dev-worker-execution"
  }
}

override_resource {
  target = aws_iam_role.migrate_execution
  values = {
    arn = "arn:aws:iam::123456789012:role/dbs-dev-migrate-execution"
  }
}

override_resource {
  target = aws_iam_role.seed_execution
  values = {
    arn = "arn:aws:iam::123456789012:role/dbs-dev-seed-execution"
  }
}

# BL-103: ARN giả hợp lệ, khác nhau, cho ba secret login của role DB.
override_resource {
  target = aws_secretsmanager_secret.db_role["api"]
  values = {
    arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/db-api-AbCdEf"
  }
}

override_resource {
  target = aws_secretsmanager_secret.db_role["worker"]
  values = {
    arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/db-worker-AbCdEf"
  }
}

override_resource {
  target = aws_secretsmanager_secret.db_role["migrator"]
  values = {
    arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/db-migrator-AbCdEf"
  }
}

override_resource {
  target = aws_secretsmanager_secret.db_role["readonly"]
  values = {
    arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/db-readonly-AbCdEf"
  }
}

override_resource {
  target = aws_iam_role.db_roles_execution
  values = {
    arn = "arn:aws:iam::123456789012:role/dbs-dev-db-roles-execution"
  }
}

override_resource {
  target = module.waf[0].aws_wafv2_web_acl.main
  values = {
    arn = "arn:aws:wafv2:ap-southeast-2:123456789012:regional/webacl/dbs-dev-waf/00000000-0000-0000-0000-000000000000"
  }
}

# master_user_secret là list computed: mock để rỗng làm output `[0]` lỗi; cấp giá trị giả hợp lệ.
override_resource {
  target = aws_db_instance.main
  values = {
    master_user_secret = [{
      secret_arn    = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:rds!db-00000000-0000-0000-0000-000000000000-AbCdEf"
      kms_key_id    = "arn:aws:kms:ap-southeast-2:123456789012:key/00000000-0000-0000-0000-000000000000"
      secret_status = "active"
    }]
  }
}

override_data {
  target = data.terraform_remote_state.base
  values = {
    outputs = {
      vpc_id                     = "vpc-0abc"
      public_subnet_ids          = ["subnet-pub-a", "subnet-pub-b"]
      private_subnet_ids         = ["subnet-prv-a", "subnet-prv-b"]
      ecr_repository_url         = "123456789012.dkr.ecr.ap-southeast-2.amazonaws.com/dbs-api"
      ecr_repository_arn         = "arn:aws:ecr:ap-southeast-2:123456789012:repository/dbs-api"
      alb_security_group_id      = "sg-alb"
      api_security_group_id      = "sg-api"
      api_log_group_name         = "/dbs/dev/api"
      api_log_group_arn          = "arn:aws:logs:ap-southeast-2:123456789012:log-group:/dbs/dev/api"
      cognito_user_pool_id       = "ap-southeast-2_ABCDEFGHI"
      cognito_client_id          = "abcdefghij1234567890"
      cognito_issuer             = "https://cognito-idp.ap-southeast-2.amazonaws.com/ap-southeast-2_ABCDEFGHI"
      kms_key_arn                = "arn:aws:kms:ap-southeast-2:123456789012:key/00000000-0000-0000-0000-000000000000"
      db_subnet_group_name       = "dbs-dev"
      db_security_group_id       = "sg-db"
      redis_subnet_group_name    = "dbs-dev"
      redis_security_group_id    = "sg-redis"
      redis_auth_secret_arn      = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/redis-auth-AbCdEf"
      worker_sqs_policy_arn      = "arn:aws:iam::123456789012:policy/dbs-dev-worker-sqs"
      worker_security_group_id   = "sg-worker"
      worker_log_group_name      = "/dbs/dev/worker"
      worker_log_group_arn       = "arn:aws:logs:ap-southeast-2:123456789012:log-group:/dbs/dev/worker"
      sqs_risk_queue_url         = "https://sqs.ap-southeast-2.amazonaws.com/123456789012/dbs-dev-risk-events"
      sqs_notification_queue_url = "https://sqs.ap-southeast-2.amazonaws.com/123456789012/dbs-dev-notification-events"
      # DBS-145: dashboard đọc tên DLQ từ base.
      # BL-051: alarm của session gửi vào topic SNS của base.
      alarm_topic_arn = "arn:aws:sns:ap-southeast-2:123456789012:dbs-dev-alarms"
      sqs_dlq_names = {
        risk         = "dbs-dev-risk-events-dlq"
        notification = "dbs-dev-notification-events-dlq"
      }
    }
  }
}

# TC-33-10 (giữ lại): session đọc remote state của base và xuất lại giá trị mạng
run "reexports_base_network" {
  command = plan

  assert {
    condition     = output.vpc_id == "vpc-0abc"
    error_message = "vpc_id must come from base"
  }

  assert {
    condition     = output.public_subnet_ids == ["subnet-pub-a", "subnet-pub-b"] && output.private_subnet_ids == ["subnet-prv-a", "subnet-prv-b"]
    error_message = "subnet ids must come from base"
  }
}

# TC-34-03: cluster và service api
run "service" {
  command = apply

  assert {
    condition     = aws_ecs_cluster.main.name == "dbs-dev"
    error_message = "cluster name"
  }

  assert {
    condition     = one([for s in aws_ecs_cluster.main.setting : s.value if s.name == "containerInsights"]) == "disabled"
    error_message = "container insights must be explicitly disabled (cost)"
  }

  assert {
    condition     = aws_ecs_service.api.launch_type == "FARGATE" && aws_ecs_service.api.desired_count == 0
    error_message = "service must be Fargate and default to desired_count 0"
  }

  assert {
    condition     = aws_ecs_service.api.propagate_tags == "TASK_DEFINITION"
    error_message = "api tasks must carry the task definition tags (project/env/owner), like the worker service (BL-250)"
  }

  assert {
    condition     = aws_ecs_service.api.health_check_grace_period_seconds == 60
    error_message = "grace period must be 60 s (docs/03 section 13.3)"
  }

  assert {
    condition     = aws_ecs_service.api.deployment_circuit_breaker[0].enable && aws_ecs_service.api.deployment_circuit_breaker[0].rollback
    error_message = "circuit breaker with rollback must be on"
  }

  assert {
    condition     = one(aws_ecs_service.api.network_configuration).assign_public_ip == true && length(one(aws_ecs_service.api.network_configuration).subnets) == 2
    error_message = "tasks run in the two public subnets with a public IP (ADR-10)"
  }

  assert {
    condition     = one(aws_ecs_service.api.network_configuration).security_groups == toset(["sg-api"])
    error_message = "tasks must use the api security group"
  }

  assert {
    condition     = one(aws_ecs_service.api.load_balancer).container_name == "api" && one(aws_ecs_service.api.load_balancer).container_port == 3000
    error_message = "service must register container api:3000 with the target group"
  }
}

run "service_desired_count_variable" {
  command = plan

  variables {
    desired_count = 1
  }

  # BL-417: sau lần tạo, service bỏ qua desired_count; scalable target (autoscaling.tf) mới là nơi giữ số task.
  assert {
    condition     = aws_appautoscaling_target.api.min_capacity == 1 && aws_appautoscaling_target.api.max_capacity == 1
    error_message = "desired_count must follow the variable (through the api scalable target)"
  }
}

# BL-234: lúc deploy số task api không vượt desired_count (kết nối DB: `(api + worker) × 10 + 5 ≤ 74`).
# ECS làm tròn lên số task khỏe tối thiểu: với 1 task, 50% thành 1 và max 100% thành 1, deploy kẹt, nên
# từ 1 task trở xuống đặt tối thiểu 0.
run "service_rolling_bound_default" {
  command = plan

  assert {
    condition     = aws_ecs_service.api.deployment_maximum_percent == 100 && aws_ecs_service.api.deployment_minimum_healthy_percent == 0
    error_message = "desired_count 0: max 100, min healthy 0"
  }
}

run "service_rolling_bound_single_task" {
  command = plan

  variables {
    desired_count = 1
  }

  assert {
    condition     = aws_ecs_service.api.deployment_maximum_percent == 100 && aws_ecs_service.api.deployment_minimum_healthy_percent == 0
    error_message = "one task: max 100 and min healthy 0, otherwise ceil(50% of 1) = 1 = max and ECS can neither stop nor start a task"
  }
}

run "service_rolling_bound_multi_task" {
  command = plan

  variables {
    desired_count = 6
  }

  assert {
    condition     = aws_ecs_service.api.deployment_maximum_percent == 100 && aws_ecs_service.api.deployment_minimum_healthy_percent == 50
    error_message = "two or more tasks: max 100 (never above desired_count, BL-234) and min healthy 50"
  }
}

run "service_rolling_bound_two_tasks" {
  command = plan

  variables {
    desired_count = 2
  }

  assert {
    condition = (
      aws_ecs_service.api.deployment_maximum_percent == 100 &&
      aws_ecs_service.api.deployment_minimum_healthy_percent == 50 &&
      ceil(2 * aws_ecs_service.api.deployment_minimum_healthy_percent / 100) < floor(2 * aws_ecs_service.api.deployment_maximum_percent / 100)
    )
    error_message = "two tasks: ECS must be able to stop one (ceil(min) < max)"
  }
}

# TC-34-04: target group
run "target_group" {
  command = plan

  assert {
    condition     = aws_lb_target_group.api.target_type == "ip" && aws_lb_target_group.api.port == 3000 && aws_lb_target_group.api.protocol == "HTTP"
    error_message = "target group must be ip, HTTP 3000"
  }

  assert {
    condition     = aws_lb_target_group.api.deregistration_delay == "30"
    error_message = "deregistration delay must be 30 s"
  }

  assert {
    condition     = aws_lb_target_group.api.health_check[0].path == "/health/ready" && aws_lb_target_group.api.health_check[0].interval == 15 && aws_lb_target_group.api.health_check[0].timeout == 5 && aws_lb_target_group.api.health_check[0].healthy_threshold == 2 && aws_lb_target_group.api.health_check[0].unhealthy_threshold == 3 && aws_lb_target_group.api.health_check[0].matcher == "200"
    error_message = "health check must be /health/ready 15/5/2/3 and 200 (docs/03 section 13.3)"
  }
}

# TC-34-05: ALB và listener
run "alb" {
  command = apply

  assert {
    condition     = aws_lb.main.internal == false && aws_lb.main.load_balancer_type == "application" && aws_lb.main.enable_deletion_protection == false && aws_lb.main.drop_invalid_header_fields == true
    error_message = "ALB must be internet-facing, application, no deletion protection, dropping invalid headers"
  }

  assert {
    condition     = length(aws_lb.main.subnets) == 2 && aws_lb.main.security_groups == toset(["sg-alb"])
    error_message = "ALB must use two public subnets and the alb security group"
  }

  assert {
    condition     = aws_lb_listener.https.port == 443 && aws_lb_listener.https.protocol == "HTTPS" && aws_lb_listener.https.ssl_policy == "ELBSecurityPolicy-TLS13-1-2-2021-06" && aws_lb_listener.https.certificate_arn == aws_acm_certificate.dev.arn
    error_message = "HTTPS listener must use the TLS 1.3 policy and the imported certificate"
  }

  assert {
    condition     = aws_lb_listener.https.default_action[0].type == "forward" && aws_lb_listener.https.default_action[0].target_group_arn == aws_lb_target_group.api.arn
    error_message = "HTTPS listener must forward to the api target group"
  }

  assert {
    condition     = aws_lb_listener.http.port == 80 && aws_lb_listener.http.default_action[0].type == "redirect" && aws_lb_listener.http.default_action[0].redirect[0].port == "443" && aws_lb_listener.http.default_action[0].redirect[0].protocol == "HTTPS" && aws_lb_listener.http.default_action[0].redirect[0].status_code == "HTTP_301"
    error_message = "HTTP listener must redirect to HTTPS with 301"
  }

  assert {
    condition     = tls_private_key.dev.algorithm == "RSA" && tls_private_key.dev.rsa_bits == 2048 && tls_self_signed_cert.dev.validity_period_hours == 720
    error_message = "certificate must be RSA 2048 valid for 720 hours"
  }
}

# TC-34-06, TC-34-07: task definition
run "task_definition" {
  command = apply

  assert {
    condition     = aws_ecs_task_definition.api.family == "dbs-api" && aws_ecs_task_definition.api.cpu == "512" && aws_ecs_task_definition.api.memory == "1024" && aws_ecs_task_definition.api.network_mode == "awsvpc" && aws_ecs_task_definition.api.requires_compatibilities == toset(["FARGATE"])
    error_message = "task must be Fargate awsvpc 0.5 vCPU / 1 GB (docs/03 section 13.1)"
  }

  assert {
    condition     = one(aws_ecs_task_definition.api.runtime_platform).cpu_architecture == "X86_64" && one(aws_ecs_task_definition.api.runtime_platform).operating_system_family == "LINUX"
    error_message = "runtime platform must be LINUX/X86_64 (the CI runner builds x86)"
  }

  assert {
    condition     = jsondecode(aws_ecs_task_definition.api.container_definitions)[0].name == "api" && jsondecode(aws_ecs_task_definition.api.container_definitions)[0].image == "123456789012.dkr.ecr.ap-southeast-2.amazonaws.com/dbs-api:0000000000000000000000000000000000000000"
    error_message = "container must be api running the SHA-tagged image"
  }

  assert {
    condition     = jsondecode(aws_ecs_task_definition.api.container_definitions)[0].portMappings[0].containerPort == 3000
    error_message = "container must expose 3000"
  }

  assert {
    condition = (
      { for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name => e.value }["APP_ROLE"] == "api"
      && { for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name => e.value }["TRUST_PROXY_HOPS"] == "1"
      && { for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name => e.value }["PORT"] == "3000"
      && { for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name => e.value }["NODE_ENV"] == "staging"
    )
    error_message = "env must carry APP_ROLE=api, TRUST_PROXY_HOPS=1, PORT=3000, NODE_ENV=staging"
  }

  # TC-54-07: ba biến Cognito lấy nguyên từ base, không bí mật
  assert {
    condition = (
      { for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name => e.value }["COGNITO_USER_POOL_ID"] == "ap-southeast-2_ABCDEFGHI"
      && { for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name => e.value }["COGNITO_CLIENT_ID"] == "abcdefghij1234567890"
      && { for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name => e.value }["COGNITO_ISSUER"] == "https://cognito-idp.ap-southeast-2.amazonaws.com/ap-southeast-2_ABCDEFGHI"
    )
    error_message = "env must carry COGNITO_USER_POOL_ID, COGNITO_CLIENT_ID and COGNITO_ISSUER from base"
  }

  # TC-34-07: không có biến bí mật viết thẳng
  assert {
    condition = length([
      for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name
      if contains(["DATABASE_URL", "REDIS_URL", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"], e.name) || can(regex("PASSWORD|_SECRET", e.name))
    ]) == 0
    error_message = "no secret may be written into environment"
  }

  # TC-34-08: log về CloudWatch (log group ở base)
  assert {
    condition     = jsondecode(aws_ecs_task_definition.api.container_definitions)[0].logConfiguration.logDriver == "awslogs" && jsondecode(aws_ecs_task_definition.api.container_definitions)[0].logConfiguration.options["awslogs-group"] == "/dbs/dev/api" && jsondecode(aws_ecs_task_definition.api.container_definitions)[0].logConfiguration.options["awslogs-region"] == "ap-southeast-2"
    error_message = "logs must go to /dbs/dev/api via awslogs"
  }
}

# TC-34-09: execution role tách khỏi task role, quyền tối thiểu
run "iam" {
  command = apply

  assert {
    condition     = aws_ecs_task_definition.api.execution_role_arn == aws_iam_role.execution.arn && aws_ecs_task_definition.api.task_role_arn == aws_iam_role.task.arn && aws_iam_role.execution.arn != aws_iam_role.task.arn
    error_message = "execution role and task role must be separate roles"
  }

  assert {
    condition = (
      jsondecode(aws_iam_role.execution.assume_role_policy).Statement[0].Principal.Service == "ecs-tasks.amazonaws.com"
      && jsondecode(aws_iam_role.task.assume_role_policy).Statement[0].Principal.Service == "ecs-tasks.amazonaws.com"
      && jsondecode(aws_iam_role.execution.assume_role_policy).Statement[0].Condition.StringEquals["aws:SourceAccount"] == "123456789012"
      && jsondecode(aws_iam_role.task.assume_role_policy).Statement[0].Condition.StringEquals["aws:SourceAccount"] == "123456789012"
    )
    error_message = "both roles must trust only ecs-tasks.amazonaws.com from this account"
  }

  assert {
    condition = (
      contains([for s in jsondecode(aws_iam_role_policy.execution.policy).Statement : s.Resource if s.Resource == "*"], "*")
      && length([for s in jsondecode(aws_iam_role_policy.execution.policy).Statement : s if s.Resource == "*"]) == 1
      && [for s in jsondecode(aws_iam_role_policy.execution.policy).Statement : s.Action if s.Resource == "*"][0] == "ecr:GetAuthorizationToken"
    )
    error_message = "the only action on * must be ecr:GetAuthorizationToken"
  }

  assert {
    condition = (
      toset([for s in jsondecode(aws_iam_role_policy.execution.policy).Statement : s.Resource if s.Resource != "*"]) == toset([
        "arn:aws:ecr:ap-southeast-2:123456789012:repository/dbs-api",
        "arn:aws:logs:ap-southeast-2:123456789012:log-group:/dbs/dev/api:*",
      ])
    )
    error_message = "ECR actions on the repo ARN and Logs actions on the log group ARN with :* only"
  }

  assert {
    condition = toset(flatten([for s in jsondecode(aws_iam_role_policy.execution.policy).Statement : s.Action])) == toset([
      "ecr:GetAuthorizationToken",
      "ecr:BatchGetImage",
      "ecr:GetDownloadUrlForLayer",
      "ecr:BatchCheckLayerAvailability",
      "logs:CreateLogStream",
      "logs:PutLogEvents",
    ])
    error_message = "unexpected action set on the execution role"
  }
}

# TC-34-10: tag image phải là SHA 40 hex
run "rejects_latest_tag" {
  command = plan

  variables {
    image_tag = "latest"
  }

  expect_failures = [var.image_tag]
}

run "rejects_short_tag" {
  command = plan

  variables {
    image_tag = "abc123"
  }

  expect_failures = [var.image_tag]
}

# TC-66-01, TC-66-04: instance dev
run "rds_instance" {
  command = apply

  assert {
    condition     = aws_db_instance.main.identifier == "dbs-dev" && aws_db_instance.main.engine == "postgres" && startswith(aws_db_instance.main.engine_version, "17")
    error_message = "instance must be dbs-dev on PostgreSQL 17"
  }

  assert {
    condition     = aws_db_instance.main.instance_class == "db.t4g.micro" && aws_db_instance.main.multi_az == false && aws_db_instance.main.allocated_storage == 20 && aws_db_instance.main.storage_type == "gp3"
    error_message = "dev: db.t4g.micro, Single-AZ, 20 GB gp3 (ADR-11)"
  }

  assert {
    condition     = aws_db_instance.main.db_name == "dbs" && aws_db_instance.main.username == "dbs_master" && aws_db_instance.main.port == 5432
    error_message = "database dbs, master user dbs_master, port 5432"
  }

  assert {
    condition     = aws_db_instance.main.ca_cert_identifier == "rds-ca-rsa2048-g1" && aws_db_instance.main.auto_minor_version_upgrade == true
    error_message = "pin the CA and allow minor upgrades"
  }

  assert {
    condition     = aws_db_instance.main.performance_insights_enabled == false && aws_db_instance.main.monitoring_interval == 0 && length(coalesce(aws_db_instance.main.enabled_cloudwatch_logs_exports, [])) == 0
    error_message = "no performance insights, no enhanced monitoring, no log exports (cost)"
  }

  assert {
    condition     = aws_db_instance.main.backup_retention_period == 1 && aws_db_instance.main.skip_final_snapshot == true && aws_db_instance.main.delete_automated_backups == true && aws_db_instance.main.deletion_protection == false && aws_db_instance.main.apply_immediately == true
    error_message = "daily destroy must leave nothing: no final snapshot, automated backups deleted, no deletion protection"
  }
}

# TC-66-02, TC-66-05, TC-66-08: mã hóa, mật khẩu do RDS quản lý, mạng
run "rds_security" {
  command = apply

  assert {
    condition     = aws_db_instance.main.storage_encrypted == true && aws_db_instance.main.kms_key_id == "arn:aws:kms:ap-southeast-2:123456789012:key/00000000-0000-0000-0000-000000000000" && aws_db_instance.main.publicly_accessible == false
    error_message = "storage must be encrypted with the shared CMK and the instance must not be public"
  }

  assert {
    condition     = aws_db_instance.main.manage_master_user_password == true && aws_db_instance.main.master_user_secret_kms_key_id == "arn:aws:kms:ap-southeast-2:123456789012:key/00000000-0000-0000-0000-000000000000" && aws_db_instance.main.password == null
    error_message = "master password must be managed by RDS (never in state or variables)"
  }

  assert {
    condition     = aws_db_instance.main.db_subnet_group_name == "dbs-dev" && aws_db_instance.main.vpc_security_group_ids == toset(["sg-db"])
    error_message = "instance must use the base subnet group and the db security group"
  }

  assert {
    condition     = output.db_master_secret_arn == "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:rds!db-00000000-0000-0000-0000-000000000000-AbCdEf"
    error_message = "master secret arn must be exported"
  }
}

# TC-66-03: parameter group ép TLS và UTC
run "rds_parameter_group" {
  command = apply

  assert {
    condition     = aws_db_parameter_group.postgres17.name == "dbs-dev-postgres17" && aws_db_parameter_group.postgres17.family == "postgres17" && aws_db_instance.main.parameter_group_name == "dbs-dev-postgres17"
    error_message = "instance must use the dbs-dev-postgres17 parameter group"
  }

  assert {
    condition     = anytrue([for p in aws_db_parameter_group.postgres17.parameter : p.name == "rds.force_ssl" && p.value == "1"])
    error_message = "rds.force_ssl must be 1"
  }

  assert {
    condition     = anytrue([for p in aws_db_parameter_group.postgres17.parameter : p.name == "timezone" && p.value == "UTC"])
    error_message = "timezone must be UTC"
  }
}

# TC-66-10: production đổi qua biến
run "rds_variables" {
  command = apply

  variables {
    db_multi_az       = true
    db_instance_class = "db.t4g.small"
  }

  # BL-324: Multi-AZ bật thì check nhắc tắt luôn cảnh báo.
  expect_failures = [check.db_multi_az_off]

  assert {
    condition     = aws_db_instance.main.multi_az == true && aws_db_instance.main.instance_class == "db.t4g.small"
    error_message = "multi_az and instance class must follow the variables"
  }
}

# TC-180-01: mặc định Single-AZ (tắt khi không diễn tập, tiết kiệm), output cho biết trạng thái
run "rds_multi_az_default_off" {
  command = apply

  assert {
    condition     = var.db_multi_az == false && aws_db_instance.main.multi_az == false && output.db_multi_az == false
    error_message = "db_multi_az must default to false and be exported as an output"
  }
}

# BL-324 TC-324-01: bật Multi-AZ thì check cảnh báo nhắc tắt (về false sau diễn tập, quên tắt ≈ +0,72 USD/ngày)
run "rds_multi_az_on_warns" {
  command = plan

  variables {
    db_multi_az = true
  }

  expect_failures = [check.db_multi_az_off]
}

# BL-324 TC-324-02: Single-AZ mặc định không cảnh báo (rds_multi_az_default_off bên trên chạy apply, check mà fail thì run đó đỏ)

# TC-180-02: bật Multi-AZ bằng đúng một biến, giữ nguyên mọi cấu hình khác (cỡ, mã hóa, backup, ép TLS, không public)
run "rds_multi_az_drill" {
  command = apply

  variables {
    db_multi_az = true
  }

  expect_failures = [check.db_multi_az_off]

  assert {
    condition     = aws_db_instance.main.multi_az == true && output.db_multi_az == true
    error_message = "db_multi_az = true must turn on the Multi-AZ standby and be exported"
  }

  assert {
    condition = (
      aws_db_instance.main.instance_class == "db.t4g.micro" && aws_db_instance.main.allocated_storage == 20 && aws_db_instance.main.storage_type == "gp3"
      && aws_db_instance.main.storage_encrypted == true && aws_db_instance.main.publicly_accessible == false
      && aws_db_instance.main.backup_retention_period == 1 && aws_db_instance.main.apply_immediately == true
      && aws_db_instance.main.skip_final_snapshot == true && aws_db_instance.main.deletion_protection == false
      && aws_db_instance.main.parameter_group_name == "dbs-dev-postgres17"
    )
    error_message = "the drill toggle must change only multi_az: same class, storage, encryption, backup, TLS parameter group and destroy settings"
  }

  assert {
    condition = (
      aws_db_instance.main.kms_key_id == "arn:aws:kms:ap-southeast-2:123456789012:key/00000000-0000-0000-0000-000000000000"
      && aws_db_instance.main.ca_cert_identifier == "rds-ca-rsa2048-g1" && aws_db_instance.main.manage_master_user_password == true
      && aws_db_instance.main.db_subnet_group_name == "dbs-dev" && aws_db_instance.main.vpc_security_group_ids == toset(["sg-db"])
      && aws_db_instance.main.delete_automated_backups == true
    )
    error_message = "Multi-AZ must keep the shared CMK, pinned CA, managed master password, base subnet group and security group, and still delete automated backups on destroy"
  }
}

# TC-67-08: kết nối RDS qua TLS, mật khẩu chỉ đi bằng `secrets` từ secret của role dbs_api (BL-103), không phải master
run "db_connection" {
  command = apply

  assert {
    condition = (
      { for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name => e.value }["DATABASE_SSL"] == "true"
      && { for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name => e.value }["DATABASE_SSL_CA_PATH"] == "/etc/ssl/rds/global-bundle.pem"
      && { for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name => e.value }["DB_HOST"] == aws_db_instance.main.address
      && { for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name => e.value }["DB_PORT"] == "5432"
      && { for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name => e.value }["DB_NAME"] == "dbs"
    )
    error_message = "env must carry DATABASE_SSL=true, the CA path, and DB_HOST/DB_PORT/DB_NAME"
  }

  assert {
    condition = (
      { for s in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].secrets : s.name => s.valueFrom if startswith(s.name, "DB_") } == {
        DB_USER     = "${aws_secretsmanager_secret.db_role["api"].arn}:username::"
        DB_PASSWORD = "${aws_secretsmanager_secret.db_role["api"].arn}:password::"
      }
    )
    error_message = "DB_USER and DB_PASSWORD must come from the dbs_api secret (json keys username and password)"
  }

  assert {
    condition = (
      { for s in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].secrets : s.name => s.valueFrom }["ID_CARD_HMAC_KEY"] == aws_secretsmanager_secret.id_card_hmac.arn
      && [for s in jsondecode(aws_iam_role_policy.read_id_card_hmac_secret.policy).Statement : s.Resource] == [aws_secretsmanager_secret.id_card_hmac.arn]
      && aws_iam_role_policy.read_id_card_hmac_secret.role == aws_iam_role.execution.id
      && aws_secretsmanager_secret.id_card_hmac.recovery_window_in_days == 0
      && !contains([for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name], "ID_CARD_HMAC_KEY")
    )
    error_message = "The api reads ID_CARD_HMAC_KEY from its own secret through the execution role, never from plain environment"
  }

  assert {
    condition = (
      { for s in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].secrets : s.name => s.valueFrom }["PII_ENCRYPTION_KEY"] == aws_secretsmanager_secret.pii_encryption.arn
      && aws_secretsmanager_secret.pii_encryption.arn != aws_secretsmanager_secret.id_card_hmac.arn
      && !contains([for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name], "PII_ENCRYPTION_KEY")
    )
    error_message = "The api reads PII_ENCRYPTION_KEY from its own secret, never from plain environment"
  }

  assert {
    condition = length([
      for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name
      if contains(["DB_USER", "DB_PASSWORD", "DATABASE_URL", "NODE_OPTIONS", "NODE_TLS_REJECT_UNAUTHORIZED"], e.name)
    ]) == 0
    error_message = "credentials, DATABASE_URL, NODE_OPTIONS and NODE_TLS_REJECT_UNAUTHORIZED must not be in environment"
  }
}

# TC-67-09: execution role đọc đúng một secret và giải mã bằng đúng CMK qua Secrets Manager
run "db_secret_policy" {
  command = apply

  assert {
    condition     = aws_iam_role_policy.read_db_api_secret.role == aws_iam_role.execution.id && aws_iam_role_policy.read_db_api_secret.name == "read-db-api-secret"
    error_message = "the secret policy must be a separate policy on the execution role"
  }

  assert {
    condition = (
      length(jsondecode(aws_iam_role_policy.read_db_api_secret.policy).Statement) == 2
      && [for s in jsondecode(aws_iam_role_policy.read_db_api_secret.policy).Statement : s.Resource if s.Action == "secretsmanager:GetSecretValue"] == ["arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/db-api-AbCdEf"]
      && [for s in jsondecode(aws_iam_role_policy.read_db_api_secret.policy).Statement : s.Resource if s.Action == "kms:Decrypt"] == ["arn:aws:kms:ap-southeast-2:123456789012:key/00000000-0000-0000-0000-000000000000"]
      && [for s in jsondecode(aws_iam_role_policy.read_db_api_secret.policy).Statement : s.Condition.StringEquals["kms:ViaService"] if s.Action == "kms:Decrypt"] == ["secretsmanager.ap-southeast-2.amazonaws.com"]
    )
    error_message = "GetSecretValue on the dbs_api secret ARN only; Decrypt on the CMK only, via Secrets Manager in this region"
  }

  assert {
    condition     = length([for s in jsondecode(aws_iam_role_policy.read_db_api_secret.policy).Statement : s if s.Resource == "*"]) == 0
    error_message = "no statement on * in the secret policy"
  }
}

# TC-68-11: task definition của bước migration (DBS-68)
run "migrate_task_definition" {
  command = apply

  assert {
    condition = (
      aws_ecs_task_definition.migrate.family == "dbs-migrate"
      && length(jsondecode(aws_ecs_task_definition.migrate.container_definitions)) == 1
      && jsondecode(aws_ecs_task_definition.migrate.container_definitions)[0].name == "migrate"
      && jsondecode(aws_ecs_task_definition.migrate.container_definitions)[0].essential == true
      && jsondecode(aws_ecs_task_definition.migrate.container_definitions)[0].image == jsondecode(aws_ecs_task_definition.api.container_definitions)[0].image
      && aws_ecs_task_definition.migrate.network_mode == "awsvpc"
      && contains(aws_ecs_task_definition.migrate.requires_compatibilities, "FARGATE")
    )
    error_message = "family dbs-migrate, one essential container named migrate, same image as api, Fargate awsvpc"
  }

  assert {
    condition = (
      jsondecode(aws_ecs_task_definition.migrate.container_definitions)[0].command == ["node", "./node_modules/typeorm/cli.js", "-d", "dist/database/data-source.js", "migration:run"]
    )
    error_message = "command must be migration:run:prod spelled out (no npm, no shell)"
  }

  assert {
    condition = (
      { for e in jsondecode(aws_ecs_task_definition.migrate.container_definitions)[0].environment : e.name => e.value } == {
        NODE_ENV             = "staging"
        AWS_REGION           = "ap-southeast-2"
        DB_HOST              = aws_db_instance.main.address
        DB_PORT              = "5432"
        DB_NAME              = "dbs"
        DATABASE_SSL         = "true"
        DATABASE_SSL_CA_PATH = "/etc/ssl/rds/global-bundle.pem"
      }
      && { for s in jsondecode(aws_ecs_task_definition.migrate.container_definitions)[0].secrets : s.name => s.valueFrom } == {
        DB_USER     = "${aws_secretsmanager_secret.db_role["migrator"].arn}:username::"
        DB_PASSWORD = "${aws_secretsmanager_secret.db_role["migrator"].arn}:password::"
      }
    )
    error_message = "migrate env is DB_* and TLS only (no COGNITO, REDIS, APP_ROLE); credentials from the dbs_migrator secret"
  }

  # DBS-120: execution role riêng, không task role (migration không gọi API AWS)
  assert {
    condition = (
      aws_ecs_task_definition.migrate.execution_role_arn == aws_iam_role.migrate_execution.arn
      && aws_ecs_task_definition.migrate.task_role_arn == null
      && !can(jsondecode(aws_ecs_task_definition.migrate.container_definitions)[0].portMappings)
    )
    error_message = "dbs-migrate uses its own execution role, no task role, and no port mappings"
  }

  assert {
    condition = (
      jsondecode(aws_ecs_task_definition.migrate.container_definitions)[0].logConfiguration.options["awslogs-stream-prefix"] == "migrate"
      && jsondecode(aws_ecs_task_definition.migrate.container_definitions)[0].logConfiguration.options["awslogs-group"] == jsondecode(aws_ecs_task_definition.api.container_definitions)[0].logConfiguration.options["awslogs-group"]
    )
    error_message = "logs go to the api log group under the migrate prefix (migrate/migrate/<task-id>)"
  }
}

# TC-75-04: Valkey theo ADR-12: 1 node t4g.micro, cluster mode tắt, TLS bắt buộc, at-rest bằng CMK,
# token chỉ qua thuộc tính write-only, không snapshot
run "valkey_replication_group" {
  command = apply

  assert {
    condition = (
      aws_elasticache_replication_group.main.replication_group_id == "dbs-dev" &&
      aws_elasticache_replication_group.main.engine == "valkey" &&
      startswith(aws_elasticache_replication_group.main.engine_version, "8") &&
      aws_elasticache_replication_group.main.node_type == "cache.t4g.micro" &&
      aws_elasticache_replication_group.main.num_cache_clusters == 1 &&
      aws_elasticache_replication_group.main.port == 6379
    )
    error_message = "replication group must be dbs-dev, valkey 8, one cache.t4g.micro node on 6379"
  }

  assert {
    condition = (
      aws_elasticache_replication_group.main.automatic_failover_enabled == false &&
      aws_elasticache_replication_group.main.multi_az_enabled == false
    )
    error_message = "dev must run without failover and Multi-AZ"
  }

  assert {
    condition = (
      aws_elasticache_replication_group.main.transit_encryption_enabled == true &&
      aws_elasticache_replication_group.main.transit_encryption_mode == "required" &&
      aws_elasticache_replication_group.main.at_rest_encryption_enabled == "true" &&
      aws_elasticache_replication_group.main.kms_key_id == "arn:aws:kms:ap-southeast-2:123456789012:key/00000000-0000-0000-0000-000000000000"
    )
    error_message = "TLS must be required and storage encrypted with the shared CMK"
  }

  assert {
    condition = (
      aws_elasticache_replication_group.main.auth_token == null &&
      aws_elasticache_replication_group.main.auth_token_update_strategy == "ROTATE" &&
      aws_elasticache_replication_group.main.snapshot_retention_limit == 0 &&
      aws_elasticache_replication_group.main.final_snapshot_identifier == null
    )
    error_message = "token must be write-only (ROTATE on change) and no snapshot kept"
  }

  assert {
    condition = (
      aws_elasticache_replication_group.main.subnet_group_name == "dbs-dev" &&
      aws_elasticache_replication_group.main.security_group_ids == toset(["sg-redis"])
    )
    error_message = "replication group must use the redis subnet group and security group from base"
  }
}

# TC-75-03 (phần session): token ghi vào secret của base bằng write-only, cùng phiên bản với Valkey
run "redis_auth_secret_version" {
  command = apply

  assert {
    condition = (
      aws_secretsmanager_secret_version.redis_auth.secret_id == "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/redis-auth-AbCdEf" &&
      aws_secretsmanager_secret_version.redis_auth.secret_string == null &&
      aws_secretsmanager_secret_version.redis_auth.secret_string_wo_version == 1 &&
      aws_elasticache_replication_group.main.auth_token_wo_version == 1
    )
    error_message = "secret version must be write-only and share version 1 with the replication group"
  }
}

run "redis_auth_version_bump" {
  command = plan

  variables {
    redis_auth_version = 2
  }

  assert {
    condition     = aws_secretsmanager_secret_version.redis_auth.secret_string_wo_version == 2 && aws_elasticache_replication_group.main.auth_token_wo_version == 2
    error_message = "both write-only versions must follow redis_auth_version"
  }

  # ElastiCache từ chối SET khi group đã có token (M-75-11); ROTATE giữ token cũ hợp lệ tới lần xoay sau
  assert {
    condition     = aws_elasticache_replication_group.main.auth_token_update_strategy == "ROTATE"
    error_message = "changing an existing auth token must use ROTATE, SET is only for the first token"
  }
}

# TC-75-05: production thêm replica: failover và Multi-AZ bật theo số replica; quá 2 bị từ chối
run "redis_replicas" {
  command = plan

  variables {
    redis_replicas = 1
  }

  assert {
    condition = (
      aws_elasticache_replication_group.main.num_cache_clusters == 2 &&
      aws_elasticache_replication_group.main.automatic_failover_enabled == true &&
      aws_elasticache_replication_group.main.multi_az_enabled == true
    )
    error_message = "one replica must turn on failover and Multi-AZ"
  }
}

run "rejects_too_many_replicas" {
  command = plan

  variables {
    redis_replicas = 3
  }

  expect_failures = [var.redis_replicas]
}

# TC-75-12: output cho task, probe và alarm; Valkey nằm trong stack session (cùng apply/destroy)
run "redis_outputs" {
  command = apply

  assert {
    condition = (
      output.redis_primary_endpoint == aws_elasticache_replication_group.main.primary_endpoint_address &&
      output.redis_replication_group_id == aws_elasticache_replication_group.main.id
    )
    error_message = "redis endpoint and replication group id must be exported"
  }
}

# TC-75-06: task api nhận REDIS_HOST, REDIS_PORT thường và REDIS_AUTH_TOKEN qua secrets; không REDIS_URL
run "redis_connection" {
  command = apply

  assert {
    condition = (
      { for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name => e.value }["REDIS_HOST"] == aws_elasticache_replication_group.main.primary_endpoint_address
      && { for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name => e.value }["REDIS_PORT"] == "6379"
    )
    error_message = "env must carry REDIS_HOST (primary endpoint) and REDIS_PORT=6379"
  }

  assert {
    condition = (
      { for s in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].secrets : s.name => s.valueFrom }["REDIS_AUTH_TOKEN"] == "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/redis-auth-AbCdEf"
      && length(jsondecode(aws_ecs_task_definition.api.container_definitions)[0].secrets) == 5
    )
    error_message = "REDIS_AUTH_TOKEN must come from the redis auth secret (whole value), next to the two DB secrets"
  }

  assert {
    condition = length([
      for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name
      if contains(["REDIS_URL", "REDIS_AUTH_TOKEN"], e.name)
    ]) == 0
    error_message = "REDIS_URL and the token must not be in environment"
  }
}

# TC-75-07: execution role đọc đúng secret Redis (kms:Decrypt qua Secrets Manager đã có từ DBS-67)
run "redis_secret_policy" {
  command = apply

  assert {
    condition     = aws_iam_role_policy.read_redis_auth_secret.role == aws_iam_role.execution.id && aws_iam_role_policy.read_redis_auth_secret.name == "read-redis-auth-secret"
    error_message = "the redis secret policy must be a separate policy on the execution role"
  }

  assert {
    condition = (
      length(jsondecode(aws_iam_role_policy.read_redis_auth_secret.policy).Statement) == 1
      && jsondecode(aws_iam_role_policy.read_redis_auth_secret.policy).Statement[0].Action == "secretsmanager:GetSecretValue"
      && jsondecode(aws_iam_role_policy.read_redis_auth_secret.policy).Statement[0].Resource == "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/redis-auth-AbCdEf"
    )
    error_message = "GetSecretValue on the redis auth secret ARN only"
  }
}

# DBS-120 (TC-120-01, 03, 09): task role riêng cho api và worker, quyền tối thiểu
run "dbs120_task_roles" {
  command = apply

  # TC-120-01: không policy hay attachment nào có tên trong config trỏ role api; tên khớp queue policy ở base/sqs.tf
  assert {
    condition = (
      aws_iam_role.task.name == "dbs-dev-api-task"
      && !contains([
        aws_iam_role_policy.execution.role,
        aws_iam_role_policy.read_db_api_secret.role,
        aws_iam_role_policy.read_redis_auth_secret.role,
        aws_iam_role_policy.worker_execution.role,
        aws_iam_role_policy.worker_read_secrets.role,
        aws_iam_role_policy.migrate_execution.role,
        aws_iam_role_policy.migrate_read_db_migrator_secret.role,
        aws_iam_role_policy_attachment.worker_sqs.role,
      ], aws_iam_role.task.id)
      && aws_iam_role_policy_attachment.worker_sqs.role != aws_iam_role.task.name
    )
    error_message = "the api task role must be named dbs-dev-api-task and carry no policy from the list above"
  }

  # ADR-25: quyền duy nhất của role api là quản lý nhân viên của user pool này (không SQS, không đọc danh sách)
  assert {
    condition = (
      aws_iam_role_policy.api_user_directory.role == aws_iam_role.task.id
      && jsondecode(aws_iam_role_policy.api_user_directory.policy).Statement[0].Effect == "Allow"
      && toset(jsondecode(aws_iam_role_policy.api_user_directory.policy).Statement[0].Action) == toset(["cognito-idp:AdminCreateUser", "cognito-idp:AdminAddUserToGroup", "cognito-idp:AdminDeleteUser", "cognito-idp:AdminGetUser"])
      && jsondecode(aws_iam_role_policy.api_user_directory.policy).Statement[0].Resource == "arn:aws:cognito-idp:ap-southeast-2:123456789012:userpool/ap-southeast-2_ABCDEFGHI"
      && length(jsondecode(aws_iam_role_policy.api_user_directory.policy).Statement) == 1
    )
    error_message = "the api task role may only create, group and delete users of this user pool"
  }

  # TC-120-03: role worker có đúng policy SQS của base, không inline policy nào
  assert {
    condition = (
      aws_iam_role.worker_task.name == "dbs-dev-worker-task"
      && aws_iam_role_policy_attachment.worker_sqs.role == aws_iam_role.worker_task.name
      && aws_iam_role_policy_attachment.worker_sqs.policy_arn == "arn:aws:iam::123456789012:policy/dbs-dev-worker-sqs"
      && !contains([
        aws_iam_role_policy.execution.role,
        aws_iam_role_policy.read_db_api_secret.role,
        aws_iam_role_policy.read_redis_auth_secret.role,
        aws_iam_role_policy.worker_execution.role,
        aws_iam_role_policy.worker_read_secrets.role,
        aws_iam_role_policy.migrate_execution.role,
        aws_iam_role_policy.migrate_read_db_migrator_secret.role,
      ], aws_iam_role.worker_task.id)
    )
    error_message = "the worker task role must have exactly the base worker SQS policy attached and no inline policy"
  }

  # TC-120-09: hai task role tin ecs-tasks của tài khoản này, từ ECS của region này (chống confused deputy)
  assert {
    condition = alltrue([for r in [aws_iam_role.task, aws_iam_role.worker_task] :
      length(jsondecode(r.assume_role_policy).Statement) == 1
      && jsondecode(r.assume_role_policy).Statement[0].Principal.Service == "ecs-tasks.amazonaws.com"
      && jsondecode(r.assume_role_policy).Statement[0].Condition.StringEquals["aws:SourceAccount"] == "123456789012"
      && jsondecode(r.assume_role_policy).Statement[0].Condition.ArnLike["aws:SourceArn"] == "arn:aws:ecs:ap-southeast-2:123456789012:*"
    ])
    error_message = "task roles must trust only ecs-tasks of this account, with aws:SourceArn on ECS of this region"
  }
}

# DBS-120 (TC-120-05, 07, 09, 10): execution role riêng cho từng service, chỉ đọc secret của mình
run "dbs120_execution_roles" {
  command = apply

  # TC-120-09
  assert {
    condition = alltrue([for r in [aws_iam_role.execution, aws_iam_role.worker_execution, aws_iam_role.migrate_execution] :
      length(jsondecode(r.assume_role_policy).Statement) == 1
      && jsondecode(r.assume_role_policy).Statement[0].Principal.Service == "ecs-tasks.amazonaws.com"
      && jsondecode(r.assume_role_policy).Statement[0].Condition.StringEquals["aws:SourceAccount"] == "123456789012"
    ])
    error_message = "execution roles must trust only ecs-tasks of this account"
  }

  assert {
    condition = (
      aws_iam_role.execution.name == "dbs-dev-api-execution"
      && aws_iam_role.worker_execution.name == "dbs-dev-worker-execution"
      && aws_iam_role.migrate_execution.name == "dbs-dev-migrate-execution"
      && length(toset([aws_iam_role.execution.name, aws_iam_role.task.name, aws_iam_role.worker_task.name, aws_iam_role.worker_execution.name, aws_iam_role.migrate_execution.name])) == 5
    )
    error_message = "five distinct role names"
  }

  # TC-120-05: tập secret mỗi execution role đọc được
  assert {
    condition = (
      toset(flatten([for p in [aws_iam_role_policy.read_db_api_secret, aws_iam_role_policy.read_redis_auth_secret, aws_iam_role_policy.read_id_card_hmac_secret, aws_iam_role_policy.read_pii_encryption_secret] : [for st in jsondecode(p.policy).Statement : flatten([st.Resource]) if st.Action == "secretsmanager:GetSecretValue"]])) == toset([
        "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/db-api-AbCdEf",
        "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/redis-auth-AbCdEf",
        aws_secretsmanager_secret.id_card_hmac.arn,
        aws_secretsmanager_secret.pii_encryption.arn,
      ])
      && aws_iam_role_policy.read_db_api_secret.role == aws_iam_role.execution.id
      && aws_iam_role_policy.read_redis_auth_secret.role == aws_iam_role.execution.id
      && aws_iam_role_policy.read_id_card_hmac_secret.role == aws_iam_role.execution.id
      && aws_iam_role_policy.read_pii_encryption_secret.role == aws_iam_role.execution.id
    )
    error_message = "the api execution role reads exactly the dbs_api secret, the redis auth secret, the ID card HMAC key and the PII key"
  }

  assert {
    condition = (
      aws_iam_role_policy.worker_read_secrets.role == aws_iam_role.worker_execution.id
      && toset(flatten([for st in jsondecode(aws_iam_role_policy.worker_read_secrets.policy).Statement : flatten([st.Resource]) if st.Action == "secretsmanager:GetSecretValue"])) == toset([
        "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/db-worker-AbCdEf",
        "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/redis-auth-AbCdEf",
      ])
    )
    error_message = "the worker execution role reads exactly the dbs_worker secret and the redis auth secret"
  }

  assert {
    condition = (
      aws_iam_role_policy.migrate_read_db_migrator_secret.role == aws_iam_role.migrate_execution.id
      && toset(flatten([for st in jsondecode(aws_iam_role_policy.migrate_read_db_migrator_secret.policy).Statement : flatten([st.Resource]) if st.Action == "secretsmanager:GetSecretValue"])) == toset([
        "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/db-migrator-AbCdEf",
      ])
    )
    error_message = "the migrate execution role reads only the dbs_migrator secret"
  }

  # TC-120-07: kms:Decrypt chỉ trên CMK, chỉ qua Secrets Manager; không statement nào trên *
  assert {
    condition = alltrue([for p in [aws_iam_role_policy.worker_read_secrets, aws_iam_role_policy.migrate_read_db_migrator_secret] :
      toset([for st in jsondecode(p.policy).Statement : st.Action]) == toset(["secretsmanager:GetSecretValue", "kms:Decrypt"])
      && [for st in jsondecode(p.policy).Statement : st.Resource if st.Action == "kms:Decrypt"] == ["arn:aws:kms:ap-southeast-2:123456789012:key/00000000-0000-0000-0000-000000000000"]
      && [for st in jsondecode(p.policy).Statement : st.Condition.StringEquals["kms:ViaService"] if st.Action == "kms:Decrypt"] == ["secretsmanager.ap-southeast-2.amazonaws.com"]
      && length([for st in jsondecode(p.policy).Statement : st if contains(flatten([st.Resource]), "*")]) == 0
    ])
    error_message = "secret policies: GetSecretValue and kms:Decrypt only, Decrypt on the CMK via Secrets Manager, nothing on *"
  }

  # TC-120-10: ECR chỉ trên repo; log của từng role
  assert {
    condition = alltrue([for p in [aws_iam_role_policy.worker_execution, aws_iam_role_policy.migrate_execution] :
      [for st in jsondecode(p.policy).Statement : st.Action if st.Resource == "*"] == ["ecr:GetAuthorizationToken"]
      && [for st in jsondecode(p.policy).Statement : st.Resource if contains(flatten([st.Action]), "ecr:BatchGetImage")] == ["arn:aws:ecr:ap-southeast-2:123456789012:repository/dbs-api"]
      && toset(flatten([for st in jsondecode(p.policy).Statement : st.Action])) == toset(["ecr:GetAuthorizationToken", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability", "logs:CreateLogStream", "logs:PutLogEvents"])
    ])
    error_message = "pull-image policies: GetAuthorizationToken on *, pull on the dbs-api repo only, and log actions"
  }

  assert {
    condition = (
      toset(flatten([for st in jsondecode(aws_iam_role_policy.worker_execution.policy).Statement : flatten([st.Resource]) if anytrue([for a in flatten([st.Action]) : startswith(a, "logs:")])])) == toset(["arn:aws:logs:ap-southeast-2:123456789012:log-group:/dbs/dev/worker:*"])
    )
    error_message = "the worker execution role writes only to the /dbs/dev/worker log group"
  }

  assert {
    condition = (
      [for st in jsondecode(aws_iam_role_policy.migrate_execution.policy).Statement : st.Resource if flatten([st.Action]) == ["logs:CreateLogStream"]] == ["arn:aws:logs:ap-southeast-2:123456789012:log-group:/dbs/dev/api:*"]
      && [for st in jsondecode(aws_iam_role_policy.migrate_execution.policy).Statement : st.Resource if flatten([st.Action]) == ["logs:PutLogEvents"]] == ["arn:aws:logs:ap-southeast-2:123456789012:log-group:/dbs/dev/api:log-stream:migrate/*"]
    )
    error_message = "the migrate execution role creates streams in /dbs/dev/api and writes events only to migrate/* streams"
  }
}

# DBS-120 (TC-120-06, 08, 12): task definition dùng đúng role; secret của task def khớp quyền execution role
run "dbs120_task_definitions" {
  command = apply

  # TC-120-08
  assert {
    condition = (
      aws_ecs_task_definition.api.execution_role_arn == aws_iam_role.execution.arn
      && aws_ecs_task_definition.api.task_role_arn == aws_iam_role.task.arn
      && aws_ecs_task_definition.migrate.execution_role_arn == aws_iam_role.migrate_execution.arn
      && aws_ecs_task_definition.migrate.task_role_arn == null
    )
    error_message = "dbs-api uses the api roles; dbs-migrate uses the migrate execution role and no task role"
  }

  # TC-120-06: ARN secret (bỏ hậu tố :key::) của task def = tập GetSecretValue của execution role của nó
  assert {
    condition = (
      toset([for x in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].secrets : replace(x.valueFrom, "/:[a-z_]+::$/", "")]) == toset(flatten([for p in [aws_iam_role_policy.read_db_api_secret, aws_iam_role_policy.read_redis_auth_secret, aws_iam_role_policy.read_id_card_hmac_secret, aws_iam_role_policy.read_pii_encryption_secret] : [for st in jsondecode(p.policy).Statement : flatten([st.Resource]) if st.Action == "secretsmanager:GetSecretValue"]]))
      && toset([for x in jsondecode(aws_ecs_task_definition.migrate.container_definitions)[0].secrets : replace(x.valueFrom, "/:[a-z_]+::$/", "")]) == toset(flatten([for st in jsondecode(aws_iam_role_policy.migrate_read_db_migrator_secret.policy).Statement : flatten([st.Resource]) if st.Action == "secretsmanager:GetSecretValue"]))
    )
    error_message = "each task definition's secrets must match exactly what its execution role may read"
  }

  # TC-120-12
  assert {
    condition     = output.worker_task_role_arn == aws_iam_role.worker_task.arn && output.worker_execution_role_arn == aws_iam_role.worker_execution.arn
    error_message = "outputs for DBS-121: worker task role and worker execution role ARNs"
  }
}

# BL-103: api, worker, dbs-migrate nối bằng role DB riêng; chỉ task dbs-db-roles còn đọc secret master
run "bl103_role_credentials" {
  command = apply

  # TC-103-01: bốn secret (kể cả dbs_readonly, BL-456), tên cố định, mã hóa bằng CMK, xóa ngay khi destroy
  assert {
    condition = (
      toset([for k, v in aws_secretsmanager_secret.db_role : v.name]) == toset(["dbs/dev/db-api", "dbs/dev/db-worker", "dbs/dev/db-migrator", "dbs/dev/db-readonly"])
      && alltrue([for k, v in aws_secretsmanager_secret.db_role : v.kms_key_id == "arn:aws:kms:ap-southeast-2:123456789012:key/00000000-0000-0000-0000-000000000000" && v.recovery_window_in_days == 0])
    )
    error_message = "four secrets dbs/dev/db-{api,worker,migrator,readonly}, encrypted with the shared CMK, recovery window 0"
  }

  # TC-103-02: mật khẩu chỉ đi bằng thuộc tính write-only, không vào state
  assert {
    condition = alltrue([for k, v in aws_secretsmanager_secret_version.db_role :
      v.secret_string == null && v.secret_string_wo_version == 1
    ])
    error_message = "the role passwords are write-only (secret_string stays null in state)"
  }

  # TC-103-03: mỗi task nối bằng secret của đúng role của nó
  assert {
    condition = (
      { for s in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].secrets : s.name => s.valueFrom if startswith(s.name, "DB_") } == {
        DB_USER     = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/db-api-AbCdEf:username::"
        DB_PASSWORD = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/db-api-AbCdEf:password::"
      }
      && { for s in jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].secrets : s.name => s.valueFrom if startswith(s.name, "DB_") } == {
        DB_USER     = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/db-worker-AbCdEf:username::"
        DB_PASSWORD = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/db-worker-AbCdEf:password::"
      }
      && { for s in jsondecode(aws_ecs_task_definition.migrate.container_definitions)[0].secrets : s.name => s.valueFrom } == {
        DB_USER     = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/db-migrator-AbCdEf:username::"
        DB_PASSWORD = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/db-migrator-AbCdEf:password::"
      }
    )
    error_message = "api uses dbs_api, worker uses dbs_worker, dbs-migrate uses dbs_migrator"
  }

  # TC-103-04: không task nào của api, worker, migrate nhắc tới secret master; execution role cũng không đọc nó
  assert {
    condition = (
      !strcontains(aws_ecs_task_definition.api.container_definitions, "rds!db-")
      && !strcontains(aws_ecs_task_definition.worker.container_definitions, "rds!db-")
      && !strcontains(aws_ecs_task_definition.migrate.container_definitions, "rds!db-")
      && alltrue([for p in [
        aws_iam_role_policy.read_db_api_secret,
        aws_iam_role_policy.read_redis_auth_secret,
        aws_iam_role_policy.worker_read_secrets,
        aws_iam_role_policy.migrate_read_db_migrator_secret,
        aws_iam_role_policy.execution,
        aws_iam_role_policy.worker_execution,
        aws_iam_role_policy.migrate_execution,
        aws_iam_role_policy.seed_execution,
      ] : !strcontains(p.policy, "rds!db-")])
    )
    error_message = "api, worker and migrate must not reference or be allowed to read the RDS master secret"
  }

  # TC-103-05: task dbs-db-roles: master cho đăng nhập, ba mật khẩu role, lệnh cố định, không task role
  assert {
    condition = (
      aws_ecs_task_definition.db_roles.family == "dbs-db-roles"
      && aws_ecs_task_definition.db_roles.execution_role_arn == aws_iam_role.db_roles_execution.arn
      && aws_ecs_task_definition.db_roles.task_role_arn == null
      && jsondecode(aws_ecs_task_definition.db_roles.container_definitions)[0].name == "db-roles"
      && jsondecode(aws_ecs_task_definition.db_roles.container_definitions)[0].command == ["node", "dist/scripts/provision-db-roles.main.js"]
      && { for s in jsondecode(aws_ecs_task_definition.db_roles.container_definitions)[0].secrets : s.name => s.valueFrom } == {
        DB_USER                  = "${aws_db_instance.main.master_user_secret[0].secret_arn}:username::"
        DB_PASSWORD              = "${aws_db_instance.main.master_user_secret[0].secret_arn}:password::"
        DBS_API_DB_PASSWORD      = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/db-api-AbCdEf:password::"
        DBS_WORKER_DB_PASSWORD   = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/db-worker-AbCdEf:password::"
        DBS_MIGRATOR_DB_PASSWORD = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/db-migrator-AbCdEf:password::"
        DBS_READONLY_DB_PASSWORD = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/db-readonly-AbCdEf:password::"
      }
    )
    error_message = "dbs-db-roles reads master (login) plus the four role passwords through secrets, with a fixed command and no task role"
  }

  # Không biến môi trường nào mang mật khẩu thẳng
  assert {
    condition = length([
      for e in jsondecode(aws_ecs_task_definition.db_roles.container_definitions)[0].environment : e.name
      if strcontains(e.name, "PASSWORD") || strcontains(e.name, "USER")
    ]) == 0
    error_message = "dbs-db-roles must not carry a password or user in plain environment"
  }

  # TC-103-06: quyền đọc secret của dbs-db-roles = master + ba secret role, kms:Decrypt qua Secrets Manager
  assert {
    condition = (
      toset(flatten([for st in jsondecode(aws_iam_role_policy.db_roles_read_secrets.policy).Statement : flatten([st.Resource]) if st.Action == "secretsmanager:GetSecretValue"])) == toset([
        aws_db_instance.main.master_user_secret[0].secret_arn,
        "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/db-api-AbCdEf",
        "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/db-worker-AbCdEf",
        "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/db-migrator-AbCdEf",
        "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:dbs/dev/db-readonly-AbCdEf",
      ])
      && [for st in jsondecode(aws_iam_role_policy.db_roles_read_secrets.policy).Statement : st.Condition.StringEquals["kms:ViaService"] if st.Action == "kms:Decrypt"] == ["secretsmanager.ap-southeast-2.amazonaws.com"]
      && [for st in jsondecode(aws_iam_role_policy.db_roles_execution.policy).Statement : st.Resource if flatten([st.Action]) == ["logs:PutLogEvents"]] == ["arn:aws:logs:ap-southeast-2:123456789012:log-group:/dbs/dev/api:log-stream:db-roles/*"]
    )
    error_message = "the db-roles execution role reads the master secret and the three role secrets only, and writes only db-roles/* log streams"
  }
}

# BL-103: đổi db_role_password_version ghi lại phiên bản write-only mới (mật khẩu mới)
run "bl103_password_version_rotates" {
  command = apply

  variables {
    db_role_password_version = 2
  }

  assert {
    condition     = alltrue([for k, v in aws_secretsmanager_secret_version.db_role : v.secret_string_wo_version == 2])
    error_message = "db_role_password_version must drive secret_string_wo_version"
  }
}

run "bl103_rejects_version_zero" {
  command = plan

  variables {
    db_role_password_version = 0
  }

  expect_failures = [var.db_role_password_version]
}

# DBS-166: cấu hình tải của app (docs/03 §12) đi qua biến `api_extra_environment`, chỉ nhận khóa RATE_LIMIT_*.
run "dbs166_api_extra_environment_default_is_empty" {
  command = apply

  assert {
    condition     = !contains([for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name], "RATE_LIMIT_REQUESTS_PER_IP_PER_MINUTE")
    error_message = "without the variable the api keeps the application defaults (10 transfers and 100 requests per minute)"
  }
}

run "dbs166_api_extra_environment_raises_rate_limits" {
  command = apply

  variables {
    api_extra_environment = {
      RATE_LIMIT_REQUESTS_PER_IP_PER_MINUTE = "1000000"
      RATE_LIMIT_TRANSFERS_PER_MINUTE       = "1000000"
    }
  }

  assert {
    condition = (
      { for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name => e.value }["RATE_LIMIT_REQUESTS_PER_IP_PER_MINUTE"] == "1000000"
      && { for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name => e.value }["RATE_LIMIT_TRANSFERS_PER_MINUTE"] == "1000000"
      && { for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name => e.value }["TRUST_PROXY_HOPS"] == "1"
    )
    error_message = "the two limits are added and the existing environment is untouched"
  }
}

run "dbs166_api_extra_environment_rejects_other_keys" {
  command = plan

  variables {
    api_extra_environment = {
      NODE_ENV = "development"
    }
  }

  expect_failures = [var.api_extra_environment]
}

run "dbs166_api_extra_environment_rejects_non_numeric_values" {
  command = plan

  variables {
    api_extra_environment = {
      RATE_LIMIT_TRANSFERS_PER_MINUTE = "unlimited"
    }
  }

  expect_failures = [var.api_extra_environment]
}

run "dbs166_api_extra_environment_replaces_cognito_client_without_duplicate" {
  command = apply

  variables {
    api_extra_environment = {
      COGNITO_CLIENT_ID = "loadgenclient0123456789"
    }
  }

  assert {
    condition = (
      length([for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e if e.name == "COGNITO_CLIENT_ID"]) == 1
      && { for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name => e.value }["COGNITO_CLIENT_ID"] == "loadgenclient0123456789"
    )
    error_message = "the override replaces the base client id; ECS rejects duplicate environment names"
  }
}

# X3 (BL-464 / A4): Container Insights mặc định disabled, bật được bằng biến cho phiên đo tải.
run "bl464_container_insights_default_disabled" {
  command = plan

  assert {
    condition     = one(aws_ecs_cluster.main.setting).value == "disabled"
    error_message = "containerInsights must stay disabled by default"
  }
}

run "bl464_container_insights_enabled" {
  command = plan

  variables {
    container_insights = "enabled"
  }

  assert {
    condition     = one(aws_ecs_cluster.main.setting).value == "enabled"
    error_message = "container_insights = enabled must turn on ECS Container Insights"
  }
}

run "bl464_container_insights_rejects_invalid" {
  command = plan

  variables {
    container_insights = "yes"
  }

  expect_failures = [var.container_insights]
}

# Đo tải không Cognito: api xác minh token bằng khóa công khai của máy tải, đặt trên một bucket S3 (COGNITO_ISSUER).
run "loadtest_api_extra_environment_accepts_s3_issuer" {
  command = apply

  variables {
    api_extra_environment = {
      COGNITO_ISSUER = "https://dbs-loadgen-jwks-123456789012-ap-southeast-2.s3.ap-southeast-2.amazonaws.com"
    }
  }

  assert {
    condition = [
      for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.value if e.name == "COGNITO_ISSUER"
    ] == ["https://dbs-loadgen-jwks-123456789012-ap-southeast-2.s3.ap-southeast-2.amazonaws.com"]
    error_message = "the issuer replaces the pool's, once"
  }
}

run "loadtest_api_extra_environment_rejects_other_issuers" {
  command = plan

  variables {
    api_extra_environment = {
      COGNITO_ISSUER = "https://issuer.example.com"
    }
  }

  expect_failures = [var.api_extra_environment]
}
