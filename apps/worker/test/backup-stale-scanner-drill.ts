/**
 * The stale-job recovery loop, run the way the worker runs it.
 *
 * `recoverStaleJobs` on its own proves the SQL. It does not prove that anything
 * calls it, how often, or what happens when two workers call it at once, which
 * is the part that decides whether a lost backup is re-driven or quietly sits
 * there. These checks run the real loop from `stale-scanner.ts`, the same one
 * `main.ts` starts for the backup role, against the real platform database.
 *
 * The jobs the checks inspect are fixtures: a healthy running job, a stale job
 * and an exhausted stale job. What is under test is the loop's decisions, not
 * the production code that puts a job in those states (that is what the crash
 * drills cover).
 */
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { PrismaClient } from '@restorepoint/database';
import type { QueueMessage } from '@restorepoint/aws';
import type { BackupRequestedMessage } from '../src/aws.js';
import { runBackupJob, type BackupWorkerDeps } from '../src/backup/run-backup-job.js';
import { startStaleJobScanner, runStaleScannerPass } from '../src/backup/stale-scanner.js';
import { DrillRecorder } from './support/drill-evidence.js';

const STALE_MS = 5_000;
const INTERVAL_MS = 50;

interface DrillOptions {
  deps: BackupWorkerDeps;
  enqueueBackup: (key: string) => Promise<string>;
  platformPrisma: PrismaClient;
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(25);
  }
  return await predicate();
}

export async function runStaleScannerDrill(options: DrillOptions): Promise<void> {
  const { deps, enqueueBackup, platformPrisma } = options;
  const evidence = new DrillRecorder('stale-scanner');
  const job = (id: string) => platformPrisma.backupJob.findUniqueOrThrow({ where: { id } });
  const auditsFor = (id: string) =>
    platformPrisma.auditEvent.findMany({
      where: { resourceId: id, action: 'BACKUP_WORKER_LOST' },
      orderBy: { createdAt: 'asc' },
    });

  const scanner = startStaleJobScanner({
    prisma: deps.prisma,
    staleAfterMs: STALE_MS,
    intervalMs: INTERVAL_MS,
    log: deps.log,
  });

  try {
    // --- A healthy job is left alone ---------------------------------------
    const healthyId = await enqueueBackup(`manual:scanner-healthy:${randomUUID()}`);
    await platformPrisma.backupJob.update({
      where: { id: healthyId },
      data: { status: 'RUNNING', startedAt: new Date(), heartbeatAt: new Date(), attempt: 1 },
    });
    assert.ok(
      await waitFor(async () => scanner.passes() >= 3),
      'the scanner completed several passes',
    );
    const healthy = await job(healthyId);
    assert.equal(healthy.status, 'RUNNING', 'a job with a fresh heartbeat is not recovered');
    assert.equal((await auditsFor(healthyId)).length, 0);

    // --- An exhausted job goes to FAILED, not back to the queue -------------
    const exhaustedId = await enqueueBackup(`manual:scanner-exhausted:${randomUUID()}`);
    await platformPrisma.backupJob.update({
      where: { id: exhaustedId },
      data: {
        status: 'UPLOADING',
        startedAt: new Date(Date.now() - 60_000),
        heartbeatAt: new Date(Date.now() - 60_000),
        attempt: 1,
        maxAttempts: 1,
      },
    });
    assert.ok(
      await waitFor(async () => (await job(exhaustedId)).status === 'FAILED'),
      'the exhausted stale job failed automatically',
    );
    const exhausted = await job(exhaustedId);
    assert.equal(exhausted.failureCategory, 'WORKER_LOST');
    assert.ok(exhausted.completedAt !== null, 'the failed job has a completion time');
    const exhaustedAudits = await auditsFor(exhaustedId);
    assert.equal(exhaustedAudits.length, 1);
    assert.deepEqual(exhaustedAudits[0]?.metadata, { attempt: 1, exhausted: true });
    evidence.record({
      phase: 'exhausted-failed',
      jobId: exhaustedId,
      attempt: exhausted.attempt,
      previousJobStatus: 'UPLOADING',
      jobStatus: exhausted.status,
      failureCategory: exhausted.failureCategory,
      detail: { audits: exhaustedAudits.map(({ action }) => action), exhausted: true },
    });

    // --- One stale job, two scanners, one recovery --------------------------
    const contestedId = await enqueueBackup(`manual:scanner-contested:${randomUUID()}`);
    await platformPrisma.backupJob.update({
      where: { id: contestedId },
      data: {
        status: 'UPLOADING',
        startedAt: new Date(Date.now() - 60_000),
        heartbeatAt: new Date(Date.now() - 60_000),
        attempt: 1,
      },
    });
    const second = startStaleJobScanner({
      prisma: deps.prisma,
      staleAfterMs: STALE_MS,
      intervalMs: INTERVAL_MS,
      log: deps.log,
    });
    try {
      assert.ok(
        await waitFor(async () => (await job(contestedId)).status === 'QUEUED'),
        'the contested job was recovered',
      );
      // Give the second scanner several more passes to double-recover it if the
      // conditional update were not enough to make that impossible.
      assert.ok(await waitFor(async () => second.passes() >= 2 && scanner.passes() >= 2));
      const contested = await job(contestedId);
      assert.equal(contested.status, 'QUEUED');
      assert.equal(contested.attempt, 1, 'recovery does not consume an attempt');
      const contestedAudits = await auditsFor(contestedId);
      assert.equal(contestedAudits.length, 1, 'exactly one recovery event for one job');
      assert.equal(
        await runStaleScannerPass({ prisma: deps.prisma, staleAfterMs: STALE_MS, log: deps.log }),
        0,
        'nothing is left stale',
      );
    } finally {
      second.stop();
      await second.done;
    }

    // --- A recovered job runs once, and its duplicate message is dropped ----
    const first: QueueMessage<BackupRequestedMessage> = {
      receiptHandle: 'scanner-redelivery-1',
      payload: { backupJobId: contestedId },
      approximateReceiveCount: 2,
    };
    assert.equal(await runBackupJob(deps, first), 'completed');
    const afterRun = await job(contestedId);
    assert.equal(afterRun.status, 'VERIFYING');
    assert.equal(afterRun.attempt, 2);
    const artifacts = await platformPrisma.backupArtifact.count({
      where: { backupJobId: contestedId },
    });
    assert.equal(artifacts, 1, 'the recovered job produced one artifact');
    assert.equal(
      await runBackupJob(deps, { ...first, receiptHandle: 'scanner-redelivery-2' }),
      'not-claimed',
      'a second delivery of the same job does not run it again',
    );
    assert.equal(
      await platformPrisma.backupArtifact.count({ where: { backupJobId: contestedId } }),
      1,
    );
    evidence.record({
      phase: 'recovered-once',
      jobId: contestedId,
      attempt: afterRun.attempt,
      previousJobStatus: 'QUEUED',
      jobStatus: afterRun.status,
      queueReceiveCount: first.approximateReceiveCount,
      detail: { artifacts, duplicateOutcome: 'not-claimed' },
    });

    assert.ok(scanner.passes() >= 3, 'the loop kept running throughout');
    // Fixtures are removed so a later drill's sweep cannot find this job and
    // attribute its recovery to the wrong scenario.
    await platformPrisma.backupJob.delete({ where: { id: healthyId } });
    await platformPrisma.backupJob.delete({ where: { id: exhaustedId } });
    evidence.record({
      phase: 'scanner-stopped',
      jobId: contestedId,
      detail: { passes: scanner.passes(), intervalMs: INTERVAL_MS, staleAfterMs: STALE_MS },
    });
  } finally {
    scanner.stop();
    await scanner.done;
  }
}
