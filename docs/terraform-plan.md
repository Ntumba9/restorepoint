# Terraform Infrastructure Plan

Status: Phase 1 plan, implemented in Phase 8 (see [phase-8-acceptance.md](phase-8-acceptance.md)). **Nothing has been provisioned, planned or applied against AWS.** Cost figures are order-of-magnitude estimates from public AWS pricing, not quotes; verify in the AWS Pricing Calculator before provisioning anything.

## Layout

```text
infra/terraform/
├── modules/
│   ├── networking/    # VPC, subnets, routing, NAT, endpoints
│   ├── security/      # KMS keys, security groups, Secrets Manager policies
│   ├── iam/           # roles, policies, instance/task profiles
│   ├── s3/            # artifact bucket, logging bucket, lifecycle, Object Lock
│   ├── rds/           # platform metadata PostgreSQL (+ restore-only instance in prod)
│   ├── queues/        # SQS queues + DLQs, EventBridge Scheduler group
│   ├── compute/       # ECS cluster, services, task definitions, ALB
│   └── monitoring/    # log groups, metric filters, alarms, dashboard
├── environments/
│   ├── dev/           # cost-conscious dev configuration
│   │   ├── main.tf
│   │   ├── backend.tf
│   │   ├── variables.tf
│   │   └── terraform.tfvars   # non-secret values only
│   └── prod/
│       ├── main.tf
│       ├── backend.tf
│       ├── variables.tf
│       └── terraform.tfvars
└── README.md          # every significant infrastructure decision, per module
```

Environments are separate directories with separate state, not workspaces: the blast radius of `terraform apply` in the wrong directory is smaller, and dev/prod diverge enough (instance classes, Multi-AZ, Object Lock) that shared code is in the modules, not in tfvars toggles.

## State

- Remote state in S3 (one bucket per environment: `restorepoint-tfstate-<env>`), `key = restorepoint/<env>.tfstate`.
- State locking via the S3 backend's native `use_lockfile = true` (Terraform >= 1.10 behaviour; confirm the version requirement in Phase 8 — a DynamoDB lock table is the fallback if the pinned version is older). **Decision deferred and marked: unverified until Phase 8.**
- State bucket: versioning on, public access blocked, SSE-KMS. State contains no secrets by design (secrets come from Secrets Manager at runtime, never from tfvars), but it is treated as sensitive regardless.
- No credentials in code: Terraform authenticates via the operator's environment (OIDC from GitHub Actions in CI, local AWS profile otherwise).

## Modules

### networking

- VPC, 2 AZs. Public subnets (ALB only) and private subnets (API, workers, RDS).
- **Dev**: no NAT Gateway (about 32 USD/month each — the single biggest avoidable dev cost). Workers reach S3/Secrets Manager/SQS through **VPC gateway/interface endpoints** instead; interface endpoints cost about 7 USD/month each — dev keeps only S3 (gateway, free) + SQS + Secrets Manager endpoints, workers run with a public-subnet placement option for everything else, clearly documented as a dev-only tradeoff. Alternative under evaluation: run the whole dev tier on LocalStack and provision dev AWS resources only when Phase 8 needs real validation.
- **Prod**: NAT Gateway per AZ (2), VPC endpoints for S3 and DynamoDB-adjacent services where they reduce NAT traffic.
- Flow logs to CloudWatch in prod; off in dev (cost).

### security

- KMS customer-managed key for artifacts; key policy grants the platform roles use; per-organisation data keys via grants at runtime (see [adr/0006](adr/0006-per-organisation-kms-data-keys.md)).
- Security groups: least-open — ALB:443 from internet; API from ALB only; workers egress-only; RDS from API/workers only, on 5432.
- Secrets Manager: no secrets created by Terraform content — only the access policy; registered database credentials are created at runtime by the API.

### iam

- Task roles per worker role (backup/verification/restore) with the minimum actions:
  - backup: `s3:PutObject`/`s3:AbortMultipartUpload` on `arn:aws:s3:::<bucket>/org/*`, `secretsmanager:GetSecretValue` on `restorepoint/db-credentials/*`, KMS `GenerateDataKey`/`Encrypt` via grant, SQS consume on backup queue.
  - verification: `s3:GetObject` on the same prefix, SQS consume on verification queue.
  - restore: `s3:GetObject`, SQS consume on restore queue.
  - API role: Secrets Manager `CreateSecret`/`GetSecretValue`/`DeleteSecret` on the credentials prefix, SQS send, EventBridge Scheduler manage on the platform group.
- Wildcards scoped by prefix ARNs, never `*`. Permission boundaries considered but deferred to Phase 11 (security hardening).

### s3

- `restorepoint-backups-<env>`: versioning, default-deny public, TLS-only policy, SSE-KMS default encryption.
- Lifecycle: incomplete multipart abort after 7 days; noncurrent versions expire after 90 days (dev) / per retention policy (prod); optional Glacier Instant Retrieval transition driven by retention policy tags.
- **Object Lock**: under evaluation for prod (ransomware resistance). Decision in Phase 8 with cost and operational analysis (compliance mode blocks retention-driven deletion until the retain-until date). Not enabled by default; flagged here so nobody assumes it.
- Access logging to a separate `restorepoint-logs-<env>` bucket.

### rds

- Platform metadata DB: PostgreSQL 16. **Dev**: `db.t4g.micro`, single-AZ, 20 GB gp3, 1-day backup retention (about 15-20 USD/month). **Prod**: `db.t4g.small`, Multi-AZ, 7-day automated backups, deletion protection, Performance Insights.
- Restore-only instance (prod): `db.t4g.micro`, stopped when no restore is active (Phase 7 automation; manual in between).
- Credentials: master password generated by Terraform into Secrets Manager (`manage_master_user_password = true`), never in state output.

### queues

- `restorepoint-backup-jobs`, `restorepoint-verification-jobs`, `restorepoint-restore-jobs`, each standard (not FIFO — see [adr/0002](adr/0002-sqs-standard-queues-with-idempotency.md)), visibility timeout > job heartbeat interval (backup: 15 min initial, extended by worker heartbeats), `maxReceiveCount = 3` into per-queue DLQs with 14-day retention.
- EventBridge Scheduler group `restorepoint` for backup schedules; schedules themselves are created at runtime by the API, not by Terraform.

### compute

- ECS Fargate cluster. Services: `api` (behind an ALB, dev: 1 task; prod: 2+), `worker-backup`, `worker-verification`, `worker-restore` (dev: desired 0 with CLI scale-up; prod: backup/verification desired 1, autoscaling on queue depth).
- Task sizes start small (0.5 vCPU / 1 GB for API and verification; 1 vCPU / 2 GB for backup/restore — dumps stream, so memory stays bounded; revisit with measurements in Phase 10).
- Fargate Spot for workers in dev.
- EC2 (from the spec's stack list) is used only if Phase 8 measurements show Fargate unsuitable; the spec allows this ("Use AWS ECS Fargate if container orchestration becomes necessary" — it is necessary for queue-driven workers).

### monitoring

- Log groups per service, 30-day retention (dev) / 90 days (prod).
- Metric filters: job failure categories, verification failures, restore failures; alarms to an SNS topic (email subscription in dev; PagerDuty-class integration is a prod operator decision, not assumed).
- One CloudWatch dashboard per environment: queue depths/ages, job rates, durations, API p95, DLQ counts.

## Cost-conscious development configuration

Honest expectation, eu-west-1 list prices, dev environment, before any optimisation:

| Resource                                         | Approx. monthly |
| ------------------------------------------------ | --------------- |
| RDS db.t4g.micro (single-AZ)                     | ~15-20 USD      |
| ECS Fargate (API 1 small task, workers mostly 0) | ~10-20 USD      |
| ALB                                              | ~18 USD         |
| S3 + requests + a few GB of artifacts            | < 5 USD         |
| VPC endpoints (kept set)                         | ~15 USD         |
| KMS (1 CMK + requests)                           | ~1-2 USD        |
| CloudWatch logs/alarms (dev volumes)             | < 5 USD         |

Order of magnitude: **~65-90 USD/month for a real dev deployment**, dominated by ALB, NAT alternatives and RDS. The near-zero path is LocalStack-only development (compute and managed services emulated locally), provisioning the real dev environment only for Phase 8/10 validation and tearing it down after. Both paths are documented so the choice is explicit, not accidental.

## Environments and promotion

- Dev and prod are identical module compositions with different sizing/HA parameters. A change promotes by PR: module change -> dev plan -> dev apply -> verification -> prod plan -> prod apply with approval.
- CI (Phase 9) runs `fmt -check`, `validate`, `plan` on PRs, `apply` only on protected branches with environment approval. Terraform never applies prod automatically on merge without an approval gate.

## What Terraform deliberately does not manage

- Backup schedule definitions (runtime data, owned by the API/EventBridge).
- Registered database credentials (runtime secrets, owned by Secrets Manager via the API).
- User/organisation data (application data, owned by the platform DB).
