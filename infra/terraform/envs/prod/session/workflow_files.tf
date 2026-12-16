# ADR-25: tệp đính kèm của workflow. DB giữ bản ghi và quyền đọc, bucket giữ nội dung; chỉ task api đọc ghi.
# Đây là chứng từ của giao dịch thật: không force_destroy, bật versioning.
resource "aws_s3_bucket" "workflow_files" {
  bucket = "dbs-prod-workflow-files-${var.account_id}"
}

resource "aws_s3_bucket_public_access_block" "workflow_files" {
  bucket                  = aws_s3_bucket.workflow_files.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "workflow_files" {
  bucket = aws_s3_bucket.workflow_files.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_versioning" "workflow_files" {
  bucket = aws_s3_bucket.workflow_files.id

  versioning_configuration {
    status = "Enabled"
  }
}

# Chỉ ghi và đọc: không DeleteObject, không ListBucket.
resource "aws_iam_role_policy" "api_workflow_files" {
  name = "workflow-files"
  role = aws_iam_role.task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["s3:PutObject", "s3:GetObject"]
      Resource = "arn:aws:s3:::dbs-prod-workflow-files-${var.account_id}/workflow-files/*"
    }]
  })
}
