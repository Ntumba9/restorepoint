# RestorePoint System Architecture

Status: Phase 1 specification. Nothing here has been implemented or tested against AWS.

## 1. Purpose and scope

RestorePoint is a multi-tenant platform that backs up business-critical PostgreSQL databases on a schedule or on demand, stores the artifacts encrypted in Amazon S3, verifies their integrity independently of the upload, and restores them into isolated environments under an auditable, measured process.

In scope for v1: PostgreSQL logical backups, S3 artifact storage, integrity verification, isolated restores, RPO/RTO tracking, organisation-level multi-tenancy, audit logging, Terraform-managed infrastructure.

Out of scope for v1: MySQL and other engines (designed for, not built), continuous WAL archiving / point-in-time recovery, cross-region replication, agent-based host backups.

## 2. Architectural principles

1. **A successful upload is not a successful backup.** Verification is a separate lifecycle stage with its own job, not a checkbox on the upload path.
2. **Long-running work never blocks HTTP.** All backup, verification and restore work is asynchronous, driven by queues. The API accepts requests, persists intent, and returns immediately.
3. **Everything is idempotent.** Jobs carry idempotency keys; retries, duplicate queue deliveries and re-driven schedules must not produce duplicate artifacts or double-restores.
4. **Isolation is a hard boundary.** Organisation-level data isolation is enforced at the API layer, at the database layer (row-level security), and in storage layout (per-organisation S3 prefixes and KMS data keys).
5. **Restores are rehearsed, measured and verified.** Every restore runs against an isolated target, is verified before being marked ready, and records actual RTO/RPO measurements.
6. **No fabricated readiness.** Features are marked simulated, untested or verified. LocalStack is used for local development and is always labelled as emulation, never presented as AWS.

## 3. System context

```text
Operators (web dashboard) ──> RestorePoint platform ──> Customer-registered PostgreSQL databases
                                    │
                                    ├── AWS S3 (encrypted backup artifacts)
                                    ├── AWS SQS / EventBridge (async jobs, scheduling)
                                    ├── AWS Secrets Manager (database credentials)
                                    ├── AWS KMS (encryption keys)
                                    └── AWS CloudWatch (logs, metrics, alarms)
```

The platform itself is stateless apart from its metadata database (RDS PostgreSQL) and the artifact store (S3). Workers are ephemeral and horizontally scalable.

## 4. Components

### 4.1 Application layer

**Web dashboard (Next.js).** Server-rendered operational UI: overview dashboard, infrastructure, database connections, backup management, backup history, recovery management, monitoring, audit logs, organisation settings. Talks only to the REST API; never to the database or AWS directly.

**REST API (NestJS).** Modules:

- `auth` — session tokens (JWT access + refresh), password hashing with argon2.
- `organisations` — organisation management, membership, RBAC enforcement.
- `database-instances` — registration, connection testing, credential handoff to Secrets Manager.
- `schedules` — backup schedule CRUD; syncs to EventBridge Scheduler.
- `backups` — manual backup trigger, job status, history, artifact metadata.
- `verifications` — verification run results and reports.
- `restores` — restore requests, approval, status.
- `retention` — retention policy CRUD.
- `audit` — audit log query API.
- `health` — liveness/readiness.

Cross-cutting: request validation (class-validator), structured logging (pino), rate limiting (per-user and per-IP), global exception filter mapping domain errors to HTTP responses.

**Authorisation model.** Roles per organisation: `OWNER`, `ADMIN`, `OPERATOR`, `VIEWER`. Owners/admins manage members, instances, schedules and policies; operators run backups and restores; viewers read. Restore _approval_ (cutover) requires ADMIN or above. Every query is scoped by `organisation_id` from the membership, never from client input.

### 4.2 Metadata store (PostgreSQL on RDS)

Stores organisations, users, memberships, registered database instances, schedules, retention policies, backup jobs, artifacts, verification runs, restore jobs and audit events. Managed with Prisma migrations. Row-level security policies enforce organisation isolation as defence in depth (see [database-schema.md](database-schema.md)). Registered database passwords are **never** stored here — only a Secrets Manager reference.

### 4.3 Job queues (SQS) and scheduling (EventBridge)

Three queues, each with a dead-letter queue (DLQ) after 3 receives:

- `backup-jobs` — backup execution requests.
- `verification-jobs` — post-backup integrity verification.
- `restore-jobs` — restore orchestration.

Schedules are created as EventBridge Scheduler schedules (one per enabled backup schedule) targeting the backup queue with the job payload. Manual backups post directly to the queue. FIFO queues were considered and rejected: ordering across independent database instances is not required, and standard queues with idempotency keys give higher throughput and simpler retry semantics (see [adr/0002](adr/0002-sqs-standard-queues-with-idempotency.md)).

### 4.4 Workers (ECS Fargate)

Separate task definitions for backup, verification and restore workers, each scaling independently (min 0 in dev, min 1 in prod for the backup worker). Workers:

1. Long-poll their queue.
2. Claim the job in the metadata store (`SELECT ... FOR UPDATE SKIP LOCKED` on status transition, guarded by the idempotency key).
3. Execute, heartbeating progress to the job record.
4. Write results and transition state in a transaction.
5. Delete the queue message only after the state transition commits.

Failure handling: visibility-timeout expiry re-delivers the message; the worker detects the already-claimed job and resumes or fails it with a categorized reason. Exhausted retries land in the DLQ, raise a CloudWatch alarm, and mark the job `FAILED` with `failure_category`.

### 4.5 Backup engine

Execution per job (full detail in [backup-lifecycle.md](backup-lifecycle.md)):

1. Load the database instance; fetch credentials from Secrets Manager (in-memory only, never logged).
2. Run `pg_dump --format=custom` against the registered database, streaming output.
3. Stream into S3 via multipart upload under `org/<org_id>/db/<instance_id>/<backup_id>.dump`, SSE-KMS encrypted with the organisation's data key, computing SHA-256 incrementally over the stream.
4. On upload completion, persist the artifact record (S3 key, version ID, size, checksum) in the same transaction that transitions the job.
5. Enqueue a verification job. The backup is **not** complete at this point.

Interruption at any step leaves a resumable or safely-restartable job; partial multipart uploads are aborted by the worker on failure and by a bucket lifecycle rule within 7 days regardless.

### 4.6 Verification engine

Independent of the backup worker:

1. **Checksum recomputation** — read the object back from S3, recompute SHA-256, compare with the recorded value.
2. **Archive structure validation** — run `pg_restore --list` against the downloaded artifact to prove the archive is parseable and enumerate its contents.
3. **Metadata consistency** — verify size, engine version, and table-of-contents against the job record.

Results are stored as a verification run with a structured report. Only a verified artifact is eligible for restore and counts toward RPO. Failed verification marks the backup `FAILED` (with the artifact retained for forensics, quarantined under a `quarantine/` prefix), alerts, and triggers a retry of the backup per policy.

### 4.7 Restore engine

Orchestrated state machine (full detail in [restoration-lifecycle.md](restoration-lifecycle.md)):

1. Restore request references a **verified** artifact and an isolated target (a throwaway database on the platform's own RDS instance in dev; a dedicated ephemeral instance in prod).
2. Pre-restore verification: re-check artifact checksum before use.
3. `pg_restore` into the isolated target, never over the source.
4. Post-restore verification: row counts per table against the archive's table-of-contents expectations, constraint and index checks, and optional user-defined validation queries.
5. Mark `READY` with measured durations (feeding RTO metrics). Promotion/cutover to replace a source database is a separate, explicitly approved action and is out of scope for automation in v1.

### 4.8 Storage layer (S3)

- One bucket per environment, default-deny public access, TLS-only bucket policy.
- SSE-KMS with a customer-managed key; per-organisation data keys via KMS grants (see [adr/0006](adr/0006-per-organisation-kms-data-keys.md)).
- Versioning enabled; noncurrent versions expire per retention policy.
- Lifecycle rules: transition to S3 Glacier Instant Retrieval after N days (configurable per retention policy), expire per policy.
- Object Lock (compliance mode) on the production bucket for ransomware resistance — final decision deferred to Phase 8 with a cost note, since Object Lock interacts with retention deletion (see [terraform-plan.md](terraform-plan.md)).

### 4.9 Observability

- **Structured logs** (JSON, pino) from API and workers, shipped to CloudWatch Logs with correlation IDs (`job_id`, `organisation_id`, `request_id`).
- **Metrics** (CloudWatch custom metrics): backup success/failure rates, backup and restore durations, artifact sizes, queue depths and ages, verification failure counts.
- **Alarms**: DLQ non-empty, verification failure, restore failure, backup overdue per schedule (RPO breach), API 5xx rate.
- **Dashboards**: one operational CloudWatch dashboard per environment; the product dashboard reads the same metrics via the API.

### 4.10 Audit

Every security-relevant action (login, member changes, instance registration, credential rotation, manual backup, schedule change, restore request/approval/completion, retention change, failed authorisation) writes an append-only audit event: actor, action, resource, metadata, IP, timestamp. Audit events are written in the same transaction as the action they describe, so an action cannot succeed without its audit record.

## 5. Data flows

### Scheduled backup

```text
EventBridge Scheduler ──> SQS backup-jobs ──> backup worker ──> pg_dump ──> S3 (KMS)
                                                    │                        │
                                                    └──> job + artifact rows ┘
                                                    └──> SQS verification-jobs ──> verification worker ──> report + status
```

### Manual restore

```text
Operator ──> API (POST /restores) ──> restore job row (REQUESTED) ──> SQS restore-jobs
       ──> restore worker ──> checksum re-check ──> pg_restore to isolated target
       ──> post-restore verification ──> READY (RTO recorded) ──> audit events throughout
```

## 6. Challenges to the specification

The spec asked to be challenged where necessary. Decisions below diverge from or refine the brief, each with an ADR.

1. **Redis is omitted from v1.** The stack lists "Redis where genuinely necessary". The two candidate uses — job queues and distributed locking — are covered by SQS (required anyway) and Postgres advisory locks / `FOR UPDATE SKIP LOCKED` (the metadata store is required anyway). Running a third stateful service for marginal benefit violates the "no technology without justification" rule. Rate limiting is in-memory per instance in v1, documented as a limitation for multi-instance API deployments; if horizontal API scaling lands before launch, Redis enters for rate limiting only. See [adr/0002](adr/0002-sqs-standard-queues-with-idempotency.md).
2. **Logical dumps, not RDS snapshots.** Registered databases may live anywhere (not only RDS), so `pg_dump` custom format is the portable, restorable-anywhere primitive. Snapshots are faster but lock the platform to RDS and to coarse restore granularity. See [adr/0003](adr/0003-logical-dumps-over-rds-snapshots.md).
3. **No Kubernetes, workers on ECS Fargate.** The spec already leans this way; confirmed in [adr/0005](adr/0005-ecs-fargate-workers.md). Backup/restore workers are bursty, queue-driven workloads — Fargate's scale-from-zero fits, and the operational surface stays small.
4. **Standard SQS queues, not FIFO.** Idempotency keys in the metadata store provide exactly-once _effect_ without FIFO throughput limits. See [adr/0002](adr/0002-sqs-standard-queues-with-idempotency.md).
5. **Restore cutover is manual in v1.** Automated promotion of a restored database over a production source is dangerous without rehearsal evidence. Restores land in isolation; promotion is a deliberate, approved, logged action. The spec's "controlled restoration procedures" supports this reading.
6. **One bucket per environment with per-organisation prefixes and KMS data keys**, rather than a bucket per organisation. Bucket quotas (default 1,000 per account) and operational sprawl argue against per-org buckets; isolation is enforced by prefix-scoped IAM and KMS grants. See [adr/0006](adr/0006-per-organisation-kms-data-keys.md).

## 7. Non-functional targets

Declared now, measured later (Phase 10+). Until measured, these are targets, not claims:

- API p95 latency < 300 ms for read endpoints.
- Backup worker throughput bounded by source database read speed and network; a 10 GB database backup+verify cycle should complete well inside a 60-minute job timeout.
- Platform RPO per schedule: configurable, with breach alerting; RTO measured per restore and reported against the organisation's declared target.
- Recovery of the platform itself (metadata DB) via RDS automated backups with 7-day retention in prod; documented in the DR runbooks (Phase 14).

## 8. What is explicitly not decided yet

- Object Lock vs. governance-mode retention on the production bucket (Phase 8, with cost analysis).
- Multi-region artifact replication (post-v1).
- Whether verification for very large artifacts needs range-read sampling instead of full re-reads (Phase 6, measured first).
