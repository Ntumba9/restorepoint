# Remote state for prod. Separate bucket and key from dev: separate state is
# the blast-radius boundary, not a workspace toggle.
terraform {
  backend "s3" {
    bucket       = "restorepoint-tfstate-prod"
    key          = "restorepoint/prod.tfstate"
    region       = "eu-west-1"
    encrypt      = true
    use_lockfile = true
  }
}
