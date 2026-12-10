# ECS Fargate: the API behind an ALB, and one service per worker role.
#
# Nothing here runs until there is something to run: the task definitions,
# services and load balancer are gated on `enable_services`. No container image
# is published yet (Phase 9 builds and pushes them) and the runtime secrets do
# not exist yet, so a dev plan that created services would create services that
# crash-loop. The cluster and log groups are created unconditionally.
#
# Secrets are injected by ARN, never by value: DATABASE_URL and JWT_SECRET are
# created at deploy time (see infra/terraform/README.md) so the database
# password never enters Terraform state.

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

variable "vpc_id" {
  description = "VPC the tasks and load balancer live in."
  type        = string
}

variable "subnet_ids" {
  description = "Subnets the tasks run in (public when there is no NAT Gateway)."
  type        = list(string)
}

variable "assign_public_ip" {
  description = "Give tasks a public IP (true in dev, where there is no NAT Gateway)."
  type        = bool
  default     = false
}

variable "alb_security_group_id" {
  description = "Security group for the load balancer."
  type        = string
}

variable "api_security_group_id" {
  description = "Security group for API tasks."
  type        = string
}

variable "worker_security_group_id" {
  description = "Security group for worker tasks."
  type        = string
}

variable "api_role_arn" {
  description = "Task role for the API."
  type        = string
}

variable "backup_role_arn" {
  description = "Task role for the backup worker."
  type        = string
}

variable "verification_role_arn" {
  description = "Task role for the verification worker."
  type        = string
}

variable "restore_role_arn" {
  description = "Task role for the restore worker."
  type        = string
}

variable "execution_role_arn" {
  description = "ECS task execution role (image pull, log writes)."
  type        = string
}

variable "enable_services" {
  description = "Create task definitions, services and the load balancer. Off until an image and the runtime secrets exist."
  type        = bool
  default     = false
}

variable "api_image" {
  description = "API container image reference."
  type        = string
  default     = ""
}

variable "worker_image" {
  description = "Worker container image reference (same image, different WORKER_ROLE)."
  type        = string
  default     = ""
}

variable "database_url_secret_arn" {
  description = "Secrets Manager ARN holding the full platform DATABASE_URL. Created at deploy time so the password stays out of state."
  type        = string
  default     = ""
}

variable "jwt_secret_arn" {
  description = "Secrets Manager ARN holding JWT_SECRET."
  type        = string
  default     = ""
}

variable "certificate_arn" {
  description = "ACM certificate for the HTTPS listener. Without one the ALB serves HTTP (dev only)."
  type        = string
  default     = ""
}

variable "api_cpu" {
  description = "API task CPU units."
  type        = number
  default     = 512
}

variable "api_memory" {
  description = "API task memory (MiB)."
  type        = number
  default     = 1024
}

variable "worker_cpu" {
  description = "Worker task CPU units."
  type        = number
  default     = 512
}

variable "worker_memory" {
  description = "Worker task memory (MiB). A dump streams to S3, so memory stays bounded."
  type        = number
  default     = 1024
}

variable "api_desired_count" {
  description = "Desired API task count."
  type        = number
  default     = 1
}

variable "backup_desired_count" {
  description = "Desired backup worker count."
  type        = number
  default     = 1
}

variable "verification_desired_count" {
  description = "Desired verification worker count."
  type        = number
  default     = 1
}

variable "restore_desired_count" {
  description = "Desired restore worker count. Dev keeps this at 0 and scales up by hand."
  type        = number
  default     = 1
}

variable "worker_capacity_provider" {
  description = "FARGATE or FARGATE_SPOT for workers. Spot in dev."
  type        = string
  default     = "FARGATE"
}

variable "log_retention_days" {
  description = "CloudWatch log retention for the service log groups."
  type        = number
  default     = 30
}

variable "tags" {
  description = "Tags applied to every resource in this module."
  type        = map(string)
  default     = {}
}

locals {
  name   = "restorepoint-${var.environment}"
  region = data.aws_region.current.region
  create = var.enable_services
  log_groups = {
    api          = "/restorepoint/${var.environment}/api"
    backup       = "/restorepoint/${var.environment}/worker-backup"
    verification = "/restorepoint/${var.environment}/worker-verification"
    restore      = "/restorepoint/${var.environment}/worker-restore"
  }
}

data "aws_region" "current" {}

resource "aws_ecs_cluster" "this" {
  name = local.name
  setting {
    name  = "containerInsights"
    value = var.environment == "prod" ? "enabled" : "disabled"
  }
  tags = var.tags
}

resource "aws_cloudwatch_log_group" "service" {
  for_each          = local.log_groups
  name              = each.value
  retention_in_days = var.log_retention_days
  tags              = var.tags
}

# --- Task definitions -----------------------------------------------------
resource "aws_ecs_task_definition" "api" {
  count                    = local.create ? 1 : 0
  family                   = "${local.name}-api"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.api_cpu
  memory                   = var.api_memory
  execution_role_arn       = var.execution_role_arn
  task_role_arn            = var.api_role_arn

  container_definitions = jsonencode([
    {
      name      = "api"
      image     = var.api_image
      essential = true
      portMappings = [
        { containerPort = 3001, protocol = "tcp" }
      ]
      environment = [
        { name = "NODE_ENV", value = var.environment == "prod" ? "production" : "development" },
        { name = "API_PORT", value = "3001" },
        { name = "AWS_DRIVER", value = "aws" },
        { name = "LOG_FORMAT", value = "json" },
        # Must match the namespace the monitoring module's alarms read.
        { name = "METRICS_NAMESPACE", value = "RestorePoint/${var.environment}" },
      ]
      secrets = [
        { name = "DATABASE_URL", valueFrom = var.database_url_secret_arn },
        { name = "JWT_SECRET", valueFrom = var.jwt_secret_arn },
      ]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.service["api"].name
          "awslogs-region"        = local.region
          "awslogs-stream-prefix" = "api"
        }
      }
    }
  ])

  tags = var.tags
}

resource "aws_ecs_task_definition" "worker" {
  for_each                 = local.create ? { backup = "backup", verification = "verification", restore = "restore" } : {}
  family                   = "${local.name}-worker-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.worker_cpu
  memory                   = var.worker_memory
  execution_role_arn       = var.execution_role_arn
  task_role_arn = {
    backup       = var.backup_role_arn
    verification = var.verification_role_arn
    restore      = var.restore_role_arn
  }[each.key]

  container_definitions = jsonencode([
    {
      name      = "worker-${each.key}"
      image     = var.worker_image
      essential = true
      environment = [
        { name = "WORKER_ROLE", value = each.key },
        { name = "NODE_ENV", value = var.environment == "prod" ? "production" : "development" },
        { name = "AWS_DRIVER", value = "aws" },
        { name = "LOG_FORMAT", value = "json" },
        # Must match the namespace the monitoring module's alarms read.
        { name = "METRICS_NAMESPACE", value = "RestorePoint/${var.environment}" },
      ]
      secrets = [
        { name = "DATABASE_URL", valueFrom = var.database_url_secret_arn },
        { name = "JWT_SECRET", valueFrom = var.jwt_secret_arn },
      ]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.service[each.key].name
          "awslogs-region"        = local.region
          "awslogs-stream-prefix" = each.key
        }
      }
    }
  ])

  tags = var.tags
}

# --- Load balancer --------------------------------------------------------
resource "aws_lb" "api" {
  count              = local.create ? 1 : 0
  name               = "${local.name}-api"
  load_balancer_type = "application"
  subnets            = var.subnet_ids
  security_groups    = [var.alb_security_group_id]
  idle_timeout       = 120
  tags               = var.tags
}

resource "aws_lb_target_group" "api" {
  count       = local.create ? 1 : 0
  name        = "${local.name}-api"
  port        = 3001
  protocol    = "HTTP"
  vpc_id      = var.vpc_id
  target_type = "ip"

  health_check {
    path                = "/v1/health"
    matcher             = "200"
    interval            = 30
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }

  tags = var.tags
}

resource "aws_lb_listener" "http" {
  count             = local.create ? 1 : 0
  load_balancer_arn = aws_lb.api[0].arn
  port              = 80
  protocol          = "HTTP"

  # With a certificate, plain HTTP is redirected to HTTPS. Without one (dev)
  # the listener forwards, and that gap is stated in the README.
  dynamic "default_action" {
    for_each = var.certificate_arn == "" ? [1] : []
    content {
      type             = "forward"
      target_group_arn = aws_lb_target_group.api[0].arn
    }
  }

  dynamic "default_action" {
    for_each = var.certificate_arn == "" ? [] : [1]
    content {
      type = "redirect"
      redirect {
        port        = "443"
        protocol    = "HTTPS"
        status_code = "HTTP_301"
      }
    }
  }
}

resource "aws_lb_listener" "https" {
  count             = local.create && var.certificate_arn != "" ? 1 : 0
  load_balancer_arn = aws_lb.api[0].arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.certificate_arn

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api[0].arn
  }
}

# --- Services -------------------------------------------------------------
resource "aws_ecs_service" "api" {
  count           = local.create ? 1 : 0
  name            = "${local.name}-api"
  cluster         = aws_ecs_cluster.this.id
  task_definition = aws_ecs_task_definition.api[0].arn
  desired_count   = var.api_desired_count
  launch_type     = "FARGATE"

  network_configuration {
    subnets          = var.subnet_ids
    security_groups  = [var.api_security_group_id]
    assign_public_ip = var.assign_public_ip
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.api[0].arn
    container_name   = "api"
    container_port   = 3001
  }

  depends_on = [aws_lb_listener.http]

  tags = var.tags
}

resource "aws_ecs_service" "worker" {
  for_each        = local.create ? { backup = var.backup_desired_count, verification = var.verification_desired_count, restore = var.restore_desired_count } : {}
  name            = "${local.name}-worker-${each.key}"
  cluster         = aws_ecs_cluster.this.id
  task_definition = aws_ecs_task_definition.worker[each.key].arn
  desired_count   = each.value

  capacity_provider_strategy {
    capacity_provider = var.worker_capacity_provider
    weight            = 1
  }

  network_configuration {
    subnets          = var.subnet_ids
    security_groups  = [var.worker_security_group_id]
    assign_public_ip = var.assign_public_ip
  }

  tags = var.tags
}
