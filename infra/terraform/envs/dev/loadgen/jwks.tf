# Đo tải không dùng Cognito (load-tests/self-signed-tokens.cjs): máy tải tự ký token và đặt khóa CÔNG KHAI ở đây;
# api của stack đo tạm nhận COGNITO_ISSUER = output jwks_issuer_url. Chỉ đúng một tệp đọc được không cần đăng nhập.
# Hủy cùng stack. Khóa riêng không bao giờ rời máy tải.

locals {
  jwks_count = var.self_signed_jwks ? 1 : 0
  jwks_key   = ".well-known/jwks.json"
}

resource "aws_s3_bucket" "jwks" {
  count         = local.jwks_count
  bucket        = "dbs-loadgen-jwks-${var.account_id}-${var.region}"
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "jwks" {
  count                   = local.jwks_count
  bucket                  = aws_s3_bucket.jwks[0].id
  block_public_acls       = true
  ignore_public_acls      = true
  block_public_policy     = false
  restrict_public_buckets = false
}

resource "aws_s3_bucket_policy" "jwks" {
  count  = local.jwks_count
  bucket = aws_s3_bucket.jwks[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "PublicReadOfThePublicKey"
        Effect    = "Allow"
        Principal = "*"
        Action    = "s3:GetObject"
        Resource  = "${aws_s3_bucket.jwks[0].arn}/${local.jwks_key}"
      },
      {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [aws_s3_bucket.jwks[0].arn, "${aws_s3_bucket.jwks[0].arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      },
    ]
  })

  depends_on = [aws_s3_bucket_public_access_block.jwks]
}

resource "aws_iam_role_policy" "loadgen_jwks" {
  count = local.jwks_count
  name  = "dbs-dev-loadgen-jwks"
  role  = aws_iam_role.loadgen.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "s3:PutObject"
      Resource = "${aws_s3_bucket.jwks[0].arn}/${local.jwks_key}"
    }]
  })
}
