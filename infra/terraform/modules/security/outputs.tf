output "kms_key_arn" {
  description = "Platform CMK ARN for artifact encryption."
  value       = aws_kms_key.artifacts.arn
}

output "kms_key_id" {
  description = "Platform CMK id (key id form, used in policy conditions)."
  value       = aws_kms_key.artifacts.key_id
}

output "alb_security_group_id" {
  value = aws_security_group.alb.id
}

output "api_security_group_id" {
  value = aws_security_group.api.id
}

output "worker_security_group_id" {
  value = aws_security_group.worker.id
}

output "db_security_group_id" {
  value = aws_security_group.db.id
}

output "restore_db_security_group_id" {
  value = aws_security_group.restore_db.id
}
