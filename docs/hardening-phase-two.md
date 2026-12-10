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

## 6. Documentation corrected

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

## Not in this branch, and why

| Item                                                     | Why not                                                           |
| -------------------------------------------------------- | ----------------------------------------------------------------- |
| Redis-backed rate limiting                               | new paid service                                                  |
| Backup schedules and retention execution                 | needs a scheduler component, EventBridge or in-worker, a decision |
| Next.js dashboard, OpenAPI document, metrics and tracing | not started; listed in the phase one audit                        |
| Per-instance CA storage                                  | schema change; one deployment-wide bundle for now                 |

## Verification run for this branch

- `npm run test:unit`: 56 assertions, all pass, including the four new files.
- `npm run test:integration:migrations`: 17 checks, replaying 0001-0005, filling
  in users, tokens and an outbox row, then applying 0006 and asserting the
  backfill, the NOT NULL, the foreign key, the outbox columns, the app-role
  grants, and that a second run is a no-op.
- `npm run test:integration`: rls, auth (with the new 429 checks, reuse
  detection, logout and session checks), instances, backup (with the new outbox
  failure and lease checks), verification, restore, restores-api. The dump-dependent sections of the backup, verification and
  restore suites skip locally because the workstation has PostgreSQL 14 client
  tools against a server major of 19; CI runs them with matching tools.
- CI on the branch is the authoritative run; the link is in the pull request.
