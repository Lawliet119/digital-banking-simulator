# Khóa HMAC của số CCCD (đăng ký bằng QR CCCD, giao diện v2): customers.id_number_hmac là HMAC-SHA-256 với khóa
# này (unique: một thẻ mở một khách), task api đọc qua `secrets` (ID_CARD_HMAC_KEY, ecs.tf). Sinh ephemeral (không
# vào state) và chỉ ghi khi đổi `id_card_hmac_key_version`: production giữ dữ liệu khách qua các lần apply, đổi khóa
# thì HMAC cũ không còn khớp số CCCD (thẻ đã dùng có thể mở thêm khách), nên chỉ đổi kèm việc tính lại HMAC.

ephemeral "random_password" "id_card_hmac" {
  length  = 48
  special = false
}

resource "aws_secretsmanager_secret" "id_card_hmac" {
  name                    = "dbs/prod/id-card-hmac"
  description             = "HMAC key standing for customers' ID card numbers (sign-up with the ID card QR); read by the api task"
  kms_key_id              = local.base.kms_key_arn
  recovery_window_in_days = 0
}

resource "aws_secretsmanager_secret_version" "id_card_hmac" {
  secret_id                = aws_secretsmanager_secret.id_card_hmac.id
  secret_string_wo         = ephemeral.random_password.id_card_hmac.result
  secret_string_wo_version = var.id_card_hmac_key_version
}

resource "aws_iam_role_policy" "read_id_card_hmac_secret" {
  name = "read-id-card-hmac-secret"
  role = aws_iam_role.execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "secretsmanager:GetSecretValue"
      Resource = aws_secretsmanager_secret.id_card_hmac.arn
    }]
  })
}
