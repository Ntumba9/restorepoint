# ADR 0006: Per-organisation KMS data keys on a shared bucket

Status: Accepted (Phase 1)

## Context

Cross-organisation isolation of backup artifacts is a critical security requirement. Options: one S3 bucket per organisation, or a shared bucket with logical isolation. Related: how to scope encryption so one organisation's access cannot decrypt another's artifacts.

## Decision

One artifact bucket per environment. Per-organisation isolation via:

1. Prefix layout `org/<organisation_id>/...` with IAM policies scoped to prefixes (task roles) and application-level scoping (API never constructs a cross-org key).
2. Per-organisation **data keys** under the platform KMS customer-managed key: artifact uploads encrypt with a data key generated via a KMS grant scoped to the organisation; the grant context carries the organisation ID, so decrypt permission for org A's artifacts cannot be used on org B's.

(SSE-KMS with per-object encryption context gives the practical isolation; the grant/encryption-context wiring is verified in Phase 5 against real AWS — LocalStack KMS emulation is not evidence of IAM correctness, and this is marked accordingly.)

## Rationale

- **Per-org buckets do not scale operationally**: default quota is 1,000 buckets per account, and each bucket is a policy, logging and lifecycle surface to govern. Platform growth would hit quota and toil long before product limits.
- **Prefix + IAM + KMS context provides defence in depth**: application bug, IAM misconfiguration and key misuse must each independently fail for a cross-org disclosure — matching the [threat model's](../threat-model.md) layering.
- **One bucket simplifies lifecycle and retention policy application** (single lifecycle configuration, policy-driven transitions), which is where real operational bugs happen.

## Consequences

- Bucket policy and IAM policies become security-critical code: reviewed in Phase 11, tested with cross-tenant access tests as release blockers.
- Organisation deletion requires crypto-shredding support: deleting an org's grants + scheduled deletion of its data renders artifacts unrecoverable even before object deletion runs. Documented as the org-offboarding procedure in Phase 14 runbooks.
- If a future customer contractually demands physical bucket isolation, the storage module can add dedicated buckets per tier; the prefix layout means no data migration is needed for existing orgs.
