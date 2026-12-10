output "api_role_arn" {
  value = aws_iam_role.api.arn
}

output "backup_role_arn" {
  value = aws_iam_role.backup.arn
}

output "verification_role_arn" {
  value = aws_iam_role.verification.arn
}

output "restore_role_arn" {
  value = aws_iam_role.restore.arn
}

output "execution_role_arn" {
  value = aws_iam_role.execution.arn
}
