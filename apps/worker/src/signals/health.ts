import type { PrismaClient } from '@restorepoint/database';
import type { Logger } from '@restorepoint/observability';

/**
 * The two numbers a backup platform is actually judged on: how old the newest
 * recovery point is, and whether the last restore met its target.
 *
 * Both are computed from the database, not from counters in a process, because
 * a process that restarted has forgotten its counters and the customer's
 * exposure did not restart with it.
 *
 * The RPO figure counts verified artifacts whose bytes still exist. An artifact
 * that retention retired is a record of a backup, not a recovery point, and
 * counting it would report a safety the customer does not have.
 */
export interface RecoveryPointRow {
  instanceId: string;
  newestUploadedAt: Date | null;
}

export interface RecoveryPointSummary {
  instances: number;
  instancesWithoutRecoveryPoint: number;
  maxAgeSeconds: number;
  /** The instance behind the oldest recovery point, for the log line. */
  oldestInstanceId: string | null;
}

export function summariseRecoveryPoints(rows: RecoveryPointRow[], now: Date): RecoveryPointSummary {
  let instancesWithoutRecoveryPoint = 0;
  let maxAgeSeconds = 0;
  let oldestInstanceId: string | null = null;

  for (const row of rows) {
    if (row.newestUploadedAt === null) {
      instancesWithoutRecoveryPoint += 1;
      continue;
    }
    const ageSeconds = Math.max(
      0,
      Math.floor((now.getTime() - row.newestUploadedAt.getTime()) / 1000),
    );
    if (ageSeconds > maxAgeSeconds) {
      maxAgeSeconds = ageSeconds;
      oldestInstanceId = row.instanceId;
    }
  }

  return { instances: rows.length, instancesWithoutRecoveryPoint, maxAgeSeconds, oldestInstanceId };
}

export interface HealthSignalDeps {
  prisma: PrismaClient;
  log: Logger;
  now?: () => Date;
}

export async function emitHealthSignals(deps: HealthSignalDeps): Promise<void> {
  const now = deps.now?.() ?? new Date();

  const recoveryRows = await deps.prisma.$queryRaw<{ instance_id: string; newest: Date | null }[]>`
    SELECT di.id AS instance_id, MAX(a.uploaded_at) AS newest
    FROM database_instances di
    LEFT JOIN backup_jobs bj ON bj.database_instance_id = di.id AND bj.status = 'VERIFIED'
    LEFT JOIN backup_artifacts a ON a.backup_job_id = bj.id AND a.expired_at IS NULL
    GROUP BY di.id
  `;
  const summary = summariseRecoveryPoints(
    recoveryRows.map((row) => ({ instanceId: row.instance_id, newestUploadedAt: row.newest })),
    now,
  );

  deps.log.metric(
    [
      { name: 'RecoveryPointMaxAgeSeconds', value: summary.maxAgeSeconds, unit: 'Seconds' },
      {
        name: 'InstancesWithoutRecoveryPoint',
        value: summary.instancesWithoutRecoveryPoint,
        unit: 'Count',
      },
    ],
    { service: 'worker', role: 'backup' },
    { instances: summary.instances, oldestInstanceId: summary.oldestInstanceId },
  );

  const [rto] = await deps.prisma.$queryRaw<
    { breaches: bigint; last_measured: number | null; checked: bigint }[]
  >`
    SELECT
      COUNT(*) FILTER (
        WHERE rto_target_minutes IS NOT NULL
          AND rto_actual_minutes IS NOT NULL
          AND rto_actual_minutes > rto_target_minutes
      ) AS breaches,
      MAX(rto_actual_minutes) AS last_measured,
      COUNT(*) AS checked
    FROM restore_jobs
    WHERE status = 'READY' AND ready_at > now() - interval '30 days'
  `;

  const breaches = Number(rto?.breaches ?? 0);
  deps.log.metric(
    [{ name: 'RestoreRtoBreachCount', value: breaches, unit: 'Count' }],
    { service: 'worker', role: 'backup' },
    {
      restoresChecked: Number(rto?.checked ?? 0),
      lastMeasuredMinutes: rto?.last_measured ?? null,
    },
  );
}
