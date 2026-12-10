# Hardening, phase two: security and reliability findings closed

Status: implemented on branch `harden/phase-two`, not merged. Every item below
names the test that proves it and, where a limit remains, states it plainly
instead of implying the gap is gone.

This document records what the phase one audit found and what changed. The
audit itself is a report, not a file in this repository; the findings it raised
are restated here so the code and the reasoning stay together.

## 1. Database TLS is verified, per registered mode

**Found:** every connection to a registered database used
`{ rejectUnauthorized: false }`, so an instance registered with
`sslMode: verify-full` was connected to without verifying anything. The pg_dump
and pg_restore child processes received the real `PGSSLMODE`, so the dump path
and the connection checks disagreed with each other.

**Changed:** `packages/database/src/target-tls.ts` builds TLS options for all
three modes, and all four call sites use it: the API connection check, the
worker pre-flight, the restore target provisioner and the dump/restore child
processes.

| sslMode       | Behaviour                                                                                    |
| ------------- | -------------------------------------------------------------------------------------------- |
| `disable`     | no TLS                                                                                       |
| `require`     | TLS, encrypted, certificate not verified (libpq `require` does not verify)                   |
| `verify-full` | TLS, certificate verified against `TARGET_CA_PEM_PATH` or the system roots, hostname checked |

A `TARGET_CA_PEM_PATH` that is set but unreadable fails the process rather than
falling back to unverified TLS. For `verify-full` the child processes get
`PGSSLROOTCERT` as well, which libpq needs to verify anything.

**Proved by:** `packages/database/test/target-tls.unit.test.ts`. It starts a real
TLS server with a self-signed certificate and asserts that `verify-full` refuses
the handshake, that `require` accepts it, and that `verify-full` accepts it once
that certificate is configured as the CA.

**Still open:** no per-instance CA is stored. A customer with a private CA needs
the bundle mounted at `TARGET_CA_PEM_PATH`, which is one bundle for the whole
deployment.

## 2. Registered database hosts are policed

**Found:** the host was a free string. Any operator could register `127.0.0.1`,
`169.254.169.254` or the platform's own database address, and the connection
check would dial it from inside the VPC.

**Changed:** `packages/database/src/target-host.ts` validates the host syntax,
resolves every address it maps to, and refuses:

- loopback, private ranges and carrier-grade NAT unless `ALLOW_PRIVATE_DATABASE_HOSTS=true`
- link-local (which covers the EC2 and ECS metadata endpoints), multicast and
  reserved ranges, always
- a hostname that does not resolve

The check runs at registration, at the re-check endpoint, in the backup
pre-flight and before a restore provisions its target, so a row written before
the policy existed is still refused at use time. A refusal is a permanent
failure, not a retry.

**Proved by:** `packages/database/test/target-host.unit.test.ts`, plus the
existing instances suite, which registers localhost instances with the opt-in
flag and still passes.

**Still open:** none for the policy itself. The rebinding window is closed
separately, see section 7.

## 3. Authentication endpoints are rate limited

**Found:** register, login and refresh accepted unlimited attempts. The threat
model already promised per-instance rate limiting; no code implemented it.

**Changed:** `apps/api/src/common/rate-limit.guard.ts` applies a fixed window to
the three auth routes, keyed by client address and, for login, by the account
being targeted. `main.ts` sets `trust proxy` to 1 so the client address is the
caller's and not the load balancer's.

**Proved by:** `apps/api/test/unit/rate-limit.unit.test.ts` for the window logic,
and `apps/api/test/auth.integration.ts`, which fires a burst of failed logins at
a running API and asserts a 429 with a `Retry-After` header.

**Still open:** the counter is in memory per API process, so N tasks allow N
times the limit. A shared counter needs Redis, which is a new paid service and
therefore a decision rather than something this branch can assume. The limit is
also fixed-window, so a caller can burst at a window boundary.

## 4. The outbox publishes before it stamps

**Found:** the dispatcher stamped `published_at` first and published second. A
crash in between marked a row published with nothing on the queue, and no
sweeper looks for that state, so the backup, verification or restore silently
never ran.

**Changed:** `apps/worker/src/outbox/dispatcher.ts` publishes first and stamps
after. A crash between the two re-sends the row on the next poll, and the
consumer's conditional status transition (`QUEUED -> RUNNING`) means a duplicate
message cannot run the work twice. The comment in the SQS driver that claimed the
outbox guaranteed once-only enqueue now says what is actually true.

**Proved by:** a new block in `apps/worker/test/backup.integration.ts` that makes
the queue throw, asserts the row stays unpublished and nothing is enqueued, then
asserts the next poll publishes it.

**Still open:** the queue is standard, not FIFO. Section 8 adds a lease so two
dispatchers do not publish the same row at the same time, but a lease is a
timestamp, not a lock: a dispatcher that stalls past the lease and then finishes
can still publish a row another dispatcher has already published. That is the
duplicate message the system is built to absorb, not a lost job.

## 5. Long jobs extend their own visibility timeout

**Found:** heartbeats updated `heartbeat_at` in Postgres but never touched the
queue. A dump that outlived the visibility timeout was redelivered and a second
worker started the same job while the first was still writing.

**Changed:** the backup and restore heartbeat loops call
`changeVisibility(receiptHandle, ...)` on every tick, extending by three
heartbeat intervals (at least 60 seconds). A failure to extend is logged and
does not kill the job.

**Proved by:** the existing backup and restore suites run with a 200 ms heartbeat
interval and no longer see duplicate deliveries; the crash re-drive tests still
pass because recovery drives visibility explicitly.

**Still open:** a job that stops heartbeating without dying (a wedged process)
still holds the message until the extension expires. The stale-job sweeper covers
the metadata side.

## 7. Connections use a pinned address, not a second lookup

**Found:** the policy resolved the host and then the driver resolved it again.
A record that changed between the two put the connection somewhere the policy
never saw.

**Changed:** the policy now returns the address it validated
(`resolveTargetHost`), and every connection opens that address. The registered
hostname is passed separately as the TLS server name, so `verify-full` still
checks the certificate against the name the operator registered, and libpq gets
`PGHOSTADDR` for the same split. A backup reuses the address the pre-flight
validated rather than resolving again for the dump.

**Proved by:** `packages/database/test/target-host.unit.test.ts` asserts that
resolution returns both the hostname and a pinned address and that a refused
host returns nothing; `target-tls.unit.test.ts` asserts the server name and
`PGHOSTADDR` are carried through. The instances, backup and restores-api suites
still pass with every connection pinned.

**Still open:** the pin lasts for one connection. A long restore re-resolves if
it opens a second connection, which is the correct trade: pinning across a
multi-hour job would break a legitimate failover.

## 6. A backup job has a deadline, and shutdown has one too

**Found:** nothing bounded a dump. A wedged pg_dump held a worker and a
half-written multipart upload indefinitely, and shutdown had no ceiling either,
so a rolling deploy could wait on that same job until the orchestrator killed
the task.

**Changed:** `BACKUP_JOB_TIMEOUT_MINUTES` (default 240) puts a deadline on the
dump and its upload. Reaching it aborts the stream, terminates the child's
process group (SIGTERM, then SIGKILL after five seconds), and fails the job
permanently with `DUMP_ERROR` and a detail that says the deadline was reached.
Retrying would not make the dump faster, so it is not retried.
`WORKER_DRAIN_TIMEOUT_MS` (default 60 seconds) bounds the shutdown wait: the
in-flight job is still awaited, but past the deadline the worker logs
`worker_drain_timeout` and exits instead of hanging.

**Proved by:** `apps/worker/test/unit/backup-deadline.unit.test.ts`. It runs a
stand-in binary that sleeps for 30 seconds, aborts after 100 ms, and asserts the
dump ends within five seconds with `PgDumpAborted`; it also checks that an
already-aborted signal never lets the dump run, that the failure is classified
permanent, and that the drain guard fires exactly once and stops when cancelled.

**Still open:** the deadline is per job, not per byte, so a database large enough
to need more than four hours needs the variable raised. A streaming progress
signal (bytes dumped so far) would allow a stall detector rather than a wall
clock, and that needs the dump to report progress, which pg_dump does not do.

## 10. Documentation corrected

- `README.md` no longer lists automated backup schedules as a capability. The
  data model exists; the scheduler does not.
- `.env.example` marks the variables nothing reads (`EVENTBRIDGE_SCHEDULE_GROUP`,
  `JWT_EXPIRES_IN`, `REFRESH_TOKEN_EXPIRES_IN`) as reserved, and documents the
  new ones.
- The threat model gained the two rows this phase addresses, and its residual
  risk list now matches the code.

## 8. Sessions, refresh-token reuse detection, logout, and the outbox lease

**Found:** three gaps that shared one cause, the absence of a session concept.

- Refresh tokens rotated, but nothing tied a token to a sign-in. Reuse of a
  rotated token was detected and audited, and then nothing happened: the token
  family stayed alive, so an attacker holding a stolen token kept minting new
  pairs after the victim's client rotated once.
- There was no way to end a session. An access token was valid for its full 15
  minutes with no server-side check, and a stolen refresh token could be used
  until it expired, 30 days later.
- The outbox dispatcher had no way to tell "another dispatcher is publishing
  this row right now" from "this row is free", so the only guard against a
  double publish was luck.

Also found: `refresh_tokens` had no `GRANT` to `restorepoint_app` since
migration 0001. Every test connects as the database owner, so the missing grant
never showed. Any deployment that connects as the app role would have failed on
its first refresh.

**Changed:**

- Migration `0006_sessions_and_outbox_lease.sql` adds a `sessions` table (id,
  user, created_at, last_seen_at, revoked_at, revoked_reason, user_agent,
  ip_address), adds `refresh_tokens.session_id` (backfilled one session per
  existing token, then `SET NOT NULL` with a foreign key), and adds
  `outbox_events.claimed_at` plus `attempts`. It is idempotent against 0001-0005
  and grants `sessions` and `refresh_tokens` to the app role.
- `apps/api/src/auth/auth.service.ts` starts a session on register and login,
  puts the session id in the access token, and on refresh: a token whose session
  is revoked, or a token that has already been rotated, revokes the whole
  session and every token in it, writes `auth.refresh_reuse_detected`, and
  answers 401. Expiry and already-revoked-token behaviour is unchanged.
- `POST /v1/auth/logout` takes the refresh token, revokes its session and all its
  tokens, writes `auth.logout`, and answers 204. It is idempotent: calling it
  twice, or after the session is already gone, still answers 204 and does not
  disclose whether the token was real.
- `apps/api/src/auth/jwt-auth.guard.ts` now checks the token's session on every
  request: a token with no `sid`, or one whose session is missing, revoked, or
  belongs to another user, is refused with 401. Revocation is therefore
  immediate, not "within 15 minutes".
- `apps/worker/src/outbox/dispatcher.ts` leases a row before publishing:
  `claimed_at` is set, `attempts` is incremented, and another dispatcher skips
  the row until the lease lapses (60 seconds by default, `leaseMs` to override).
  A send failure clears the lease so the next poll retries at once. The stamp is
  still last, so a crash between publish and stamp re-sends rather than loses.

**Proved by:**

- `apps/api/test/auth.integration.ts` (live API against embedded PostgreSQL with
  the real migrations): reuse detection kills the rest of the family (the token
  the rotation issued is refused), the access token from the revoked session is
  refused, logout answers 204, refresh and access tokens both fail after logout,
  a second logout still answers 204, and the audit table shows
  `auth.refresh_reuse_detected` and `auth.logout`. A session row exists per
  sign-in.
- `apps/worker/test/backup.integration.ts`: a row under a live lease is not
  published; the same row is picked up once the lease has lapsed.

**Still open, stated plainly:**

- **This signs everyone out once.** Access tokens minted before the deploy carry
  no `sid`, so the guard refuses them; refresh tokens keep working, because the
  migration gives each one a session. Users see one 401 and a refresh, or a new
  login if their refresh token is already stale.
- Sessions never expire on their own. `last_seen_at` is recorded and idle
  timeout is not enforced, so a session lives until logout or reuse detection.
- There is no "sign out everywhere" endpoint and no device list. Revoking all of
  a user's sessions is a database operation today.
- Reuse detection only fires when a stale token is presented. A stolen token
  used by an attacker while the victim never rotates again stays valid.
- The outbox lease records `attempts` but nothing caps it: a row that keeps
  failing is retried on every poll forever, with no dead-letter and no alert.
  The failure is loud in the log (`outbox_publish_failed`), not silent.
- No new environment variables. The lease duration is a code constant.
- `sessions` and `refresh_tokens` are user-scoped, not organisation-scoped, and
  they carry no row-level security policy. That matches `users`, which has never
  had one; the isolation guarantee for these tables is the query filter, not the
  database. Organisation-scoped tables are the ones under RLS.

## 9. Backup schedules that actually run

**Found:** `backup_schedules` existed since migration 0001 and nothing executed
it. There was no way to create one through the API, no cron validation, no time
zone on the row, and no component that would turn a due schedule into a backup.
README said so plainly: the data model was a placeholder.

**Changed:**

- Migration `0007_schedule_timezone.sql` adds `backup_schedules.timezone`
  (NOT NULL, default `'UTC'`) and `last_run_at`, plus the worker-role policy and
  grants the scheduler needs: `SELECT`/`UPDATE` on `backup_schedules` and
  `INSERT` on `backup_jobs`. Before this the worker role could not see a
  schedule at all.
- `packages/scheduling` is a new workspace package with a five-field cron parser
  and a next-run calculator, shared by the API (validation and the first
  `next_run_at`) and the worker (advancing it after a slot runs). It has no
  dependencies: offsets come from `Intl`, so the zone rules are the runtime's
  IANA data rather than a table that goes stale.
- Time zones are explicit and named. `+02:00` is refused: an offset silently
  changes the firing instant when daylight saving shifts, which is the bug a
  named zone prevents. Two daylight-saving cases are decided in code and in
  tests: a wall-clock time that does not exist on a spring-forward day does not
  run that day, and a time that happens twice on a fall-back day runs once, at
  the first instant.
- `POST /v1/database-instances/:id/schedules`, `GET` the same path,
  `GET|PATCH|DELETE /v1/schedules/:id`, and `POST|GET /v1/retention-policies`.
  Expressions and zones are validated at write time, so a row the scheduler
  cannot run never reaches the table. Disabling a schedule clears `next_run_at`;
  re-enabling recomputes it. Deleting a schedule that has backup jobs is refused
  with a 409 rather than deleting history: disable it instead.
- `apps/worker/src/scheduler/run-scheduler-tick.ts` executes due slots: it
  re-reads `next_run_at` on every tick, creates the backup job and its outbox
  row in one transaction, writes a `BACKUP_SCHEDULED` audit event, and advances
  `next_run_at`. The job's idempotency key is `schedule:<id>:<slot>`, so a slot
  cannot be queued twice even if two leaders overlap during a handover.
- `apps/worker/src/scheduler/leader-lock.ts` elects one scheduler across the
  worker fleet with a Postgres advisory lock held on a dedicated connection.
  Every backup worker runs the loop; one leads, the rest poll for the lock. The
  lock dies with its connection, so a killed leader is replaced within one poll
  interval.

**Proved by:**

- `packages/scheduling/test/cron.unit.test.ts` (12 tests): field parsing, named
  months and weekdays, steps, ranges, the day-of-month/day-of-week "either"
  rule, month-end and leap-day arithmetic, both daylight-saving cases, the
  strictly-later guarantee, and the refusals (six fields, `@daily`, out-of-range
  values, backwards ranges, an offset used as a zone, an expression that can
  never fire).
- `apps/api/test/schedules.integration.ts`: create with a zone, `nextRunAt`
  computed for 02:00 Johannesburg time, retime, disable (next run cleared),
  re-enable, delete, delete twice, bad cron, bad zone, offset zone, unknown
  field, VIEWER refused while still able to read, cross-organisation 404, and
  the audit trail.
- `apps/worker/test/scheduler.integration.ts`: one job per due slot with its
  outbox and audit rows, a second tick doing nothing, three days of downtime
  producing one catch-up run rather than three, a disabled schedule not running,
  a slot skipped while the instance has an active job, a disabled instance
  skipped, a replayed slot detected through the unique key, an unparseable
  stored expression disabling itself instead of wedging the loop, the next run
  landing at 03:00 New York local, and the leader lock admitting one process,
  handing over on release, and refusing when the database is unreachable.

**Still open, stated plainly:**

- **What the leader lock does not cover.** The lock lives on one database
  connection. If that connection stays open while the process is wedged (a
  blocked event loop, a paused container that keeps its socket), no other worker
  can lead, and schedules do not fire until the socket dies. The reverse is also
  possible: a leader that loses its connection loses the lock while it still
  believes it leads, and can act for up to one poll interval after another
  worker has taken over. That is why a slot is protected by the idempotency key
  and not by the lock alone: the lock decides who usually acts, the unique key
  decides that a slot is queued once. This is not a distributed transaction
  system, and the claim here is exactly-once enqueue per slot, not exactly-once
  execution.
- Downtime means missed runs, not replayed ones. A daily schedule whose slot
  passed while nothing was running fires once on recovery and then resumes its
  cadence; the missed days are not backfilled.
- A slot is skipped, not deferred, when the instance already has an active job.
  A long backup that overlaps the next scheduled slot means that slot does not
  run.
- Schedules are not synced to EventBridge Scheduler. `event_bridge_schedule_arn`
  stays null, and the Terraform and LocalStack paths for it are untested.
- The scheduler runs inside the backup worker role. If the backup fleet is
  scaled to zero, schedules stop. That is the trade for not adding a paid
  service, or a component that cannot be proven without an AWS account.
- One cron dialect: five fields, lists, ranges, steps, names. No seconds, no
  `@daily` macros, no `L`/`W`/`#`. Anything else is refused at write time with a
  message that names the field.

## 11. Retention prunes, and the record outlives the bytes

**Found:** `retention_policies` was attached to schedules and read by nothing.
An instance kept every artifact for as long as it was backed up, and the RPO
figure counted a verified backup as a recovery point even when the artifact
behind it no longer existed.

**Changed:**

- Migration `0008_artifact_expiry.sql` adds `backup_artifacts.expired_at` and
  `expired_reason`, both nullable with no backfill, plus an index on
  `expired_at`. Retirement is a column, not a row delete: the checksum, size,
  bucket and key stay queryable, which is the question an auditor asks after the
  bytes are gone.
- `ArtifactStore.delete()` joins the store interface. The S3 driver passes the
  object's `VersionId` when the bucket is versioned, because on a versioned
  bucket a plain `DELETE` writes a delete marker and the bytes keep billing. The
  fake driver records the keys it was asked to delete, so a test can prove the
  delete happened without an object store.
- `apps/worker/src/retention/selection.ts` holds the policy decision and only
  the decision: keep the newest artifact from each of the last N days, weeks and
  months the instance actually has, retire the rest. Buckets are counted from
  the newest backwards, so "keep 7 daily" means seven days that have backups,
  not the last seven days of the calendar. Two floors sit above the buckets: the
  newest live artifact is never retired, and a policy that keeps nothing still
  cannot empty an instance. The function never deletes and knows nothing about
  restore jobs; the caller filters those first. Being pure, it is unit tested.
- `apps/worker/src/retention/run-retention.ts` executes it. It reads live
  artifacts only, groups them by instance, and takes that instance's newest
  schedule's policy: no schedule, no pruning, because retention follows a policy
  a person set. Any artifact a restore job still needs is skipped while that job
  is `REQUESTED`, `APPROVED`, `PROVISIONING`, `VERIFYING_SOURCE`, `RESTORING` or
  `VERIFYING_RESTORE`. The object is deleted first; then the row is marked
  expired and an `ARTIFACT_EXPIRED` audit event records the checksum, size,
  bucket, key and the rule that retired it, in one transaction. A delete the
  store refuses is counted as `failed`, logged as `artifact_delete_failed`, and
  the row stays live so the next tick retries it. Marking an object retired that
  is still there and still billing is the failure this ordering prevents.
- The backup job stamps `expires_at` at artifact creation from the schedule's
  policy. That is the bound the restore API already refuses to exceed and the
  date an operator can read; the pruner is what deletes.
- `GET /v1/database-instances/:id` no longer counts an artifact whose bytes are
  gone as a recovery point, and it reports `expiredBackups`. "Three verified
  backups" and "three records of backups we deleted" now look different in the
  response.
- The pruner runs as a leader-elected loop in the backup worker under its own
  advisory lock, `restorepoint:retention`, so a fleet runs one pruner and it does
  not wait behind a long backup. `RETENTION_ENABLED` turns it off;
  `RETENTION_POLL_INTERVAL_MS` defaults to one hour.

**Proved by:**

- `apps/worker/test/unit/retention-selection.unit.test.ts` (7 tests): the daily,
  weekly and monthly windows, the newest-per-bucket rule, the horizon
  calculation, a policy that keeps nothing, and the fact that an artifact inside
  no window is kept.
- `apps/worker/test/retention.integration.ts` (21 checks, real PostgreSQL with
  the real migrations): the artifact outside the policy loses its bytes and
  keeps its row, checksum and audit event; the backup job stays `VERIFIED`; a
  second tick retires nothing; an artifact a restore job needs is left alone;
  the newest artifact is untouched; an instance with no schedule is not pruned
  at all; and a delete the store refuses is counted, logged, and leaves the
  artifact live.
- `npm run test:unit` at 75 tests, and the full integration chain with retention
  added to it.

**Still open, stated plainly:**

- **The worker cannot delete rows.** Its database role has no `DELETE` on
  `backup_artifacts`, on purpose: a bug in the pruner must not be able to
  destroy the record of a backup. The cost is that expired rows accumulate
  forever, and the archival job that would remove them does not exist.
- Bytes freed are counted per tick and logged, but they are not a metric, there
  is no retention dashboard, and nothing alarms when the pruner stops running.
  All three belong to the observability work that follows this branch.
- Retention runs only where a schedule exists. An instance whose schedules were
  all deleted keeps every artifact. That is the safe direction, not a policy.
- The pruner deletes one object per call. That is fine at the volumes this has
  been tested at and has not been measured against a bucket holding millions of
  objects.
- On a versioned bucket the delete removes the current version; older versions
  live until the bucket's lifecycle rule expires them. That rule is a Terraform
  setting, and no test here asserts it.

## 12. The platform says what it is doing

**Found:** the workers logged with `console.log` at a fixed level, so `LOG_LEVEL`
was a variable nothing read. Nothing tied a log line to the request that caused
it: a backup requested at 09:00 and a backup job that failed at 09:04 shared no
identifier, so an incident started with a search and a guess. There was no
metric surface at all. Alarms existed for failure event counts, API 5xx and
dead-letter depth, and nothing reported the two numbers a backup platform is
judged on: how old the newest recovery point is, and whether the last restore
met its target.

**Changed:**

- `packages/observability` is the shared logging, metric and trace surface. The
  logger enforces `LOG_LEVEL`, carries `service` and `role` on every line,
  supports child bindings, redacts a field named password, secret, token,
  authorization, cookie, api key, private key or connection string at any depth,
  and turns an `Error` into a name, message and stack instead of the `{}` that
  `JSON.stringify` produces.
- Metrics are CloudWatch EMF documents written into the log stream: no agent, no
  sidecar, no metrics service, and the deployment already alarms through
  CloudWatch. Metric dimensions are a closed list (`service`, `role`, `queue`,
  `eventType`, `outcome`) and the builder refuses anything else, because a
  dimension on an organisation or job id is one custom metric per row and that
  is how a metrics bill grows without anyone noticing. Per-customer values
  travel in the log fields beside the metric.
- W3C trace context without a tracing SDK. Migration `0009_outbox_traceparent.sql`
  adds `outbox_events.traceparent`; `TraceInterceptor` honours an incoming
  `traceparent` or starts one, returns it on the response, and runs the request
  inside an `AsyncLocalStorage` store, so the outbox row written inside the
  transaction records it without every layer passing it along. The dispatcher
  copies it onto the SQS message as an attribute, and the worker binds it into
  that job's logger. One id now spans the request, the outbox row, the queue
  message and the worker's lines.
- A worker heartbeat (`WorkerHeartbeat`), queue depth, in-flight count and the
  age of the oldest message (`WorkerQueueVisibleMessages`,
  `WorkerQueueInFlightMessages`, `WorkerQueueOldestMessageAgeSeconds`). The
  heartbeat is what catches a silent stop: log lines go quiet when nothing is
  happening, so absence of errors proves nothing, and absence of a heartbeat
  does. Depth alone cannot tell a busy queue from a wedged one; the age can.
- Recovery-point and restore-target signals, recomputed from the database by a
  leader-elected loop: `RecoveryPointMaxAgeSeconds`,
  `InstancesWithoutRecoveryPoint`, `RestoreRtoBreachCount`. The recovery-point
  query counts only verified artifacts whose bytes still exist, so an artifact
  retention retired is a record of a backup, not a recovery point.
- Terraform alarms on the conditions that mean something: a worker heartbeat
  missing for a period, the oldest job in a queue older than the threshold, the
  oldest recovery point older than the threshold, and a restore that missed its
  target in the last 30 days. `METRICS_NAMESPACE` is set in the compute module to
  the same namespace the alarms read, so the two cannot drift silently.

**Proved by:**

- `packages/observability/test/observability.unit.test.ts` (16 tests): level
  enforcement, line shape, redaction at depth, `Error` serialisation, child
  bindings, both formats, deep truncation, the EMF document and its dimensions,
  refused dimensions, refused non-finite values, traceparent round trip and
  refusal of malformed headers, the child-span rule, the context surviving an
  async chain, two concurrent requests not seeing each other's trace, and no
  trace invented outside a request.
- `apps/worker/test/unit/heartbeat.unit.test.ts` (5 tests): the heartbeat's
  role and leader field, depth, in-flight and age metrics with their dimensions,
  a queue that cannot be read logged without taking the heartbeat down, a queue
  that reports nothing producing no metric rather than a zero, and the loop
  stopping when asked.
- `apps/worker/test/unit/health-signals.unit.test.ts` (4 tests): the oldest
  recovery point sets the age, an instance with no verified artifact is counted
  rather than treated as zero age, no instances reports zero, and a clock skew
  cannot produce a negative age.
- `apps/worker/test/backup.integration.ts` gained three checks: the queue
  message carries the traceparent stored on the outbox row, the row carries the
  same value, and the recovery-point and restore-target metrics are emitted from
  real database rows.
- `npm run test:unit` at 100 tests; the integration chain unchanged and green.

**Still open, stated plainly:**

- **There are no spans and no collector.** A tracing SDK that exports to nowhere
  is a dependency that pretends, so what exists is the trace context, not
  distributed tracing. The next step, if it is wanted, is an OpenTelemetry
  collector in the task definition plus an OTLP exporter in both processes, and
  neither can be proved here: it is unverified until it runs against a real
  collector.
- **No alarm here has ever fired.** `terraform validate` proves the
  configurations parse and reference real resources; it does not prove that a
  metric arrives in the namespace the alarm reads. That needs an AWS account.
- **The SQS attribute path is unexercised.** Queue depth and age come from
  `GetQueueAttributes`, which the integration tests exercise through the fake
  queue only. Against a real queue it is untested.
- The dashboard in the monitoring module still shows the original failure
  metrics. The new metrics are alarmable but not yet on the dashboard.
- Metric dimensions are deliberately coarse. Per-instance and per-organisation
  detail lives in the log lines, not in dimensions, so a per-customer metric
  view does not exist.
- The heartbeat interval is 60 seconds and the alarm evaluates one 300-second
  period, so a worker that dies is reported within about five minutes, not
  immediately.

## 13. A dashboard that shows what the API says

**Found:** the API had grown instances, recovery points, restores, schedules and
retention, and the only way to see any of it was `curl`. `docs/roadmap.md` puts a
frontend in Phase 12; the phase two branch listed it as not started.

**Changed:**

- `apps/web` is a Next.js App Router application with five pages: an overview of
  instance and restore counts, the instance list, one instance with its newest
  recovery point, the restore list, and sign-in. Every value comes from the API.
  There are no sample rows and no cached numbers; a page that cannot reach the
  API says so, and an empty list says it is empty.
- Sessions stay on the server. The sign-in form posts to this application's own
  route handler, which calls the API and sets `httpOnly` cookies; server
  components read them and call the API with `authorization` and
  `x-organisation-id`. The access token never reaches browser JavaScript.
- `GET /v1/auth/me` is new. The access token carries the user and the session but
  no membership, and every other authenticated route refuses a request that does
  not name an organisation, so a client had no way to learn its organisation id
  from the API at all. The route is the one authenticated route that takes no
  `x-organisation-id`, it is guarded by a token-only guard that shares the token
  and session verification with `JwtAuthGuard`, and it reads the membership table
  on every call so a role change shows up at once.
- `apps/web/test/dashboard.integration.ts` runs the dashboard against a real API
  on an embedded PostgreSQL with the real migrations: signed-out redirect,
  sign-in, the httpOnly cookie, the organisation resolved at sign-in, the empty
  state, a row the API returned, a missing instance reported as missing, and
  sign-out clearing the cookies. It registers its instance against the embedded
  database itself, so the API's connection check is a real connection and the row
  is `ACTIVE`, not `UNREACHABLE`.

**What this does not cover:** no write actions, no charts or metrics view, no
audit or member view, no organisation switching (the first organisation on the
account is used), no CSRF token on the session route (it relies on
`SameSite=Lax` and a JSON content type), no access-token refresh, and no
browser-driven end to end run: the test drives the pages over HTTP and asserts on
the HTML, so the client-side form is exercised through the route handler it posts
to, not through a click. Signing out clears the cookies but does not revoke the
API session, which stays live until its refresh token expires.

## Not in this branch, and why

| Item                                                     | Why not                                                                   |
| -------------------------------------------------------- | ------------------------------------------------------------------------- |
| Redis-backed rate limiting                               | new paid service                                                          |
| Syncing schedules to EventBridge Scheduler               | needs an AWS account to prove it; the in-worker loop is the executed path |
| Next.js dashboard, OpenAPI document, metrics and tracing | not started; listed in the phase one audit                                |
| Per-instance CA storage                                  | schema change; one deployment-wide bundle for now                         |

## Verification run for this branch

- `npm run test:unit`: 100 assertions, all pass, including the new files.
- `npm run test:integration:migrations`: 17 checks, replaying 0001-0005, filling
  in users, tokens and an outbox row, then applying 0006 and asserting the
  backfill, the NOT NULL, the foreign key, the outbox columns, the app-role
  grants, and that a second run is a no-op.
- `npm run test:integration`: migrations, rls, auth (with the new 429 checks,
  reuse detection, logout and session checks), schedules, instances, scheduler,
  backup (with the new outbox failure and lease checks), verification, restore,
  restores-api, retention, openapi, dashboard. The dump-dependent sections of the backup, verification and
  restore suites skip locally because the workstation has PostgreSQL 14 client
  tools against a server major of 19; CI runs them with matching tools.
- CI on the branch is the authoritative run; the link is in the pull request.
