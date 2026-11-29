mock_provider "aws" {}
mock_provider "tls" {}

variables {
  state_bucket = "dbs-tfstate-123456789012-ap-southeast-1"
  account_id   = "123456789012"
  image_tag    = "0000000000000000000000000000000000000000"
  # Ngày thật làm check "waf_off_date" báo lỗi; run nào kiểm cảnh báo thì tự đặt ngày đã qua.
  waf_off_date = "2099-01-01"
}

# mock_provider sinh ARN không hợp lệ; cấp ARN giả hợp lệ (và khác nhau giữa hai role) cho các tham chiếu chéo.
override_resource {
  target = aws_lb.main
  values = {
    arn = "arn:aws:elasticloadbalancing:ap-southeast-1:123456789012:loadbalancer/app/dbs-dev/0123456789abcdef"
  }
}

override_resource {
  target = aws_lb_target_group.api
  values = {
    arn = "arn:aws:elasticloadbalancing:ap-southeast-1:123456789012:targetgroup/dbs-dev-api/0123456789abcdef"
  }
}

override_resource {
  target = aws_acm_certificate.dev
  values = {
    arn = "arn:aws:acm:ap-southeast-1:123456789012:certificate/00000000-0000-0000-0000-000000000000"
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
  target = aws_iam_role.db_roles_execution
  values = {
    arn = "arn:aws:iam::123456789012:role/dbs-dev-db-roles-execution"
  }
}

override_resource {
  target = aws_iam_role.seed_execution
  values = {
    arn = "arn:aws:iam::123456789012:role/dbs-dev-seed-execution"
  }
}

override_resource {
  target = module.waf[0].aws_wafv2_web_acl.main
  values = {
    arn = "arn:aws:wafv2:ap-southeast-1:123456789012:regional/webacl/dbs-dev-waf/00000000-0000-0000-0000-000000000000"
  }
}

# master_user_secret là list computed: mock để rỗng làm output `[0]` lỗi; cấp giá trị giả hợp lệ.
override_resource {
  target = aws_db_instance.main
  values = {
    master_user_secret = [{
      secret_arn    = "arn:aws:secretsmanager:ap-southeast-1:123456789012:secret:rds!db-00000000-0000-0000-0000-000000000000-AbCdEf"
      kms_key_id    = "arn:aws:kms:ap-southeast-1:123456789012:key/00000000-0000-0000-0000-000000000000"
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
      ecr_repository_url         = "123456789012.dkr.ecr.ap-southeast-1.amazonaws.com/dbs-api"
      ecr_repository_arn         = "arn:aws:ecr:ap-southeast-1:123456789012:repository/dbs-api"
      alb_security_group_id      = "sg-alb"
      api_security_group_id      = "sg-api"
      api_log_group_name         = "/dbs/dev/api"
      api_log_group_arn          = "arn:aws:logs:ap-southeast-1:123456789012:log-group:/dbs/dev/api"
      cognito_user_pool_id       = "ap-southeast-1_ABCDEFGHI"
      cognito_client_id          = "abcdefghij1234567890"
      cognito_issuer             = "https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_ABCDEFGHI"
      kms_key_arn                = "arn:aws:kms:ap-southeast-1:123456789012:key/00000000-0000-0000-0000-000000000000"
      db_subnet_group_name       = "dbs-dev"
      db_security_group_id       = "sg-db"
      redis_subnet_group_name    = "dbs-dev"
      redis_security_group_id    = "sg-redis"
      redis_auth_secret_arn      = "arn:aws:secretsmanager:ap-southeast-1:123456789012:secret:dbs/dev/redis-auth-AbCdEf"
      worker_sqs_policy_arn      = "arn:aws:iam::123456789012:policy/dbs-dev-worker-sqs"
      worker_security_group_id   = "sg-worker"
      worker_log_group_name      = "/dbs/dev/worker"
      worker_log_group_arn       = "arn:aws:logs:ap-southeast-1:123456789012:log-group:/dbs/dev/worker"
      sqs_risk_queue_url         = "https://sqs.ap-southeast-1.amazonaws.com/123456789012/dbs-dev-risk-events"
      sqs_notification_queue_url = "https://sqs.ap-southeast-1.amazonaws.com/123456789012/dbs-dev-notification-events"
      # DBS-145: dashboard đọc tên DLQ từ base.
      # BL-051: alarm của session gửi vào topic SNS của base.
      alarm_topic_arn = "arn:aws:sns:ap-southeast-1:123456789012:dbs-dev-alarms"
      sqs_dlq_names = {
        risk         = "dbs-dev-risk-events-dlq"
        notification = "dbs-dev-notification-events-dlq"
      }
    }
  }
}


# TC-121-01..05: task definition của worker (ADR-13: không cổng, không healthCheck; ECS thay task khi tiến trình thoát)
# BL-417: tự co giãn api và worker theo CPU. Mặc định tắt: target vẫn có (giữ số task), không có policy.
run "autoscaling_off_by_default" {
  command = plan

  assert {
    condition     = aws_appautoscaling_target.api.min_capacity == 0 && aws_appautoscaling_target.api.max_capacity == 0
    error_message = "with desired_count 0 the api target must hold 0..0"
  }
  assert {
    condition     = aws_appautoscaling_target.worker.min_capacity == 0 && aws_appautoscaling_target.worker.max_capacity == 0
    error_message = "with worker_desired_count 0 the worker target must hold 0..0"
  }
  assert {
    condition     = length(aws_appautoscaling_policy.api_cpu) == 0 && length(aws_appautoscaling_policy.worker_cpu) == 0
    error_message = "no scaling policy while autoscaling is off"
  }
  assert {
    condition     = aws_appautoscaling_target.api.scalable_dimension == "ecs:service:DesiredCount" && aws_appautoscaling_target.api.service_namespace == "ecs"
    error_message = "api target must scale the ECS service desired count"
  }
}

run "autoscaling_off_targets_follow_desired_count" {
  command = plan

  variables {
    desired_count        = 1
    worker_desired_count = 1
  }

  assert {
    condition     = aws_appautoscaling_target.api.min_capacity == 1 && aws_appautoscaling_target.api.max_capacity == 1
    error_message = "autoscaling off: api target must be exactly desired_count (1..1)"
  }
  assert {
    condition     = aws_appautoscaling_target.worker.min_capacity == 1 && aws_appautoscaling_target.worker.max_capacity == 1
    error_message = "autoscaling off: worker target must be exactly worker_desired_count (1..1)"
  }
  assert {
    condition     = length(aws_appautoscaling_policy.api_cpu) == 0
    error_message = "no api policy while autoscaling is off"
  }
}

run "autoscaling_on" {
  command = plan

  variables {
    autoscaling_enabled  = true
    desired_count        = 2
    worker_desired_count = 1
  }

  assert {
    condition     = aws_appautoscaling_target.api.min_capacity == 2 && aws_appautoscaling_target.api.max_capacity == 4
    error_message = "api scales between desired_count (2) and api_max_count (4)"
  }
  assert {
    condition     = aws_appautoscaling_target.worker.min_capacity == 1 && aws_appautoscaling_target.worker.max_capacity == 2
    error_message = "worker scales between worker_desired_count (1) and worker_max_count (2)"
  }
  assert {
    condition = (
      aws_appautoscaling_policy.api_cpu[0].policy_type == "TargetTrackingScaling" &&
      aws_appautoscaling_policy.api_cpu[0].target_tracking_scaling_policy_configuration[0].target_value == 60 &&
      aws_appautoscaling_policy.api_cpu[0].target_tracking_scaling_policy_configuration[0].scale_out_cooldown == 60 &&
      aws_appautoscaling_policy.api_cpu[0].target_tracking_scaling_policy_configuration[0].scale_in_cooldown == 300 &&
      aws_appautoscaling_policy.api_cpu[0].target_tracking_scaling_policy_configuration[0].predefined_metric_specification[0].predefined_metric_type == "ECSServiceAverageCPUUtilization"
    )
    error_message = "api policy: target tracking on average CPU 60%, scale out after 60 s, scale in after 300 s"
  }
  assert {
    condition     = aws_appautoscaling_policy.worker_cpu[0].target_tracking_scaling_policy_configuration[0].target_value == 70
    error_message = "worker policy targets 70% CPU"
  }
}

run "autoscaling_on_service_off_stays_off" {
  command = plan

  variables {
    autoscaling_enabled  = true
    desired_count        = 0
    worker_desired_count = 0
  }

  assert {
    condition     = aws_appautoscaling_target.api.max_capacity == 0 && length(aws_appautoscaling_policy.api_cpu) == 0
    error_message = "a stopped api (desired_count 0) must not scale up"
  }
  assert {
    condition     = aws_appautoscaling_target.worker.max_capacity == 0 && length(aws_appautoscaling_policy.worker_cpu) == 0
    error_message = "a stopped worker must not scale up"
  }
}

run "autoscaling_max_never_below_min" {
  command = plan

  variables {
    autoscaling_enabled  = true
    desired_count        = 5
    worker_desired_count = 1
    api_max_count        = 4
    worker_max_count     = 2
  }

  assert {
    condition     = aws_appautoscaling_target.api.max_capacity == 5
    error_message = "max must not fall below desired_count"
  }
}

run "autoscaling_connection_budget" {
  command = plan

  variables {
    autoscaling_enabled  = true
    desired_count        = 1
    worker_desired_count = 1
    api_max_count        = 5
    worker_max_count     = 2
  }

  expect_failures = [var.worker_max_count]
}

run "autoscaling_budget_follows_db_class" {
  command = plan

  variables {
    db_instance_class    = "db.m7g.xlarge"
    autoscaling_enabled  = true
    desired_count        = 2
    worker_desired_count = 1
    api_max_count        = 16
    worker_max_count     = 2
  }

  assert {
    condition     = aws_appautoscaling_target.api.max_capacity == 16 && aws_appautoscaling_target.worker.max_capacity == 2
    error_message = "db.m7g.xlarge lets api scale to 16 tasks"
  }
}

run "autoscaling_budget_only_when_enabled" {
  command = plan

  variables {
    desired_count    = 1
    api_max_count    = 5
    worker_max_count = 2
  }

  assert {
    condition     = aws_appautoscaling_target.api.max_capacity == 1
    error_message = "the max-count budget only applies when autoscaling is on"
  }
}

run "services_ignore_desired_count_drift" {
  command = plan

  variables {
    desired_count        = 1
    worker_desired_count = 1
  }

  assert {
    condition     = aws_ecs_service.api.desired_count == 1 && aws_ecs_service.worker.desired_count == 1
    error_message = "the services are still created with desired_count"
  }
}
