output "platform_endpoint" {
  description = "Platform database hostname."
  value       = aws_db_instance.platform.address
}

output "platform_port" {
  description = "Platform database port."
  value       = aws_db_instance.platform.port
}

output "platform_database_name" {
  description = "Platform database name."
  value       = aws_db_instance.platform.db_name
}

output "platform_master_secret_arn" {
  description = "ARN of the RDS-managed master password secret. Read by the API and workers at runtime; never printed."
  value       = try(aws_db_instance.platform.master_user_secret[0].secret_arn, null)
}

output "restore_endpoint" {
  description = "Restore-only instance hostname, when it exists."
  value       = try(aws_db_instance.restore[0].address, null)
}

output "restore_master_secret_arn" {
  description = "ARN of the restore-only instance's master password secret."
  value       = try(aws_db_instance.restore[0].master_user_secret[0].secret_arn, null)
}
