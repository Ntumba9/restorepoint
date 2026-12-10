output "cluster_name" {
  value = aws_ecs_cluster.this.name
}

output "cluster_arn" {
  value = aws_ecs_cluster.this.arn
}

output "log_group_names" {
  description = "Service log group names, consumed by the monitoring module."
  value       = { for key, group in aws_cloudwatch_log_group.service : key => group.name }
}

output "alb_arn_suffix" {
  description = "ALB ARN suffix for CloudWatch dimensions, empty when no load balancer exists."
  value       = local.create ? aws_lb.api[0].arn_suffix : ""
}

output "alb_dns_name" {
  description = "Public DNS name of the load balancer, empty when it does not exist."
  value       = local.create ? aws_lb.api[0].dns_name : ""
}
