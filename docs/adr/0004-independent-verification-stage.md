# ADR 0004: Verification as an independent lifecycle stage

Status: Accepted (Phase 1)

## Context

The spec calls backup integrity verification "a particularly important feature" and states: a successful upload must not automatically mean a successful backup. The question is where verification lives in the architecture.

## Decision

Verification is a separate worker, queue and lifecycle stage. A backup job reaches `VERIFIED` only after an independent verification run passes: SHA-256 recomputation from a full re-read of the S3 object, archive structure validation (`pg_restore --list`), and metadata consistency checks. Failed verification quarantines the artifact (`quarantine/` prefix) and marks the backup `FAILED`. Only `VERIFIED` artifacts are restorable and count toward RPO.

## Rationale

- **Independence is the point.** Verification done by the same code path that wrote the artifact shares its failure modes (a buggy streaming hasher would verify its own bug). A separate worker re-reading the bytes from storage tests what actually landed, not what the writer intended.
- **Checksum alone is insufficient.** A bit-perfect upload of a truncated dump has a matching checksum and is still a useless backup. Structure validation catches logical corruption; metadata checks catch drift between the record and reality.
- **Quarantine, not deletion.** Corrupt artifacts are evidence. Deleting them destroys forensic value and the audit trail; quarantine preserves them outside the restorable set.

## Consequences

- Time-to-verified is longer than time-to-upload; RPO accounting and UI must show `UPLOADING`/`VERIFYING` distinctly so operators do not mistake an unverified upload for a protected database.
- Verification costs an extra full read of every artifact (S3 GET + egress-free in-region read, worker time). Accepted: it is the price of the platform's core promise. For very large artifacts, range-read sampling is a documented future optimisation ([architecture.md section 8](../architecture.md)), to be adopted only with measurements proving full re-reads are a real problem.
- Verification runs are first-class data (`VerificationRun` rows with structured reports), so integrity history is auditable per artifact.
