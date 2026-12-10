output "vpc_id" {
  description = "VPC id."
  value       = aws_vpc.this.id
}

output "public_subnet_ids" {
  description = "Public subnet ids (load balancer)."
  value       = aws_subnet.public[*].id
}

output "private_subnet_ids" {
  description = "Private subnet ids (database and, when a NAT exists, application tasks)."
  value       = aws_subnet.private[*].id
}

# Dev has no NAT Gateway, so application tasks run in the public subnets with
# a public IP. Prod keeps them private. This is the one place that decides it,
# so compute and rds both consume the same answer.
output "app_subnet_ids" {
  description = "Subnets application tasks run in."
  value       = var.enable_nat_gateway ? aws_subnet.private[*].id : aws_subnet.public[*].id
}

output "app_assign_public_ip" {
  description = "Whether application tasks need a public IP (true when there is no NAT Gateway)."
  value       = !var.enable_nat_gateway
}

output "db_subnet_ids" {
  description = "Subnets the platform database is placed in."
  value       = aws_subnet.private[*].id
}

output "vpc_cidr" {
  description = "VPC CIDR, used by security group rules."
  value       = aws_vpc.this.cidr_block
}
