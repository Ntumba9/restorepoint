variable "aws_region" {
  description = "AWS region for the prod environment."
  type        = string
  default     = "eu-west-1"
}

variable "alb_ingress_cidrs" {
  description = "CIDRs allowed to reach the prod load balancer. Narrow this, or put a WAF in front (Phase 11 decision)."
  type        = list(string)
  default     = ["0.0.0.0/0"]
}

variable "enable_services" {
  description = "Create task definitions, ECS services and the load balancer. Off until an image and the runtime secrets exist."
  type        = bool
  default     = false
}

variable "api_image" {
  description = "API image reference."
  type        = string
  default     = ""
}

variable "worker_image" {
  description = "Worker image reference."
  type        = string
  default     = ""
}

variable "database_url_secret_arn" {
  description = "Secrets Manager ARN holding the platform DATABASE_URL."
  type        = string
  default     = ""
}

variable "jwt_secret_arn" {
  description = "Secrets Manager ARN holding JWT_SECRET."
  type        = string
  default     = ""
}

variable "certificate_arn" {
  description = "ACM certificate ARN for the HTTPS listener."
  type        = string
  default     = ""
}

variable "alarm_email" {
  description = "Email subscribed to the alarm topic."
  type        = string
  default     = ""
}
