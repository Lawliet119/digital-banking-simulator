# ADR-27: mã xác nhận của lệnh chuyển lớn gửi qua SES. Bỏ trống địa chỉ gửi thì không tạo gì, và lệnh chuyển trên
# ngưỡng bị từ chối (503). Tài khoản SES mới ở sandbox: chỉ gửi được tới địa chỉ đã xác minh.
variable "mail_from_address" {
  description = "Địa chỉ gửi mã xác nhận chuyển tiền (SES gửi thư xác minh tới đó khi apply). Rỗng = không gửi mail."
  type        = string
  default     = ""

  validation {
    condition     = var.mail_from_address == "" || can(regex("^[^@ ]+@[^@ ]+\\.[^@ ]+$", var.mail_from_address))
    error_message = "mail_from_address must be empty or an email address."
  }
}

resource "aws_sesv2_email_identity" "sender" {
  count          = var.mail_from_address == "" ? 0 : 1
  email_identity = var.mail_from_address
}

# Chỉ gửi, và chỉ với đúng địa chỉ gửi này. identity/* vì ở sandbox SES kiểm quyền cả trên identity người nhận.
resource "aws_iam_role_policy" "api_send_mail" {
  count = var.mail_from_address == "" ? 0 : 1
  name  = "send-transfer-codes"
  role  = aws_iam_role.task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = ["ses:SendEmail"]
      Resource  = "arn:aws:ses:${var.region}:${var.account_id}:identity/*"
      Condition = { StringEquals = { "ses:FromAddress" = var.mail_from_address } }
    }]
  })
}
