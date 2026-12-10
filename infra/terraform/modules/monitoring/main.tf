# Monitoring: log-based metrics for the failure signals the platform actually
# emits, alarms on them and on dead-letter queues, one dashboard.
#
# The workers log JSON with an `event` field, so the metric filters key on
# `$.event` rather than on prose. Alarms notify an SNS topic; an email
# subscription is optional because a real on-call channel is an operator
# decision, not something Terraform should invent.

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

variable "log_group_names" {
  description = "Service log groups from the compute module, keyed api/backup/verification/restore."
  type        = map(string)
}

variable "queue_names" {
  description = "Job queue names keyed by suffix, e.g. {\"backup-jobs\" = \"restorepoint-backup-jobs\"}."
  type        = map(string)
}

variable "dlq_names" {
  description = "Dead-letter queue names keyed by suffix."
  type        = map(string)
}

variable "alb_arn_suffix" {
  description = "ALB ARN suffix for the 5xx alarm. Empty when no load balancer exists."
  type        = string
  default     = ""
}

variable "alarm_email" {
  description = "Optional email address subscribed to the alarm topic. Empty means no subscription."
  type        = string
  default     = ""
}

variable "queue_age_alarm_seconds" {
  description = "Age at which the oldest job in a queue is treated as stuck."
  type        = number
  default     = 1800
}

variable "recovery_point_alarm_seconds" {
  description = "Age at which the newest verified recovery point is treated as too old."
  type        = number
  default     = 129600
}

variable "enable_alarms" {
  description = "Create alarms. Off only when an operator deliberately silences a sandbox."
  type        = bool
  default     = true
}

variable "tags" {
  description = "Tags applied to every resource in this module."
  type        = map(string)
  default     = {}
}

locals {
  name      = "restorepoint-${var.environment}"
  namespace = "RestorePoint/${var.environment}"
  region    = data.aws_region.current.region
}

resource "aws_sns_topic" "alarms" {
  name = "${local.name}-alarms"
  tags = var.tags
}

resource "aws_sns_topic_subscription" "email" {
  count     = var.alarm_email == "" ? 0 : 1
  topic_arn = aws_sns_topic.alarms.arn
  protocol  = "email"
  endpoint  = var.alarm_email
}

# --- Log-based failure metrics -------------------------------------------
resource "aws_cloudwatch_log_metric_filter" "restore_failed" {
  name           = "${local.name}-restore-failed"
  log_group_name = var.log_group_names["restore"]
  pattern        = "{ $.event = \"restore_failed\" }"

  metric_transformation {
    name      = "RestoreFailures"
    namespace = local.namespace
    value     = "1"
  }
}

resource "aws_cloudwatch_log_metric_filter" "verification_failed" {
  name           = "${local.name}-verification-failed"
  log_group_name = var.log_group_names["verification"]
  pattern        = "{ $.event = \"verification_failed\" }"

  metric_transformation {
    name      = "VerificationFailures"
    namespace = local.namespace
    value     = "1"
  }
}

resource "aws_cloudwatch_log_metric_filter" "backup_quarantined" {
  name           = "${local.name}-backup-quarantined"
  log_group_name = var.log_group_names["verification"]
  pattern        = "{ $.event = \"backup_quarantined\" }"

  metric_transformation {
    name      = "BackupQuarantines"
    namespace = local.namespace
    value     = "1"
  }
}

resource "aws_cloudwatch_log_metric_filter" "backup_failed" {
  name           = "${local.name}-backup-failed"
  log_group_name = var.log_group_names["backup"]
  pattern        = "{ $.event = \"job_error\" }"

  metric_transformation {
    name      = "BackupJobErrors"
    namespace = local.namespace
    value     = "1"
  }
}

# --- Alarms ---------------------------------------------------------------
resource "aws_cloudwatch_metric_alarm" "dlq_depth" {
  for_each            = var.enable_alarms ? var.dlq_names : {}
  alarm_name          = "${local.name}-dlq-${each.key}"
  alarm_description   = "Messages reached the ${each.key} dead-letter queue: a job kept failing."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = each.value }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
  tags                = var.tags
}

# The heartbeat, the queue age, the recovery-point age and the restore-target
# breach count are emitted by the workers themselves as CloudWatch EMF lines, so
# these alarms read the metrics those lines declare. The namespace is the one
# the processes are configured with (METRICS_NAMESPACE), not a second one.
resource "aws_cloudwatch_metric_alarm" "worker_heartbeat_missing" {
  for_each            = var.enable_alarms ? toset(["backup", "verification", "restore"]) : toset([])
  alarm_name          = "${local.name}-worker-${each.key}-heartbeat-missing"
  alarm_description   = "The ${each.key} worker stopped emitting its heartbeat: it is down, wedged, or cannot reach the database."
  namespace           = local.namespace
  metric_name         = "WorkerHeartbeat"
  dimensions          = { service = "worker", role = each.key }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
  tags                = var.tags
}

resource "aws_cloudwatch_metric_alarm" "queue_oldest_message" {
  for_each            = var.enable_alarms ? toset(["backup", "verification", "restore"]) : toset([])
  alarm_name          = "${local.name}-${each.key}-queue-age"
  alarm_description   = "The oldest ${each.key} job has waited longer than ${var.queue_age_alarm_seconds}s: work is stuck, not merely busy."
  namespace           = local.namespace
  metric_name         = "WorkerQueueOldestMessageAgeSeconds"
  dimensions          = { service = "worker", role = each.key, queue = each.key }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 2
  threshold           = var.queue_age_alarm_seconds
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
  tags                = var.tags
}

resource "aws_cloudwatch_metric_alarm" "recovery_point_age" {
  count               = var.enable_alarms ? 1 : 0
  alarm_name          = "${local.name}-recovery-point-age"
  alarm_description   = "The oldest recovery point across all instances is older than ${var.recovery_point_alarm_seconds}s: backups are not producing restorable artifacts."
  namespace           = local.namespace
  metric_name         = "RecoveryPointMaxAgeSeconds"
  dimensions          = { service = "worker", role = "backup" }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = var.recovery_point_alarm_seconds
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
  tags                = var.tags
}

resource "aws_cloudwatch_metric_alarm" "restore_rto_breach" {
  count               = var.enable_alarms ? 1 : 0
  alarm_name          = "${var.environment}-restore-rto-breach"
  alarm_description   = "A restore in the last 30 days took longer than the target recorded on the job."
  namespace           = local.namespace
  metric_name         = "RestoreRtoBreachCount"
  dimensions          = { service = "worker", role = "backup" }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
  tags                = var.tags
}

resource "aws_cloudwatch_metric_alarm" "restore_failures" {
  count               = var.enable_alarms ? 1 : 0
  alarm_name          = "${local.name}-restore-failures"
  alarm_description   = "A restore failed. The job row carries the category; a verification mismatch preserves its target."
  namespace           = local.namespace
  metric_name         = "RestoreFailures"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  tags                = var.tags
}

resource "aws_cloudwatch_metric_alarm" "verification_failures" {
  count               = var.enable_alarms ? 1 : 0
  alarm_name          = "${local.name}-verification-failures"
  alarm_description   = "Backup verification failed. Quarantined artifacts are never restorable."
  namespace           = local.namespace
  metric_name         = "VerificationFailures"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  tags                = var.tags
}

resource "aws_cloudwatch_metric_alarm" "backup_quarantines" {
  count               = var.enable_alarms ? 1 : 0
  alarm_name          = "${local.name}-backup-quarantined"
  alarm_description   = "An artifact was quarantined: the backup it came from is not restorable."
  namespace           = local.namespace
  metric_name         = "BackupQuarantines"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  tags                = var.tags
}

resource "aws_cloudwatch_metric_alarm" "api_5xx" {
  count               = var.enable_alarms && var.alb_arn_suffix != "" ? 1 : 0
  alarm_name          = "${local.name}-api-5xx"
  alarm_description   = "The API is returning 5xx responses."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HTTPCode_Target_5XX_Count"
  dimensions          = { LoadBalancer = var.alb_arn_suffix }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 2
  threshold           = 5
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  tags                = var.tags
}

# --- Dashboard ------------------------------------------------------------
resource "aws_cloudwatch_dashboard" "this" {
  dashboard_name = local.name

  dashboard_body = jsonencode({
    widgets = concat(
      [
        {
          type   = "metric"
          x      = 0
          y      = 0
          width  = 12
          height = 6
          properties = {
            title   = "Queue depth (visible messages)"
            region  = local.region
            view    = "timeSeries"
            stacked = false
            metrics = [for suffix, name in var.queue_names : ["AWS/SQS", "ApproximateNumberOfMessagesVisible", "QueueName", name]]
          }
        },
        {
          type   = "metric"
          x      = 12
          y      = 0
          width  = 12
          height = 6
          properties = {
            title   = "Dead-letter depth (any value means a job kept failing)"
            region  = local.region
            view    = "timeSeries"
            stacked = false
            metrics = [for suffix, name in var.dlq_names : ["AWS/SQS", "ApproximateNumberOfMessagesVisible", "QueueName", name]]
          }
        },
        {
          type   = "metric"
          x      = 0
          y      = 6
          width  = 12
          height = 6
          properties = {
            title  = "Failure signals"
            region = local.region
            view   = "timeSeries"
            metrics = [
              [local.namespace, "RestoreFailures"],
              [local.namespace, "VerificationFailures"],
              [local.namespace, "BackupQuarantines"],
              [local.namespace, "BackupJobErrors"],
            ]
          }
        },
        {
          type   = "alarm"
          x      = 12
          y      = 6
          width  = 12
          height = 6
          properties = {
            title = "Alarms"
            alarms = concat(
              [for name, queue in var.dlq_names : "arn:aws:cloudwatch:${local.region}:${data.aws_caller_identity.current.account_id}:alarm:${local.name}-dlq-${name}"],
              [
                "arn:aws:cloudwatch:${local.region}:${data.aws_caller_identity.current.account_id}:alarm:${local.name}-restore-failures",
                "arn:aws:cloudwatch:${local.region}:${data.aws_caller_identity.current.account_id}:alarm:${local.name}-verification-failures",
                "arn:aws:cloudwatch:${local.region}:${data.aws_caller_identity.current.account_id}:alarm:${local.name}-backup-quarantined",
              ],
            )
          }
        },
      ],
      var.alb_arn_suffix == "" ? [] : [
        {
          type   = "metric"
          x      = 0
          y      = 12
          width  = 24
          height = 6
          properties = {
            title  = "API 5xx and latency"
            region = local.region
            view   = "timeSeries"
            metrics = [
              ["AWS/ApplicationELB", "HTTPCode_Target_5XX_Count", "LoadBalancer", var.alb_arn_suffix],
              ["AWS/ApplicationELB", "TargetResponseTime", "LoadBalancer", var.alb_arn_suffix],
            ]
          }
        },
      ],
    )
  })
}

data "aws_caller_identity" "current" {}

data "aws_region" "current" {}
