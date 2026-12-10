# RestorePoint Platform Database Schema

Status: proposed (Phase 1). Migrations land in Phase 3. This schema describes the **platform metadata database** — not the customer databases being backed up.

Design notes:

- Every tenant-owned table carries `organisation_id`. Row-level security (RLS) policies restrict rows to the organisation set on the connection (`app.organisation_id`), defence in depth behind API authorisation.
- Registered database credentials are **not** in this schema. `DatabaseInstance.credentialSecretRef` holds a Secrets Manager ARN.
- `audit_events` is append-only: no update/delete paths in the application, enforced by revoking UPDATE/DELETE from the app role.
- Money-free, but time-critical: all timestamps are `timestamptz`.

## Entity-relationship diagram

```mermaid
erDiagram
    ORGANISATIONS ||--o{ MEMBERSHIPS : has
    USERS ||--o{ MEMBERSHIPS : joins
    ORGANISATIONS ||--o{ DATABASE_INSTANCES : registers
    ORGANISATIONS ||--o{ RETENTION_POLICIES : defines
    DATABASE_INSTANCES ||--o{ BACKUP_SCHEDULES : has
    RETENTION_POLICIES ||--o{ BACKUP_SCHEDULES : governs
    DATABASE_INSTANCES ||--o{ BACKUP_JOBS : produces
    BACKUP_SCHEDULES ||--o{ BACKUP_JOBS : triggers
    BACKUP_JOBS ||--o| BACKUP_ARTIFACTS : yields
    BACKUP_JOBS ||--o{ VERIFICATION_RUNS : checked_by
    BACKUP_ARTIFACTS ||--o{ RESTORE_JOBS : restores_from
    ORGANISATIONS ||--o{ AUDIT_EVENTS : records
```

## Prisma schema

The implemented schema lives at `packages/database/prisma/schema.prisma` (Phase 3). It matches the design below with three refinements: plural snake_case table names via `@@map` (`organisations`, `backup_jobs`, ...), `@db.Uuid` on id and foreign-key columns so RLS policies can cast to `uuid`, and an added `RefreshToken` model for rotating refresh tokens (threat-model requirement that this document missed).

```prisma
generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

enum Role {
  OWNER
  ADMIN
  OPERATOR
  VIEWER
}

enum DatabaseEngine {
  POSTGRESQL
  // MYSQL reserved for a later phase
}

enum InstanceStatus {
  PENDING_CHECK
  ACTIVE
  UNREACHABLE
  DISABLED
}

enum BackupJobStatus {
  QUEUED
  RUNNING
  UPLOADING
  VERIFYING
  VERIFIED
  FAILED
  EXPIRED
  QUARANTINED
}

enum BackupTrigger {
  MANUAL
  SCHEDULED
  RETRY
}

enum VerificationStatus {
  RUNNING
  PASSED
  FAILED
}

enum RestoreJobStatus {
  REQUESTED
  APPROVED
  REJECTED
  PROVISIONING
  VERIFYING_SOURCE
  RESTORING
  VERIFYING_RESTORE
  READY
  COMPLETED
  FAILED
}

model Organisation {
  id                String             @id @default(uuid())
  name              String
  slug              String             @unique
  createdAt         DateTime           @default(now())
  updatedAt         DateTime           @updatedAt
  memberships       Membership[]
  databaseInstances DatabaseInstance[]
  retentionPolicies RetentionPolicy[]
  backupJobs        BackupJob[]
  restoreJobs       RestoreJob[]
  auditEvents       AuditEvent[]
}

model User {
  id           String       @id @default(uuid())
  email        String       @unique
  name         String
  passwordHash String
  createdAt    DateTime     @default(now())
  updatedAt    DateTime     @updatedAt
  memberships  Membership[]
  auditEvents  AuditEvent[]
}

model Membership {
  organisationId String
  userId         String
  role           Role
  createdAt      DateTime     @default(now())
  organisation   Organisation @relation(fields: [organisationId], references: [id], onDelete: Cascade)
  user           User         @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@id([organisationId, userId])
}

model DatabaseInstance {
  id                 String          @id @default(uuid())
  organisationId     String
  name               String
  engine             DatabaseEngine  @default(POSTGRESQL)
  host               String
  port               Int             @default(5432)
  databaseName       String
  username           String
  // ARN of the Secrets Manager secret holding the password. Never the password.
  credentialSecretRef String
  sslMode            String          @default("require")
  environmentTag     String          @default("unspecified") // e.g. production, staging
  status             InstanceStatus  @default(PENDING_CHECK)
  lastConnectionCheckAt DateTime?
  lastConnectionError   String?
  createdAt          DateTime        @default(now())
  updatedAt          DateTime        @updatedAt
  organisation       Organisation    @relation(fields: [organisationId], references: [id], onDelete: Cascade)
  schedules          BackupSchedule[]
  backupJobs         BackupJob[]

  @@unique([organisationId, name])
  @@index([organisationId])
}

model RetentionPolicy {
  id             String           @id @default(uuid())
  organisationId String
  name           String
  keepDaily      Int              @default(7)
  keepWeekly     Int              @default(4)
  keepMonthly    Int              @default(6)
  glacierAfterDays Int?           // null = never transition
  createdAt      DateTime         @default(now())
  updatedAt      DateTime         @updatedAt
  organisation   Organisation     @relation(fields: [organisationId], references: [id], onDelete: Cascade)
  schedules      BackupSchedule[]

  @@unique([organisationId, name])
}

model BackupSchedule {
  id                 String           @id @default(uuid())
  databaseInstanceId String
  retentionPolicyId  String
  cronExpression     String           // validated on write; mirrored to EventBridge
  enabled            Boolean          @default(true)
  eventBridgeScheduleArn String?      // null until synced
  nextRunAt          DateTime?
  createdAt          DateTime         @default(now())
  updatedAt          DateTime         @updatedAt
  databaseInstance   DatabaseInstance @relation(fields: [databaseInstanceId], references: [id], onDelete: Cascade)
  retentionPolicy    RetentionPolicy  @relation(fields: [retentionPolicyId], references: [id])
  backupJobs         BackupJob[]

  @@index([enabled, nextRunAt])
}

model BackupJob {
  id                 String           @id @default(uuid())
  organisationId     String
  databaseInstanceId String
  scheduleId         String?
  trigger            BackupTrigger
  status             BackupJobStatus  @default(QUEUED)
  attempt            Int              @default(0)
  maxAttempts        Int              @default(3)
  idempotencyKey     String           @unique
  failureCategory    String?          // e.g. SOURCE_UNREACHABLE, DUMP_ERROR, UPLOAD_ERROR, CHECKSUM_MISMATCH
  failureDetail      String?
  queuedAt           DateTime         @default(now())
  startedAt          DateTime?
  completedAt        DateTime?
  heartbeatAt        DateTime?
  organisation       Organisation     @relation(fields: [organisationId], references: [id], onDelete: Cascade)
  databaseInstance   DatabaseInstance @relation(fields: [databaseInstanceId], references: [id])
  schedule           BackupSchedule?  @relation(fields: [scheduleId], references: [id])
  artifact           BackupArtifact?
  verificationRuns   VerificationRun[]

  @@index([organisationId, status])
  @@index([databaseInstanceId, queuedAt])
}

model BackupArtifact {
  id           String     @id @default(uuid())
  backupJobId  String     @unique
  s3Bucket     String
  s3Key        String
  s3VersionId  String
  kmsKeyId     String
  sizeBytes    BigInt
  sha256       String
  format       String     @default("PGDUMP_CUSTOM")
  engineVersion String
  storageClass String     @default("STANDARD")
  uploadedAt   DateTime
  expiresAt    DateTime?  // derived from retention policy at creation
  expiredAt    DateTime?  // set by the retention pruner once the object is deleted
  expiredReason String?   // the policy and window that retired it
  backupJob    BackupJob  @relation(fields: [backupJobId], references: [id], onDelete: Cascade)
  restoreJobs  RestoreJob[]

  @@index([sha256])
}

model VerificationRun {
  id           String             @id @default(uuid())
  backupJobId  String
  status       VerificationStatus @default(RUNNING)
  method       String             // CHECKSUM_RECOMPUTE | ARCHIVE_LISTING | METADATA_CONSISTENCY
  recomputedSha256 String?
  report       Json?              // structured details: toc entries, sizes, mismatches
  startedAt    DateTime           @default(now())
  finishedAt   DateTime?
  backupJob    BackupJob          @relation(fields: [backupJobId], references: [id], onDelete: Cascade)

  @@index([backupJobId])
}

model RestoreJob {
  id                String           @id @default(uuid())
  organisationId    String
  backupArtifactId  String
  status            RestoreJobStatus @default(REQUESTED)
  targetDescription String           // isolated target identifier (never the source)
  requestedById     String
  approvedById      String?
  rejectionReason   String?
  idempotencyKey    String           @unique
  rtoTargetMinutes  Int?
  rtoActualMinutes  Int?
  failureDetail     String?
  requestedAt       DateTime         @default(now())
  approvedAt        DateTime?
  startedAt         DateTime?
  readyAt           DateTime?
  completedAt       DateTime?
  organisation      Organisation     @relation(fields: [organisationId], references: [id], onDelete: Cascade)
  backupArtifact    BackupArtifact   @relation(fields: [backupArtifactId], references: [id])

  @@index([organisationId, status])
}

model AuditEvent {
  id             String      @id @default(uuid())
  organisationId String?
  actorUserId    String?     // null for system actors
  actorType      String      @default("USER") // USER | SYSTEM
  action         String      // e.g. backup.triggered, restore.approved, auth.login_failed
  resourceType   String?
  resourceId     String?
  metadata       Json?
  ipAddress      String?
  createdAt      DateTime    @default(now())
  organisation   Organisation? @relation(fields: [organisationId], references: [id], onDelete: SetNull)
  actorUser      User?       @relation(fields: [actorUserId], references: [id], onDelete: SetNull)

  @@index([organisationId, createdAt])
  @@index([action, createdAt])
}
```

## Row-level security (implemented in Phase 3)

The implemented policies live in `packages/database/prisma/migrations/0002_rls.sql`. Sketch:

```sql
ALTER TABLE backup_jobs ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON backup_jobs
  USING (organisation_id = current_setting('app.organisation_id')::uuid);
```

The API sets `app.organisation_id` per request transaction from the authenticated membership. A dedicated migration role owns schema changes; the application role has no DDL rights and no UPDATE/DELETE on `audit_events`.

## Retention and growth

- `audit_events` and job tables grow unboundedly; Phase 10 adds partitioning or archival for `audit_events` older than the configured retention (default: 13 months, per typical compliance expectations — configurable).
- Artifact rows outlive S3 objects: the retention pruner deletes the object, then sets `expired_at` and `expired_reason` and writes an `ARTIFACT_EXPIRED` audit event, rather than deleting metadata. The worker's database role has no `DELETE` on `backup_artifacts`, so expired rows are never removed by the pruner; removing them is an archival job that does not exist yet.
