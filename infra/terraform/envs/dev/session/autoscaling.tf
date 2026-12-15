# BL-417: tự co giãn số task api và worker theo CPU (Application Auto Scaling, target tracking).
#
# Ai giữ số task. Mỗi service luôn có một scalable target, kể cả khi tắt tự co giãn:
#   min = desired_count (api) hoặc worker_desired_count (worker)
#   max = min khi tắt; khi bật là api_max_count / worker_max_count (không thấp hơn min)
# Application Auto Scaling đưa số task về trong [min, max] mỗi khi target đổi, nên `apply -var desired_count=1`
# vẫn bật service như trước (docs/runbooks/demo-checklist.md bước 1d) và `desired_count=0` vẫn tắt hết. Service
# vì thế bỏ qua `desired_count` sau lần tạo (`ignore_changes` ở ecs.tf, worker.tf): nếu không, mỗi `apply` giữa lúc
# tải cao sẽ kéo số task về `desired_count` rồi bộ co giãn lại đẩy lên, hai bên giành nhau.
#
# Trần kết nối. (api tối đa + worker tối đa) × DATABASE_POOL_MAX (10) + 5 ≤ kết nối dùng được của RDS: tổng hai trần
# không quá trần số task theo cỡ RDS (db_capacity.tf; micro 6), đúng như ràng buộc của desired_count (docs/03 mục 13.2).
# Lúc deploy ECS không vượt số task hiện tại (`deployment_maximum_percent = 100`, BL-234), nên trần vẫn giữ khi đang lăn
# bản mới.
#
# Vì sao CPU. Số đo DBS-166..29/11 (docs/components/load-tests/08 §3.3): ở 240 RPS hai task api 0,5 vCPU chạm 100% CPU
# rồi sập; ở 180 RPS worker 0,25 vCPU 87–94% và quyết định chấm điểm trễ tới 16 giây. Cả hai là nút thắt CPU. RDS cũng
# lên 73–81% ở 180 RPS nên thêm task api không đẩy được điểm gãy vô hạn: phải đo lại sau khi bật.
#
# Đích. api 60%: còn đủ khoảng trống cho một đợt tăng trong lúc chờ task mới (khởi động và health check ≈ 60–90 giây).
# worker 70%: worker không nằm trên đường trả lời người dùng, cho chạy nóng hơn. Tăng nhanh (cooldown 60 giây), giảm
# chậm (300 giây) để không dao động khi tải lên xuống theo phút.

variable "autoscaling_enabled" {
  description = "Bật tự co giãn api và worker theo CPU (BL-417). Tắt: số task đúng bằng desired_count và worker_desired_count."
  type        = bool
  default     = false
}

variable "api_max_count" {
  description = "Số task api tối đa khi bật tự co giãn (1..trần theo cỡ RDS). Tổng với worker_max_count không quá trần số task (db_capacity.tf; micro 6)."
  type        = number
  default     = 4

  validation {
    condition     = var.api_max_count >= 1 && var.api_max_count <= local.db_task_cap
    error_message = "api_max_count must be between 1 and the task cap of db_instance_class (connection pool limit, db_capacity.tf, docs/03 section 13.2)."
  }
}

variable "worker_max_count" {
  description = "Số task worker tối đa khi bật tự co giãn (1..4, docs/03 mục 13.1). Tổng với api_max_count không quá trần số task (db_capacity.tf)."
  type        = number
  default     = 2

  validation {
    condition     = var.worker_max_count >= 1 && var.worker_max_count <= 4
    error_message = "worker_max_count must be between 1 and 4 (docs/03 section 13.1)."
  }

  validation {
    condition     = !var.autoscaling_enabled || var.api_max_count + var.worker_max_count + local.worker_graph_count <= local.db_task_cap
    error_message = "api_max_count + worker_max_count (+ 1 worker-graph task when graph_enabled) must not exceed the task cap of db_instance_class when autoscaling is enabled (connection pool limit, db_capacity.tf, docs/03 section 13.2)."
  }
}

variable "api_cpu_target" {
  description = "CPU trung bình (%) mà bộ co giãn giữ cho service api."
  type        = number
  default     = 60

  validation {
    condition     = var.api_cpu_target >= 20 && var.api_cpu_target <= 90
    error_message = "api_cpu_target must be between 20 and 90."
  }
}

variable "worker_cpu_target" {
  description = "CPU trung bình (%) mà bộ co giãn giữ cho service worker."
  type        = number
  default     = 70

  validation {
    condition     = var.worker_cpu_target >= 20 && var.worker_cpu_target <= 90
    error_message = "worker_cpu_target must be between 20 and 90."
  }
}

locals {
  # Service tắt (0 task) thì không co giãn: max = min = 0.
  api_autoscaling    = var.autoscaling_enabled && var.desired_count > 0
  worker_autoscaling = var.autoscaling_enabled && var.worker_desired_count > 0
  api_max_tasks      = local.api_autoscaling ? max(var.api_max_count, var.desired_count) : var.desired_count
  worker_max_tasks   = local.worker_autoscaling ? max(var.worker_max_count, var.worker_desired_count) : var.worker_desired_count
}

resource "aws_appautoscaling_target" "api" {
  service_namespace  = "ecs"
  scalable_dimension = "ecs:service:DesiredCount"
  resource_id        = "service/${aws_ecs_cluster.main.name}/${aws_ecs_service.api.name}"
  min_capacity       = var.desired_count
  max_capacity       = local.api_max_tasks
}

resource "aws_appautoscaling_policy" "api_cpu" {
  count = local.api_autoscaling ? 1 : 0

  name               = "dbs-dev-api-cpu"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = aws_appautoscaling_target.api.service_namespace
  scalable_dimension = aws_appautoscaling_target.api.scalable_dimension
  resource_id        = aws_appautoscaling_target.api.resource_id

  target_tracking_scaling_policy_configuration {
    target_value       = var.api_cpu_target
    scale_out_cooldown = 60
    scale_in_cooldown  = 300

    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
  }
}

resource "aws_appautoscaling_target" "worker" {
  service_namespace  = "ecs"
  scalable_dimension = "ecs:service:DesiredCount"
  resource_id        = "service/${aws_ecs_cluster.main.name}/${aws_ecs_service.worker.name}"
  min_capacity       = var.worker_desired_count
  max_capacity       = local.worker_max_tasks
}

resource "aws_appautoscaling_policy" "worker_cpu" {
  count = local.worker_autoscaling ? 1 : 0

  name               = "dbs-dev-worker-cpu"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = aws_appautoscaling_target.worker.service_namespace
  scalable_dimension = aws_appautoscaling_target.worker.scalable_dimension
  resource_id        = aws_appautoscaling_target.worker.resource_id

  target_tracking_scaling_policy_configuration {
    target_value       = var.worker_cpu_target
    scale_out_cooldown = 60
    scale_in_cooldown  = 300

    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
  }
}
