/**
 * A backup counts only once it has passed verification. An artifact that
 * exists in storage but never verified is an unverified blob, not a backup
 * (docs/backup-lifecycle.md). Restore (Phase 7) and every API read use this
 * one predicate so the rule cannot drift between call sites.
 */
export function isRestorable(job: { status: string }): boolean {
  return job.status === 'VERIFIED';
}
