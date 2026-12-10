# Phase 6 acceptance: backup verification

Status: **implemented and verified locally.** The verification worker, its
quarantine flow and the verified-only restore rule are covered by executable
tests including deliberate corruption. The alerting half of the exit criteria
is recorded as a database fact plus an audit row, not a delivered alert:
notification channels are Phase 10, and that gap is stated below rather than
papered over.

## What was built

**Verification worker (`WORKER_ROLE=verification`)**

- Separate process and queue from the backup worker. The outbox dispatcher
  runs inside whichever role owns a queue's consumer, so a verification
  request is only published by a process that can also consume it.
- Claim by lease: the job is claimable only while `VERIFYING` and without a
  fresh heartbeat, so two verifiers cannot check the same artifact at once
  and a crashed verifier's job is picked up once its lease lapses. The backup
  worker now clears its heartbeat when it commits, releasing the job to
  verification instead of making it unclaimable for the stale window.
- Verification attempts are counted separately from dump attempts
  (`verification_attempts`): a retried read is not a retried backup.

**Three checks, each its own `VerificationRun` row**

1. `METADATA_CONSISTENCY`: recorded size vs the object's actual size, key
   inside the organisation's prefix, engine version shaped like a version,
   format `PGDUMP_CUSTOM`, recorded digest shaped like a SHA-256.
2. `CHECKSUM_RECOMPUTE`: streams the object back and recomputes SHA-256,
   comparing both digest and byte count. Server-side copy is not used: the
   bytes are actually read.
3. `ARCHIVE_LISTING`: streams the object into `pg_restore --list` over stdin
   and requires a real table of contents. No temporary file, so a large
   artifact never has to fit on the worker's disk. A genuinely empty source
   database still lists no entries, so that case is accepted only for an
   implausibly small artifact and recorded as `emptyDatabase` in the report.

**Quarantine**

- `CHECKSUM_MISMATCH`, `ARCHIVE_INVALID` and `METADATA_INCONSISTENT` move the
  object to the `quarantine/<category>/...` prefix and repoint the artifact
  row at its new key, so a quarantined blob never keeps a row pointing at a
  key that no longer holds it. The job ends `QUARANTINED` and is audited as
  `BACKUP_QUARANTINED`.
- `ARTIFACT_MISSING` (deleted out of band) fails the job as `FAILED` and is
  never silently passed.
- Retryable read errors (`VERIFICATION_READ_ERROR`: network, throttling, 5xx)
  back off and are retried up to `VERIFICATION_MAX_ATTEMPTS`, then fail.

**Verified-only restorability and RPO**

- `isRestorable()` lives in one place per surface (worker and API) and is the
  rule Phase 7's restore engine will enforce: only `VERIFIED` counts.
- `GET /v1/database-instances/:id/rpo` reports the last verified backup, its
  age in seconds, verified vs unverified/failed counts and
  `recoveryPointAvailable`. Quarantined or unverified artifacts never move
  the recovery point.
- `GET /v1/backup-jobs/:id` now returns every verification run and a
  `restorable` flag.

## How it was verified

`npm run test:integration:verification` - 25 checks, all passing, against a
real embedded Postgres, a real source database dumped by a real `pg_dump`,
and the real `pg_restore` structure check:

- a real dump verifies end to end (three runs `PASSED`, job `VERIFIED`,
  `BACKUP_VERIFIED` audited, restorable);
- one byte flipped deep inside the artifact (same size, so only the checksum
  can catch it) is caught: `CHECKSUM_MISMATCH`, artifact moved to the
  quarantine prefix, job `QUARANTINED`, archive check never reached;
- tampered metadata (recorded size altered) is caught:
  `METADATA_INCONSISTENT`, quarantined;
- an object deleted out of band is caught: `ARTIFACT_MISSING`, job `FAILED`,
  never passed;
- a non-archive whose checksum and size match its row is caught:
  `ARCHIVE_INVALID`, quarantined;
- a duplicate verification message for a verified job is not claimed twice;
- RPO counts exactly one verified backup and anchors on it, not on the
  quarantined jobs.

## Known gaps (untested or not delivered, stated plainly)

- **Alerting is not delivered.** The exit criterion "verification failures
  alert" is met only in the sense that a failure is recorded durably
  (`failure_category`, audit row, job status) where an alarm can key on it.
  No notification is sent: organisation notification channels are Phase 10.
- **No CloudWatch metric filter or alarm** exists yet; the Terraform
  monitoring module is Phase 8.
- LocalStack/AWS paths remain unexecuted (no Docker here); the verification
  worker runs against the in-memory store in tests and the S3 store in
  production, sharing one interface.
- The archive check trusts `pg_restore --list` as the structure signal. It
  proves the archive is a readable custom-format dump; it does not prove a
  restore would succeed against a live server (that is the Phase 7 restore
  engine plus the Phase 13 drills).
