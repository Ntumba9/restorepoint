# Failure drills

RestorePoint's backup path is tested by killing it. Each drill runs the real
worker code in a real child process, stops it at a named point, and then reads
what the platform actually holds: the job row, the artifact row, the outbox, the
audit trail and the object store. None of them write the final database state by
hand.

All of it runs locally, against two embedded PostgreSQL servers and the fake AWS
drivers, or a file-backed artifact store where the object has to outlive the
process. Nothing here touches AWS.

| Drill                                             | Where it stops                               | What it establishes                                                                                                                                                                                                                  |
| ------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `backup-crash-drill.ts`                           | `SIGKILL` after the first dump chunk         | Streaming loss: job stays `UPLOADING`, nothing is committed, the scanner re-queues it as `WORKER_LOST`, the broker redelivers, the retry produces one readable archive on the same key.                                              |
| `backup-post-upload-drill.ts` (`artifact.commit`) | after the upload, before the commit          | An object exists with no platform row. The retry writes the same deterministic key, leaves one artifact row pointing at the new version, and the abandoned version stays in the bucket as lifecycle-managed residue.                 |
| `backup-post-upload-drill.ts` (`queue.ack`)       | after the commit, before the acknowledgement | Everything durable, only the acknowledgement missing. The redelivered message is dropped (`not-claimed`), the attempt counter does not move, and there is still one artifact row, one verification request and one completion audit. |
| `backup-stale-scanner-drill.ts`                   | never; it runs the real loop                 | The stale-job loop `main.ts` starts recovers a stale job on its own, leaves a healthy job alone, fails an exhausted one, and two scanners racing the same job produce exactly one recovery event.                                    |

## Running them

```sh
npm ci
DATABASE_URL=postgresql://localhost/restorepoint \
  PG_DUMP_BIN=pg_dump PG_RESTORE_BIN=pg_restore \
  REQUIRE_BACKUP_CRASH_DRILL=1 npm run test:integration:backup
```

`REQUIRE_BACKUP_CRASH_DRILL=1` turns a missing or incompatible `pg_dump` /
`pg_restore` into a failure instead of a skip. The drills run inside the backup
suite, so the existing CI routing covers them. Look for `DRILL` lines and
`ALL CHECKS PASSED`.

## Failure injection

`apps/worker/src/faults.ts` holds the named checkpoints the production path
carries:

| Point                   | Where it fires                                            |
| ----------------------- | --------------------------------------------------------- |
| `source.connect`        | before the source connection is opened                    |
| `dump.exec`             | before `pg_dump` is started                               |
| `dump.stream`           | after the first dump chunk                                |
| `s3.upload`             | before the upload starts                                  |
| `artifact.commit`       | before the artifact, status, audit and outbox transaction |
| `job.transition`        | before a job status transition is written                 |
| `outbox.publish`        | before an outbox row is published                         |
| `queue.ack`             | after the commit, before the acknowledgement              |
| `verification.dispatch` | before the verification request is written                |

A checkpoint costs one map lookup when nothing is armed, which is every
production path: `main.ts` never supplies an injector, and an injector refuses to
be constructed when `NODE_ENV=production`. A plan is deterministic (point, count,
action), and the injector records what it fired so a drill can assert the failure
happened where it claims.

## Process ownership

`pg_dump` is a child process the worker owns. `apps/worker/src/process/managed-child.ts`
gives it its own process group, asks with SIGTERM, escalates to SIGKILL after
`BACKUP_CHILD_KILL_GRACE_MS`, and always awaits the exit so the child is reaped.
The worker's drain deadline stops every managed child before the process exits,
so a shutdown cannot leave a dump running with no owner.

A worker killed outright (`SIGKILL`) can run nothing, so the dump has to die on
its own: its stdout pipe is read by the worker, and when the reader disappears the
next write fails and `pg_dump` exits. Both abrupt drills report the dump pid and
assert on its `/proc` state after the kill, which distinguishes a process that is
still running (an orphan that could keep reading the source database and writing
into a pipe nobody reads) from a defunct entry that has already exited and is
waiting to be reaped. Locally the state after the kill was `defunct`: the dump had
exited on its own, and only the container's init had not reaped it. The drill fails
if the state is still `running`.

Every state except a zombie counts as running, so a dump that is sleeping,
blocked in uninterruptible sleep or stopped still fails the drill: those are live
processes that can hold a database connection or write into a pipe. The drills
also record the dump's process start time when the worker reports its pid and
compare it after the kill, so a pid the system has since reused reads as missing
rather than as a running orphan.

The drills do not measure CPU or connection usage of a still-running orphan,
because none was observed; a state of `running` at the assertion would fail the
drill rather than be tolerated. What the drill establishes is an observed exit,
not a guarantee that no orphan can exist under other timing.

## Evidence

Each drill emits one JSON line per phase: job id, worker id and pid, attempt,
correlation id where one exists, queue receive count, job status before and
after, recovery timestamp, failure classification, and the artifact key, version
and checksum. The drill fails if any line contains the source password, the
connection string or the secret reference.

## Signals

`SIGTERM` and `SIGINT` are both wired to the same shutdown path in
`apps/worker/src/main.ts`: stop receiving, wait for the job in hand up to
`WORKER_DRAIN_TIMEOUT_MS`, then stop the children and exit. The drills send
`SIGTERM` to the worker. `SIGINT` reaches the same function but has no drill of
its own, so it rests on inspection of that wiring rather than on a test.

## What is not proven

- **AWS.** No drill runs against real SQS, S3 or KMS. The queue and secret store
  are the repository's fakes; the artifact store is a file-backed versioned fake.
  Multipart upload residue, S3 lifecycle cleanup, KMS grants at rest and ECS task
  teardown are untested.
- **SQS semantics.** `apps/worker/test/aws-sqs.integration.ts` covers real
  delivery, visibility expiry, receive counts, receipt-handle replacement,
  `ChangeMessageVisibility`, acknowledgement, duplicate sends and dead-letter
  redrive. Its extension check holds a message by repeatedly calling
  `ChangeMessageVisibility` on the live receipt handle, which is the call the
  worker's heartbeat makes, for longer than the queue's visibility timeout; it
  does not run the worker process, so it proves the queue honours the call, not
  that the heartbeat loop keeps a long dump's message alive. The suite skips
  unless `AWS_SQS_TEST_QUEUE_URL` is set and has not been executed against AWS.
- **Restore.** `VERIFYING` is a handoff. A matching checksum and a readable
  archive listing are not a restore and not a `READY` state.
- **Timing.** The drills use one-second stale windows and eight-second visibility
  timeouts. They prove ordering and idempotency, not production latency, and they
  do not exercise heartbeat-driven visibility extension on a long dump.
- **Failure after commit but before the outbox is published.** The outbox row and
  the artifact row are committed together; the dispatcher's publish-then-stamp
  order covers a crash between publish and stamp (a duplicate message the job
  state absorbs), which the `queue.ack` drill exercises from the consumer side.
