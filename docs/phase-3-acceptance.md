# Phase 3 Acceptance Criteria and Status

Phase 3 delivers the backend foundations: database layer (Prisma schema, migrations, RLS), authentication, organisations + memberships + RBAC, audit event writer, base error handling and structured logging, per [roadmap.md](roadmap.md).

## Exit criteria checklist (from the roadmap)

| Criterion                                          | Status   | Evidence                                                                                               |
| -------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------ |
| Migrations run clean from empty DB                 | Verified | `0001_init.sql` + `0002_rls.sql` applied to a fresh PostgreSQL 16 (embedded) by the RLS test suite     |
| RLS verified by cross-org access tests             | Verified | 8 checks in `packages/database/test/rls.integration.ts` (all pass)                                     |
| Auth flow covered by integration tests             | Verified | 16 checks in `apps/api/test/auth.integration.ts` against a live API + real Postgres (all pass)         |
| Audit rows written for auth and membership actions | Verified | `auth.register`, `auth.login`, `auth.login_failed`, `auth.refresh_rejected` asserted in the auth suite |

## What was verified and how

Both integration suites run against an embedded PostgreSQL 16 (`embedded-postgres`, a real Postgres binary, not a mock) with the actual migration SQL applied. No fakes, no in-memory substitutes. Run them:

```bash
npm run test:integration
```

RLS suite (8 checks):

| Check                                               | Result |
| --------------------------------------------------- | ------ |
| `0001_init.sql` applies clean                       | Pass   |
| `0002_rls.sql` applies clean                        | Pass   |
| Org A context sees its own database instance        | Pass   |
| Org A context sees only Org A in `organisations`    | Pass   |
| Org B context cannot see Org A's instance           | Pass   |
| Unset context sees zero rows (fail closed)          | Pass   |
| App role can insert an audit event for its org      | Pass   |
| App role cannot UPDATE `audit_events` (append-only) | Pass   |

Auth suite (16 checks): health reports database up; register (x2 orgs) issues tokens; duplicate email 409 without detail leakage; short password 400; login succeeds case-insensitively; wrong password 401 (with dummy-hash timing equalisation); authenticated org read with membership; cross-org token rejected 401; anonymous rejected 401; members list returns the owner; refresh rotates and invalidates the old token; reused refresh token 401; audit rows asserted for register, login, login_failed.

Also verified: `npm install` clean, full clean-tree `npm run build`, `npm run typecheck` (0 errors), `npm run lint` (0 problems), `npm run format:check` clean, seed script idempotent (two runs, one org/user/instance).

## Design decisions made in this phase

1. **Plural snake_case table names with `@db.Uuid` ids.** The Phase 1 schema doc implied `uuid()` defaults; Prisma maps `String` to `text` without `@db.Uuid`, which broke the RLS `::uuid` cast. Tables are `organisations`, `users`, `memberships`, etc., with real `uuid` columns. [database-schema.md](database-schema.md) updated to match.
2. **RefreshToken model added.** The threat model promises rotating refresh tokens; the Phase 1 schema had no table for them. Tokens are stored as SHA-256 hashes (`id.secret` format), rotated on every use, reuse rejected and audited.
3. **RLS context via transaction-local settings.** `withOrganisationContext` sets `app.organisation_id` per request transaction; unset context matches nothing (fail closed). Child tables (`backup_schedules`, `backup_artifacts`, `verification_runs`) inherit isolation via EXISTS subqueries on their parent.
4. **Membership re-loaded per request.** The JWT carries identity only; role comes from the database on every request, so role changes take effect immediately.
5. **`restorepoint_app` role.** Migration role owns the schema; the application role gets DML only, no DDL, and no UPDATE/DELETE on `audit_events`. Local dev connects as the superuser, so the grants bind fully once a dedicated app login exists (the RLS suite verifies them through a test login that inherits `restorepoint_app`).

## Verification limits

- The Compose/LocalStack stack is still unexecuted (no Docker in the build environment). `scripts/dev/seed.sh` now applies migrations through the compose Postgres container; its Prisma seed portion is verified against embedded Postgres.
- No rate limiting on auth endpoints yet (threat model commitment; lands with the API hardening phase).
- No Jest unit-test harness yet: the two integration suites are the Phase 3 test story, run via `npm run test:integration`. A unit-test framework lands with Phase 4 where worker logic makes pure unit tests meaningful.
- Nothing has been tested against AWS.
