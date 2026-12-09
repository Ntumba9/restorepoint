# ADR 0005: ECS Fargate for workers; no Kubernetes

Status: Accepted (Phase 1)

## Context

Backup, verification and restore workers are long-running, bursty, queue-driven processes. The spec names EC2 in its stack, permits ECS Fargate "if container orchestration becomes necessary", and explicitly warns against Kubernetes for appearance's sake.

## Decision

Workers (and the API) run as ECS Fargate services — one service per worker role, scaling independently, with desired count 0 in dev and queue-depth-driven scaling in prod. No Kubernetes, no self-managed EC2 fleet in v1.

## Rationale

- **Fit to workload**: queue-driven workers scale from zero and are ephemeral; Fargate's per-second billing and no-server management match that exactly. Backup work is the definition of bursty.
- **Operational surface**: a backup platform's credibility depends on boring reliability. Self-managed EC2 (patching, AMI lifecycle, capacity) or EKS (control plane, node groups, networking) adds operational risk that buys nothing for this workload.
- **Bounded memory**: dump streaming keeps worker memory small and predictable ([backup-lifecycle.md](../backup-lifecycle.md) section 4), so small Fargate tasks suffice; task sizes are starting points to be corrected by Phase 10 measurements.
- **EC2 remains available** where it is genuinely the right tool — none identified in v1. If Phase 8/10 measurements show sustained high-throughput dump workloads where EC2 capacity pricing beats Fargate materially, the compute module can introduce EC2-backed ECS capacity without changing application code.

## Consequences

- Docker images become the deployment unit for API and workers; CI must build and scan them (Phase 9: Trivy).
- Local development does not use ECS; Docker Compose runs the same images, keeping parity without pretending Compose is ECS.
- Fargate Spot is used for dev workers; Spot interruption handling relies on the same visibility-timeout/idempotency machinery as any worker crash, so it is exercised continuously rather than being an edge case.
