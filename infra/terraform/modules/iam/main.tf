# IAM: one task role per process, each scoped to the actions that process
# actually performs. Prefix ARNs, never "*". Permission boundaries are a
# Phase 11 review item, not an assumption made here.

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

variable "artifact_bucket_arn" {
  description = "ARN of the artifact bucket."
  type        = string
}

variable "kms_key_arn" {
  description = "ARN of the platform CMK."
  type        = string
}

variable "credential_secret_prefix" {
  description = "Secrets Manager name prefix for registered database credentials."
  type        = string
  default     = "restorepoint/db-credentials/"
}

variable "backup_queue_arn" {
  description = "ARN of the backup job queue."
  type        = string
}

variable "verification_queue_arn" {
  description = "ARN of the verification job queue."
  type        = string
}

variable "restore_queue_arn" {
  description = "ARN of the restore job queue."
  type        = string
}

variable "tags" {
  description = "Tags applied to every resource in this module."
  type        = map(string)
  default     = {}
}

locals {
  name = "restorepoint-${var.environment}"
}

data "aws_caller_identity" "current" {}
data "aws_region" "current" {}

data "aws_iam_policy_document" "ecs_tasks_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

# --- API ------------------------------------------------------------------
data "aws_iam_policy_document" "api" {
  statement {
    sid    = "RegisteredDatabaseCredentials"
    effect = "Allow"
    actions = [
      "secretsmanager:CreateSecret",
      "secretsmanager:GetSecretValue",
      "secretsmanager:DescribeSecret",
      "secretsmanager:PutSecretValue",
      "secretsmanager:DeleteSecret",
    ]
    resources = [
      "arn:aws:secretsmanager:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:secret:${var.credential_secret_prefix}*",
    ]
  }

  statement {
    sid       = "DescribePlatformKey"
    effect    = "Allow"
    actions   = ["kms:DescribeKey"]
    resources = [var.kms_key_arn]
  }
}

resource "aws_iam_role" "api" {
  name               = "${local.name}-api"
  description        = "RestorePoint API task role"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
  tags               = var.tags
}

resource "aws_iam_role_policy" "api" {
  name   = "api-permissions"
  role   = aws_iam_role.api.id
  policy = data.aws_iam_policy_document.api.json
}

# --- Backup worker --------------------------------------------------------
data "aws_iam_policy_document" "backup" {
  statement {
    sid    = "WriteArtifacts"
    effect = "Allow"
    actions = [
      "s3:PutObject",
      "s3:AbortMultipartUpload",
      "s3:ListMultipartUploadParts",
    ]
    resources = ["${var.artifact_bucket_arn}/org/*"]
  }

  statement {
    sid       = "ReadSourceCredentials"
    effect    = "Allow"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = ["arn:aws:secretsmanager:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:secret:${var.credential_secret_prefix}*"]
  }

  statement {
    sid       = "ArtifactEncryption"
    effect    = "Allow"
    actions   = ["kms:GenerateDataKey", "kms:Encrypt", "kms:DescribeKey"]
    resources = [var.kms_key_arn]
  }

  statement {
    sid    = "ConsumeBackupQueue"
    effect = "Allow"
    actions = [
      "sqs:ReceiveMessage",
      "sqs:DeleteMessage",
      "sqs:ChangeMessageVisibility",
      "sqs:GetQueueAttributes",
    ]
    resources = [var.backup_queue_arn]
  }
}

resource "aws_iam_role" "backup" {
  name               = "${local.name}-worker-backup"
  description        = "RestorePoint backup worker task role"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
  tags               = var.tags
}

resource "aws_iam_role_policy" "backup" {
  name   = "backup-permissions"
  role   = aws_iam_role.backup.id
  policy = data.aws_iam_policy_document.backup.json
}

# --- Verification worker --------------------------------------------------
data "aws_iam_policy_document" "verification" {
  statement {
    sid    = "ReadArtifacts"
    effect = "Allow"
    actions = [
      "s3:GetObject",
      "s3:GetObjectVersion",
      "s3:ListMultipartUploadParts",
    ]
    resources = ["${var.artifact_bucket_arn}/org/*"]
  }

  statement {
    sid    = "QuarantineArtifacts"
    effect = "Allow"
    actions = [
      "s3:PutObject",
      "s3:DeleteObject",
      "s3:DeleteObjectVersion",
      "s3:AbortMultipartUpload",
    ]
    resources = ["${var.artifact_bucket_arn}/quarantine/*", "${var.artifact_bucket_arn}/org/*"]
  }

  statement {
    sid       = "ArtifactDecryption"
    effect    = "Allow"
    actions   = ["kms:Decrypt", "kms:DescribeKey"]
    resources = [var.kms_key_arn]
  }

  statement {
    sid    = "ConsumeVerificationQueue"
    effect = "Allow"
    actions = [
      "sqs:ReceiveMessage",
      "sqs:DeleteMessage",
      "sqs:ChangeMessageVisibility",
      "sqs:GetQueueAttributes",
    ]
    resources = [var.verification_queue_arn]
  }
}

resource "aws_iam_role" "verification" {
  name               = "${local.name}-worker-verification"
  description        = "RestorePoint verification worker task role"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
  tags               = var.tags
}

resource "aws_iam_role_policy" "verification" {
  name   = "verification-permissions"
  role   = aws_iam_role.verification.id
  policy = data.aws_iam_policy_document.verification.json
}

# --- Restore worker -------------------------------------------------------
data "aws_iam_policy_document" "restore" {
  statement {
    sid       = "ReadArtifacts"
    effect    = "Allow"
    actions   = ["s3:GetObject", "s3:GetObjectVersion"]
    resources = ["${var.artifact_bucket_arn}/org/*"]
  }

  statement {
    sid       = "ArtifactDecryption"
    effect    = "Allow"
    actions   = ["kms:Decrypt", "kms:DescribeKey"]
    resources = [var.kms_key_arn]
  }

  statement {
    sid    = "SourceCredentials"
    effect = "Allow"
    actions = [
      "secretsmanager:GetSecretValue",
    ]
    resources = ["arn:aws:secretsmanager:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:secret:${var.credential_secret_prefix}*"]
  }

  statement {
    sid    = "ConsumeRestoreQueue"
    effect = "Allow"
    actions = [
      "sqs:ReceiveMessage",
      "sqs:DeleteMessage",
      "sqs:ChangeMessageVisibility",
      "sqs:GetQueueAttributes",
    ]
    resources = [var.restore_queue_arn]
  }
}

resource "aws_iam_role" "restore" {
  name               = "${local.name}-worker-restore"
  description        = "RestorePoint restore worker task role"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
  tags               = var.tags
}

resource "aws_iam_role_policy" "restore" {
  name   = "restore-permissions"
  role   = aws_iam_role.restore.id
  policy = data.aws_iam_policy_document.restore.json
}

# --- ECS execution role ---------------------------------------------------
# Pulls images and writes container logs. Separate from the task roles so a
# compromised process cannot pull images or read the execution credentials'
# reach beyond what the task role grants.
resource "aws_iam_role" "execution" {
  name               = "${local.name}-ecs-execution"
  description        = "ECS task execution role (image pull, log writes)"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
  tags               = var.tags
}

resource "aws_iam_role_policy_attachment" "execution_managed" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}
