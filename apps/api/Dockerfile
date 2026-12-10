# syntax=docker/dockerfile:1
#
# RestorePoint API image.
#
# Build from the repository root, because the API resolves the local workspace
# packages (@restorepoint/config, @restorepoint/aws, @restorepoint/database,
# @restorepoint/types) through npm workspaces:
#
#   docker build -f apps/api/Dockerfile -t restorepoint-api .
#
# The runtime image keeps dev dependencies. That is a deliberate trade: the
# Prisma client is generated into node_modules/.prisma during the build and the
# Prisma CLI stays available for `prisma migrate deploy` in a one-off task.
# Pruning is an image-size optimisation for later, not a correctness fix.

FROM node:20-bookworm-slim AS build
WORKDIR /app
ENV npm_config_update_notifier=false
# argon2 is a native module, and Prisma needs openssl at generate time.
RUN apt-get update \
 && apt-get -y upgrade \
 && apt-get install -y --no-install-recommends python3 make g++ openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# Copy manifests first so a source-only change reuses the dependency layer.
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
COPY apps/api apps/api
# build:packages runs `prisma generate` for @restorepoint/database.
RUN npm run build:packages && npm run build --workspace apps/api

FROM node:20-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
# The npm bundled in the node image ships a vulnerable cross-spawn; npm 11 is
# the newest major that still supports Node 20 (npm 12 needs Node 22+).
RUN apt-get update \
 && apt-get -y upgrade \
 && apt-get install -y --no-install-recommends openssl ca-certificates libstdc++6 \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g npm@11 \
 && groupadd --system --gid 10001 restorepoint \
 && useradd --system --uid 10001 --gid restorepoint --home-dir /app --shell /usr/sbin/nologin restorepoint

COPY --from=build --chown=10001:10001 /app/node_modules ./node_modules
COPY --from=build --chown=10001:10001 /app/packages ./packages
COPY --from=build --chown=10001:10001 /app/apps/api ./apps/api
COPY --from=build --chown=10001:10001 /app/package.json ./package.json

USER restorepoint
EXPOSE 3001
CMD ["node", "apps/api/dist/main.js"]
