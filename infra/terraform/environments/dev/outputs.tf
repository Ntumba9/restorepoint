output "vpc_id" {
  value = module.networking.vpc_id
}

output "artifact_bucket_name" {
  value = module.s3.artifact_bucket_name
}

output "platform_database_endpoint" {
  value = module.rds.platform_endpoint
}

output "queue_urls" {
  description = "Job queue URLs for the worker task definitions and for local runs against real AWS."
  value       = module.queues.queue_urls
}

output "kms_key_arn" {
  value = module.security.kms_key_arn
}

output "ecs_cluster_name" {
  value = module.compute.cluster_name
}

output "alarm_topic_arn" {
  value = module.monitoring.alarm_topic_arn
}

output "dashboard_name" {
  value = module.monitoring.dashboard_name
}
