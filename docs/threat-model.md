# RestorePoint Security Threat Model

Status: Phase 1 model. Mitigations marked (planned) are design commitments, not verified controls. Phase 11 (security hardening) re-validates this model against the implementation.

## Scope and assets

**Assets, in order of sensitivity:**

1. Registered customer database credentials (the keys to everything the platform protects).
2. Backup artifacts (full copies of customer databases).
3. Platform metadata (job history, topology of customer infrastructure).
4. Audit trail (integrity of the record of who did what).
5. Platform availability (a backup platform that is down silently erodes RPO).

**Actors:** external attacker; malicious or compromised organisation member; compromised platform credential; supply-chain compromise (dependency, CI); accidental misuse by a legitimate operator.

**Trust boundaries:** internet -> ALB/API; API -> metadata DB; API/workers -> AWS services; workers -> customer-registered databases; CI/CD -> AWS and the artifact supply chain.

## STRIDE analysis

| Threat                 | Component                    | Scenario                                                                                          | Mitigation (planned)                                                                                                                                                                                            |
| ---------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Spoofing               | API auth                     | Stolen session token used to act as a user                                                        | Short-lived JWT (15 min) + rotating refresh tokens; argon2 password hashing; failed-login audit events with IP; rate limiting on auth endpoints                                                                 |
| Spoofing               | AWS access                   | Hardcoded or leaked AWS keys used outside the platform                                            | No static AWS credentials anywhere: task/instance roles only; CI uses GitHub OIDC federation, not stored keys                                                                                                   |
| Tampering              | Artifacts in S3              | Attacker or bit-rot modifies a backup; restore then imports corrupt/malicious data                | SHA-256 computed at write, recomputed by independent verification before a backup counts, and re-checked before any restore; S3 versioning; quarantine on mismatch                                              |
| Tampering              | Metadata DB                  | Job status forged (fake "verified")                                                               | Verification transitions require a verification run row with report; app role cannot write audit events' history (append-only); RLS limits cross-org writes                                                     |
| Tampering              | Artifact supply chain        | Malicious dependency or CI step injects code into workers that handle plaintext data              | Dependency and container scanning in CI; pinned base images; least-privilege task roles; Phase 11 review of the build pipeline                                                                                  |
| Repudiation            | All                          | "I didn't delete that backup policy / approve that restore"                                       | Append-only audit events written in the same transaction as the action; actor, IP, timestamp; four-eyes restore approval makes repudiation of approvals harder                                                  |
| Information disclosure | Cross-organisation           | Org A reads Org B's jobs/artifacts                                                                | Organisation scoping in every query + Postgres RLS + S3 prefix-scoped IAM + per-org KMS data keys; negative tests (Org A token against Org B IDs) are required test cases in Phase 11                           |
| Information disclosure | Credentials                  | Registered DB password appears in logs, job rows, error messages or S3 metadata                   | Credentials fetched to memory only, never logged (log scrubbing for credential-shaped strings), never stored in the platform DB; Secrets Manager with prefix-scoped access                                      |
| Information disclosure | Artifacts in transit/at rest | Interception or bucket exposure                                                                   | TLS-only bucket policy; default-deny public access + account-level Block Public Access; SSE-KMS with CMK; per-org data keys limit blast radius of a key compromise                                              |
| Information disclosure | Customer database transport  | Interception between the platform and a registered database                                       | TLS per registered mode: `require` encrypts, `verify-full` verifies the server certificate against `TARGET_CA_PEM_PATH` or the system roots and checks the hostname; tested to reject a self-signed certificate |
| Elevation of privilege | Registered database host     | An operator registers a host pointing at loopback, the metadata endpoint or the platform database | Host policy refuses loopback, private, link-local, multicast and reserved ranges (private and loopback only with `ALLOW_PRIVATE_DATABASE_HOSTS=true`); applied at registration and again before every job       |
| Denial of service      | API                          | Request floods, expensive query abuse                                                             | Rate limiting per user/IP; request size limits; ALB-level AWS WAF in prod (Phase 11 decision, cost noted)                                                                                                       |
| Denial of service      | Queues/workers               | Job flood starves legitimate backups                                                              | Per-org concurrency caps on active backup jobs; queue depth/age alarms; DLQ isolation so poison messages don't block the queue                                                                                  |
| Denial of service      | Storage cost                 | Attacker with operator access triggers endless backups (financial DoS)                            | Schedule change auditing; per-instance "one active backup" rule; retention policies mandatory; storage consumption metrics and alarms                                                                           |
| Elevation of privilege | RBAC                         | VIEWER calling operator endpoints; OPERATOR self-approving a restore                              | Server-side role checks on every endpoint (no client-side hints trusted); four-eyes restore approval enforced in code (`requestedById != approvedById`, OWNER break-glass audited)                              |
| Elevation of privilege | IAM                          | Compromised backup worker reading other orgs' secrets or objects                                  | Task roles per worker role, Secrets Manager and S3 access scoped to prefixes, KMS grants per org data key                                                                                                       |

## Cross-organisation isolation (critical requirement)

Layers, each independently enforced:

1. **API**: every query filters by the caller's `organisation_id` from membership — never from client-supplied parameters. Object lookups by ID verify organisation ownership before returning anything (404, not 403, to avoid ID enumeration).
2. **Database**: RLS policies on all tenant tables; the app connects with `app.organisation_id` set per transaction.
3. **Storage**: artifacts under `org/<organisation_id>/`; task IAM allows prefix-scoped access; per-organisation KMS data keys mean one org's key grant cannot decrypt another org's objects.
4. **Tests**: Phase 11 includes automated cross-tenant access tests as release blockers, plus a documented manual penetration checklist.

## Operational security

- **Secrets**: none in git, tfvars, env files committed, or state outputs. `.env` git-ignored; `.env.example` documents names only. Pre-commit/CI secret scanning (Phase 9: gitleaks or equivalent).
- **Audit integrity**: app DB role has INSERT/SELECT on `audit_events`, no UPDATE/DELETE. Retention of audit logs: 13 months default.
- **Backups of the platform itself**: RDS automated backups (prod: 7 days), restore runbook in Phase 14. A backup platform whose own metadata has no tested recovery would be self-refuting.
- **Destructive simulations**: failure simulations (Phase 13) run only against local/dev resources, enforced in code by environment checks.

## Known residual risks (accepted, documented)

- Rate limiting is in memory per API process, so a multi-instance deployment allows the limit times the instance count until a shared store is introduced (see [adr/0002](adr/0002-sqs-standard-queues-with-idempotency.md)).
- Host validation narrows DNS rebinding but does not pin the resolved address; a record that changes between the check and the connection is still reachable.
- Sessions are revoked immediately on logout and on refresh-token reuse, and the access-token guard checks the session on every request, so revocation no longer waits for the 15-minute token lifetime. What is still missing: sessions have no idle or absolute expiry (`last_seen_at` is recorded, not enforced), there is no user-facing "sign out everywhere" or device list, and reuse detection only fires when a stale token is presented, so a stolen token that the victim never rotates past stays valid.
- LocalStack-based testing cannot prove IAM/KMS policy correctness; policies are reviewed in Phase 8 against real AWS and marked untested until then.
- RPO breach detection depends on EventBridge/queue health; monitoring of the monitors is limited to CloudWatch alarms on scheduler failures and queue age.
- Object Lock decision pending; until resolved, a compromised sufficiently-privileged operator credential could delete prod artifacts. Mitigations in place: versioning, MFA-delete evaluation alongside Object Lock in Phase 8, least-privilege roles, audit.

## Reporting and review

This model is revisited at Phases 8, 11 and 14, and any time a new trust boundary is introduced. Findings are tracked as GitHub issues labelled `security`, never silently patched.
