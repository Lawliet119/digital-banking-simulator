# DBS-121: service worker (APP_ROLE=worker) trên ECS, cùng image và cluster với api (ADR-13). Thuộc nhóm «xóa hằng
# ngày» (stack session). Log group và security group nằm ở `base` (worker.tf của base).
#
# Sức khỏe (ADR-13, docs/03 §13.3, Dockerfile cố ý không có HEALTHCHECK): worker không có cổng HTTP, nên không có
# healthCheck của container và không có load balancer. Container `essential`: tiến trình thoát (lỗi khởi động ra
# exit 1 ở main.ts, hoặc bị kill) thì ECS chạy task mới. Worker treo phát hiện qua alarm tuổi outbox và tuổi
# message (BL-161), không qua ECS.

variable "worker_desired_count" {
  description = "Số task worker. Mặc định 0 (như api: chưa chạy được khi thiếu DB, Valkey, image). Tối đa 4 (docs/03 mục 13.1; nâng từ 2 sau đo fan-in 2026-11-29: 2 worker 100% CPU, tồn 32 nghìn quyết định); tổng với api không quá trần theo cỡ RDS (db_capacity.tf: micro 6, số task × 10 + 5 ≤ kết nối dùng được, docs/03 mục 13.2)."
  type        = number
  default     = 0

  validation {
    condition     = var.worker_desired_count >= 0 && var.worker_desired_count <= 4
    error_message = "worker_desired_count must be between 0 and 4 (docs/03 section 13.1)."
  }

  validation {
    condition     = var.desired_count + var.worker_desired_count <= local.db_task_cap
    error_message = "desired_count + worker_desired_count must not exceed the task cap of db_instance_class (connection pool limit, db_capacity.tf, docs/03 section 13.2)."
  }
}

# DBS-123: chu kỳ job đối soát sổ cái. Mặc định của ứng dụng là 300 s: lệch xảy ra ngay sau một lần chạy thì lần chạy
# kế tới sau 300 s, cộng ≤ 60 s ghi metric và chu kỳ đánh giá alarm, vượt 5 phút của DoD. 60 s: ≤ 60 + 60 + 60 s. Mỗi lần
# chạy là một truy vấn đọc đọc toàn bộ ledger_entries; dev chỉ vài nghìn dòng nên chấp nhận được, production đặt lại.
variable "reconciliation_interval_ms" {
  description = "Chu kỳ job đối soát sổ cái của worker (RECONCILIATION_INTERVAL_MS). 10 s đến 300 s; 300 s là mặc định của ứng dụng và làm alarm trễ hơn 5 phút."
  type        = number
  default     = 60000

  validation {
    condition     = var.reconciliation_interval_ms >= 10000 && var.reconciliation_interval_ms <= 300000
    error_message = "reconciliation_interval_ms must be between 10000 and 300000 (DBS-123: the alarm must fire within 5 minutes)."
  }
}

# DBS-175: chu kỳ poll khi rảnh và cỡ lô của outbox relay (chạy trong worker). Mặc định là giá trị code vẫn dùng (500 ms, 100 sự kiện):
# không đặt thì hành vi không đổi. Mỗi lần đổi là một lần triển khai lại worker (task definition mới); số đo ở
# docs/components/load-tests/06-ket-qua-thoi-gian-toi-co-2026-11-22.md.
variable "relay_idle_delay_ms" {
  description = "Chu kỳ poll của outbox relay khi lô chưa đầy (OUTBOX_RELAY_IDLE_DELAY_MS). 50 đến 1000 ms (ADR-03: poll ≤ 1 giây); 500 là mặc định của ứng dụng."
  type        = number
  default     = 500

  validation {
    condition     = var.relay_idle_delay_ms >= 50 && var.relay_idle_delay_ms <= 1000 && var.relay_idle_delay_ms == floor(var.relay_idle_delay_ms)
    error_message = "relay_idle_delay_ms must be an integer between 50 and 1000 (DBS-175, validation.schema.ts)."
  }
}

variable "relay_batch_size" {
  description = "Số sự kiện tối đa mỗi lô của outbox relay (OUTBOX_RELAY_BATCH_SIZE). 1 đến 500; 100 là mặc định của ứng dụng (ADR-03)."
  type        = number
  default     = 100

  validation {
    condition     = var.relay_batch_size >= 1 && var.relay_batch_size <= 500 && var.relay_batch_size == floor(var.relay_batch_size)
    error_message = "relay_batch_size must be an integer between 1 and 500 (DBS-175, validation.schema.ts)."
  }
}

# Lớp đồ thị chống gian lận: Neo4j chạy thành container phụ trong chính task worker và chỉ nghe 127.0.0.1, nên không cần
# security group, service discovery hay mật khẩu. Không có volume: worker tự nạp lại đồ thị từ PostgreSQL khi Neo4j trống
# (graph-sync.consumer.ts). Mỗi task worker có một đồ thị riêng, nên chỉ đúng khi có tối đa một worker.
variable "neo4j_read_timeout_ms" {
  type        = number
  default     = 10000
  description = "BL-458: thời gian tối đa của một truy vấn đọc Neo4j (đặc trưng đồ thị, luật cảnh báo); quá thì Neo4j dừng nó, giao dịch đó vào backoff thay vì giữ cả vòng chấm lại."

  validation {
    condition     = var.neo4j_read_timeout_ms >= 100 && var.neo4j_read_timeout_ms <= 600000
    error_message = "neo4j_read_timeout_ms must be 100..600000 (same bounds as NEO4J_READ_TIMEOUT_MS)."
  }
}

variable "graph_enabled" {
  description = "Chạy Neo4j cạnh worker và bật đồng bộ đồ thị, cảnh báo đồ thị, cờ ML sau giao dịch. Cần worker_desired_count ≤ 1 và tắt tự co giãn."
  type        = bool
  default     = false

  validation {
    condition     = !var.graph_enabled || (var.worker_desired_count <= 1 && !var.autoscaling_enabled)
    error_message = "graph_enabled needs worker_desired_count <= 1 and autoscaling_enabled = false (each worker task has its own graph)."
  }
}

variable "graph_delayed_mark_ms" {
  description = "Tuổi giao dịch khi ML chấm lại bằng đồ thị (GRAPH_DELAYED_MARK_MS). Mặc định 24 giờ; rút ngắn chỉ để demo, ứng dụng từ chối ở production."
  type        = number
  default     = 86400000

  validation {
    condition     = var.graph_delayed_mark_ms >= 60000 && var.graph_delayed_mark_ms <= 86400000
    error_message = "graph_delayed_mark_ms must be between 60000 and 86400000."
  }
}

variable "graph_delayed_mark_168_ms" {
  description = "Tuổi giao dịch khi model ba mốc chấm lại ở mốc 168 giờ (GRAPH_DELAYED_MARK_168_MS). Mặc định 7 ngày; rút ngắn chỉ để demo, ứng dụng từ chối ở production."
  type        = number
  default     = 604800000

  validation {
    condition     = var.graph_delayed_mark_168_ms >= 60000 && var.graph_delayed_mark_168_ms <= 604800000
    error_message = "graph_delayed_mark_168_ms must be between 60000 and 604800000."
  }
}

variable "worker_graph_profile" {
  description = "Cỡ task worker khi graph_enabled: \"standard\" (1 vCPU / 3 GB, Neo4j heap 512m, mặc định) hoặc \"large\" (2 vCPU / 6 GB, Neo4j heap 2g và page cache 1g, cho đợt đo tải có chấm lại ba mốc, ADR-20). Neo4j và worker chung một task nên phải tăng cùng nhau."
  type        = string
  default     = "standard"

  validation {
    condition     = contains(["standard", "large"], var.worker_graph_profile)
    error_message = "worker_graph_profile must be standard or large."
  }
}

locals {
  worker_graph_profiles = {
    standard = { cpu = "1024", memory = "3072", heap = "512m", pagecache = "256m" }
    large    = { cpu = "2048", memory = "6144", heap = "2g", pagecache = "1g" }
  }
  worker_graph_size = local.worker_graph_profiles[var.worker_graph_profile]

  worker_graph_environment = var.graph_enabled ? [
    { name = "SQS_GRAPH_QUEUE_URL", value = local.base.sqs_graph_queue_url },
    { name = "NEO4J_URI", value = "bolt://127.0.0.1:7687" },
    # Neo4j tắt xác thực (chỉ nghe loopback); ứng dụng bắt buộc có một giá trị.
    { name = "NEO4J_PASSWORD", value = "loopback-no-auth" },
    { name = "GRAPH_DELAYED_MARK_MS", value = tostring(var.graph_delayed_mark_ms) },
    { name = "GRAPH_DELAYED_MARK_168_MS", value = tostring(var.graph_delayed_mark_168_ms) },
    { name = "NEO4J_READ_TIMEOUT_MS", value = tostring(var.neo4j_read_timeout_ms) },
  ] : []

  worker_graph_containers = var.graph_enabled ? [{
    name  = "neo4j"
    image = "public.ecr.aws/docker/library/neo4j:5.26.0-community"
    # Không essential: Neo4j chết thì worker vẫn chấm điểm, ghi có và thông báo; ECS khởi động lại riêng container này.
    essential     = false
    restartPolicy = { enabled = true }
    environment = [
      { name = "NEO4J_AUTH", value = "none" },
      { name = "NEO4J_server_default__listen__address", value = "127.0.0.1" },
      { name = "NEO4J_server_memory_heap_initial__size", value = local.worker_graph_size.heap },
      { name = "NEO4J_server_memory_heap_max__size", value = local.worker_graph_size.heap },
      { name = "NEO4J_server_memory_pagecache_size", value = local.worker_graph_size.pagecache },
    ]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = local.base.worker_log_group_name
        "awslogs-region"        = var.region
        "awslogs-stream-prefix" = "neo4j"
      }
    }
  }] : []
}

# Biến môi trường không bí mật. TRUST_PROXY_HOPS và COGNITO_* chỉ để qua kiểm tra cấu hình (validation.schema.ts bắt
# buộc ở staging/production với mọi role), worker không có HTTP. Không đặt SQS_ENDPOINT (AWS thật) và không có PORT.
# DB_USER, DB_PASSWORD (role dbs_worker, BL-103), REDIS_AUTH_TOKEN đi qua `secrets`; ECS đọc bằng execution role
# worker (iam.tf).
resource "aws_ecs_task_definition" "worker" {
  family                   = "dbs-worker"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.graph_enabled ? local.worker_graph_size.cpu : "256"
  memory                   = var.graph_enabled ? local.worker_graph_size.memory : "512"
  execution_role_arn       = aws_iam_role.worker_execution.arn
  task_role_arn            = aws_iam_role.worker_task.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode(concat([{
    name      = "worker"
    image     = "${local.base.ecr_repository_url}:${var.image_tag}"
    essential = true

    # Một lô relay có thể tới 25 s (BL-182); mặc định 30 s không chừa chỗ cho consumer đang xử lý.
    stopTimeout = 60

    environment = concat([
      { name = "NODE_ENV", value = var.node_env },
      { name = "APP_ROLE", value = "worker" },
      { name = "TRUST_PROXY_HOPS", value = "1" },
      { name = "AWS_REGION", value = var.region },
      { name = "LOG_LEVEL", value = "log" },
      { name = "COGNITO_USER_POOL_ID", value = local.base.cognito_user_pool_id },
      { name = "COGNITO_CLIENT_ID", value = local.base.cognito_client_id },
      { name = "COGNITO_ISSUER", value = local.base.cognito_issuer },
      { name = "DB_HOST", value = aws_db_instance.main.address },
      { name = "DB_PORT", value = "5432" },
      { name = "DB_NAME", value = "dbs" },
      { name = "DATABASE_SSL", value = "true" },
      { name = "DATABASE_SSL_CA_PATH", value = "/etc/ssl/rds/global-bundle.pem" },
      { name = "REDIS_HOST", value = aws_elasticache_replication_group.main.primary_endpoint_address },
      { name = "REDIS_PORT", value = "6379" },
      # BL-114: URL hai queue từ output của base (DBS-73).
      { name = "SQS_RISK_QUEUE_URL", value = local.base.sqs_risk_queue_url },
      { name = "SQS_NOTIFICATION_QUEUE_URL", value = local.base.sqs_notification_queue_url },
      # DBS-123: job đối soát mỗi 60 s để MISMATCH tới alarm trong 5 phút.
      { name = "RECONCILIATION_INTERVAL_MS", value = tostring(var.reconciliation_interval_ms) },
      # DBS-175: poll và lô của relay.
      { name = "OUTBOX_RELAY_IDLE_DELAY_MS", value = tostring(var.relay_idle_delay_ms) },
      { name = "OUTBOX_RELAY_BATCH_SIZE", value = tostring(var.relay_batch_size) },
    ], local.worker_graph_environment)

    secrets = [
      { name = "DB_USER", valueFrom = "${aws_secretsmanager_secret.db_role["worker"].arn}:username::" },
      { name = "DB_PASSWORD", valueFrom = "${aws_secretsmanager_secret.db_role["worker"].arn}:password::" },
      { name = "REDIS_AUTH_TOKEN", valueFrom = local.base.redis_auth_secret_arn },
    ]

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = local.base.worker_log_group_name
        "awslogs-region"        = var.region
        "awslogs-stream-prefix" = "worker"
      }
    }
  }], local.worker_graph_containers))

  depends_on = [aws_secretsmanager_secret_version.db_role]
}

# BL-248: deploy.sh đăng ký revision mới của dbs-worker (chỉ đổi image) và đổi task_definition của service này sau khi
# api đã khỏe, như với api (ecs.tf); Terraform không kéo về revision cũ nên có ignore_changes. Lần dựng phiên đầu vẫn
# theo `image_tag`. Lăn 0%/100%: không bao giờ hai worker song song nhân đôi kết nối; khoảng trống xử lý ngắn chấp nhận
# được vì outbox giữ sự kiện (ADR-03).
resource "aws_ecs_service" "worker" {
  name                               = "worker"
  cluster                            = aws_ecs_cluster.main.id
  task_definition                    = aws_ecs_task_definition.worker.arn
  desired_count                      = var.worker_desired_count
  launch_type                        = "FARGATE"
  propagate_tags                     = "TASK_DEFINITION"
  deployment_minimum_healthy_percent = 0
  deployment_maximum_percent         = 100

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = local.base.public_subnet_ids
    security_groups  = [local.base.worker_security_group_id]
    assign_public_ip = true
  }

  lifecycle {
    # BL-417: sau lần tạo, số task do scalable target giữ (autoscaling.tf: min = worker_desired_count).
    ignore_changes = [task_definition, desired_count]
  }
}

output "worker_service_name" {
  value = aws_ecs_service.worker.name
}

output "worker_task_definition_arn" {
  value = aws_ecs_task_definition.worker.arn
}
