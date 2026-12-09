# ADR 0001: npm workspaces monorepo

Status: Accepted (Phase 1)

## Context

RestorePoint has three deployables (API, web dashboard, workers) plus shared code (Prisma client, AWS client wrappers, domain types, config). Options: separate repositories per deployable, or a monorepo.

## Decision

One repository using npm workspaces: `apps/api`, `apps/web`, `apps/worker`, shared `packages/*`. See [repository-structure.md](../repository-structure.md).

## Rationale

- The deployables share domain types and the Prisma schema; separate repos would force versioned package publishing or drift-prone copying for what is one system.
- One CI pipeline, one lockfile, one place for cross-cutting changes (a job payload change touches API, worker and types atomically).
- npm workspaces is sufficient: no need for Nx/Turborepo build orchestration at this scale. Adding a build system to look advanced is exactly the overengineering the spec forbids.

## Consequences

- Shared lockfile means dependency conflicts surface early (good) and affect all apps at once (acceptable).
- If a genuinely independent component emerges (e.g. a public CLI), it can be extracted later; the package layout keeps that cheap.
