# Phase 2 Acceptance Criteria and Status

Phase 2 delivers the repository scaffold and local development environment, per [roadmap.md](roadmap.md). This document records what was delivered, how it was verified, and: just as important: what was not verified.

## Deliverables checklist

| #   | Required deliverable                          | Where                                     | Status                                                                       |
| --- | --------------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------- |
| 1   | npm workspaces monorepo scaffold              | `package.json`, `apps/`, `packages/`      | Done                                                                         |
| 2   | Strict TypeScript configuration               | `tsconfig.base.json`, per-package configs | Done: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`     |
| 3   | ESLint + Prettier                             | `eslint.config.mjs`, `.prettierrc.json`   | Done: flat config, typescript-eslint strict, clean on the whole tree         |
| 4   | Docker Compose (PostgreSQL 16 + LocalStack 3) | `docker-compose.yml`                      | Done: written, see verification limits below                                 |
| 5   | LocalStack resource init                      | `scripts/dev/localstack-init.sh`          | Done: idempotent; creates bucket, three queues + DLQs, CMK                   |
| 6   | Development seed script                       | `scripts/dev/seed.sh`                     | Done: inserts dev org, admin user, example instance (idempotent)             |
| 7   | Bootable NestJS API with health endpoint      | `apps/api/`                               | Done: `GET /v1/health` returns 200 with a JSON status payload                |
| 8   | Environment contract                          | `packages/config/`                        | Done: zod schema, fail-fast on malformed environment                         |
| 9   | Shared domain types and job payload contracts | `packages/types/`                         | Done: enums and SQS payload schemas used from Phase 4 onwards                |
| 10  | AWS abstraction interfaces                    | `packages/aws/`                           | Done: `ArtifactStore`, `JobQueue`, `SecretStore`; implementations in Phase 4 |
| 11  | Worker entry point                            | `apps/worker/`                            | Done: validates `WORKER_ROLE`; no queue consumption until Phase 4            |
| 12  | Database package placeholder                  | `packages/database/`                      | Done: intentionally empty; Prisma schema lands in Phase 3                    |
| 13  | Web dashboard placeholder                     | `apps/web/`                               | Done: intentionally empty; Next.js lands in Phase 12                         |

## Verification record

Verified by executing the software in the build environment (Node v22.23.5, npm 10.9.9), 9 December 2026:

| Check                                                   | Result                                                                                  |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `npm install`                                           | Pass: clean install                                                                     |
| `npm run build` from a clean tree (all `dist/` removed) | Pass: packages build before apps via `build:packages`                                   |
| `npm run typecheck`                                     | Pass: zero errors across all workspaces                                                 |
| `npm run lint`                                          | Pass: zero errors, zero warnings                                                        |
| `npm run format:check`                                  | Pass: whole tree conformant                                                             |
| API boot (`node apps/api/dist/main.js`)                 | Pass: NestJS starts, route `/v1/health` mapped                                          |
| `GET /v1/health`                                        | Pass: HTTP 200, `{"status":"ok","service":"restorepoint-api","phase":"2-scaffold",...}` |
| Unknown route                                           | Pass: HTTP 404                                                                          |
| Worker with `WORKER_ROLE=verification`                  | Pass: starts, logs role, exits cleanly                                                  |
| Worker without `WORKER_ROLE`                            | Pass: clear error message, non-zero exit                                                |
| `scripts/dev/*.sh` syntax (`bash -n`)                   | Pass                                                                                    |

## Verification limits (not yet exercised)

Docker is not available in the environment where this phase was built, so the following were written and reviewed but **not executed here**:

- `docker compose up`: PostgreSQL 16 and LocalStack 3 startup
- LocalStack resource creation via the compose init hook (S3 bucket, SQS queues and DLQs, KMS CMK)
- `npm run seed` against a live PostgreSQL

Reproduction steps for anyone with Docker:

```bash
cp .env.example .env
docker compose up -d
npm run seed
```

Expected: `localstack-init` logs the created resources, and the seed script reports the dev organisation, admin user and example instance. If either fails on your machine, that is a defect: please open an issue.

Nothing in this phase has been tested against real AWS. `AWS_ENDPOINT_URL` must stay set for local development; production endpoints are Phase 8+.

## Known gaps carried into Phase 3

- No database connectivity exists yet; the API health endpoint does not check PostgreSQL. Health checks become dependency-aware in Phase 3 when the database layer lands.
- No automated test suites exist yet. Jest configuration and the first unit tests ship with Phase 3 code, per the roadmap rule that tests land with the code they cover.
- `.env.example` values are development defaults only, with safe fallbacks baked into the config schema.
