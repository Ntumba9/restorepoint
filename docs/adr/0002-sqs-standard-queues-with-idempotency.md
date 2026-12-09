# ADR 0002: Standard SQS queues with idempotency keys; Redis omitted from v1

Status: Accepted (Phase 1)

## Context

The platform needs asynchronous job processing (backups, verifications, restores) and the spec lists "Redis where genuinely necessary" alongside a required AWS stack that already includes SQS. Two questions: FIFO vs standard SQS, and whether Redis earns a place.

## Decision

1. **Standard SQS queues** (one per job type, each with a DLQ), with idempotency keys enforced in the metadata database.
2. **No Redis in v1.**

## Rationale

**Standard over FIFO.** FIFO queues provide ordering and exactly-once delivery within a 5-minute deduplication window, at lower throughput and with message-group complexity. RestorePoint does not need global ordering — backups of independent database instances are independent, and per-instance ordering is achievable by the "one active backup per instance" rule enforced in the database. Exactly-once _delivery_ is not the real requirement; exactly-once _effect_ is, and idempotency keys (`scheduled:<schedule_id>:<fire_time>`, unique constraint in Postgres) provide that regardless of queue type, including across retries hours apart where FIFO deduplication would have expired.

**No Redis.** Redis's candidate jobs in this architecture:

- _Job queue_ — SQS is already mandated and better suited (durability, DLQs, visibility timeouts, no extra stateful service to run).
- _Distributed locking_ — the metadata database already provides `SELECT ... FOR UPDATE SKIP LOCKED` and advisory locks; a second coordination system adds failure modes, not safety.
- _Rate limiting_ — the one legitimate use. v1 uses in-memory rate limiting per API instance, documented as a residual risk in the [threat model](../threat-model.md): with multiple API instances, limits are per-instance. If the API scales horizontally before launch, Redis enters for this alone.

Running Redis "because serious systems have Redis" would violate the spec's own no-technology-without-justification rule.

## Consequences

- Worker code must treat every message as potentially duplicated and out of order; the claim-by-state-transition pattern (see [backup-lifecycle.md](../backup-lifecycle.md)) is mandatory, not optional.
- Rate limiting weakness under horizontal API scaling is an accepted, documented risk with a defined trigger to revisit.
- Adding Redis later is additive (new module), not a rework.
