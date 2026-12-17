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
      sqs_graph_queue_url        = "https://sqs.ap-southeast-2.amazonaws.com/123456789012/dbs-dev-graph-events"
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


# TC-121-01..05: task definition của worker (ADR-13: không cổng, không healthCheck; ECS thay task khi tiến trình thoát)
run "worker_task_definition" {
  command = apply

  variables {
    worker_desired_count = 1
  }

  assert {
    condition     = aws_ecs_task_definition.worker.family == "dbs-worker" && aws_ecs_task_definition.worker.cpu == "256" && aws_ecs_task_definition.worker.memory == "512" && aws_ecs_task_definition.worker.network_mode == "awsvpc"
    error_message = "dbs-worker must be a 0.25 vCPU / 0.5 GB awsvpc task (docs/03 section 13.1)"
  }

  # TC-121-01
  assert {
    condition = (
      jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].name == "worker"
      && jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].essential == true
      && !contains(keys(jsondecode(aws_ecs_task_definition.worker.container_definitions)[0]), "portMappings")
      && !contains(keys(jsondecode(aws_ecs_task_definition.worker.container_definitions)[0]), "healthCheck")
      && jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].stopTimeout >= 35
      && jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].image == "123456789012.dkr.ecr.ap-southeast-2.amazonaws.com/dbs-api:0000000000000000000000000000000000000000"
    )
    error_message = "worker container: essential, no portMappings, no healthCheck (ADR-13), stopTimeout >= 35, same image as the api"
  }

  # TC-121-02
  assert {
    condition = (
      { for e in jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].environment : e.name => e.value }["APP_ROLE"] == "worker"
      && { for e in jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].environment : e.name => e.value }["SQS_RISK_QUEUE_URL"] == "https://sqs.ap-southeast-2.amazonaws.com/123456789012/dbs-dev-risk-events"
      && { for e in jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].environment : e.name => e.value }["SQS_NOTIFICATION_QUEUE_URL"] == "https://sqs.ap-southeast-2.amazonaws.com/123456789012/dbs-dev-notification-events"
      && { for e in jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].environment : e.name => e.value }["DATABASE_SSL"] == "true"
      && { for e in jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].environment : e.name => e.value }["NODE_ENV"] == "staging"
      && { for e in jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].environment : e.name => e.value }["TRUST_PROXY_HOPS"] == "1"
    )
    error_message = "worker env: APP_ROLE=worker, both SQS queue urls from base, TLS to the database, staging, TRUST_PROXY_HOPS"
  }

  assert {
    condition = (
      toset([for e in jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].environment : e.name]) == toset([
        "NODE_ENV", "APP_ROLE", "TRUST_PROXY_HOPS", "AWS_REGION", "LOG_LEVEL", "COGNITO_USER_POOL_ID", "COGNITO_CLIENT_ID", "COGNITO_ISSUER",
        "DB_HOST", "DB_PORT", "DB_NAME", "DATABASE_SSL", "DATABASE_SSL_CA_PATH", "REDIS_HOST", "REDIS_PORT", "SQS_RISK_QUEUE_URL", "SQS_NOTIFICATION_QUEUE_URL", "RECONCILIATION_INTERVAL_MS", "RECONCILIATION_FULL_INTERVAL_MS", "OUTBOX_RELAY_IDLE_DELAY_MS", "OUTBOX_RELAY_BATCH_SIZE", "WORKER_JOBS",
      ])
    )
    error_message = "worker env must be exactly the documented set: no SQS_ENDPOINT, no PORT, no secrets in plain text"
  }

  # TC-123-05: job đối soát chạy mỗi 60 s để MISMATCH tới alarm trong 5 phút (DoD 2 của DBS-123)
  assert {
    condition     = { for e in jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].environment : e.name => e.value }["RECONCILIATION_INTERVAL_MS"] == "60000"
    error_message = "worker must run the reconciliation job every 60000 ms by default (DBS-123)"
  }

  # TC-121-03
  assert {
    condition     = aws_ecs_task_definition.worker.execution_role_arn == aws_iam_role.worker_execution.arn && aws_ecs_task_definition.worker.task_role_arn == aws_iam_role.worker_task.arn && aws_ecs_task_definition.worker.task_role_arn != aws_iam_role.task.arn && aws_ecs_task_definition.worker.execution_role_arn != aws_iam_role.execution.arn
    error_message = "worker uses its own execution and task roles, never the api ones"
  }

  # TC-121-04: secrets của task def = đúng tập GetSecretValue của execution role worker
  assert {
    condition = (
      toset([for x in jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].secrets : replace(x.valueFrom, "/:[a-z_]+::$/", "")])
      == toset(flatten([for st in jsondecode(aws_iam_role_policy.worker_read_secrets.policy).Statement : flatten([st.Resource]) if st.Action == "secretsmanager:GetSecretValue"]))
      && toset([for x in jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].secrets : x.name]) == toset(["DB_USER", "DB_PASSWORD", "REDIS_AUTH_TOKEN"])
    )
    error_message = "worker secrets must match exactly what the worker execution role may read"
  }

  # TC-121-05
  assert {
    condition = (
      jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].logConfiguration.logDriver == "awslogs"
      && jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].logConfiguration.options["awslogs-group"] == "/dbs/dev/worker"
      && jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].logConfiguration.options["awslogs-region"] == "ap-southeast-2"
      && jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].logConfiguration.options["awslogs-stream-prefix"] == "worker"
      && contains([for st in jsondecode(aws_iam_role_policy.worker_execution.policy).Statement : st.Resource if contains(flatten([st.Action]), "logs:PutLogEvents")], "arn:aws:logs:ap-southeast-2:123456789012:log-group:/dbs/dev/worker:*")
    )
    error_message = "worker logs go to /dbs/dev/worker with prefix worker, and the execution role may write exactly there"
  }
}

# BL-460: lớp đồ thị là service riêng worker-graph (WORKER_JOBS=graph) với Neo4j là container phụ chỉ nghe loopback.
# Service worker (WORKER_JOBS=core) không có Neo4j nhưng vẫn có địa chỉ hàng đồ thị để relay gửi bản sao.
run "worker_graph_service" {
  command = apply

  variables {
    worker_desired_count      = 2
    graph_enabled             = true
    graph_delayed_mark_ms     = 180000
    graph_delayed_mark_168_ms = 1260000
  }

  assert {
    condition = (
      aws_ecs_task_definition.worker_graph[0].family == "dbs-worker-graph"
      && aws_ecs_task_definition.worker_graph[0].cpu == "1024" && aws_ecs_task_definition.worker_graph[0].memory == "3072"
      && aws_ecs_service.worker_graph[0].name == "worker-graph"
      && aws_ecs_service.worker_graph[0].desired_count == 1
      && aws_ecs_service.worker_graph[0].deployment_minimum_healthy_percent == 0
      && aws_ecs_service.worker_graph[0].deployment_maximum_percent == 100
    )
    error_message = "worker-graph is one task, 1 vCPU / 3 GB by default, rolled 0%/100%"
  }

  assert {
    condition = (
      [for c in jsondecode(aws_ecs_task_definition.worker_graph[0].container_definitions) : c.name] == ["worker", "neo4j"]
      && jsondecode(aws_ecs_task_definition.worker_graph[0].container_definitions)[0].essential == true
      && jsondecode(aws_ecs_task_definition.worker_graph[0].container_definitions)[1].essential == false
      && !contains(keys(jsondecode(aws_ecs_task_definition.worker_graph[0].container_definitions)[1]), "portMappings")
      && { for e in jsondecode(aws_ecs_task_definition.worker_graph[0].container_definitions)[1].environment : e.name => e.value }["NEO4J_server_default__listen__address"] == "127.0.0.1"
    )
    error_message = "neo4j is a non-essential sidecar of worker-graph that listens on loopback only"
  }

  assert {
    condition = (
      { for e in jsondecode(aws_ecs_task_definition.worker_graph[0].container_definitions)[0].environment : e.name => e.value }["WORKER_JOBS"] == "graph"
      && { for e in jsondecode(aws_ecs_task_definition.worker_graph[0].container_definitions)[0].environment : e.name => e.value }["NEO4J_URI"] == "bolt://127.0.0.1:7687"
      && { for e in jsondecode(aws_ecs_task_definition.worker_graph[0].container_definitions)[0].environment : e.name => e.value }["GRAPH_DELAYED_MARK_MS"] == "180000"
      && { for e in jsondecode(aws_ecs_task_definition.worker_graph[0].container_definitions)[0].environment : e.name => e.value }["GRAPH_DELAYED_MARK_168_MS"] == "1260000"
      && { for e in jsondecode(aws_ecs_task_definition.worker_graph[0].container_definitions)[0].environment : e.name => e.value }["NEO4J_READ_TIMEOUT_MS"] == "10000"
    )
    error_message = "worker-graph runs only the graph job, with the sidecar, the configured marks and the Neo4j read timeout"
  }

  # Joi bắt buộc cả hai URL hàng đợi cho mọi APP_ROLE=worker, kể cả task không đọc chúng.
  assert {
    condition = (
      { for e in jsondecode(aws_ecs_task_definition.worker_graph[0].container_definitions)[0].environment : e.name => e.value }["APP_ROLE"] == "worker"
      && contains(keys({ for e in jsondecode(aws_ecs_task_definition.worker_graph[0].container_definitions)[0].environment : e.name => e.value }), "SQS_RISK_QUEUE_URL")
      && contains(keys({ for e in jsondecode(aws_ecs_task_definition.worker_graph[0].container_definitions)[0].environment : e.name => e.value }), "SQS_NOTIFICATION_QUEUE_URL")
    )
    error_message = "worker-graph still gets the risk and notification queue URLs, or the app refuses to boot"
  }

  assert {
    condition = (
      { for e in jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].environment : e.name => e.value }["WORKER_JOBS"] == "core"
      && [for c in jsondecode(aws_ecs_task_definition.worker.container_definitions) : c.name] == ["worker"]
      && !contains(keys({ for e in jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].environment : e.name => e.value }), "NEO4J_URI")
    )
    error_message = "the worker service runs the core job only and has no Neo4j"
  }

  # Relay là job core; không có biến này thì đồ thị không nhận cạnh mới và không có lỗi nào báo.
  assert {
    condition     = { for e in jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].environment : e.name => e.value }["SQS_GRAPH_QUEUE_URL"] == "https://sqs.ap-southeast-2.amazonaws.com/123456789012/dbs-dev-graph-events"
    error_message = "the core worker keeps SQS_GRAPH_QUEUE_URL so the outbox relay keeps copying transfers to the graph queue"
  }
}

run "worker_without_graph_has_no_graph_service" {
  command = plan

  variables {
    worker_desired_count = 1
  }

  assert {
    condition = (
      length(aws_ecs_service.worker_graph) == 0
      && length(aws_ecs_task_definition.worker_graph) == 0
      && !contains(keys({ for e in jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].environment : e.name => e.value }), "SQS_GRAPH_QUEUE_URL")
    )
    error_message = "without graph_enabled there is no worker-graph and the worker has no graph queue"
  }
}

# Cỡ worker-graph cho đợt đo tải bản 2 (ADR-20, BL-460): 4 vCPU / 12 GB, Neo4j heap 4g và page cache 2g.
run "worker_graph_xlarge_profile" {
  command = apply

  variables {
    worker_desired_count = 2
    graph_enabled        = true
    worker_graph_profile = "xlarge"
  }

  assert {
    condition     = aws_ecs_task_definition.worker_graph[0].cpu == "4096" && aws_ecs_task_definition.worker_graph[0].memory == "12288"
    error_message = "the xlarge profile is 4 vCPU / 12 GB"
  }

  assert {
    condition = (
      { for e in jsondecode(aws_ecs_task_definition.worker_graph[0].container_definitions)[1].environment : e.name => e.value }["NEO4J_server_memory_heap_max__size"] == "4g"
      && { for e in jsondecode(aws_ecs_task_definition.worker_graph[0].container_definitions)[1].environment : e.name => e.value }["NEO4J_server_memory_pagecache_size"] == "2g"
    )
    error_message = "neo4j gets 4g heap and 2g page cache with the xlarge profile"
  }
}

run "worker_graph_profile_rejects_unknown" {
  command = plan

  variables {
    graph_enabled        = true
    worker_graph_profile = "huge"
  }

  expect_failures = [var.worker_graph_profile]
}

# Sau khi tách, worker core co giãn được cả khi graph bật; worker-graph không co giãn (một task).
run "graph_allows_core_autoscaling" {
  command = plan

  variables {
    desired_count        = 1
    api_max_count        = 1
    worker_desired_count = 2
    worker_max_count     = 4
    graph_enabled        = true
    autoscaling_enabled  = true
  }

  assert {
    condition     = aws_appautoscaling_target.worker.min_capacity == 2 && aws_appautoscaling_target.worker.max_capacity == 4
    error_message = "the core worker scales 2..4 while the graph layer is on (1 api + 4 worker + 1 worker-graph = 6, the micro cap)"
  }
}

# Trần kết nối RDS tính thêm một task worker-graph (docs/03 mục 13.2).
run "graph_task_counts_toward_db_cap" {
  command = plan

  variables {
    db_instance_class    = "db.t4g.micro"
    desired_count        = 2
    worker_desired_count = 4
    graph_enabled        = true
  }

  expect_failures = [var.worker_desired_count]
}

# TC-121-06: service worker
run "worker_service" {
  command = apply

  variables {
    worker_desired_count = 1
  }

  assert {
    condition = (
      aws_ecs_service.worker.name == "worker"
      && aws_ecs_service.worker.cluster == aws_ecs_cluster.main.id
      && aws_ecs_service.worker.launch_type == "FARGATE"
      && aws_ecs_service.worker.desired_count == 1
      && aws_ecs_service.worker.task_definition == aws_ecs_task_definition.worker.arn
      && aws_ecs_service.worker.propagate_tags == "TASK_DEFINITION"
    )
    error_message = "worker service: FARGATE in the dbs-dev cluster on the dbs-worker task definition, tags propagated"
  }

  assert {
    condition     = length(aws_ecs_service.worker.load_balancer) == 0 && aws_ecs_service.worker.health_check_grace_period_seconds == null
    error_message = "worker has no load balancer and no health check grace period (ADR-13)"
  }

  assert {
    condition     = one(aws_ecs_service.worker.network_configuration).security_groups == toset(["sg-worker"]) && one(aws_ecs_service.worker.network_configuration).assign_public_ip == true && one(aws_ecs_service.worker.network_configuration).subnets == toset(["subnet-pub-a", "subnet-pub-b"])
    error_message = "worker runs in the public subnets (no NAT, ADR-10) with the worker security group only"
  }

  assert {
    condition     = one(aws_ecs_service.worker.deployment_circuit_breaker).enable == true && one(aws_ecs_service.worker.deployment_circuit_breaker).rollback == true && aws_ecs_service.worker.deployment_minimum_healthy_percent == 0 && aws_ecs_service.worker.deployment_maximum_percent == 100
    error_message = "worker deploys with the circuit breaker and never two workers at once (100% max)"
  }

  assert {
    condition     = output.worker_service_name == "worker" && output.worker_task_definition_arn == aws_ecs_task_definition.worker.arn
    error_message = "outputs worker_service_name and worker_task_definition_arn"
  }
}

# TC-121-07: tắt/bật worker không đụng api
run "worker_off_api_unchanged" {
  command = apply

  variables {
    desired_count        = 1
    worker_desired_count = 0
  }

  assert {
    # BL-417: số task nằm ở scalable target; service chỉ dùng desired_count lúc tạo.
    condition     = aws_appautoscaling_target.worker.max_capacity == 0 && aws_appautoscaling_target.api.min_capacity == 1 && aws_appautoscaling_target.api.max_capacity == 1
    error_message = "worker off must not change the api desired count"
  }
}

run "worker_on_api_unchanged" {
  command = apply

  variables {
    desired_count        = 1
    worker_desired_count = 1
  }

  assert {
    condition     = aws_appautoscaling_target.worker.min_capacity == 1 && aws_appautoscaling_target.api.min_capacity == 1 && aws_appautoscaling_target.api.max_capacity == 1 && aws_ecs_service.api.task_definition == aws_ecs_task_definition.api.arn
    error_message = "worker on must not change the api service or its task definition"
  }
}

# TC-121-08: trần số task (74 kết nối dùng được: tổng task × 10 + 5)
run "worker_default_is_zero" {
  command = plan

  assert {
    condition     = var.worker_desired_count == 0
    error_message = "worker_desired_count defaults to 0"
  }
}

run "rejects_five_workers" {
  command = plan

  variables {
    worker_desired_count = 5
  }

  expect_failures = [var.worker_desired_count]
}

run "rejects_total_above_six" {
  command = plan

  variables {
    desired_count        = 6
    worker_desired_count = 1
  }

  expect_failures = [var.worker_desired_count]
}

run "accepts_five_plus_one" {
  command = plan

  variables {
    desired_count        = 5
    worker_desired_count = 1
  }

  assert {
    condition     = aws_ecs_service.worker.desired_count == 1
    error_message = "5 api + 1 worker is within the limit"
  }
}

# Trần số task theo cỡ RDS (db_capacity.tf): micro 6, small 17, m7g.large 19, m7g.xlarge 39.
run "task_cap_micro_is_six" {
  command = plan

  assert {
    condition     = output.db_task_cap == 6
    error_message = "db.t4g.micro keeps the old cap of 6 tasks ((74 - 5) / 10)"
  }

  assert {
    condition     = length([for p in aws_db_parameter_group.postgres17.parameter : p if p.name == "max_connections"]) == 0
    error_message = "measured classes keep the AWS default max_connections"
  }
}

run "task_cap_small_is_seventeen" {
  command = plan

  variables {
    db_instance_class    = "db.t4g.small"
    desired_count        = 15
    worker_desired_count = 2
  }

  assert {
    condition     = output.db_task_cap == 17
    error_message = "db.t4g.small (181 measured, 176 usable) allows 17 tasks"
  }

  assert {
    condition     = aws_appautoscaling_target.worker.min_capacity == 2
    error_message = "the worker scalable target follows worker_desired_count (the service ignores desired_count after creation, BL-417)"
  }
}

run "task_cap_xlarge_accepts_cap" {
  command = plan

  variables {
    db_instance_class    = "db.m7g.xlarge"
    desired_count        = 37
    worker_desired_count = 2
  }

  assert {
    condition     = output.db_task_cap == 39
    error_message = "db.m7g.xlarge (max_connections 400, 395 usable) allows 39 tasks"
  }

  assert {
    condition     = aws_appautoscaling_target.worker.min_capacity == 2
    error_message = "the worker scalable target follows worker_desired_count (the service ignores desired_count after creation, BL-417)"
  }

  assert {
    condition     = anytrue([for p in aws_db_parameter_group.postgres17.parameter : p.name == "max_connections" && p.value == "400" && p.apply_method == "pending-reboot"])
    error_message = "db.m7g.xlarge pins max_connections = 400 in the parameter group"
  }
}

run "task_cap_xlarge_rejects_above_cap" {
  command = plan

  variables {
    db_instance_class    = "db.m7g.xlarge"
    desired_count        = 38
    worker_desired_count = 2
  }

  expect_failures = [var.worker_desired_count]
}

run "task_cap_large_rejects_above_cap" {
  command = plan

  variables {
    db_instance_class    = "db.m7g.large"
    desired_count        = 18
    worker_desired_count = 2
  }

  expect_failures = [var.worker_desired_count]
}

run "task_cap_large_pins_two_hundred" {
  command = plan

  variables {
    db_instance_class    = "db.m7g.large"
    desired_count        = 17
    worker_desired_count = 2
  }

  assert {
    condition     = output.db_task_cap == 19 && anytrue([for p in aws_db_parameter_group.postgres17.parameter : p.name == "max_connections" && p.value == "200"])
    error_message = "db.m7g.large pins max_connections = 200 and allows 19 tasks"
  }
}

run "api_above_micro_cap_rejected" {
  command = plan

  variables {
    desired_count = 7
  }

  expect_failures = [var.desired_count]
}

run "unknown_db_class_rejected" {
  command = plan

  variables {
    db_instance_class = "db.r7g.large"
  }

  expect_failures = [var.db_instance_class]
}

# Chấm điểm chỉ bằng 6 luật: worker không còn biến, secret hay quyền nào cho dịch vụ AI bên ngoài.
run "worker_has_no_external_ai" {
  command = apply

  assert {
    condition = alltrue([
      for e in jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].environment : !startswith(e.name, "RISK_AI_")
    ]) && !contains([for x in jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].secrets : x.name], "OPENAI_API_KEY")
    error_message = "the worker must carry no RISK_AI_* variable and no OPENAI_API_KEY secret"
  }
}

# TC-123-06: chu kỳ đối soát chỉ nhận 10 s đến 300 s (trần 300 s = mặc định của ứng dụng; dưới 10 s tải DB vô ích)
run "rejects_reconciliation_interval_above_five_minutes" {
  command = plan
  variables {
    reconciliation_interval_ms = 301000
  }
  expect_failures = [var.reconciliation_interval_ms]
}

run "rejects_reconciliation_interval_below_ten_seconds" {
  command = plan
  variables {
    reconciliation_interval_ms = 5000
  }
  expect_failures = [var.reconciliation_interval_ms]
}

# DBS-175: poll và lô của relay. Mặc định giữ nguyên giá trị code vẫn dùng; đổi được, ngoài khoảng bị từ chối.
run "relay_defaults_unchanged" {
  command = apply

  variables {
    worker_desired_count = 1
  }

  assert {
    condition = (
      { for e in jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].environment : e.name => e.value }["OUTBOX_RELAY_IDLE_DELAY_MS"] == "500"
      && { for e in jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].environment : e.name => e.value }["OUTBOX_RELAY_BATCH_SIZE"] == "100"
    )
    error_message = "TC-175-05: without the variables the worker keeps the relay at 500 ms and 100 events (ADR-03)"
  }
}

run "relay_tuned_values_reach_the_worker_only" {
  command = apply

  variables {
    worker_desired_count = 1
    relay_idle_delay_ms  = 100
    relay_batch_size     = 25
  }

  assert {
    condition = (
      { for e in jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].environment : e.name => e.value }["OUTBOX_RELAY_IDLE_DELAY_MS"] == "100"
      && { for e in jsondecode(aws_ecs_task_definition.worker.container_definitions)[0].environment : e.name => e.value }["OUTBOX_RELAY_BATCH_SIZE"] == "25"
    )
    error_message = "TC-175-06: relay_idle_delay_ms and relay_batch_size must reach the worker task definition"
  }

  assert {
    condition     = !strcontains(aws_ecs_task_definition.api.container_definitions, "OUTBOX_RELAY")
    error_message = "TC-175-06: the relay runs in the worker; the api task definition must not carry its tuning"
  }
}

run "relay_rejects_idle_delay_below_50" {
  command = plan

  variables {
    relay_idle_delay_ms = 49
  }

  expect_failures = [var.relay_idle_delay_ms]
}

run "relay_rejects_idle_delay_above_1000" {
  command = plan

  variables {
    relay_idle_delay_ms = 1001
  }

  expect_failures = [var.relay_idle_delay_ms]
}

run "relay_rejects_fractional_idle_delay" {
  command = plan

  variables {
    relay_idle_delay_ms = 250.5
  }

  expect_failures = [var.relay_idle_delay_ms]
}

run "relay_rejects_batch_zero" {
  command = plan

  variables {
    relay_batch_size = 0
  }

  expect_failures = [var.relay_batch_size]
}

run "relay_rejects_batch_above_500" {
  command = plan

  variables {
    relay_batch_size = 501
  }

  expect_failures = [var.relay_batch_size]
}

run "relay_accepts_the_bounds" {
  command = plan

  variables {
    relay_idle_delay_ms = 1000
    relay_batch_size    = 500
  }

  assert {
    condition     = var.relay_idle_delay_ms == 1000 && var.relay_batch_size == 500
    error_message = "TC-175-07: 1000 ms and 500 events are inside the bounds"
  }
}

run "relay_accepts_the_lower_bounds" {
  command = plan

  variables {
    relay_idle_delay_ms = 50
    relay_batch_size    = 1
  }

  assert {
    condition     = var.relay_idle_delay_ms == 50 && var.relay_batch_size == 1
    error_message = "TC-175-07: 50 ms and 1 event are inside the bounds"
  }
}

run "relay_rejects_fractional_batch" {
  command = plan

  variables {
    relay_batch_size = 25.5
  }

  expect_failures = [var.relay_batch_size]
}

# Đo fan-in 2026-11-29: trần worker nâng 2 → 4 (docs/03 §13.1), vẫn nằm trong trần kết nối theo cỡ RDS.
run "accepts_four_workers_on_xlarge" {
  command = plan

  variables {
    db_instance_class    = "db.m7g.xlarge"
    desired_count        = 6
    worker_desired_count = 4
  }

  assert {
    condition     = aws_appautoscaling_target.worker.min_capacity == 4
    error_message = "4 workers are allowed when the RDS class has room"
  }
}

run "four_workers_still_count_toward_micro_cap" {
  command = plan

  variables {
    desired_count        = 3
    worker_desired_count = 4
  }

  expect_failures = [var.worker_desired_count]
}
