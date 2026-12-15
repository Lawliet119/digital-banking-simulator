# P4 (ADR-23): khóa gốc của dữ liệu cá nhân mã hóa (customers.pii_dek, pii_data); task api đọc qua `secrets`
# (PII_ENCRYPTION_KEY, ecs.tf). Mất khóa là MẤT ngày sinh, địa chỉ và số điện thoại của mọi khách, nên
# `secret_string_wo_version` là hằng số, không có biến để đổi: xoay khóa cần công cụ bọc lại khóa dữ liệu từng
# dòng, repo chưa có. Khi bật termination_protection (RDS để lại final snapshot), secret cũng được giữ 30 ngày
# để khôi phục cùng snapshot (`aws secretsmanager restore-secret` rồi `terraform import` trước khi apply lại).

ephemeral "random_password" "pii_encryption" {
  length  = 48
  special = false
}

resource "aws_secretsmanager_secret" "pii_encryption" {
  name                    = "dbs/prod/pii-encryption"
  description             = "Key-encryption key of customers' encrypted personal data (ADR-23); read by the api task"
  kms_key_id              = local.base.kms_key_arn
  recovery_window_in_days = var.termination_protection ? 30 : 0
}

resource "aws_secretsmanager_secret_version" "pii_encryption" {
  secret_id                = aws_secretsmanager_secret.pii_encryption.id
  secret_string_wo         = ephemeral.random_password.pii_encryption.result
  secret_string_wo_version = 1
}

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
