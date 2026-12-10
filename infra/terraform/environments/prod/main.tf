# Prod environment: same modules, production sizing and isolation.
#
# Private subnets with a NAT Gateway, Multi-AZ database with deletion
# protection, flow logs on, a separate restore-only database for restore
# targets, 90-day logs and two API tasks.
#
# Services are gated the same way as dev: nothing runs until an image and the
# runtime secrets exist. Applying prod is a reviewed, manual step and is
# explicitly out of scope for Phase 8 (plan only).

terraform {
  required_version = ">= 1.10"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.0"
    }
  }
}

provider "aws" {
  region = var.aws_region

  default_tags {
    tags = {
      Project     = "restorepoint"
      Environment = local.environment
      ManagedBy   = "terraform"
    }
  }
}

locals {
  environment = "prod"
}

module "networking" {
  source              = "../../modules/networking"
  environment         = local.environment
  enable_nat_gateway  = true
  enable_flow_logs    = true
  interface_endpoints = ["sqs", "secretsmanager", "kms"]
}

module "security" {
  source            = "../../modules/security"
  environment       = local.environment
  vpc_id            = module.networking.vpc_id
  vpc_cidr          = module.networking.vpc_cidr
  alb_ingress_cidrs = var.alb_ingress_cidrs
}

module "s3" {
  source                             = "../../modules/s3"
  environment                        = local.environment
  kms_key_arn                        = module.security.kms_key_arn
  noncurrent_version_expiration_days = 90
}

module "queues" {
  source      = "../../modules/queues"
  environment = local.environment
}

module "iam" {
  source                 = "../../modules/iam"
  environment            = local.environment
  artifact_bucket_arn    = module.s3.artifact_bucket_arn
  kms_key_arn            = module.security.kms_key_arn
  backup_queue_arn       = module.queues.queue_arns["backup-jobs"]
  verification_queue_arn = module.queues.queue_arns["verification-jobs"]
  restore_queue_arn      = module.queues.queue_arns["restore-jobs"]
}

module "rds" {
  source                    = "../../modules/rds"
  environment               = local.environment
  subnet_ids                = module.networking.db_subnet_ids
  security_group_id         = module.security.db_security_group_id
  restore_security_group_id = module.security.restore_db_security_group_id
  instance_class            = "db.t4g.small"
  allocated_storage         = 50
  multi_az                  = true
  backup_retention_days     = 7
  deletion_protection       = true
  performance_insights      = true
  create_restore_instance   = true
  restore_instance_class    = "db.t4g.micro"
}

module "compute" {
  source                   = "../../modules/compute"
  environment              = local.environment
  vpc_id                   = module.networking.vpc_id
  subnet_ids               = module.networking.app_subnet_ids
  assign_public_ip         = module.networking.app_assign_public_ip
  alb_security_group_id    = module.security.alb_security_group_id
  api_security_group_id    = module.security.api_security_group_id
  worker_security_group_id = module.security.worker_security_group_id
  api_role_arn             = module.iam.api_role_arn
  backup_role_arn          = module.iam.backup_role_arn
  verification_role_arn    = module.iam.verification_role_arn
  restore_role_arn         = module.iam.restore_role_arn
  execution_role_arn       = module.iam.execution_role_arn
  enable_services          = var.enable_services
  api_image                = var.api_image
  worker_image             = var.worker_image
  database_url_secret_arn  = var.database_url_secret_arn
  jwt_secret_arn           = var.jwt_secret_arn
  certificate_arn          = var.certificate_arn
  api_desired_count        = 2
  worker_capacity_provider = "FARGATE"
  log_retention_days       = 90
}

module "monitoring" {
  source          = "../../modules/monitoring"
  environment     = local.environment
  log_group_names = module.compute.log_group_names
  queue_names     = module.queues.queue_names
  dlq_names       = module.queues.dlq_names
  alb_arn_suffix  = module.compute.alb_arn_suffix
  alarm_email     = var.alarm_email
}
