# ADR 0003: Logical dumps (pg_dump) over RDS snapshots

Status: Accepted (Phase 1)

## Context

Two credible ways to back up a PostgreSQL database on AWS: storage-level snapshots (RDS snapshots) or logical dumps (`pg_dump`). The spec requires supporting databases an organisation *registers* with the platform.

## Decision

Backups use `pg_dump --format=custom`, streamed to S3. Restores use `pg_restore`.

## Rationale

- **Registered databases are not necessarily on RDS.** Snapshots only exist for databases the platform's own AWS account manages. A backup platform that can only protect databases it hosts is a different, narrower product than the spec describes.
- **Portability**: a custom-format dump restores into any PostgreSQL of a compatible version — RDS, a container, a laptop. That portability is precisely what disaster recovery rehearsals need, and it makes the isolated-restore design (Phase 7) cheap.
- **Granularity and inspectability**: `pg_restore --list` gives a table of contents used by the verification stage; selective restore of individual tables becomes possible later.
- Snapshots win on speed for very large databases and on point-in-time recovery. Both are acknowledged losses; WAL archiving / PITR is listed as a future improvement, not silently dropped.

## Consequences

- Backup duration scales with data size and database read throughput; very large databases may need the size budget and job timeout tuned (the pre-flight size check exists for this).
- Dump consistency relies on `pg_dump`'s MVCC snapshot behaviour; long-running transactions on the source can delay or bloat dumps — monitored via job duration metrics.
- Engine specificity: the dump/restore path is PostgreSQL-only, matching v1 scope; MySQL support would add its own tooling (`mysqldump`/mydumper) behind the same worker interfaces.
