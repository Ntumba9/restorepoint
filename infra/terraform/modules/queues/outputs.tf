output "queue_urls" {
  description = "Queue suffix to URL, e.g. {\"backup-jobs\" = \"https://sqs...\"}."
  value       = { for suffix, queue in aws_sqs_queue.this : suffix => queue.url }
}

output "queue_arns" {
  description = "Queue suffix to ARN."
  value       = { for suffix, queue in aws_sqs_queue.this : suffix => queue.arn }
}

output "dlq_names" {
  description = "Dead-letter queue names, used by the monitoring module's depth alarms."
  value       = { for suffix, queue in aws_sqs_queue.dlq : suffix => queue.name }
}

output "dlq_arns" {
  description = "Dead-letter queue ARNs."
  value       = { for suffix, queue in aws_sqs_queue.dlq : suffix => queue.arn }
}

output "schedule_group_name" {
  description = "EventBridge Scheduler group for backup schedules."
  value       = aws_scheduler_schedule_group.this.name
}

output "queue_names" {
  description = "Queue suffix to queue name, used by the monitoring module's dashboard."
  value       = { for suffix, queue in aws_sqs_queue.this : suffix => queue.name }
}
