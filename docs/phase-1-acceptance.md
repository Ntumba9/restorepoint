# Phase 1 Acceptance Criteria and Status

Phase 1 delivers the architecture and technical specification, before any application code. This document is the checklist against the spec's section 14, with an honest status per item.

## Deliverables checklist

| #   | Required deliverable            | Where                                                | Status                                                                               |
| --- | ------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------ |
| 1   | Complete system architecture    | [architecture.md](architecture.md)                   | Done — components, data flows, principles, non-functional targets                    |
| 2   | Architecture diagram            | [diagrams/architecture.md](diagrams/architecture.md) | Done — Mermaid: system, backup state machine, restore state machine, isolation model |
| 3   | Proposed repository structure   | [repository-structure.md](repository-structure.md)   | Done — monorepo layout with conventions                                              |
| 4   | Database schema                 | [database-schema.md](database-schema.md)             | Done — Prisma schema, ERD, RLS sketch                                                |
| 5   | Backup execution lifecycle      | [backup-lifecycle.md](backup-lifecycle.md)           | Done — stages, retries, idempotency, verification                                    |
| 6   | Restoration lifecycle           | [restoration-lifecycle.md](restoration-lifecycle.md) | Done — approval flow, isolated targets, RPO/RTO                                      |
| 7   | Terraform infrastructure plan   | [terraform-plan.md](terraform-plan.md)               | Done — modules, environments, state, cost analysis                                   |
| 8   | Security threat model           | [threat-model.md](threat-model.md)                   | Done — STRIDE, isolation layers, residual risks                                      |
| 9   | Phased implementation roadmap   | [roadmap.md](roadmap.md)                             | Done — 14 phases with exit criteria                                                  |
| 10  | Acceptance criteria for Phase 1 | this file                                            | Done                                                                                 |

## Spec challenges raised (required: "challenge the specification wherever necessary")

Recorded in [architecture.md section 6](architecture.md#6-challenges-to-the-specification) and as ADRs:

1. Redis omitted from v1 — SQS + Postgres cover its candidate uses ([ADR 0002](adr/0002-sqs-standard-queues-with-idempotency.md)).
2. Logical dumps (`pg_dump`) over RDS snapshots ([ADR 0003](adr/0003-logical-dumps-over-rds-snapshots.md)).
3. Verification as an independent lifecycle stage, with quarantine ([ADR 0004](adr/0004-independent-verification-stage.md)).
4. ECS Fargate for workers, no Kubernetes ([ADR 0005](adr/0005-ecs-fargate-workers.md)).
5. Restore cutover kept manual in v1 (architecture.md, item 5).
6. One bucket per environment with per-org prefixes and KMS data keys, not per-org buckets ([ADR 0006](adr/0006-per-organisation-kms-data-keys.md)).

## Quality bar self-assessment

- **Honesty**: every document states its status. Nothing in this phase claims to be implemented, tested or deployed. AWS-dependent decisions are marked unverified until Phase 8.
- **Consistency**: schema, lifecycles and roadmap reference each other's identifiers (statuses, queues, module names) consistently.
- **Completeness vs. overengineering**: the spec's "no unnecessary abstractions" rule applied — e.g. no event sourcing, no microservices split, Redis deferred, one bucket per environment.

## Open questions carried into Phase 2+

1. AWS account availability determines whether Phases 5, 8 and 10 verify against real AWS or are marked LocalStack-only. This is the single biggest determinant of what this project can honestly claim. To be resolved before Phase 5.
2. Object Lock / MFA-delete decision on the production bucket (Phase 8, cost analysis required).
3. Whether the API tier runs on ECS Fargate alongside workers or on EC2 — decided in Phase 8 from measured worker behaviour; the plan currently assumes Fargate for everything.
4. Notification channel for alerts (email via SNS assumed; operator decision for prod).

## Acceptance criteria for entering Phase 2

- [x] All ten section-14 deliverables present in the repository.
- [x] Public repository published under `Ntumba9/restorepoint` with README, LICENSE, `.gitignore`, `.env.example`.
- [x] No secrets, credentials or environment-specific values committed (verified by manual review of every file; automated scanning arrives in Phase 9).
- [x] Spec challenges documented as ADRs with rationale.
- [x] No fabricated claims: every document states its verification status.

Phase 2 may begin.
