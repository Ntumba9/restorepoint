# Backup Execution Lifecycle

Status: Phase 1 design. The state machine and retry behaviour here are the contract the Phase 4 and Phase 6 implementations must satisfy.

## Overview

A backup is a multi-stage, asynchronous process. The API or scheduler only records intent; workers do the work; a separate verification stage decides whether the backup counts. **An artifact in S3 with no passing verification run is not a backup.** It is an unverified blob.

## Stages

### 1. Intent recorded (API or scheduler)

- Manual: `POST /database-instances/:id/backups`. The API validates membership/role, instance status, and that no active job already exists for the same instance (one backup per instance at a time).
- Scheduled: EventBridge Scheduler fires the cron expression from the `BackupSchedule`, delivering a payload to the backup queue.
- Either way, a `BackupJob` row is created with status `QUEUED` and an idempotency key:
  - Manual: `manual:<instance_id>:<client-supplied-or-generated uuid>`.
  - Scheduled: `scheduled:<schedule_id>:<scheduled_fire_timestamp>` — a re-fired or duplicated schedule event for the same slot cannot create a second job.
- The enqueue to SQS and the job-row insert happen in one transactional outbox pattern: the row is committed first, and a dispatcher publishes to SQS from the outbox, so a crash between DB and queue cannot produce a message without a row or a row without a message.

### 2. Claim (backup worker)

- Worker long-polls `backup-jobs`, receives a message, and claims the job: `UPDATE backup_jobs SET status='RUNNING', attempt=attempt+1, started_at=now() WHERE id=? AND status='QUEUED'`. Zero rows updated means another worker has it; the message is dropped (desired: idempotent).
- Heartbeat: `heartbeat_at` is updated every 30 seconds. A job whose heartbeat stalls beyond 5 minutes while its SQS message is still in flight is treated as a candidate for failure investigation, not silently retried.

### 3. Pre-flight checks

- Load instance; fetch credentials from Secrets Manager into memory. Credentials are never written to logs, the job row, or disk.
- Test connectivity (`SELECT 1`) and read the server version. Record `engine_version` for the artifact.
- Verify the instance is not mid-restore (a restore into a source is never done, but a disabled or `UNREACHABLE` instance fails fast).
- Estimate: read `pg_database_size()`. If the estimate exceeds the worker's configured disk/time budget, the job fails with `failure_category=SIZE_BUDGET_EXCEEDED` rather than dying at the timeout.

### 4. Dump and upload (streaming)

- `pg_dump --format=custom --no-owner --no-privileges` streams to stdout.
- The stream tees into (a) an incremental SHA-256 hasher and (b) the S3 multipart upload with SSE-KMS under:
  `s3://<bucket>/org/<organisation_id>/db/<instance_id>/<backup_job_id>.dump`
- Multipart part size 16 MiB; failed parts are retried with backoff; on unrecoverable failure the whole multipart upload is aborted (and a bucket lifecycle rule aborts any orphaned partial uploads after 7 days as a backstop).
- Memory is bounded: the worker never holds the full dump. This is what makes large-database backups viable on small Fargate tasks.

### 5. Commit artifact

On successful upload completion:

```text
BEGIN
  INSERT backup_artifacts (job, bucket, key, version_id, kms_key, size, sha256, engine_version, uploaded_at, expires_at)
  UPDATE backup_jobs SET status='VERIFYING'
  INSERT audit_events ('backup.uploaded', ...)
COMMIT
enqueue verification job (outbox)
```

`expires_at` is computed from the retention policy at creation time, so later policy edits do not silently rewrite history; the retention reconciler (Section 8) handles policy changes explicitly.

### 6. Verification (separate worker, separate queue)

1. **Checksum recomputation**: stream the object back from S3 (server-side copy is not acceptable — the bytes must actually be read), recompute SHA-256, compare to the recorded value. Mismatch => `FAILED`, category `CHECKSUM_MISMATCH`, artifact moved to the `quarantine/` prefix.
2. **Archive structure**: `pg_restore --list` on the downloaded artifact must succeed and produce a plausible table of contents (non-empty unless the source database was genuinely empty). Failure => `FAILED`, category `ARCHIVE_INVALID`.
3. **Metadata consistency**: recorded size vs actual object size; engine version sanity. Failure => `FAILED`, category `METADATA_INCONSISTENT`.

Each check is a `VerificationRun` row with a structured JSON report. All three passing transitions the job to `VERIFIED` and writes `backup.verified` to the audit log. Only now does the backup count toward RPO.

### 7. Completion and alerting

- On `VERIFIED`: metrics emitted (duration, size), schedule's `nextRunAt` already handled by EventBridge.
- On terminal `FAILED`: category and detail recorded, `backup.failed` audited, CloudWatch alarm input (metric filter on the category), and the organisation's notification channel (Phase 10) receives the failure with the category and job ID. Message goes to the DLQ only after `max_attempts`.

## Retry policy

| Failure                                        | Retried?                | Policy                                                                          |
| ---------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------- |
| Source unreachable                             | Yes                     | Up to 3 attempts, exponential backoff with jitter (1m, 5m, 15m)                 |
| Dump error (e.g. permission denied on a table) | No                      | Permanent; retrying cannot help; surfaced as `DUMP_ERROR`                       |
| S3 upload part failure                         | Yes, inline             | Per-part retry with backoff; whole-job retry after exhaustion                   |
| Checksum mismatch                              | No (new backup instead) | A corrupt artifact is not re-verified; policy may auto-trigger a fresh backup   |
| Worker crash / visibility timeout expiry       | Yes                     | SQS re-delivers; claim guard makes re-execution safe; attempt counter bounds it |

Backoff formula: `min(base * 2^(attempt-1), 15m) + random(0, 30s)`.

## Idempotency guarantees

- Idempotency keys make duplicate enqueues harmless at the job level.
- Claim-by-transition (`QUEUED` -> `RUNNING`) makes duplicate deliveries harmless at the worker level.
- Artifact keys include the job ID, so a retried job never overwrites another artifact; S3 versioning protects against same-key overwrites regardless.
- Verification runs are keyed to the artifact's S3 version ID, so re-verification of a changed object is detectable.

## Failure simulations (Phase 13) mapped to this lifecycle

| Simulation                                              | Stage exercised | Expected detection                | Expected response                                    |
| ------------------------------------------------------- | --------------- | --------------------------------- | ---------------------------------------------------- |
| Kill worker mid-dump                                    | 4               | Visibility timeout expiry         | Re-claim, restart job, abort partial multipart       |
| Database unavailable                                    | 3               | Pre-flight `SELECT 1` fails       | Retry with backoff, then `SOURCE_UNREACHABLE`        |
| Corrupted artifact (bytes flipped in S3 via dev bucket) | 6               | Checksum recomputation mismatch   | `CHECKSUM_MISMATCH`, quarantine, alert, fresh backup |
| Expired/missing object (deleted out of band)            | 6               | S3 read error during verification | `ARTIFACT_MISSING`, alert — never silently pass      |
| Duplicate schedule fire                                 | 1               | Idempotency key conflict          | Single job, second event dropped and logged          |

## Worker loss drill

See [the local backup worker loss drill](backup-worker-recovery-drill.md) for the reproduction command, observed retry and audit sequence, and limits, and [failure drills](failure-drills.md) for the post-upload crash windows, the stale-job scanner and the failure injection points.
