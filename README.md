# RestorePoint

Cloud backup, infrastructure resilience and disaster recovery platform for business-critical databases.

**Status: Phase 1 complete — architecture and technical specification. No application code yet.** See [docs/roadmap.md](docs/roadmap.md) for the phased plan and [docs/phase-1-acceptance.md](docs/phase-1-acceptance.md) for what Phase 1 delivered.

## Problem statement

Organisations running production databases need verifiable, automated backups and a controlled way to restore them. The common failure modes are not "no backup exists" but:

- backups that were never verified and turn out to be corrupt or incomplete when needed;
- restores that have never been rehearsed, so recovery time is unknown;
- credentials and backup artifacts stored without proper encryption or access control;
- no auditable record of what was backed up, restored, or by whom.

RestorePoint is built around the position that **a successful upload is not a successful backup**. A backup only counts once its integrity has been independently verified, and a restore only counts once the restored database has passed verification checks.

## Core capabilities (specified)

- Register PostgreSQL database instances and configure automated backup schedules.
- Execute logical backups (`pg_dump` custom format) asynchronously via a job queue.
- Store encrypted backup artifacts in Amazon S3 (SSE-KMS), with versioning and lifecycle policies.
- Verify every backup: SHA-256 checksum recomputation and archive structure validation, recorded as verification reports.
- Restore to isolated environments with pre- and post-restore verification, and full recovery audit trails.
- Track Recovery Point Objective (RPO) and Recovery Time Objective (RTO) with measured values.
- Organisation-level multi-tenancy with role-based access control and audit logging.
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

| Document | Contents |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | System architecture, components, data flows, spec challenges |
| [docs/diagrams/architecture.md](docs/diagrams/architecture.md) | Architecture and lifecycle diagrams (Mermaid) |
| [docs/repository-structure.md](docs/repository-structure.md) | Proposed monorepo layout |
| [docs/database-schema.md](docs/database-schema.md) | Platform database schema (Prisma) and ERD |
| [docs/backup-lifecycle.md](docs/backup-lifecycle.md) | Backup execution lifecycle, states, retries, idempotency |
| [docs/restoration-lifecycle.md](docs/restoration-lifecycle.md) | Restoration lifecycle, isolated targets, RTO/RPO tracking |
| [docs/terraform-plan.md](docs/terraform-plan.md) | Terraform modules, environments, state, cost notes |
| [docs/threat-model.md](docs/threat-model.md) | Security threat model (STRIDE) |
| [docs/roadmap.md](docs/roadmap.md) | Phased implementation roadmap (14 phases) |
| [docs/phase-1-acceptance.md](docs/phase-1-acceptance.md) | Phase 1 acceptance criteria and status |
| [docs/adr/](docs/adr/) | Architecture Decision Records |

## Technology stack

| Area | Choice |
| --- | --- |
| Backend | TypeScript, NestJS, Prisma, PostgreSQL |
| Frontend | Next.js, TypeScript, Tailwind CSS |
| Async processing | Amazon SQS + EventBridge Scheduler, workers on ECS Fargate |
| Storage | Amazon S3 (SSE-KMS, versioning, lifecycle) |
| Secrets | AWS Secrets Manager |
| Infrastructure | Terraform (remote state, per-environment configs) |
| CI/CD | GitHub Actions |
| Local development | Docker Compose (PostgreSQL + LocalStack) |

## System requirements

Planned for Phase 2 onwards: Node.js 20 LTS, Docker and Docker Compose, Terraform 1.6+ (for infrastructure work), an AWS account (for cloud deployment only; local development uses LocalStack).

## Local installation

Not yet available. The development environment is delivered in Phase 2 (see [docs/roadmap.md](docs/roadmap.md)). This section will be replaced with verified, tested instructions — not aspirational ones.

## Environment configuration

`.env.example` is present at the repository root and documents every variable the platform will use. No real credentials belong in `.env`, and `.env` is git-ignored.

## Database setup

The platform database schema is specified in [docs/database-schema.md](docs/database-schema.md). Migrations ship with Phase 3.

## Running the application

Not yet available (Phase 4 onwards).

## Running tests

Not yet available. The testing strategy (unit, integration, end-to-end, failure injection) is defined in [docs/roadmap.md](docs/roadmap.md) and the engineering requirements of each phase.

## AWS deployment

The infrastructure plan is in [docs/terraform-plan.md](docs/terraform-plan.md). Nothing has been provisioned. All cost-bearing resources are identified there before anyone provisions them, with a cost-conscious development configuration.

## Terraform instructions

See [docs/terraform-plan.md](docs/terraform-plan.md). `terraform validate` and `terraform fmt -check` run in CI from Phase 9; actual `apply` requires the operator's own AWS account and credentials and is always a manual, reviewed step.

## Security architecture

See [docs/threat-model.md](docs/threat-model.md). Headline properties: organisation-level data isolation enforced in the API layer and by database row-level security, least-privilege IAM, KMS envelope encryption with per-organisation data keys, registered-database credentials held in AWS Secrets Manager (never in the platform database), and append-only audit logging.

## Disaster recovery methodology

See [docs/restoration-lifecycle.md](docs/restoration-lifecycle.md). Restores run against isolated targets, are verified before being marked ready, and are measured against declared RPO/RTO objectives. Failure simulations are planned for Phase 13 and are never run against production resources.

## Known limitations and future improvements

Current, honest limitations:

- Everything after Phase 1 is unbuilt. No code, tests, infrastructure or deployments exist yet.
- Nothing in this repository has been tested against AWS. Where a design decision depends on AWS behaviour, it is marked as unverified until Phase 8 provisions real infrastructure.
- PostgreSQL is the only supported database engine in v1; MySQL is a designed-for extension, not a commitment.
- RPO/RTO figures will be measured, not estimated, once the system runs. Any number quoted before then would be fabrication.

Future improvements under consideration: MySQL support, point-in-time recovery via WAL archiving, cross-region artifact replication, and a CLI for backup/restore operations.
