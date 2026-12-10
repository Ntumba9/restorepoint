# SQS job queues and their dead-letter queues, plus the EventBridge Scheduler
# group backup schedules live in.
#
# Standard queues, not FIFO: ordering is not what protects a job, idempotency
# keys and state-transition guards are (ADR 0002). Visibility timeouts are
# longer than the worker heartbeat interval so a slow job is not redelivered
# while it is still running.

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

variable "queue_prefix" {
  description = "Prefix for queue names."
  type        = string
  default     = "restorepoint"
}

variable "queues" {
  description = "Queue name suffix to visibility timeout in seconds. The backup queue is 900s because a dump can run for minutes; verification and restore claim by lease and keep the default shorter."
  type        = map(number)
  default = {
    backup-jobs       = 900
    verification-jobs = 300
    restore-jobs      = 900
  }
}

variable "max_receive_count" {
  description = "Receives before a message is moved to the dead-letter queue."
  type        = number
  default     = 3
}

variable "dlq_retention_days" {
  description = "How long a dead-lettered message is kept for inspection."
  type        = number
  default     = 14
}

variable "tags" {
  description = "Tags applied to every resource in this module."
  type        = map(string)
  default     = {}
}

locals {
  names = { for suffix, _ in var.queues : suffix => "${var.queue_prefix}-${suffix}" }
}

resource "aws_sqs_queue" "dlq" {
  for_each                  = var.queues
  name                      = "${local.names[each.key]}-dlq"
  message_retention_seconds = var.dlq_retention_days * 24 * 60 * 60
  sqs_managed_sse_enabled   = true
  tags                      = merge(var.tags, { Name = "${local.names[each.key]}-dlq" })
}

resource "aws_sqs_queue" "this" {
  for_each                   = var.queues
  name                       = local.names[each.key]
  visibility_timeout_seconds = each.value
  message_retention_seconds  = 4 * 24 * 60 * 60
  sqs_managed_sse_enabled    = true
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.dlq[each.key].arn
    maxReceiveCount     = var.max_receive_count
  })
  tags = merge(var.tags, { Name = local.names[each.key] })
}

# Backup schedules are created at runtime by the API; Terraform owns the group
# they live in, not the schedules themselves.
resource "aws_scheduler_schedule_group" "this" {
  name = "${var.queue_prefix}-${var.environment}"
  tags = var.tags
}
