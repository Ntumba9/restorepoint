# Phase 4 acceptance: backup execution engine

Status: **implemented and verified locally, with two honestly labelled gaps** -
no Docker in the verification environment (so LocalStack is unexercised) and
nothing has touched real AWS. Details below.

## What was built

**API (apps/api)**

- `POST /v1/database-instances` registers a database: validates input, runs a
  live connection check, stores the password in the configured SecretStore
  (Secrets Manager in `aws` mode), and records only the secret reference.
  Unreachable sources register as `UNREACHABLE` with the error recorded; they
  are never silently marked healthy.
- `GET /v1/database-instances`, `GET /v1/database-instances/:id`,
  `POST /v1/database-instances/:id/check` (re-runs the connection check).
- `POST /v1/database-instances/:id/backups` records backup intent: one
  `backup_jobs` row plus one `outbox_events` row in a single transaction
  (transactional outbox). Caller-supplied `Idempotency-Key` is honoured: a
  repeat returns the existing job. One active job per instance is enforced
  (second request returns 409).
- `GET /v1/backup-jobs`, `GET /v1/backup-jobs/:id`, with artifact details once
  committed.
- RBAC: registration and backup triggers need OPERATOR+; reads need VIEWER+.

**AWS boundary (packages/aws)**

- Real SDK implementations: `S3ArtifactStore` (streaming multipart upload,
  16 MiB parts, incremental SHA-256, abort on failure, SSE-KMS when a key ARN
  is configured), `SqsJobQueue` (long polling, visibility-timeout backoff),
  `SecretsManagerSecretStore`, `KmsKeyManager`.
- In-memory fakes with matching semantics (part-size floor, visibility
  timeouts, at-least-once delivery) for dev and tests, selected with
  `AWS_DRIVER=fake|aws`.
- Error classification shared by the retry policy (permanent 4xx vs retryable
  throttling/5xx).

**Worker (apps/worker)**

- Outbox dispatcher: publishes `BACKUP_REQUESTED` / `VERIFICATION_REQUESTED`
  rows to their queues with claim-by-update so two dispatchers cannot
  double-send; a crash between send and stamp re-publishes, absorbed by
  idempotency keys.
- Backup runner: claim via conditional `QUEUED -> RUNNING` transition (two
  workers cannot both claim), heartbeats, pre-flight (credentials read into
  memory only, `SELECT 1`, engine version, size estimate, pg_dump major
  version check), streaming `pg_dump --format=custom` piped through the
  multipart upload with incremental SHA-256, then a single-transaction
  artifact commit (artifact row + job `VERIFYING` + audit row + verification
  outbox event).
- Failure classification per docs/backup-lifecycle.md: `SOURCE_UNREACHABLE`
  (retryable, backoff `base * 2^(attempt-1)` capped at 15 min + jitter),
  `SOURCE_AUTH_FAILED` and `DUMP_ERROR` (permanent), `UPLOAD_ERROR` (per AWS
  error class), `WORKER_LOST` (stale-heartbeat recovery), `COMMIT_ERROR`
  (retryable catch-all).
- Recovery sweeper: jobs in `RUNNING`/`UPLOADING` with a stale heartbeat are
  re-queued (or failed as `WORKER_LOST` on their final attempt).

**Database**

- Migration `0003_outbox.sql`: `outbox_events` table, unpublished-row index,
  and a least-privilege `restorepoint_worker` role with its own RLS policies.
  The integration suite runs the whole worker flow _as that role_, so the
  grants and policies are exercised, not just written.

## How it was verified

`npm run test:integration:backup` - 28 checks, all passing:

- End-to-end backup of a real embedded Postgres 19 (800k rows, ~17 MB dump)
  with a real `pg_dump` 19 binary, streamed through the multipart upload.
  The dump crosses the 8 MiB fake part floor, so the multipart path is
  genuinely exercised.
- Re-read of the stored artifact: recomputed SHA-256 matches the committed
  checksum, and `pg_restore --list` parses the archive (the same check the
  Phase 6 verification worker will run).
- Duplicate enqueue rejected by the unique idempotency key; duplicate queue
  message for a finished job dropped as `not-claimed`.
- Simulated crash mid-dump (stale heartbeat): recovery re-queues the job as
  `WORKER_LOST`; the re-driven job completes with the attempt counter intact.
- Unreachable source: two retries then exhausted `FAILED` with
  `SOURCE_UNREACHABLE`.
- Bad credentials: permanent `FAILED` with `SOURCE_AUTH_FAILED`, no retry.
- Missing database: permanent `FAILED` with `DUMP_ERROR`.

`npm run test:integration:instances` - 22 checks, all passing:
registration, live connection check, UNREACHABLE handling, password never in
responses or the platform database, duplicate-name 409, cross-org 404, backup
intent with idempotency (one job row, one unpublished outbox row),
one-active-job 409, RBAC denials, audit rows.

`npm run test:integration:rls` and `npm run test:integration:auth` still pass
with the new migration applied.

## Known gaps (untested, not claimed otherwise)

- **LocalStack path unexecuted**: no Docker in the verification environment,
  so `AWS_DRIVER=aws` against LocalStack S3/SQS/Secrets Manager has not been
  run. The SDK code paths compile and share their semantics with the fakes
  via the same interfaces, but they are untested. This is the first thing
  Phase 5 (S3/KMS) should exercise.
- **Real AWS untouched**: nothing has run against real AWS; no claims are
  made about it.
- **pg_dump tooling**: the worker shells out to `pg_dump`; hosts need a
  binary matching the source server major version. Pre-flight fails the job
  loudly when they mismatch. The verification run used a Postgres 19 client
  package installed in the sandbox, not anything vendored into the repo.
- The verification worker itself is Phase 6; Phase 4 only enqueues
  `VERIFICATION_REQUESTED`.
