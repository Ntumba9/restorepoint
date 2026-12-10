# Phase 8 acceptance: Terraform infrastructure

Status: **written, formatted and validated; never planned or applied against
AWS.** No AWS account is attached to this repository, so there is no plan
output and nothing was provisioned. That is stated here rather than dressed up:
the modules exist, CI validates them on every push, and the plan/apply
procedure is written down for the day an account exists.

## What was built

**Modules** (`infra/terraform/modules/`)

| Module       | What it creates                                                                                                                                       |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `networking` | VPC across two AZs, public subnets, private subnets, IGW, optional NAT Gateway, S3 gateway endpoint, optional interface endpoints, optional flow logs |
| `security`   | Platform CMK with rotation and a key policy that delegates to IAM, aliased; security groups for ALB, API, workers, platform DB and restore DB         |
| `iam`        | One task role per process (API, backup, verification, restore) scoped to prefix ARNs, plus a separate ECS execution role                              |
| `s3`         | Artifact bucket and access-log bucket, versioning, public access block, SSE-KMS default, TLS-only and KMS-only policy, lifecycle rules (from Phase 5) |
| `queues`     | Three job queues with visibility timeouts above the worker heartbeat interval, three DLQs with 14-day retention, EventBridge Scheduler group          |
| `rds`        | Platform PostgreSQL with RDS-managed master password in Secrets Manager, optional restore-only instance (prod)                                        |
| `compute`    | ECS cluster, log groups, task definitions, services and ALB (all gated on `enable_services`)                                                          |
| `monitoring` | Log-based failure metrics, alarms on DLQ depth and failure signals, SNS topic, CloudWatch dashboard                                                   |

**Environments** (`infra/terraform/environments/{dev,prod}`): separate
directories with separate state, composing the same modules with different
sizing, HA and cost choices. `bootstrap/` creates the state buckets once, with
local state.

**State**: S3 backend per environment, native lock file (`use_lockfile = true`),
versioning, SSE-S3, public access blocked, TLS-only policy, `prevent_destroy` on
the bucket. No DynamoDB table.

**CI**: a `terraform` job runs `terraform fmt -check -recursive` and
`terraform validate` on the bootstrap config, every module and both
environments. A separate `terraform-plan` job runs `plan` for dev and prod when
a plan role is configured on the repository (`vars.AWS_PLAN_ROLE_ARN`); today it
is skipped, which is the honest state.

## How it was verified

**Format and validate, locally and in CI.** `terraform fmt -check -recursive`
passes. `terraform validate` reports `Success! The configuration is valid.` for
all eleven configurations: bootstrap, the eight modules, dev and prod. Four
validation warnings appeared during the work (`data.aws_region.current.name` is
deprecated in provider 5.x); they were fixed and the configurations now validate
with no warnings.

**State locking, exercised.** The roadmap asks for a concurrent-plan proof. Real
concurrency against AWS is not available here, so the mechanism was exercised
against a local S3-compatible server instead:

1. S3 backend with `use_lockfile = true`, state written by a first `apply`.
2. A lock object written out of band at `<key>.tflock`, standing in for a second
   process holding the lock.
3. `terraform plan` failed with `Error: Error acquiring the state lock`, caused
   by a conditional `PutObject` returning `PreconditionFailed`. Terraform
   refuses to proceed rather than writing concurrently.
4. After removing the lock object, `terraform plan` completed with no changes.

That proves Terraform's native lock file is consulted and enforced through a
conditional write. It does **not** prove behaviour against real S3, and it is not
the same as two `plan` processes racing: that remains a gap below.

**Cost review.** Every cost-bearing resource is listed with an order-of-magnitude
monthly figure in [infra/terraform/README.md](infra/terraform/README.md#cost-order-of-magnitude):
about 20-25 USD/month for the dev environment as it would plan today (services
gated off, no NAT, no endpoints), 50-65 USD with services running, and roughly
290-370 USD for prod. Prices are eu-west-1 list prices, not quotes.

## Decisions taken, with reasons

- **Services gated off** (`enable_services = false`). No image is published and
  no runtime secret exists, so creating ECS services would create crash-looping
  tasks. Cluster, log groups, queues, database, buckets and alarms are created
  regardless.
- **Dev has no NAT Gateway and no interface endpoints.** Dev tasks run in the
  public subnets with a public IP; the networking module owns that decision
  (`app_subnet_ids`, `app_assign_public_ip`) so compute and rds cannot disagree.
  Prod keeps tasks private with one NAT Gateway plus SQS, Secrets Manager and KMS
  endpoints.
- **One shared CMK per environment**, isolation by key prefix and KMS encryption
  context with runtime grants (ADR 0006). A key per organisation would multiply
  cost and rotation work without adding a boundary the grants do not provide.
- **No secrets in state.** RDS generates its master password into Secrets
  Manager (`manage_master_user_password`); the runtime `DATABASE_URL` and
  `JWT_SECRET` are created out of band and injected into task definitions by
  ARN. Assembling a connection URL in Terraform would put the password in state.
- **Restore targets get a separate instance in prod.** The restore engine
  provisions throwaway databases; in prod they land on the `restore` instance,
  reachable only from worker tasks.
- **Per-process task roles.** The backup role can write artifacts but not read
  them; the verification role can read, move and delete; the restore role can
  only read. Prefix ARNs, never `*`.
- **Object Lock deferred.** Compliance-mode retention would block the
  retention-driven deletion the platform itself performs, and governance mode
  needs a retention design. Left as a Phase 11/14 decision rather than switched
  on quietly.

## Known gaps (untested or not delivered, stated plainly)

- **No plan, no apply, no AWS resources.** No account, no credentials. Nothing
  in this repository has been deployed. Plan-time errors that validation cannot
  catch (instance class availability per AZ, service quotas, IAM policy size,
  provider-side validation of every argument) are unverified until a first plan
  runs.
- **The concurrent-plan locking proof is emulated.** It used a local
  S3-compatible server, not real S3, and a stand-in lock object rather than two
  racing processes.
- **No CI credentials path is configured.** The `terraform-plan` job is written
  but skipped: it needs an OIDC role (`AWS_PLAN_ROLE_ARN`) and the state buckets
  to exist first.
- **No container images, no ECR, no build.** Phase 9. The ECS task definitions
  reference image variables that are empty by default.
- **Prod sizing is a plan, not a measurement.** `db.t4g.small` Multi-AZ and the
  Fargate task sizes come from the Phase 1 plan and public pricing; nothing has
  been benchmarked.
- **No WAF, no custom domain, HTTP until a certificate ARN is supplied.** Phase
  9/11.
- **Flow logs, alarms and the dashboard have never emitted a datapoint.** They
  are configured, not observed. The roadmap's "killing a worker produces a
  visible alarm trail" is a Phase 10 test.
- **RPO-breach alarm does not exist yet.** It needs the RPO metric the platform
  will publish in Phase 10.
