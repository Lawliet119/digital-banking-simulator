# P4 (ADR-23): ngày sinh, địa chỉ thường trú và số điện thoại chỉ được lưu dạng mã hóa (customers.pii_dek,
# pii_data). Khóa gốc sinh bằng `ephemeral random_password` (không vào state, cùng cách với id_card.tf), ghi một
# lần vào secret; task api đọc qua `secrets` lúc khởi động (PII_ENCRYPTION_KEY, ecs.tf), worker không cần. Khóa
# sống cùng phiên: RDS của phiên cũ đã xóa nên không còn bản mã nào cần khóa cũ. Task migrate không được cấp
# khóa này: migration chỉ cần nó khi bảng customers đã có dữ liệu cũ, mà RDS dev dựng mới mỗi phiên.

ephemeral "random_password" "pii_encryption" {
  length  = 48
  special = false
}

resource "aws_secretsmanager_secret" "pii_encryption" {
  name                    = "dbs/dev/pii-encryption"
  description             = "Key-encryption key of customers' encrypted personal data (ADR-23); read by the api task"
  kms_key_id              = local.base.kms_key_arn
  recovery_window_in_days = 0
}

resource "aws_secretsmanager_secret_version" "pii_encryption" {
  secret_id                = aws_secretsmanager_secret.pii_encryption.id
  secret_string_wo         = ephemeral.random_password.pii_encryption.result
  secret_string_wo_version = 1
}

# Execution role của api đọc đúng secret này (KMS decrypt qua Secrets Manager đã có ở read-db-api-secret).
resource "aws_iam_role_policy" "read_pii_encryption_secret" {
  name = "read-pii-encryption-secret"
  role = aws_iam_role.execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "secretsmanager:GetSecretValue"
      Resource = aws_secretsmanager_secret.pii_encryption.arn
    }]
  })
}
