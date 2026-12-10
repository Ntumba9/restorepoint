# Bootstrap: the Terraform state buckets, applied once, by hand, with local
# state.
#
# Everything else uses the S3 backend with native lock files, which needs the
# bucket to exist first. That is the only reason this configuration is separate
# and is not part of an environment's apply.
#
#   cd infra/terraform/bootstrap
#   terraform init
#   terraform apply -var="account_alias=yourname"
#
# State is encrypted with SSE-S3 rather than a CMK on purpose: a CMK would add
# a key that every plan and apply depends on, and the state holds no secrets by
# design (RDS generates its password into Secrets Manager, and the runtime
# DATABASE_URL/JWT_SECRET are created outside Terraform).

terraform {
  required_version = ">= 1.10"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.0"
    }
  }
}

variable "region" {
  description = "Region the state buckets live in."
  type        = string
  default     = "eu-west-1"
}

variable "environments" {
  description = "Environments that get a state bucket."
  type        = list(string)
  default     = ["dev", "prod"]
}

variable "account_alias" {
  description = "Short operator/account label used in bucket names, which must be globally unique."
  type        = string
}

provider "aws" {
  region = var.region
}

resource "aws_s3_bucket" "state" {
  for_each = toset(var.environments)
  bucket   = "restorepoint-tfstate-${each.key}"

  # Deleting a state bucket is a deliberate, manual act.
  lifecycle {
    prevent_destroy = true
  }

  tags = {
    Project     = "restorepoint"
    Environment = each.key
    ManagedBy   = "terraform-bootstrap"
    Owner       = var.account_alias
  }
}

resource "aws_s3_bucket_versioning" "state" {
  for_each = aws_s3_bucket.state
  bucket   = each.value.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "state" {
  for_each = aws_s3_bucket.state
  bucket   = each.value.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_public_access_block" "state" {
  for_each                = aws_s3_bucket.state
  bucket                  = each.value.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

data "aws_iam_policy_document" "state_tls_only" {
  statement {
    sid     = "DenyInsecureTransport"
    effect  = "Deny"
    actions = ["s3:*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    resources = flatten([
      for bucket in aws_s3_bucket.state : [bucket.arn, "${bucket.arn}/*"]
    ])
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "state" {
  for_each = aws_s3_bucket.state
  bucket   = each.value.id
  policy   = data.aws_iam_policy_document.state_tls_only.json
}

output "state_buckets" {
  description = "Bucket names the environment backends expect."
  value       = { for env, bucket in aws_s3_bucket.state : env => bucket.bucket }
}
