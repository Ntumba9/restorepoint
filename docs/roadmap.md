# RestorePoint Implementation Roadmap

Status: Phase 8 of 14 complete. Phases 1-7 are implemented and covered by integration tests; Phase 8 is written and validated but never applied against AWS (no account attached); Phases 9-14 remain. Each phase lists scope, exit criteria, and the acceptance criteria for entering the next phase. Phases are sequential by design; overlap happens only when a phase's exit criteria are met.

## Phase 1 — Architecture and technical specification ✅ (this deliverable)

Scope: architecture, diagrams, repository structure, database schema, backup and restoration lifecycles, Terraform plan, threat model, roadmap, acceptance criteria.
Exit criteria: see [phase-1-acceptance.md](phase-1-acceptance.md).

## Phase 2 — Repository structure and development environment

Scope: monorepo scaffold per [repository-structure.md](repository-structure.md), npm workspaces, strict TypeScript configs, ESLint/Prettier, Docker Compose (PostgreSQL + LocalStack with S3/SQS/Secrets Manager/KMS emulation), `.env.example` wiring, LocalStack init scripts (buckets, queues), dev seed script.
Exit criteria: clean clone -> `docker compose up` -> empty API boots and health-checks green; LocalStack resources created by script; README quickstart verified by following it literally.

## Phase 3 — Backend foundations and database design

Scope: Prisma schema + migrations per [database-schema.md](database-schema.md), RLS policies, auth (register/login/refresh, argon2), organisations + memberships + RBAC guards, audit event writer, base error handling and structured logging.
Exit criteria: migrations run clean from empty DB; RLS verified by cross-org access tests; auth flow covered by integration tests; audit rows written for auth and membership actions.

## Phase 4 — Backup execution engine

Scope: database instance registration (credentials to Secrets Manager via LocalStack), connection checks, SQS job queue plumbing with transactional outbox, backup worker: claim, pre-flight, `pg_dump` streaming, multipart upload with streaming SHA-256, artifact commit, retry/backoff, heartbeats.
Exit criteria: backup of a real local Postgres container completes end to end against LocalStack S3; interruption mid-dump is safely re-driven; duplicate enqueue produces one job; failure categories recorded correctly. Tests include failure paths, not only success.

## Phase 5 — AWS S3 integration and encryption

Scope: SSE-KMS encryption path, per-organisation data keys, bucket layout and policies, lifecycle rules, partial-upload cleanup, storage metrics.
Exit criteria: artifacts unreadable without the correct KMS grant (verified against real AWS dev account if available, otherwise explicitly marked as LocalStack-only and untested); lifecycle rules proven by Terraform-applied configuration; zero credentials in code (CI grep + gitleaks).

## Phase 6 — Backup verification ✅

Scope: verification worker (checksum recomputation, `pg_restore --list` structure validation, metadata consistency), verification reports, quarantine flow, RPO accounting for verified-only backups.
Exit criteria: deliberately corrupted artifact is caught and quarantined (test); tampered metadata is caught (test); only `VERIFIED` artifacts are restorable; verification failures alert.

## Phase 7 — Disaster recovery engine ✅

Scope: restore request/approval flow (four-eyes), isolated target provisioning, pre-restore checksum re-check, `pg_restore` execution, post-restore verification (row counts, schema integrity, smoke queries), RTO measurement, restore audit trail.
Exit criteria: full drill on a seeded database: backup -> verify -> restore -> verify -> READY, with RTO/RPO recorded; corrupt-artifact restore aborts before touching a target; self-approval blocked except audited OWNER break-glass.

## Phase 8 — Terraform infrastructure ✅ (validated, not applied)

Scope: implement modules per [terraform-plan.md](terraform-plan.md) (networking, security, iam, s3, rds, queues, compute, monitoring), dev environment, remote state with locking, module decision documentation.
Exit criteria: `terraform validate`/`fmt` clean in CI; dev `plan` reviewed; dev `apply` succeeds (if an AWS account is available — otherwise plan-only, honestly marked); every cost-bearing resource listed with an estimate; state locking proven by concurrent-plan test.

## Phase 9 — CI/CD automation

Scope: GitHub Actions — lint, typecheck, unit/integration tests, Docker builds, dependency scanning, container scanning (Trivy), Terraform fmt/validate/plan, secret scanning; deploy workflow with environment approval gates.
Exit criteria: all workflows green on main; a deliberately failing test blocks merge; prod deploy requires manual approval (demonstrated); CI itself is free-tier sustainable (GitHub-hosted runners, no paid services).

## Phase 10 — Monitoring and observability

Scope: CloudWatch custom metrics from API/workers, log correlation IDs, alarms (DLQ, verification failure, restore failure, RPO breach, API 5xx), operational dashboard, notification path for failures.
Exit criteria: killing a worker mid-backup in dev produces a visible alarm trail; RPO breach fires on an overdue schedule; dashboard screenshots committed to docs.

## Phase 11 — Security hardening

Scope: threat model re-validation against the implementation, cross-tenant access test suite as release blocker, IAM policy review against real AWS, rate limiting review (Redis decision point), WAF decision for prod, dependency audit cleanup, penetration checklist.
Exit criteria: every threat in [threat-model.md](threat-model.md) either has a tested control or a documented accepted risk; cross-org tests prove isolation; no high/critical unreviewed findings.

## Phase 12 — Frontend and operational dashboard

Scope: Next.js app per the spec's page list (overview, infrastructure, database connections, backup management, backup history, recovery management, monitoring, audit logs, organisation settings), design system with Tailwind, meaningful operational visualisations (backup health, durations, storage, RPO/RTO), Playwright e2e.
Exit criteria: every spec'd page implemented against the real API (no mock data); core flows e2e-tested; accessible (keyboard navigation, contrast) and responsive; UI reviewed against "enterprise product" bar, not a template.

## Phase 13 — Failure simulations and resilience testing

Scope: implement the simulation suite from [backup-lifecycle.md](backup-lifecycle.md) and [restoration-lifecycle.md](restoration-lifecycle.md): interrupted backup, unavailable database, corrupted artifact, failed restore, expired object, deployment failure; environment guards so simulations cannot touch production.
Exit criteria: each simulation documents detection, response, retry appropriateness, incident recording, recovery and data-integrity outcome — with evidence (logs, screenshots, test output) committed under `docs/failure-simulations/`; guards proven by attempting a simulation against a non-local endpoint and showing refusal.

## Phase 14 — Documentation and production deployment

Scope: final README pass, API documentation (OpenAPI from the NestJS app), deployment instructions verified from a clean environment, DR runbooks (platform metadata recovery, artifact recovery, region loss discussion), final handover per the spec's section 15G.
Exit criteria: every "not yet available" in the README is either implemented and verified or listed under Known Limitations; clean-clone setup verified end to end; handover checklist complete; nothing claimed that wasn't tested.

## Cross-phase engineering standards (apply everywhere)

- Strict TypeScript, no `any` without justification in review.
- Tests at three levels: unit, integration (real Postgres/LocalStack via Docker), e2e. Failure-path tests are mandatory for queue and worker code.
- Conventional commits; small PRs; CI green before merge.
- No placeholder endpoints presented as features; incomplete work is visibly labelled in code and docs.
- Cost-bearing AWS resources identified before provisioning, with the dev-cost configuration as the default.
