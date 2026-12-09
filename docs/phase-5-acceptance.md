# Phase 5 acceptance: S3 integration and encryption

Status: **implemented with honestly labelled verification limits.** The
encryption-context wiring and storage metrics are tested; the KMS isolation
property itself requires real AWS (or at minimum LocalStack, which needs
Docker) and is marked untested below. Nothing has touched real AWS.

## What was built

**SSE-KMS encryption path (ADR 0006)**

- One platform CMK per environment; per-organisation isolation through the
  SSE-KMS encryption context. Every artifact upload now carries
  `{ organisation_id }` as its encryption context (`S3ArtifactStore` sends
  it as `SSEKMSEncryptionContext`; the fake records it for tests).
- `KmsKeyManager` manages per-organisation grants on the platform CMK,
  constrained by `EncryptionContextSubset: { organisation_id }`, idempotent
  by grant name; teardown retires the grant (crypto-shredding support).
  `AWS_DRIVER=aws` now requires `BACKUP_KMS_KEY_ARN` and fails loudly
  without it.
- The backup worker resolves the organisation's key through the KeyManager
  on every job and records the KMS key id on the artifact row.
- Artifact keys come from one builder (`buildArtifactKey`,
  `org/<org>/db/<instance>/<job>.dump`) shared by writer and future readers,
  plus a single `QUARANTINE_PREFIX` constant.

**Bucket layout, policies, lifecycle, partial-upload cleanup (Terraform)**

- `infra/terraform/modules/s3`: artifact bucket (versioning, public access
  blocked, default SSE-KMS with bucket keys), access-logs bucket, bucket
  policy denying non-TLS transport and non-KMS uploads, and lifecycle rules:
  abort incomplete multipart uploads after 7 days (partial-upload cleanup
  backstop to the worker's own abort), noncurrent version expiration
  (default 90 days), optional Glacier Instant Retrieval transition.
- `infra/terraform/environments/dev` composes the module per
  docs/terraform-plan.md; remaining modules are Phase 8.
- Both the module and the dev environment pass `terraform validate`
  (Terraform 1.10.5). **Nothing has been planned or applied; the lifecycle
  rules are configuration, not proven behaviour, until Phase 8.**

**Storage metrics**

- `GET /v1/organisations/current/storage` returns artifact count, total
  bytes and a per-instance breakdown, read from the artifact ledger (free
  and instant, no S3 calls), org-scoped by RLS.

**Zero credentials in code (CI)**

- `.github/workflows/ci.yml` (free on public repos): gitleaks plus a
  credential-pattern grep over non-test source, then typecheck, lint and
  format gates.
- `.gitleaks.toml` extends the default rules with an allowlist for the
  test-only `itest-*` fakes.
- Verified locally: `gitleaks dir` reports no leaks on the full repo, and
  the CI grep command produces no matches.

## How it was verified

- Backup engine suite (now 31 checks, all passing) extended with ADR 0006
  assertions: the stored object carries `organisation_id` as its encryption
  context, the organisation's grant is ensured on the platform key, and the
  artifact row records its KMS key id.
- API suite (now 25 checks, all passing) extended with storage endpoint
  checks: aggregation correct over seeded artifacts, cross-organisation
  reads see zero.
- `terraform validate` passes for the module and the dev environment.
- gitleaks 8.24.3: no leaks. Credential grep: no matches.
- RLS and auth suites still pass.

## Known gaps (untested, not claimed otherwise)

- **KMS isolation property untested**: grant constraints only exist on real
  AWS KMS. LocalStack does not enforce them (ADR 0006 already says so), and
  no Docker or AWS account was available here. The roadmap's exit criterion
  "artifacts unreadable without the correct KMS grant" is therefore NOT met
  and stays open for the Phase 8 real-AWS run; the wiring is implemented and
  unit-verified against the fake.
- **Lifecycle rules unproven**: `terraform validate` checks syntax and
  reference integrity, not applied behaviour. The exit criterion "lifecycle
  rules proven by Terraform-applied configuration" stays open for Phase 8.
- **CI workflow unrun**: the Actions workflow is written and every command
  in it was run locally and passes, but no GitHub Actions run has executed
  yet (it fires on the next push).
- LocalStack path remains unexecuted (no Docker).
