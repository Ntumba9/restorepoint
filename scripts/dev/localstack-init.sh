#!/usr/bin/env bash
# Creates the LocalStack resources RestorePoint needs for local development.
# Idempotent: safe to run repeatedly. Requires the compose stack to be up
# (docker compose up -d) and uses awslocal inside the LocalStack container so
# the host does not need the AWS CLI installed.
#
# NOTE: LocalStack emulates AWS. This script creating a bucket or queue proves
# nothing about the real AWS configuration, which is Terraform's job (Phase 8).

set -euo pipefail

LS_CONTAINER="${LS_CONTAINER:-restorepoint-localstack}"
BUCKET="${BACKUP_BUCKET_NAME:-restorepoint-backups-dev}"
QUEUE_PREFIX="restorepoint"

awsl() {
  docker exec "$LS_CONTAINER" awslocal "$@"
}

echo "Waiting for LocalStack to be healthy..."
for i in $(seq 1 30); do
  if docker exec "$LS_CONTAINER" curl -sf http://localhost:4566/_localstack/health >/dev/null 2>&1; then
    break
  fi
  if [ "$i" -eq 30 ]; then
    echo "LocalStack did not become healthy in time." >&2
    exit 1
  fi
  sleep 2
done

echo "Creating artifact bucket: $BUCKET"
awsl s3api create-bucket \
  --bucket "$BUCKET" \
  --region eu-west-1 \
  --create-bucket-configuration LocationConstraint=eu-west-1 2>/dev/null || true
awsl s3api put-bucket-versioning \
  --bucket "$BUCKET" \
  --versioning-configuration Status=Enabled

# Queues: one per job type, each with a dead-letter queue (maxReceiveCount 3,
# matching docs/terraform-plan.md).
create_queue_with_dlq() {
  local name="$1"
  local dlq="${name}-dlq"

  awsl sqs create-queue --queue-name "$dlq" \
    --attributes MessageRetentionPeriod=1209600 >/dev/null
  local dlq_arn
  dlq_arn=$(awsl sqs get-queue-attributes --queue-url \
    "http://localhost:4566/000000000000/${dlq}" \
    --attribute-names QueueArn --query 'Attributes.QueueArn' --output text)

  awsl sqs create-queue --queue-name "$name" \
    --attributes '{
      "VisibilityTimeout": "900",
      "RedrivePolicy": "{\"deadLetterTargetArn\":\"'"$dlq_arn"'\",\"maxReceiveCount\":\"3\"}"
    }' >/dev/null
  echo "Queue ready: $name (dlq: $dlq)"
}

create_queue_with_dlq "${QUEUE_PREFIX}-backup-jobs"
create_queue_with_dlq "${QUEUE_PREFIX}-verification-jobs"
create_queue_with_dlq "${QUEUE_PREFIX}-restore-jobs"

echo "Creating KMS key for artifact encryption"
awsl kms create-key --description 'RestorePoint artifact encryption (local dev)' \
  --query 'KeyMetadata.Arn' --output text

echo "LocalStack initialisation complete."
echo "Reminder: LocalStack is emulation. Real AWS resources come from Terraform, untested until Phase 8."
