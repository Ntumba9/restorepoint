# Remote state for dev. The bucket is created by infra/terraform/bootstrap,
# which is applied once, by hand, with local state.
#
# Locking uses the S3 backend's native lock file (Terraform >= 1.10), so there
# is no DynamoDB table to provision. A lock file next to the state object means
# a second `terraform plan` fails fast instead of writing concurrently.
terraform {
  backend "s3" {
    bucket       = "restorepoint-tfstate-dev"
    key          = "restorepoint/dev.tfstate"
    region       = "eu-west-1"
    encrypt      = true
    use_lockfile = true
  }
}
