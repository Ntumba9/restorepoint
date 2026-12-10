/**
 * Which artifacts a retention policy retires.
 *
 * The rule is the standard grandfather-father-son shape, stated plainly: keep
 * the newest artifact from each of the last N days, each of the last N weeks
 * and each of the last N months, and retire everything else. A single artifact
 * is often kept by more than one rule, which is the point: the newest backup of
 * a month is usually also the newest of its day and week.
 *
 * Two safety rules sit above the buckets:
 *
 * 1. The newest live artifact is always kept, whatever the policy says. A
 *    policy that keeps nothing is a misconfiguration, and a misconfiguration
 *    must not leave an instance with no recovery point.
 * 2. The function only decides. It never deletes, and it does not know about
 *    restore jobs; the caller filters those out before acting.
 */
export interface RetentionPolicyRules {
  keepDaily: number;
  keepWeekly: number;
  keepMonthly: number;
}

export interface RetentionArtifact {
  id: string;
  uploadedAt: Date;
  sizeBytes: bigint;
}

export interface RetentionDecision<T extends RetentionArtifact> {
  keep: T[];
  expire: T[];
}

function dayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** ISO-8601 week key, so a week that straddles a year is still one bucket. */
function weekKey(date: Date): string {
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = utc.getUTCDay() || 7; // Monday = 1 ... Sunday = 7
  utc.setUTCDate(utc.getUTCDate() + 4 - day); // Thursday of this week
  const isoYear = utc.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const week = Math.ceil(((utc.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${isoYear}-W${String(week).padStart(2, '0')}`;
}

function monthKey(date: Date): string {
  return date.toISOString().slice(0, 7);
}

/**
 * Keeps the newest artifact in each bucket, counting distinct buckets from the
 * newest backwards, so "keep 7 daily" means seven calendar days that actually
 * have backups, not the last seven days of the calendar.
 */
function keepNewestPerBucket<T extends RetentionArtifact>(
  sorted: T[],
  limit: number,
  keyOf: (date: Date) => string,
  keep: Set<string>,
): void {
  if (limit <= 0) return;
  const seen = new Set<string>();
  for (const artifact of sorted) {
    const key = keyOf(artifact.uploadedAt);
    if (seen.has(key)) continue;
    if (seen.size >= limit) return;
    seen.add(key);
    keep.add(artifact.id);
  }
}

export function selectArtifactsToExpire<T extends RetentionArtifact>(
  artifacts: T[],
  policy: RetentionPolicyRules,
  now: Date = new Date(),
): RetentionDecision<T> {
  const sorted = [...artifacts].sort((a, b) => b.uploadedAt.getTime() - a.uploadedAt.getTime());
  if (sorted.length === 0) return { keep: [], expire: [] };

  const keep = new Set<string>();
  const newest = sorted[0];
  if (newest) keep.add(newest.id);

  keepNewestPerBucket(sorted, policy.keepDaily, dayKey, keep);
  keepNewestPerBucket(sorted, policy.keepWeekly, weekKey, keep);
  keepNewestPerBucket(sorted, policy.keepMonthly, monthKey, keep);

  const kept: T[] = [];
  const expired: T[] = [];
  for (const artifact of sorted) {
    if (keep.has(artifact.id)) kept.push(artifact);
    else expired.push(artifact);
  }
  void now;
  return { keep: kept, expire: expired };
}

/**
 * The upper bound an artifact may live under a policy: the longest of the three
 * windows. Used to stamp `expires_at` at creation, which the restore API treats
 * as "do not restore this after". Pruning can retire an artifact earlier than
 * this bound, never later.
 */
export function retentionHorizonMs(policy: RetentionPolicyRules): number {
  const days = Math.max(
    policy.keepDaily,
    policy.keepWeekly * 7,
    policy.keepMonthly * 31,
    1, // never a zero-length life
  );
  return days * 86_400_000;
}
