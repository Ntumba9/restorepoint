#!/usr/bin/env bash
# Applies migrations and seeds local development data against the Compose
# stack's PostgreSQL. Idempotent: safe to re-run.
#
# Usage: npm run seed   (after: docker compose up -d)

set -euo pipefail

PG_CONTAINER="${PG_CONTAINER:-restorepoint-postgres}"
export DATABASE_URL="${DATABASE_URL:-postgresql://restorepoint:restorepoint@localhost:5432/restorepoint}"

echo "Applying migrations..."
for f in packages/database/prisma/migrations/*.sql; do
  docker exec -i "$PG_CONTAINER" psql -U restorepoint -d restorepoint -v ON_ERROR_STOP=1 -f - < "$f"
  echo "  applied $f"
done

echo "Seeding development data..."
npx tsx packages/database/prisma/seed.ts

echo "Seed complete."
