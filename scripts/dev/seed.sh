#!/usr/bin/env bash
# Seeds local development data. Phase 2 scope: verifies the local stack is
# reachable and writes a marker object so the storage path can be exercised
# before the backup engine exists (Phase 4). Real demo data (organisations,
# instances, jobs) lands with the schema in Phase 3.

set -euo pipefail

LS_CONTAINER="${LS_CONTAINER:-restorepoint-localstack}"
BUCKET="${BACKUP_BUCKET_NAME:-restorepoint-backups-dev}"

docker exec "$LS_CONTAINER" awslocal s3api put-object \
  --bucket "$BUCKET" \
  --key "dev-seed/marker.txt" \
  --body /dev/null \
  --metadata seeded-by=scripts-dev-seed,phase=2

echo "Seed complete: wrote s3://$BUCKET/dev-seed/marker.txt (local emulation)."
