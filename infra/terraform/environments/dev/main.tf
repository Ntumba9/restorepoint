# Dev environment. Phase 5 wires only the s3 module; the remaining modules
# from docs/terraform-plan.md land with Phase 8, which is also when this is
# first planned/applied against a real account.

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
  region = "eu-west-1"
}

variable "kms_key_arn" {
  description = "Platform CMK ARN (created by the security module in Phase 8; placeholder until then)."
  type        = string
}

module "s3" {
  source       = "../../modules/s3"
  environment  = "dev"
  kms_key_arn  = var.kms_key_arn
}
