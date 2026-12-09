# RestorePoint artifact storage (ADR 0006: one shared bucket per environment,
# per-organisation isolation by prefix + KMS encryption context).
#
# Status: written for Phase 5, NOT yet applied or validated against AWS.
# `terraform validate` passes; plan/apply happen with the rest of the
# infrastructure in Phase 8.

terraform {
  required_version = ">= 1.10"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.0"
    }
  }
}

variable "environment" {
  description = "Deployment environment (dev, prod)."
  type        = string
}

variable "kms_key_arn" {
  description = "ARN of the platform CMK used for SSE-KMS on artifacts (security module, Phase 8)."
  type        = string
}

variable "noncurrent_version_expiration_days" {
  description = "Days before noncurrent object versions expire. Dev default 90 per the terraform plan."
  type        = number
  default     = 90
}

variable "glacier_transition_days" {
  description = "Days before artifacts transition to Glacier Instant Retrieval. 0 disables the transition."
  type        = number
  default     = 0
}

variable "abort_incomplete_multipart_days" {
  description = "Days before incomplete multipart uploads are aborted (partial-upload cleanup)."
  type        = number
  default     = 7
}

locals {
  bucket_name = "restorepoint-backups-${var.environment}"
  log_bucket  = "restorepoint-logs-${var.environment}"
}

resource "aws_s3_bucket" "artifacts" {
  bucket = local.bucket_name
}

resource "aws_s3_bucket_versioning" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_public_access_block" "artifacts" {
  bucket                  = aws_s3_bucket.artifacts.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = var.kms_key_arn
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id

  # Partial-upload cleanup: a crashed worker can leave multipart parts
  # behind; they cost money and hold unencrypted-by-policy risk, so they die
  # after 7 days. The worker also aborts its own uploads on failure; this is
  # the backstop.
  rule {
    id     = "abort-incomplete-multipart"
    status = "Enabled"
    abort_incomplete_multipart_upload {
      days_after_initiation = var.abort_incomplete_multipart_days
    }
  }

  rule {
    id     = "expire-noncurrent-versions"
    status = "Enabled"
    noncurrent_version_expiration {
      noncurrent_days = var.noncurrent_version_expiration_days
    }
  }

  dynamic "rule" {
    for_each = var.glacier_transition_days > 0 ? [1] : []
    content {
      id     = "transition-to-glacier-ir"
      status = "Enabled"
      transition {
        days          = var.glacier_transition_days
        storage_class = "GLACIER_IR"
      }
    }
  }
}

resource "aws_s3_bucket" "logs" {
  bucket = local.log_bucket
}

resource "aws_s3_bucket_public_access_block" "logs" {
  bucket                  = aws_s3_bucket.logs.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_logging" "artifacts" {
  bucket        = aws_s3_bucket.artifacts.id
  target_bucket = aws_s3_bucket.logs.id
  target_prefix = "artifacts/"
}

# TLS-only and KMS-only: rejects plaintext connections and any put that tries
# to dodge the bucket's encryption default. The per-organisation isolation
# itself is enforced by KMS grant constraints (encryption context) and IAM
# prefix scoping on the worker task roles (iam module, Phase 8).
data "aws_iam_policy_document" "artifacts" {
  statement {
    sid     = "DenyInsecureTransport"
    effect  = "Deny"
    actions = ["s3:*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    resources = [
      aws_s3_bucket.artifacts.arn,
      "${aws_s3_bucket.artifacts.arn}/*",
    ]
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }

  statement {
    sid     = "DenyUnencryptedUploads"
    effect  = "Deny"
    actions = ["s3:PutObject"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    resources = ["${aws_s3_bucket.artifacts.arn}/*"]
    condition {
      test     = "StringNotEquals"
      variable = "s3:x-amz-server-side-encryption"
      values   = ["aws:kms"]
    }
  }
}

resource "aws_s3_bucket_policy" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  policy = data.aws_iam_policy_document.artifacts.json
}

output "artifact_bucket_name" {
  value = aws_s3_bucket.artifacts.bucket
}

output "artifact_bucket_arn" {
  value = aws_s3_bucket.artifacts.arn
}

output "log_bucket_name" {
  value = aws_s3_bucket.logs.bucket
}
