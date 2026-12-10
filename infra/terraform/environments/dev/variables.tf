variable "aws_region" {
  description = "AWS region for the dev environment."
  type        = string
  default     = "eu-west-1"
}

variable "alb_ingress_cidrs" {
  description = "CIDRs allowed to reach the dev load balancer."
  type        = list(string)
  default     = ["0.0.0.0/0"]
}

variable "enable_services" {
  description = "Create task definitions, ECS services and the load balancer. Needs a published image and the runtime secrets."
  type        = bool
  default     = false
}

variable "api_image" {
  description = "API image reference, e.g. <account>.dkr.ecr.eu-west-1.amazonaws.com/restorepoint-api:<tag>."
  type        = string
  default     = ""
}

variable "worker_image" {
  description = "Worker image reference (same image, WORKER_ROLE selects behaviour)."
  type        = string
  default     = ""
}

variable "database_url_secret_arn" {
  description = "Secrets Manager ARN holding the platform DATABASE_URL. Created out of band so the password stays out of state."
  type        = string
  default     = ""
}

variable "jwt_secret_arn" {
  description = "Secrets Manager ARN holding JWT_SECRET."
  type        = string
  default     = ""
}

variable "alarm_email" {
  description = "Optional email subscribed to the alarm topic."
  type        = string
  default     = ""
}
