# syntax=docker/dockerfile:1
#
# RestorePoint worker image. One image serves all three worker roles
# (backup, verification, restore); WORKER_ROLE selects the role at runtime and
# is set per ECS service by the Terraform compute module.
#
# Build from the repository root:
#
#   docker build -f apps/worker/Dockerfile -t restorepoint-worker .
#
# The image ships the PostgreSQL client tools because the worker shells out to
# pg_dump and pg_restore. The client major version must match the source
# server's major version: the backup pre-flight check fails the job when it does
# not (PG_DUMP_VERSION_MISMATCH). Debian bookworm provides PostgreSQL 15, so
# this image can back up PostgreSQL 15 sources as built. Sources on another
# major need an image built against that client version; the build asserts the
# tools are present so a wrong base image fails here rather than at backup time.

FROM node:20-bookworm-slim AS build
WORKDIR /app
ENV npm_config_update_notifier=false
RUN apt-get update \
 && apt-get -y upgrade \
 && apt-get install -y --no-install-recommends python3 make g++ openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY apps/worker/package.json apps/worker/
COPY packages/aws/package.json packages/aws/
COPY packages/config/package.json packages/config/
COPY packages/database/package.json packages/database/
COPY packages/types/package.json packages/types/
COPY packages/scheduling/package.json packages/scheduling/
RUN npm ci

COPY tsconfig.base.json ./
COPY packages packages
COPY apps/worker apps/worker
RUN npm run build:packages && npm run build --workspace apps/worker

FROM node:20-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
# The npm bundled in the node image ships a vulnerable cross-spawn; npm 11 is
# the newest major that still supports Node 20 (npm 12 needs Node 22+).
RUN apt-get update \
 && apt-get -y upgrade \
 && apt-get install -y --no-install-recommends \
      postgresql-client openssl ca-certificates libstdc++6 \
 && rm -rf /var/lib/apt/lists/* \
 && pg_dump --version \
 && pg_restore --version \
 && npm install -g npm@11 \
 && groupadd --system --gid 10001 restorepoint \
 && useradd --system --uid 10001 --gid restorepoint --home-dir /app --shell /usr/sbin/nologin restorepoint

COPY --from=build --chown=10001:10001 /app/node_modules ./node_modules
COPY --from=build --chown=10001:10001 /app/packages ./packages
COPY --from=build --chown=10001:10001 /app/apps/worker ./apps/worker
COPY --from=build --chown=10001:10001 /app/package.json ./package.json

USER restorepoint
CMD ["node", "apps/worker/dist/main.js"]
