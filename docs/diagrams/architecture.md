# RestorePoint Architecture Diagrams

All diagrams are Mermaid and render natively on GitHub. Status: Phase 1 design, unverified against AWS.

## System architecture

```mermaid
flowchart TB
    subgraph Clients
        UI[Next.js web dashboard]
    end

    subgraph Platform["RestorePoint platform (AWS VPC)"]
        API[NestJS REST API\nECS Fargate / EC2]
        PG[(RDS PostgreSQL\nplatform metadata + RLS)]
        subgraph Workers["Worker tier (ECS Fargate)"]
            BW[Backup worker]
            VW[Verification worker]
            RW[Restore worker]
        end
    end

    subgraph Async["Async infrastructure"]
        EBS[EventBridge Scheduler]
        Q1[(SQS backup-jobs + DLQ)]
        Q2[(SQS verification-jobs + DLQ)]
        Q3[(SQS restore-jobs + DLQ)]
    end

    subgraph Data["Data and security services"]
        S3[(S3 backup bucket\nversioned, SSE-KMS, lifecycle)]
        KMS[KMS CMK\nper-org data keys]
        SM[Secrets Manager\nregistered DB credentials]
        CW[CloudWatch\nlogs, metrics, alarms]
    end

    CDB[(Customer-registered\nPostgreSQL databases)]
    ISO[(Isolated restore target\nephemeral)]

    UI -->|HTTPS| API
    API --> PG
    API -->|store/fetch credentials| SM
    API -->|enqueue manual jobs| Q1
    API -->|enqueue restore requests| Q3
    EBS -->|scheduled trigger| Q1
    Q1 --> BW
    Q2 --> VW
    Q3 --> RW
    BW -->|pg_dump stream| CDB
    BW -->|multipart upload, SSE-KMS| S3
    BW -->|enqueue verification| Q2
    BW --> KMS
    VW -->|read back + recompute SHA-256\npg_restore --list| S3
    RW -->|fetch verified artifact| S3
    RW -->|pg_restore| ISO
    BW --> CW
    VW --> CW
    RW --> CW
    API --> CW
```

## Backup job state machine

```mermaid
stateDiagram-v2
    [*] --> QUEUED : API/schedule enqueues
    QUEUED --> RUNNING : worker claims job
    RUNNING --> UPLOADING : dump streaming to S3
    UPLOADING --> VERIFYING : upload committed, verification enqueued
    VERIFYING --> VERIFIED : checksum + structure pass
    VERIFYING --> FAILED : checksum/structure mismatch
    RUNNING --> FAILED : source unreachable / dump error (retries exhausted)
    UPLOADING --> FAILED : upload aborted (retries exhausted)
    QUEUED --> EXPIRED : job superseded or schedule disabled
    FAILED --> QUARANTINED : artifact retained for forensics
    VERIFIED --> RETENTION_EXPIRED : lifecycle policy applied
    FAILED --> [*]
    VERIFIED --> [*]
```

## Restore job state machine

```mermaid
stateDiagram-v2
    [*] --> REQUESTED : operator selects verified artifact
    REQUESTED --> APPROVED : ADMIN approves
    REQUESTED --> REJECTED : ADMIN rejects
    APPROVED --> PROVISIONING : isolated target prepared
    PROVISIONING --> VERIFYING_SOURCE : artifact checksum re-checked
    VERIFYING_SOURCE --> RESTORING : pg_restore into isolated target
    VERIFYING_SOURCE --> FAILED : checksum mismatch, abort
    PROVISIONING --> FAILED : target unavailable
    RESTORING --> VERIFYING_RESTORE : row counts, constraints, validation queries
    VERIFYING_RESTORE --> READY : all checks pass, RTO recorded
    VERIFYING_RESTORE --> FAILED : verification mismatch
    READY --> COMPLETED : operator signs off (cutover stays manual)
    FAILED --> [*]
    COMPLETED --> [*]
    REJECTED --> [*]
```

## Multi-tenancy isolation model

```mermaid
flowchart LR
    subgraph OrgA["Organisation A"]
        A1[members, roles]
        A2[db instances A]
        A3[jobs + artifacts A]
    end
    subgraph OrgB["Organisation B"]
        B1[members, roles]
        B2[db instances B]
        B3[jobs + artifacts B]
    end
    API -->|scoped by organisation_id| PG[(PostgreSQL + row-level security)]
    PG --> A3
    PG --> B3
    A3 -->|s3://bucket/org/A/...| S3
    B3 -->|s3://bucket/org/B/...| S3
    A3 -.->|KMS grant: data key A| KMS
    B3 -.->|KMS grant: data key B| KMS
```

Enforcement layers, in order: API authorisation on every request; Postgres RLS as defence in depth; prefix-scoped IAM policies on S3; KMS grant scoping per organisation data key.
