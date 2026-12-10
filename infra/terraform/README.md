# Terraform

Status: **written, formatted and validated; never planned or applied against
AWS.** `terraform fmt -check -recursive` and `terraform validate` pass on every
module and both environments (and run in CI). No AWS account is attached to
this repository, so no plan output exists yet and nothing has been provisioned.
The exact plan procedure is below, and the gaps are stated in
[docs/phase-8-acceptance.md](../../docs/phase-8-acceptance.md).

Layout follows [docs/terraform-plan.md](../../docs/terraform-plan.md):

```text
infra/terraform/
├── bootstrap/          # state buckets, applied once by hand with local state
├── modules/
│   ├── networking/     # VPC, two AZs, subnets, NAT (prod only), endpoints, flow logs
│   ├── security/       # artifact CMK, security groups per tier
│   ├── iam/            # one task role per process, scoped by prefix ARN
│   ├── s3/             # artifact and access-log buckets, lifecycle, TLS/KMS-only policy
│   ├── queues/         # three job queues + DLQs, EventBridge Scheduler group
│   ├── rds/            # platform database (+ restore-only instance in prod)
│   ├── compute/        # ECS cluster, task definitions, services, ALB
│   └── monitoring/     # log-based failure metrics, alarms, dashboard
└── environments/
    ├── dev/            # cheapest configuration that still proves the platform
    └── prod/           # private subnets, Multi-AZ, deletion protection, restore instance
```

## How to plan

Nothing below has been run: it needs an AWS account and credentials.

```bash
cd infra/terraform/bootstrap
terraform init
terraform apply -var="account_alias=<your-label>"   # creates the state buckets

cd ../environments/dev
terraform init                                       # S3 backend, native lock file
terraform plan -out=tfplan
terraform show -json tfplan > plan.json              # review before any apply
```

`environments/prod` is the same procedure with its own state bucket and key.
Promotion is a reviewed PR: module change, dev plan, dev apply, verification,
prod plan, prod apply.

## State and locking

- One state bucket per environment (`restorepoint-tfstate-dev`,
  `restorepoint-tfstate-prod`), one key per environment. Separate directories
  rather than workspaces: the blast radius of applying in the wrong place is
  smaller.
- Locking uses the S3 backend's **native lock file** (`use_lockfile = true`,
  Terraform >= 1.10). A lock object sits next to the state object, so a second
  `plan` or `apply` fails fast instead of writing concurrently. No DynamoDB
  table is needed, which removes a component to secure and pay for.
- The state bucket is versioned, encrypted (SSE-S3), public access blocked and
  TLS-only. `prevent_destroy` guards the bucket itself.
- **Not yet proven:** the concurrent-plan test from the roadmap needs the
  bucket and two processes against real S3. See the acceptance doc.

## What is deliberately not in state

- **Database passwords.** The platform database uses
  `manage_master_user_password = true`, so RDS generates the master password
  into Secrets Manager and it never appears in tfvars or state.
- **The runtime `DATABASE_URL` and `JWT_SECRET`.** Both are injected into task
  definitions by ARN from Secrets Manager. Terraform does not create them,
  because assembling a connection URL with a password would put the password in
  state. Creating them is a deploy-time step:
  `aws secretsmanager create-secret --name restorepoint/dev/database-url --secret-string "postgresql://..."`.
- **Backup schedules and registered database credentials.** Runtime data owned
  by the API (EventBridge Scheduler group is Terraform's; the schedules are not).
- **Container images.** No image registry or build is defined here; Phase 9
  builds and pushes them.

## Decisions worth knowing

**Services are gated off.** `enable_services = false` in both environments.
Task definitions, ECS services and the ALB are created only when an image and
the runtime secrets exist. A dev plan that created services today would create
services that crash-loop, which is worse than an honest empty plan. The cluster,
log groups, queues, database, buckets and alarms are created either way.

**Dev has no NAT Gateway.** A NAT Gateway is about 32 USD/month, the largest
avoidable dev cost. Dev tasks run in the public subnets with a public IP
(`app_assign_public_ip` comes from the networking module so compute and rds
cannot disagree). Because of that, dev also skips interface VPC endpoints:
they would be billed for traffic that never uses them. Prod keeps tasks private
with one NAT Gateway and adds SQS, Secrets Manager and KMS endpoints.

**One shared CMK, isolation by prefix and encryption context.** Per ADR 0006
the artifact bucket is shared per environment and tenants are separated by key
prefix plus KMS encryption context, with grants created at runtime. A key per
organisation would multiply KMS cost and rotate more slowly without adding a
boundary the grants do not already provide.

**Restore targets get their own database instance in prod.** The restore engine
provisions a throwaway database per restore; in prod those land on the separate
`restore` instance, never on the platform database. Its security group accepts
connections from worker tasks only.

**Task roles are per process.** The backup worker can write artifacts but not
read them back; the verification worker can read, move and delete them but not
write backups; the restore worker can only read and consume its queue. Prefix
ARNs, never `*`. The ECS execution role (image pull, log writes) is separate
from every task role.

**Log-based metrics key on structured events.** The workers log JSON with an
`event` field, so metric filters match `{ $.event = "restore_failed" }` and
friends rather than prose. Alarms publish to one SNS topic; an email
subscription is optional (`alarm_email`) because a real on-call channel is an
operator decision.

**Object Lock is not enabled.** It was left open in the plan. Compliance-mode
retention would block the retention-driven deletion the platform itself
performs, and governance mode needs a deliberate retention policy design. It
stays a Phase 11/14 decision with the cost and operational analysis, rather
than being switched on quietly.

**No WAF, no rate limiting, no custom domain.** Those are Phase 11 (hardening)
and Phase 9 (deploy) decisions; the ALB listener serves HTTP until an ACM
certificate ARN is supplied (`certificate_arn`), at which point 80 redirects
to 443.

## Cost, order of magnitude

eu-west-1 list prices, before any savings plan. Not quotes: check the AWS
Pricing Calculator before provisioning.

| Dev, services disabled (what a plan creates today) | Approx. monthly |
| -------------------------------------------------- | --------------- |
| RDS db.t4g.micro, 20 GB gp3, single-AZ             | ~15-18 USD      |
| KMS CMK (1) + requests                             | ~1-2 USD        |
| S3 (artifacts, logs) + requests                    | < 2 USD         |
| SQS (3 queues + DLQs, low volume)                  | < 1 USD         |
| CloudWatch logs (7-day) + alarms + dashboard       | < 3 USD         |
| VPC (no NAT, no endpoints)                         | 0 USD           |
| **Total**                                          | **~20-25 USD**  |

Turning dev services on adds an ALB (~18 USD) and Fargate tasks (~10-20 USD),
so a fully running dev environment is roughly 50-65 USD/month.

| Prod, services disabled               | Approx. monthly  |
| ------------------------------------- | ---------------- |
| RDS db.t4g.small Multi-AZ, 50 GB      | ~120-140 USD     |
| Restore-only db.t4g.micro (stoppable) | ~15-18 USD       |
| NAT Gateway (1) + data processing     | ~35-40 USD       |
| Interface endpoints (3 across 2 AZs)  | ~40-45 USD       |
| ALB (when services are on)            | ~18 USD          |
| Fargate: 2 API + 3 workers            | ~50-80 USD       |
| KMS, S3, SQS, CloudWatch              | ~15-25 USD       |
| **Total**                             | **~290-370 USD** |

The cheapest honest path for this project stays local development against the
embedded Postgres and in-memory drivers used by the test suites, with a real
dev environment applied only for validation windows and destroyed afterwards.
