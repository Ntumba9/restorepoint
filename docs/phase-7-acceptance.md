# Phase 7 acceptance: disaster recovery engine

Status: **implemented and verified locally.** A full drill runs end to end:
backup, verify, restore into an isolated target, verify the restore, READY,
with RTO recorded. Corrupt, deleted, unverified and unusable artifacts all
abort cleanly with their own category and leave no half-restored database
behind. Four-eyes approval is enforced in code and tested, including the OWNER
break-glass path.

## What was built

**Restore requests and approval (API)**

- `POST /v1/restores` (`OPERATOR`+) records intent for one artifact and
  returns `REQUESTED`. The artifact must belong to the caller's organisation
  and its backup job must be `VERIFIED`; an unverified or expired artifact is
  rejected with 422 before any job exists. Honours `Idempotency-Key`.
- `POST /v1/restores/:id/approve` (`ADMIN`+) enforces four-eyes in code: the
  approver must differ from the requester. An `OWNER` may self-approve as
  break-glass, which sets `selfApproved` on the row and writes
  `selfApproved: true` into the audit event so a reviewer sees it without
  reading worker logs.
- `POST /v1/restores/:id/reject` records the reason; `POST /:id/complete`
  closes a READY restore once a human has inspected it.
- Approval commits the state change, an outbox row (`RESTORE_REQUESTED`) and
  the audit row in one transaction, so a restore cannot be approved without a
  message the dispatcher will publish.
- `GET /v1/restores` and `/:id` return status, target, RTO target and actual,
  RPO for the restore (artifact age at request time), failure category and
  every recorded check.

**Restore worker (`WORKER_ROLE=restore`)**

- Claims a job atomically (`APPROVED` -> `PROVISIONING`), so a duplicate
  message, a second approver or a second worker cannot run one restore twice.
  Heartbeats throughout; a sweeper puts a job whose worker died back to
  `APPROVED` with a fresh outbox message (`RESTORE_REQUEUED_AFTER_CRASH`).
- Provisioning: a throwaway database per restore (`rp_restore_<job>`), created
  through the maintenance connection and dropped again on failure. Re-provisioning
  drops it first, so a re-driven restore rebuilds from scratch instead of
  continuing on top of a half-restored database. The source database is never
  the target.
- Pre-restore source verification: the artifact is streamed once to a temp
  file while its SHA-256 is recomputed. A digest or size mismatch aborts before
  anything is restored (`SOURCE_ARTIFACT_CORRUPT`) and the target is dropped.
  A deleted or expired object fails as `ARTIFACT_MISSING` before a target is
  even created.
- Restore execution: `pg_restore --format=custom --clean --if-exists
--no-owner --no-privileges` streamed from the temp file into the target, with
  the password in the child environment only. A non-zero exit is
  `RESTORE_ERROR`; the temp file is removed on every path.
- Post-restore verification, each check its own `restore_checks` row:
  `SOURCE_CHECKSUM`, `SCHEMA_INTEGRITY` (every table, index and sequence in the
  archive's table of contents exists in the restored database),
  `ROW_COUNTS` (per-table counts, recorded with `compared: false` because the
  archive carries no dump-time baseline), `SMOKE_QUERIES` (`SELECT 1` per
  table), `FRESHNESS` (newest timestamp per timestamp column, reported, not
  enforced).
- Any failed check means `FAILED` / `RESTORE_VERIFICATION_MISMATCH` with the
  target **preserved** for inspection. Every other failure drops the target.
- `READY` records `readyAt` and `rtoActualMinutes` measured from approval (the
  moment recovery was committed) to READY, and writes `RESTORE_READY` with the
  RTO, the target name and the check outcomes.

**Schema and configuration**

- Migration `0005_restore.sql`: `restore_jobs` gains `failure_category`,
  `target_database`, `attempt`, `heartbeat_at`, `self_approved`; new
  `restore_checks` table with organisation-scoped RLS inherited through its
  parent, plus the restore worker's policies and grants.
- New configuration: `RESTORE_TARGET_HOST`, `RESTORE_TARGET_PORT`,
  `RESTORE_TARGET_USERNAME`, `RESTORE_TARGET_PASSWORD_SECRET_REF`,
  `RESTORE_TARGET_MAINTENANCE_DB`, `RESTORE_TARGET_PREFIX`,
  `RESTORE_MAX_ATTEMPTS`, `RESTORE_TIMEOUT_MINUTES`.

## How it was verified

`npm run test:integration:restore` - 36 checks, all passing, against a real
embedded Postgres, a seeded source database (two tables, a sequence, an index,
5100 rows), a real `pg_dump`, a real `pg_restore --list` and a real restore:

- full drill: backup -> verify -> restore -> verify -> READY, five checks
  `PASSED`, `RESTORE_READY` audited, RTO recorded;
- the restored data is real: 5000 ledger rows and 100 customer rows in the
  target, matching the source, with the index present;
- a duplicate restore message is not claimed twice, and an unapproved restore
  is never executed;
- a corrupted artifact aborts as `SOURCE_ARTIFACT_CORRUPT`, leaves no target
  database behind and audits `RESTORE_FAILED`;
- a deleted object fails as `ARTIFACT_MISSING`;
- a backup that never verified is refused as `ARTIFACT_NOT_VERIFIED` with no
  target provisioned;
- an artifact with a correct checksum that is not a pg_dump archive fails as
  `RESTORE_ERROR` and leaves no target behind;
- dropping a restored table makes `SCHEMA_INTEGRITY` fail (the check-level
  proof that post-restore verification catches a bad restore);
- a restore whose worker died mid-flight is re-driven through the outbox and
  then completes to READY.

`npm run test:integration:restores-api` - 28 checks, all passing, against a
live API:

- request -> `REQUESTED`, requester and RPO recorded, `selfApproved` false,
  idempotent repeat deduplicated;
- an unverified artifact is refused with 422;
- `VIEWER` cannot request, `OPERATOR` cannot approve;
- an `ADMIN` cannot approve their own request (403, four-eyes), a different
  `ADMIN` can; the approval writes the outbox row and an audit row with
  `selfApproved: false`; a second approval is a 409;
- rejection records the reason and audits it;
- an `OWNER` may self-approve as break-glass, recorded on the row and in the
  audit metadata;
- cross-organisation read and approve are 404;
- `complete` is refused unless the restore is READY.

Existing suites still pass: RLS 8/8, auth 16/16, instances 25/25, backup 31/31,
verification 25/25. Static gates clean: typecheck, eslint, prettier, gitleaks.

## Known gaps (untested or not delivered, stated plainly)

- **Target isolation is a database, not a separate server, in this
  environment.** Provisioning creates a throwaway database on the configured
  target server. In production that must be the restore-only instance
  (`RESTORE_TARGET_HOST`); when it is unset the worker provisions on the
  source's own server, which is the documented dev behaviour and is recorded
  in the job's log line as `dedicatedTarget: false`. No RDS instance is
  created per restore, by design (see docs/restoration-lifecycle.md).
- **Nothing was executed against AWS.** The object store in tests is the
  in-memory fake; no Docker, no LocalStack, no real S3 reads during a restore.
- **Row counts are not compared to a baseline.** The archive does not record
  dump-time row counts, so counts are recorded for the operator and labelled
  `compared: false`. Comparing them would need a manifest written at dump time.
- **No alert is delivered on a failed restore.** Failures are durable facts
  (`failure_category`, audit row, job status) an alarm can key on; notification
  is Phase 10 and the CloudWatch alarm is Phase 8.
- **Target cleanup is manual.** A preserved target (verification mismatch) and
  a READY target are dropped by an operator, not by a TTL sweeper; the 24h TTL
  from the design is not implemented.
- **No cutover automation, deliberately.** Promotion of a restored database
  into production stays a human decision in v1.
- **`RESTORE_TIMEOUT_MINUTES` is declared but not enforced yet.** The worker
  records heartbeats and the sweeper re-drives stale jobs; a hard per-job
  timeout is not implemented.
- The isolated-target restore was exercised on a seeded database of modest
  size (5100 rows). Restore duration at production scale is unmeasured.
