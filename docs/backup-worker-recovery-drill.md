# Backup worker loss drill

**Question:** If a backup worker disappears after it starts streaming a database dump, does the same job retry, and what is recorded before and after it recovers?

The drill uses two local embedded PostgreSQL servers: one for platform state with the real migrations and one with 800,000 synthetic rows. The worker connects to platform Postgres as `restorepoint_worker`. The parent keeps the in-memory broker alive while a child process runs the real backup runner. The child stops at a test storage adapter after reading the first nonempty chunk from real `pg_dump`, before it can publish an object or commit an artifact row. The parent kills the child with `SIGKILL`, so the runner cannot execute its error handler or cleanup.

## Reproduce

Use Linux with Node.js and PostgreSQL 19 `pg_dump` and `pg_restore` on the path, or point the two variables at those binaries. Nothing connects to AWS. The suite starts local databases on ports 55498 and 55499; do not run two copies at once.

```sh
npm ci
DATABASE_URL=postgresql://localhost/restorepoint \
  PG_DUMP_BIN=pg_dump PG_RESTORE_BIN=pg_restore \
  REQUIRE_BACKUP_CRASH_DRILL=1 npm run test:integration:backup
```

`DATABASE_URL` here is for package build configuration. The suite constructs and uses its own embedded database connections. The strict flag turns missing or incompatible archive tools into a failed run rather than a skip. Look for `DRILL worker-killed`, `DRILL stale-recovered`, `DRILL retry-completed`, then `ALL CHECKS PASSED` without a skip.

## Observed locally

On Node 22.23.5 with PostgreSQL 19 dump and restore tools, the suite passed without skips. Chunk and archive sizes are examples from that run, not acceptance thresholds.

| Point                            | Evidence                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Immediately after `SIGKILL`      | The worker had read 65,536 dump bytes. The job was still `UPLOADING`, attempt 1. There was no artifact row, no verification request and no job audit event yet. The first delivery had been taken from the broker and was not acknowledged.                                                                                                                                                      |
| After the heartbeat became stale | The real recovery function moved the same job back to `QUEUED` with `WORKER_LOST`, leaving attempt at 1. It wrote one `BACKUP_WORKER_LOST` system event with `attempt: 1` and `exhausted: false`. Running the scanner again recovered zero jobs.                                                                                                                                                 |
| After broker redelivery          | The same job arrived with receive count 2 and a new receipt. It reached `VERIFYING`, attempt 2, with one artifact row and no unacknowledged delivery. The archive was 17,637,128 bytes; its SHA-256 matched the metadata and `pg_restore --list` found the fixture table data entry. One verification request was written. The audit sequence was `BACKUP_WORKER_LOST`, then `BACKUP_COMPLETED`. |

## Related drills

The same suite also runs a post-upload crash (after the upload, before the commit, and after the commit, before the queue acknowledgement) and the stale-job scanner loop. See [failure drills](failure-drills.md) for what each one proves, the failure injection points, and what none of them prove.

## Limits

- This proves the local recovery path during dump streaming, before object commit. It does not cover death after object commit or while acknowledging a delivery. It does not show that an interrupted real S3 multipart upload is immediately removed.
- The queue, storage and credential services are fakes. The parent injects the first delivery into the fake queue, polls for natural redelivery without changing its visibility, and calls the recovery function directly once the real heartbeat timestamp is stale. The one-second stale window and eight-second broker visibility are test settings, not a production latency measurement. In particular, this does not test production heartbeat-driven extensions of SQS visibility.
- Killing the worker does not clean up its dump process. `pg_dump` runs in its own process group, so the kill reaches only the Node worker. The dump exits on its own once its stdout reader is gone, and the drill asserts it is no longer running, but it can be left as a zombie entry reparented to init because the process that would reap it is gone. A worker that stops normally does reap its dump: see the process ownership section of [failure drills](failure-drills.md).
- `VERIFYING` means the backup runner handed the artifact to verification. Listing the archive and matching its checksum do not prove an actual restore or `READY` state. AWS infrastructure, ECS process teardown and detached dump-process cleanup under an abrupt host stop were not tested.
