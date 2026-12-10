# Restoration Lifecycle

Status: implemented in Phase 7. Where the implementation diverges from this design, the divergence is stated in [phase-7-acceptance.md](phase-7-acceptance.md).

## Principles

1. **Restores never touch the source database.** A restore lands in an isolated target. Promotion of a restored database into production is a manual, human decision outside the automated lifecycle in v1.
2. **Only verified artifacts can be restored.** The API rejects restore requests for artifacts whose backup job is not `VERIFIED`.
3. **Restores are verified too.** A completed `pg_restore` is not a successful restore; post-restore checks decide.
4. **Every restore is measured and audited.** RTO actuals are recorded against declared targets; every state transition writes an audit event.

## Stages

### 1. Request

`POST /restores` with `{ backupArtifactId, targetDescription, rtoTargetMinutes? }`, role OPERATOR or above. The API:

- Validates the artifact is `VERIFIED` and belongs to the caller's organisation.
- Creates the `RestoreJob` (`REQUESTED`) with an idempotency key: `restore:<artifact_id>:<uuid>`.
- Writes `restore.requested` to the audit log.

### 2. Approval

Restores require an explicit approval by a different user with role ADMIN or OWNER (`POST /restores/:id/approve` or `/reject`). Four-eyes approval is enforced in code: `requestedById != approvedById`. Rationale: restores are the highest-blast-radius operation the platform offers; the cost of a wrong restore (wrong artifact, wrong understanding of contents) justifies the friction. Approval transitions to `APPROVED` and enqueues the restore job.

Emergency break-glass: an OWNER may self-approve, and that fact is recorded in the audit event metadata (`selfApproved: true`) so it is visible in audit reviews.

### 3. Provisioning the isolated target

- **Dev/LocalStack**: a fresh database on the local Postgres container, named `rp_restore_<job_id>`.
- **Prod**: a dedicated ephemeral database on a restore-only RDS instance (separate from any production workload), created per job and dropped on completion or after a configurable TTL (default 24 h). Creating a full ephemeral RDS _instance_ per restore was rejected: 10-20 minute provisioning inflates RTO measurements with infrastructure noise, and v1 isolation needs are met by per-job databases with generated credentials.

### 4. Pre-restore source verification

Before any byte is restored, the worker re-reads the artifact from S3 and recomputes its SHA-256 against the recorded value. An artifact that has degraded since its original verification must not be restored. Mismatch => `FAILED`, category `SOURCE_ARTIFACT_CORRUPT`, alert raised.

### 5. Restore execution

- Fetch artifact to local temp storage (streaming where possible).
- `pg_restore --format=custom --clean --if-exists --no-owner --no-privileges --dbname=<isolated target>`.
- Timeouts: job-level timeout (default 120 minutes, configurable); heartbeat every 30 s.
- All output (sanitised of any credentials) is captured to the job's log stream.

### 6. Post-restore verification

Automated checks, all recorded in the job's verification report:

1. **Row counts**: per-table counts in the restored database, compared against the archive's table-of-contents expectations where derivable (else recorded without comparison, marked as such).
2. **Schema integrity**: constraints, indexes and sequences present per the TOC.
3. **Smoke queries**: `SELECT 1` per restored table; optional organisation-defined validation SQL per instance (Phase 7 stretch).
4. **Freshness sanity**: for tables with timestamp columns, max timestamp is reported (not enforced — reported for the operator).

Any check failure => `FAILED`, category `RESTORE_VERIFICATION_MISMATCH`, target preserved for inspection, alert raised.

### 7. Ready, measurement, completion

- All checks pass => `READY`. `rtoActualMinutes` is recorded from approval time (the moment recovery was actually committed) to `READY`. RPO for the restore is computed as artifact creation time vs. the incident/request time and reported alongside.
- The operator inspects, runs any application-level checks, and marks `COMPLETED`. The isolated target is dropped per TTL.
- Cutover (pointing applications at restored data) is deliberately outside automation in v1. The platform produces the verified restore and the evidence; humans promote it. See [architecture.md — Challenges](architecture.md#6-challenges-to-the-specification), item 5.

## RPO/RTO tracking

- **RPO (per database instance)**: age of the newest `VERIFIED` backup, continuously computed; breach of the schedule's implied objective (e.g. daily schedule => RPO 24 h) raises a `backup.rpo_breach` alarm. On a restore, RPO actual = time between artifact creation and restore request.
- **RTO (per restore)**: approval-to-`READY` duration, stored as `rtoActualMinutes` and compared with `rtoTargetMinutes`. Aggregate RTO statistics feed the monitoring dashboard (Phase 10), so an organisation learns its real recovery time from rehearsal, not from an estimate.

## Failure handling

| Failure                               | Response                                                                                                     |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Artifact corrupted since verification | Abort before restore, alert, recommend next-newest verified artifact                                         |
| Target provisioning failure           | Retry with backoff; then `FAILED` (`TARGET_UNAVAILABLE`)                                                     |
| `pg_restore` error mid-way            | Job `FAILED` (`RESTORE_ERROR`); target dropped and reprovisioned on retry; partial state never marked usable |
| Verification mismatch                 | `FAILED`, target preserved, alert; requires human decision                                                   |
| Duplicate approval / double enqueue   | Idempotency key + state-transition guards; second request rejected with current status                       |

## Failure simulations (Phase 13)

| Simulation                                | Expected behaviour                                                                                     |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Corrupt artifact injected into dev bucket | Pre-restore checksum aborts; nothing restored; alert fired                                             |
| Kill worker during `pg_restore`           | Visibility expiry, re-claim, target rebuilt from scratch; no half-restored database presented as ready |
| Approve twice / race two approvers        | One approval wins; second gets a conflict; single restore job                                          |
| Restore from expired/deleted S3 object    | Clean failure at fetch, category `ARTIFACT_MISSING`, audit trail intact                                |

All simulations run only against local/dev resources and refuse to run against anything else (enforced in code by environment and endpoint checks, not by convention).
