# Đăng ký bằng QR CCCD (giao diện v2): số CCCD chỉ được lưu dưới dạng HMAC-SHA-256 (cột customers.id_number_hmac,
# unique: một thẻ mở một khách). Khóa HMAC sinh bằng `ephemeral random_password` (không vào state, cùng cách với
# db_roles.tf), ghi một lần vào secret; task api đọc qua `secrets` lúc khởi động (ID_CARD_HMAC_KEY, ecs.tf), worker
# không cần. Khóa sống cùng phiên: dựng lại session là khóa mới, và RDS của phiên cũng đã xóa nên không HMAC cũ
# nào còn cần khóa cũ.

ephemeral "random_password" "id_card_hmac" {
  length  = 48
  special = false
}

resource "aws_secretsmanager_secret" "id_card_hmac" {
  name                    = "dbs/dev/id-card-hmac"
  description             = "HMAC key standing for customers' ID card numbers (sign-up with the ID card QR); read by the api task"
  kms_key_id              = local.base.kms_key_arn
  recovery_window_in_days = 0
}

resource "aws_secretsmanager_secret_version" "id_card_hmac" {
  secret_id                = aws_secretsmanager_secret.id_card_hmac.id
  secret_string_wo         = ephemeral.random_password.id_card_hmac.result
  secret_string_wo_version = 1
}

# Execution role của api đọc đúng secret này (KMS decrypt qua Secrets Manager đã có ở read-db-api-secret).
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
