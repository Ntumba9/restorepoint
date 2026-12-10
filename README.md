# RestorePoint

Cloud backup, infrastructure resilience and disaster recovery platform for business-critical databases.

**Status: Phase 9 complete: CI/CD automation.** Every push to `main` and every pull request runs secret scanning, typecheck, lint, format checking, unit tests, the eleven integration suites against a real PostgreSQL, both Docker image builds with container scans, dependency scanning and Terraform validation. Two things are deliberately not claimed: the Docker images have never been built outside GitHub Actions (the development sandbox has no Docker daemon), and the deploy workflow has never run, because no AWS account is attached. Behind the pipeline sits Phase 8: the whole platform is described in Terraform: VPC with public and private subnets across two AZs, a platform CMK, per-process IAM task roles, the artifact bucket, three job queues with dead-letter queues, the platform database (plus a separate restore-only instance in prod), an ECS cluster with gated services, and monitoring that alarms on dead-letter depth and on the failure signals the workers emit. Two environments with separate state and S3 native lock files. `terraform fmt` and `terraform validate` pass on every configuration and run in CI; **nothing has been planned or applied against AWS, because no account is attached**, and that is stated in the acceptance doc rather than implied. Built on Phases 1-7: the restore engine (four-eyes approval, isolated targets, pre-restore checksum, post-restore verification, measured RTO), backup verification (checksum, archive structure, quarantine, verified-only RPO), the backup engine, per-organisation SSE-KMS encryption contexts (ADR 0006), and the Phase 3 foundations (Prisma migrations, row-level security, auth, RBAC, append-only audit trail). The dashboard is not built yet. See [docs/roadmap.md](docs/roadmap.md) and the acceptance docs ([Phase 1](docs/phase-1-acceptance.md) through [Phase 9](docs/phase-9-acceptance.md)) for what each delivered and how it was verified.

## Problem statement

Organisations running production databases need verifiable, automated backups and a controlled way to restore them. The common failure modes are not "no backup exists" but:

- backups that were never verified and turn out to be corrupt or incomplete when needed;
- restores that have never been rehearsed, so recovery time is unknown;
- credentials and backup artifacts stored without proper encryption or access control;
- no auditable record of what was backed up, restored, or by whom.

RestorePoint is built around the position that **a successful upload is not a successful backup**. A backup only counts once its integrity has been independently verified, and a restore only counts once the restored database has passed verification checks.

## Core capabilities (specified)

- Register PostgreSQL database instances and run backups on demand or on a schedule (cron with an explicit time zone, executed by a leader-elected loop inside the backup worker), and have retention policies prune old artifacts (a leader-elected pruner retires artifacts outside the schedule's policy: the object is deleted, the row and its checksum stay, and the retirement is audited).
- Execute logical backups (`pg_dump` custom format) asynchronously via a job queue.
- Store encrypted backup artifacts in Amazon S3 (SSE-KMS), with versioning and lifecycle policies.
- Verify every backup: SHA-256 checksum recomputation and archive structure validation, recorded as verification reports.
- Restore to isolated environments with pre- and post-restore verification, and full recovery audit trails.
- Track Recovery Point Objective (RPO) and Recovery Time Objective (RTO) with measured values.
- Organisation-level multi-tenancy with role-based access control and audit logging.
- An OpenAPI 3 document generated from the application itself (`docs/openapi.json`): paths and parameters from the controller metadata Nest dispatches on, request bodies from the class-validator rules that reject a bad request, and a conformance test in CI that fails if the document and the routes disagree in either direction. Response schemas are not described, and the document says so.
- Observability without an agent: structured JSON logs with the level actually enforced and credentials redacted by field name, CloudWatch EMF metrics written into the log stream, a W3C trace context carried from the API request through the outbox row and the queue message into the worker's log lines, a worker heartbeat, queue depth and age, recovery-point age and restore-target signals, and Terraform alarms on each of those conditions. No tracing collector is deployed, so this is trace context and metrics, not distributed tracing.
- Infrastructure fully managed in Terraform; CI/CD in GitHub Actions.

## Architecture

High-level view (full version with data flows in [docs/diagrams/architecture.md](docs/diagrams/architecture.md)):

```mermaid
flowchart LR
    subgraph App["Application Layer"]
        WEB[Next.js dashboard] --> API[NestJS REST API]
    end
    API --> PG[(PostgreSQL\nplatform metadata)]
    API --> SM[AWS Secrets Manager]
    API --> SQS[(SQS job queues)]
    EB[EventBridge Scheduler] --> SQS
    SQS --> WRK[Backup / restore workers\nECS Fargate]
    WRK --> CDB[(Customer-registered\ndatabases)]
    WRK --> S3[(S3 backup artifacts\nSSE-KMS, versioned)]
    WRK --> PG
    WRK --> CW[CloudWatch logs + metrics]
```

Design documentation:

| Document                                                       | Contents                                                     |
| -------------------------------------------------------------- | ------------------------------------------------------------ |
| [docs/architecture.md](docs/architecture.md)                   | System architecture, components, data flows, spec challenges |
| [docs/diagrams/architecture.md](docs/diagrams/architecture.md) | Architecture and lifecycle diagrams (Mermaid)                |
| [docs/repository-structure.md](docs/repository-structure.md)   | Proposed monorepo layout                                     |
| [docs/database-schema.md](docs/database-schema.md)             | Platform database schema (Prisma) and ERD                    |
| [docs/backup-lifecycle.md](docs/backup-lifecycle.md)           | Backup execution lifecycle, states, retries, idempotency     |
| [docs/openapi.md](docs/openapi.md)                             | The generated API document, and how it is kept honest        |
| [docs/restoration-lifecycle.md](docs/restoration-lifecycle.md) | Restoration lifecycle, isolated targets, RTO/RPO tracking    |
| [docs/terraform-plan.md](docs/terraform-plan.md)               | Terraform modules, environments, state, cost notes           |
| [docs/threat-model.md](docs/threat-model.md)                   | Security threat model (STRIDE)                               |
| [docs/roadmap.md](docs/roadmap.md)                             | Phased implementation roadmap (14 phases)                    |
| [docs/phase-1-acceptance.md](docs/phase-1-acceptance.md)       | Phase 1 acceptance criteria and status                       |
| [docs/phase-2-acceptance.md](docs/phase-2-acceptance.md)       | Phase 2 acceptance criteria, verification record and limits  |
| [docs/phase-3-acceptance.md](docs/phase-3-acceptance.md)       | Phase 3 acceptance criteria, verification record and limits  |
| [docs/phase-4-acceptance.md](docs/phase-4-acceptance.md)       | Phase 4 acceptance criteria, verification record and limits  |
| [docs/phase-5-acceptance.md](docs/phase-5-acceptance.md)       | Phase 5 acceptance criteria, verification record and limits  |
| [docs/phase-6-acceptance.md](docs/phase-6-acceptance.md)       | Phase 6 acceptance criteria, verification record and limits  |
| [docs/phase-7-acceptance.md](docs/phase-7-acceptance.md)       | Phase 7 acceptance criteria, verification record and limits  |
| [docs/phase-8-acceptance.md](docs/phase-8-acceptance.md)       | Phase 8 acceptance criteria, verification record and limits  |
| [docs/phase-9-acceptance.md](docs/phase-9-acceptance.md)       | Phase 9 acceptance criteria, verification record and limits  |
| [infra/terraform/README.md](infra/terraform/README.md)         | Infrastructure decisions, plan procedure, cost estimates     |
| [docs/adr/](docs/adr/)                                         | Architecture Decision Records                                |

## Technology stack

| Area              | Choice                                                     |
| ----------------- | ---------------------------------------------------------- |
| Backend           | TypeScript, NestJS, Prisma, PostgreSQL                     |
| Frontend          | Next.js, TypeScript, Tailwind CSS                          |
| Async processing  | Amazon SQS + EventBridge Scheduler, workers on ECS Fargate |
| Storage           | Amazon S3 (SSE-KMS, versioning, lifecycle)                 |
| Secrets           | AWS Secrets Manager                                        |
| Infrastructure    | Terraform (remote state, per-environment configs)          |
| CI/CD             | GitHub Actions                                             |
| Local development | Docker Compose (PostgreSQL + LocalStack)                   |

## System requirements

Required for local development:

- Node.js 20 LTS or later (verified on Node 22)
- Docker and Docker Compose (for PostgreSQL and LocalStack)
- Terraform 1.6+ (for infrastructure work only, from Phase 9)
- An AWS account (for cloud deployment only; local development uses LocalStack)

## Local installation

Verified on a clean checkout:

```bash
git clone https://github.com/Ntumba9/restorepoint.git
cd restorepoint
cp .env.example .env
npm install
npm run dev:api
```

`npm run dev:api` builds the shared packages first (via a `predev:api` hook), then starts the API with hot reload. The health endpoint answers at <http://localhost:3001/v1/health>:

```json
{ "status": "ok", "service": "restorepoint-api", "phase": "2-scaffold", "timestamp": "..." }
```

To run the local data services (PostgreSQL 16 and LocalStack for S3/SQS/Secrets Manager/KMS):

```bash
docker compose up -d
npm run seed
```

The Compose stack creates the LocalStack resources (bucket, queues, CMK) automatically via an init hook. The seed script inserts a development organisation, admin user and example database instance. See [docs/phase-2-acceptance.md](docs/phase-2-acceptance.md) for the full verification record, including what was and was not exercised.

## Environment configuration

Copy `.env.example` to `.env`. The schema is enforced at boot by `@restorepoint/config` (zod): the API and workers refuse to start on a malformed environment instead of failing later at runtime. No real credentials belong in `.env`, and `.env` is git-ignored.

## Database setup

The platform database schema is specified in [docs/database-schema.md](docs/database-schema.md). Migrations ship with Phase 3. The Compose stack starts an empty PostgreSQL 16 instance in the meantime.

## Running the application

- API: `npm run dev:api` (health endpoint at <http://localhost:3001/v1/health>, reports database status)
- Backup worker: `WORKER_ROLE=backup npm run dev:worker` (outbox dispatcher, backup queue poller, stale-job sweeper)
- Verification worker: `WORKER_ROLE=verification npm run dev:worker` (outbox dispatcher, verification queue poller)
- Restore worker: `WORKER_ROLE=restore npm run dev:worker` (outbox dispatcher, restore queue poller, stale-restore sweeper)
- Web dashboard: Phase 12

API surface so far:

- `POST /v1/auth/register` - creates an organisation and its OWNER user, returns access + refresh tokens
- `POST /v1/auth/login` - email + password (argon2id), returns tokens
- `POST /v1/auth/refresh` - rotates the refresh token, returns a new pair; presenting an already-rotated or revoked token revokes the whole session family
- `POST /v1/auth/logout` - revokes the session behind the refresh token, idempotent, 204. Access tokens carry the session id and are refused once the session is revoked
- `GET /v1/organisations/current` and `/current/members` - bearer token + `x-organisation-id` header, membership-checked per request
- `POST /v1/database-instances` - register a database; credentials go to the secret store, a live connection check runs, only the secret reference is stored
- `GET /v1/database-instances` and `/:id` plus `POST /:id/check` - list, read and re-check connectivity
- `POST /v1/database-instances/:id/backups` - request a backup; honours the `Idempotency-Key` header; one active job per instance
- `GET /v1/backup-jobs` and `/v1/backup-jobs/:id` - job status, failure category and, once committed, artifact checksum and size
- `GET /v1/organisations/current/storage` - artifact count, total bytes and per-instance breakdown from the artifact ledger
- `POST /v1/database-instances/:id/schedules` and `GET` the same path - create and list backup schedules; the body carries a five-field cron expression and an IANA `timezone`, and the response carries the `nextRunAt` the scheduler will act on
- `GET`, `PATCH` and `DELETE /v1/schedules/:id` - read, retime or disable (`enabled: false`) and delete a schedule; a schedule with backup jobs is disabled rather than deleted
- `POST` and `GET /v1/retention-policies` - retention policies a schedule attaches to; the backup worker's pruner retires artifacts by them
- `GET /v1/database-instances/:id/rpo` - last verified backup, its age, verified vs unverified counts; only VERIFIED backups move the recovery point
- `POST /v1/restores` - request a restore of a VERIFIED artifact; honours `Idempotency-Key`
- `POST /v1/restores/:id/approve` and `/reject` - four-eyes approval (an OWNER may self-approve as recorded break-glass); approval enqueues the job through the outbox
- `GET /v1/restores` and `/v1/restores/:id` - status, isolated target, RTO target/actual, RPO for the restore, failure category and every recorded check
- `POST /v1/restores/:id/complete` - close a READY restore after a human has inspected the target

## Running tests

```bash
npm run test:unit
npm run test:integration
```

The unit tests (`npm run test:unit`, `node --test` through `tsx`) cover the environment contract, the backup failure and retry-backoff policy and the `pg_restore --list` parser: 23 checks, no database and no AWS access needed.

Twelve integration suites run against an embedded PostgreSQL (a real Postgres binary with the actual migrations applied, no mocks): migration 0006 replayed against a populated database, to prove the session backfill and the new constraints rather than just that the SQL parses; RLS isolation and audit append-only; the auth/RBAC flow against a live API, including rate limiting, refresh-token reuse detection, session revocation and logout; the schedule API (cron and zone validation, next-run computation, disable and delete, RBAC, cross-organisation isolation); the scheduler itself (one job per due slot, catch-up after downtime, the active-job rule, duplicate-slot rejection, a corrupt expression disabling itself, the zone the next run lands on, and leader election); instance registration and backup intent against a live API with a real second Postgres as the source; the backup engine end to end with a real `pg_dump`, crash re-drive, the outbox lease and failure-path coverage; the verification engine with deliberate corruption, quarantine and verified-only restorability; the restore engine's full drill (backup, verify, restore into an isolated target, verify, READY with RTO) plus corrupt, deleted, unverified and unusable artifacts and a re-driven crash; the restore approval flow against a live API (four-eyes, break-glass, rejection, RBAC and cross-organisation isolation); retention (an artifact outside its policy loses its bytes and keeps its record and audit event, a restore in flight blocks the delete, an instance with no schedule is left alone, and a refused delete leaves the artifact live); and OpenAPI conformance (every route the router serves is in the document, the document describes no route the router does not serve, the committed document matches a fresh generation, and every operation declares its responses and path parameters). The dump and restore suites need `pg_dump` and `pg_restore` matching the embedded server major version (`PG_DUMP_BIN`, `PG_RESTORE_BIN`); without them the dump checks skip loudly instead of pretending. The static gates are `npm run typecheck`, `npm run lint` and `npm run format:check`.

## Continuous integration

`.github/workflows/ci.yml` runs on every push to `main` and every pull request: secret scanning (gitleaks plus a credential-pattern grep), typecheck, lint and format checks, the unit tests, the twelve integration suites against PostgreSQL 19 with a matching `pg_dump`/`pg_restore`, both Docker image builds with a container smoke test and Trivy scans, dependency scanning, and Terraform `fmt`/`validate`. Every job runs on GitHub-hosted runners with no paid service, so the pipeline costs nothing to keep green.

`.github/workflows/deploy.yml` is manual only: it requires the operator to type `deploy`, binds the prod path to the `production` environment, assumes an AWS role through OIDC and pushes images to ECR. It has never run, because no AWS account is attached, and the merge-blocking branch protection and required reviewers are repository settings that are not applied yet. [docs/phase-9-acceptance.md](docs/phase-9-acceptance.md) records exactly what was exercised and what was not.

## AWS deployment

The infrastructure is written in [infra/terraform/](infra/terraform/README.md) and follows [docs/terraform-plan.md](docs/terraform-plan.md). **Nothing has been provisioned or planned against AWS.** The configurations validate and are checked in CI; the plan procedure, the state/locking design and order-of-magnitude monthly costs (about 20-25 USD for dev with services gated off, 290-370 USD for prod) are in the Terraform README. No secrets live in state: the database password is generated by RDS into Secrets Manager, and the runtime connection string is created out of band.

## Terraform instructions

See [docs/terraform-plan.md](docs/terraform-plan.md). `terraform validate` and `terraform fmt -check` run in CI from Phase 9; actual `apply` requires the operator's own AWS account and credentials and is always a manual, reviewed step.

## Security architecture

See [docs/threat-model.md](docs/threat-model.md). Headline properties: organisation-level data isolation enforced in the API layer and by database row-level security, least-privilege IAM, KMS envelope encryption with per-organisation data keys, registered-database credentials held in AWS Secrets Manager (never in the platform database), and append-only audit logging.

## Disaster recovery methodology

See [docs/restoration-lifecycle.md](docs/restoration-lifecycle.md). Restores require four-eyes approval, run against isolated throwaway targets, are verified before being marked ready, and are measured against declared RPO/RTO objectives. Promotion into production stays a human decision. Failure simulations are planned for Phase 13 and are never run against production resources.

## Known limitations and future improvements

Current, honest limitations:

- No dashboard, no infrastructure and no deployments exist yet; the API, backup worker, verification worker and restore worker do.
- Restore targets are throwaway databases on the configured target server. In production that must be a restore-only instance (`RESTORE_TARGET_HOST`); with it unset the worker provisions on the source's own server, which is the documented dev behaviour and recorded per job.
- Nothing alerts a human yet. Failures are durable facts an alarm can key on, but notification and CloudWatch alarms are Phases 8 and 10.
- Nothing in this repository has been tested against AWS. Where a design decision depends on AWS behaviour, it is marked as unverified until Phase 8 provisions real infrastructure.
- PostgreSQL is the only supported database engine in v1; MySQL is a designed-for extension, not a commitment.
- RPO/RTO figures will be measured, not estimated, once the system runs. Any number quoted before then would be fabrication.

Future improvements under consideration: MySQL support, point-in-time recovery via WAL archiving, cross-region artifact replication, and a CLI for backup/restore operations.
