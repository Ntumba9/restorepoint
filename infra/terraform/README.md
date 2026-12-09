# Terraform

Status: **unapplied and unvalidated against AWS.** The s3 module passed
`terraform validate` locally; nothing here has been planned or applied, and
the remaining modules from [docs/terraform-plan.md](../../docs/terraform-plan.md)
are Phase 8 work. Do not apply without reading that plan's cost notes.

Layout follows the plan: `modules/` holds reusable modules, `environments/`
holds per-environment composition with separate state. Secrets never appear
in tfvars; Terraform authenticates from the operator's environment.
