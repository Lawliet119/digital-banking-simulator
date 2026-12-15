variable "account_id" {
  description = "AWS account id (12 digits). Also guards against applying to the wrong account."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be exactly 12 digits."
  }
}

variable "region" {
  description = "AWS region."
  type        = string
  default     = "ap-southeast-2"
}

variable "azs" {
  description = "Two availability zones, in order."
  type        = list(string)
  default     = ["ap-southeast-2a", "ap-southeast-2b"]

  validation {
    condition     = length(var.azs) == 2
    error_message = "Exactly two availability zones are required (ADR-10)."
  }
}

variable "vpc_cidr" {
  description = "CIDR block of the VPC."
  type        = string
  default     = "10.20.0.0/16"
}

variable "github_oidc_sub_prefix" {
  description = "Tiền tố claim `sub` GitHub gửi cho repo này. Repo bật immutable subject nên có id owner và id repo; lấy bằng `gh api repos/<owner>/<repo>/actions/oidc/customization/sub` (trường sub_claim_prefix) và so lại trước khi apply."
  type        = string
  default     = "repo:Lawliet119@168917377/digital-banking-simulator@1398975427"

  validation {
    condition     = can(regex("^repo:[A-Za-z0-9_.-]+@[0-9]+/[A-Za-z0-9_.-]+@[0-9]+$", var.github_oidc_sub_prefix))
    error_message = "github_oidc_sub_prefix must look like repo:<owner>@<owner_id>/<repo>@<repo_id> (immutable subject)."
  }
}

variable "github_branch" {
  description = "Nhánh duy nhất được assume role đẩy image."
  type        = string
  default     = "main"
}

variable "github_deploy_environment" {
  description = "BL-105: tên GitHub environment mà job `deploy` của deploy.yml khai (`environment:`). Role dbs-github-deploy chỉ tin sub `<prefix>:environment:<tên>`; đổi tên thì phải đổi cả deploy.yml và environment trên GitHub."
  type        = string
  default     = "dev"

  validation {
    condition     = can(regex("^[A-Za-z0-9_-]+$", var.github_deploy_environment))
    error_message = "github_deploy_environment chỉ gồm chữ, số, gạch dưới, gạch ngang (ký tự khác bị GitHub mã hóa trong sub)."
  }
}

variable "cognito_deletion_protection" {
  description = "ACTIVE chặn xóa user pool. Dev để INACTIVE vì teardown (DBS-208) cần xóa pool; đặt ACTIVE khi pool đã có người dùng thật."
  type        = string
  default     = "INACTIVE"

  validation {
    condition     = contains(["ACTIVE", "INACTIVE"], var.cognito_deletion_protection)
    error_message = "cognito_deletion_protection must be ACTIVE or INACTIVE."
  }
}

variable "alarm_email" {
  description = "Địa chỉ email nhận alarm CloudWatch (SNS đăng ký giao thức email, alarms.tf). Để rỗng thì không tạo đăng ký: topic vẫn có, alarm vẫn đổi trạng thái nhưng không ai nhận thư. Sau apply, SNS gửi thư xác nhận; chưa bấm xác nhận thì không có thư alarm."
  type        = string
  default     = ""

  validation {
    condition     = var.alarm_email == "" || can(regex("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", var.alarm_email))
    error_message = "alarm_email must be empty or an e-mail address."
  }
}

variable "sqs_ops_principal_arns" {
  description = "ARN (cho phép ký tự đại diện) của principal vận hành được gửi, nhận, xóa, redrive message SQS ngoài role task worker (BL-241, threat-model T9). Để trống: mọi IAM user của tài khoản (`arn:aws:iam::<account_id>:user/*`). Đặt cụ thể (user hoặc role) để chặt hơn; nhớ gồm người chạy redrive DLQ."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for a in var.sqs_ops_principal_arns : can(regex("^arn:aws:iam::[0-9]{12}:(user|role)/.+$", a))])
    error_message = "sqs_ops_principal_arns must be IAM user or role ARNs (arn:aws:iam::<12 digits>:user|role/<name>); wildcards allowed in the name."
  }
}

variable "manage_cost_allocation_tags" {
  description = "Bật project/env/owner trong Cost allocation tags (DBS-143). Đặt false trên account thành viên của một Organization: chỉ management account được đổi tag chi phí, nếu không apply lỗi AccessDeniedException."
  type        = bool
  default     = true
}
