# RestorePoint Repository Structure

Proposed layout (Phase 2 will create it). npm workspaces monorepo: one lockfile, shared tooling, independent deployables. See [adr/0001](adr/0001-monorepo-structure.md).

```text
restorepoint/
├── README.md
├── LICENSE
├── package.json                  # workspace root: scripts, shared devDependencies
├── package-lock.json
├── tsconfig.base.json            # shared strict TypeScript config
├── .env.example
├── .gitignore
├── docker-compose.yml            # local dev: PostgreSQL + LocalStack
├── docs/                         # this documentation set
│   ├── adr/                      # Architecture Decision Records
│   └── diagrams/
├── apps/
│   ├── api/                      # NestJS REST API
│   │   ├── src/
│   │   │   ├── main.ts
│   │   │   ├── app.module.ts
│   │   │   ├── common/           # guards, filters, interceptors, logging
│   │   │   ├── config/
│   │   │   └── modules/
│   │   │       ├── auth/
│   │   │       ├── organisations/
│   │   │       ├── database-instances/
│   │   │       ├── schedules/
│   │   │       ├── backups/
│   │   │       ├── verifications/
│   │   │       ├── restores/
│   │   │       ├── retention/
│   │   │       ├── audit/
│   │   │       └── health/
│   │   └── test/                 # unit + e2e
│   ├── web/                      # Next.js dashboard
│   │   ├── app/                  # App Router pages
│   │   ├── components/
│   │   ├── lib/                  # API client, formatting, hooks
│   │   └── e2e/                  # Playwright
│   └── worker/                   # backup / verification / restore workers
│       ├── src/
│       │   ├── main.ts           # entry: picks role from WORKER_ROLE
│       │   ├── backup/
│       │   ├── verification/
│       │   ├── restore/
│       │   └── shared/           # queue polling, heartbeat, job claiming
│       └── test/
├── packages/
│   ├── database/                 # Prisma schema, migrations, client, RLS helpers
│   │   ├── prisma/
│   │   │   ├── schema.prisma
│   │   │   └── migrations/
│   │   └── src/
│   ├── aws/                      # S3/SQS/KMS/Secrets Manager clients + interfaces
│   │   └── src/                  # implementations + LocalStack config
│   ├── config/                   # env parsing (zod), shared config types
│   └── types/                    # shared domain types, DTOs, job payloads
├── infra/
│   └── terraform/
│       ├── modules/              # networking, iam, security, s3, rds,
│       │                         # compute, queues, monitoring
│       ├── environments/
│       │   ├── dev/
│       │   └── prod/
│       └── README.md             # per-module decisions (see terraform-plan.md)
├── scripts/
│   ├── dev/                      # local setup, seed data, LocalStack init
│   └── failure-simulations/      # Phase 13: controlled failure scenarios
└── .github/
    └── workflows/                # ci.yml, docker.yml, terraform.yml, deploy.yml
```

## Conventions

- **Bounded contexts map to directories.** API modules, worker subsystems and packages share names (`backups`, `verifications`, `restores`) so a feature can be traced across the stack.
- **AWS access only through `packages/aws`.** Application code never constructs AWS SDK clients directly; it depends on interfaces (`ArtifactStore`, `JobQueue`, `SecretStore`, `KeyManager`). LocalStack and test fakes implement the same interfaces. This is how the "no fake cloud integrations misrepresented as real" rule is enforced structurally: the emulation boundary is explicit and configurable.
- **One Prisma schema in `packages/database`.** API and workers share the generated client and migration history.
- **Workers are one app, three roles.** `WORKER_ROLE=backup|verification|restore` selects the subsystem; Terraform maps roles to separate ECS services with independent scaling.
- **Tests live next to their app** (`test/`, `e2e/`), run from the root via workspace scripts.
- **`scripts/failure-simulations/` is dev-only** and must refuse to run unless `NODE_ENV != production` and the target endpoints are local (Phase 13 enforces this in code, not by convention).
