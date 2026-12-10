import { strict as assert } from 'node:assert';
import { execFileSync, fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { FakeArtifactStore, FakeJobQueue } from '@restorepoint/aws';
import type { PrismaClient } from '@restorepoint/database';
import type { BackupRequestedMessage } from '../src/aws.js';
import { runStaleScannerPass, startStaleJobScanner } from '../src/backup/stale-scanner.js';
import { processIdentity, waitUntilNotRunning } from './support/process-state.js';
import { runBackupJob, type BackupWorkerDeps } from '../src/backup/run-backup-job.js';

const STALE_MS = 1000;
const VISIBILITY_MS = 8000;
const trace = (step: string, fields: Record<string, unknown>): void => {
  console.log(`DRILL ${step} ${JSON.stringify(fields)}`);
};

export async function runCrashDrill({
  deps,
  enqueueBackup,
  platformPrisma,
  workerUrl,
}: {
  deps: BackupWorkerDeps;
  enqueueBackup: (key: string) => Promise<string>;
  platformPrisma: PrismaClient;
  workerUrl: string;
}): Promise<void> {
  const jobId = await enqueueBackup(`manual:crash-drill:${randomUUID()}`);
  const job = () => platformPrisma.backupJob.findUniqueOrThrow({ where: { id: jobId } });
  const scopedOutbox = { payload: { path: ['backupJobId'], equals: jobId } };
  const verificationCount = () =>
    platformPrisma.outboxEvent.count({
      where: { ...scopedOutbox, eventType: 'VERIFICATION_REQUESTED' },
    });
  const artifacts = () => platformPrisma.backupArtifact.findMany({ where: { backupJobId: jobId } });
  const audits = () =>
    platformPrisma.auditEvent.findMany({
      where: { resourceId: jobId },
      orderBy: { createdAt: 'asc' },
    });
  const queue = new FakeJobQueue<BackupRequestedMessage>(VISIBILITY_MS);
  const store = new FakeArtifactStore('restorepoint-crash-test');
  const correlationId = `00-${randomUUID().replace(/-/g, '')}-${randomUUID().slice(0, 16)}-01`;
  // Dispatch once here so the fake broker lives independently of the child.
  await queue.send({ backupJobId: jobId }, jobId, correlationId);
  const [first] = await queue.receive(1, 0);
  assert.ok(first, 'initial broker delivery');
  assert.equal(first.approximateReceiveCount, 1);
  const instance = await platformPrisma.databaseInstance.findUniqueOrThrow({
    where: { id: (await job()).databaseInstanceId },
  });
  const sourcePassword = await deps.secretStore.getDatabaseCredentials(
    instance.credentialSecretRef,
  );
  const child = fork(join(__dirname, 'backup-crash-child.ts'), {
    execArgv: ['--import', 'tsx'],
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const exited = new Promise<NodeJS.Signals | null>((resolve) =>
    child.once('close', (_, signal) => resolve(signal)),
  );
  try {
    let dumpPid: number | undefined;
    // The dump's start time pins the pid to this process, so a reused pid cannot
    // be mistaken for the dump still running.
    let dumpStarttime: string | undefined;
    const barrier = new Promise<{ key: string; bytes: number }>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error('timed out waiting for the first dump chunk')),
        15_000,
      );
      child.on(
        'message',
        (message: { type: string; key?: string; bytes?: number; pid?: number }) => {
          if (message.type === 'dump-pid') {
            dumpPid = message.pid;
            dumpStarttime = processIdentity(message.pid).starttime;
            return;
          }
          clearTimeout(timeout);
          if (message.type !== 'dump-chunk') reject(new Error('unexpected worker message'));
          else resolve({ key: String(message.key), bytes: Number(message.bytes) });
        },
      );
      child.once('error', (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      void exited.then(() => {
        clearTimeout(timeout);
        reject(new Error('worker exited before the dump barrier'));
      });
    });
    child.send({
      databaseUrl: workerUrl,
      secretRef: instance.credentialSecretRef,
      sourcePassword,
      jobId,
      dumpBin: deps.env.PG_DUMP_BIN,
    });
    const chunk = await barrier;
    assert.ok(chunk.bytes > 0);
    const before = await job();
    assert.equal(before.status, 'UPLOADING');
    assert.equal(before.attempt, 1);
    assert.ok(before.heartbeatAt);
    assert.deepEqual(await queue.receive(1, 0), [], 'the delivery remains in flight');
    assert.equal(child.kill('SIGKILL'), true);
    assert.equal(await exited, 'SIGKILL');
    // The dump is a separate process with its own lifetime. After the worker is
    // gone it must not still be running: a running dump would keep reading the
    // source database and writing into a pipe nobody reads. A defunct entry is
    // the container's init not reaping it, not work in progress.
    assert.ok(dumpPid !== undefined, 'the worker reported its dump pid');
    const dumpState = await waitUntilNotRunning(dumpPid, 5_000, dumpStarttime);
    assert.notEqual(dumpState, 'running', 'pg_dump was not left running after the worker died');
    assert.equal((await job()).status, 'UPLOADING', 'process exit did not run failure cleanup');
    assert.equal((await artifacts()).length, 0);
    assert.equal(await verificationCount(), 0);
    assert.equal((await audits()).length, 0);
    trace('worker-killed', {
      signal: 'SIGKILL',
      correlationId,
      workerPid: child.pid,
      dumpPid,
      dumpStateAfterKill: dumpState,
      bytesRead: chunk.bytes,
      status: before.status,
      attempt: before.attempt,
      artifactRows: 0,
      verificationRequests: 0,
      auditEvents: 0,
    });

    // Do not backdate the heartbeat or force the message visible. Wait until
    // the real timestamps have crossed the deliberately short test windows.
    await sleep(Math.max(0, before.heartbeatAt.getTime() + STALE_MS + 20 - Date.now()));
    // The real loop, not a direct call: the worker's scanner notices the stale
    // job on its own interval.
    const scanner = startStaleJobScanner({
      prisma: deps.prisma,
      staleAfterMs: STALE_MS,
      intervalMs: 50,
      log: deps.log,
    });
    let recoveredByScanner = false;
    try {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && !recoveredByScanner) {
        recoveredByScanner = (await job()).status === 'QUEUED';
        if (!recoveredByScanner) await sleep(25);
      }
    } finally {
      scanner.stop();
      await scanner.done;
    }
    assert.ok(recoveredByScanner, 'the production scanner re-queued the job');
    const recovered = await job();
    assert.equal(recovered.status, 'QUEUED');
    assert.equal(recovered.attempt, 1);
    assert.equal(recovered.failureCategory, 'WORKER_LOST');
    const lost = await audits();
    assert.equal(lost.length, 1);
    assert.equal(lost[0]?.action, 'BACKUP_WORKER_LOST');
    assert.equal(lost[0]?.actorType, 'SYSTEM');
    assert.deepEqual(lost[0]?.metadata, { attempt: 1, exhausted: false });
    assert.equal(
      await runStaleScannerPass({ prisma: deps.prisma, staleAfterMs: STALE_MS, log: deps.log }),
      0,
    );
    trace('stale-recovered', {
      status: recovered.status,
      attempt: recovered.attempt,
      category: recovered.failureCategory,
      audit: lost[0]?.action,
    });

    let redelivery: typeof first | undefined;
    const deadline = Date.now() + VISIBILITY_MS + 2000;
    while (!redelivery && Date.now() < deadline) {
      [redelivery] = await queue.receive(1, 0);
      if (!redelivery) await sleep(50);
    }
    assert.ok(redelivery, 'broker redelivered before the deadline');
    assert.equal(redelivery.approximateReceiveCount, 2);
    assert.equal(redelivery.payload.backupJobId, jobId);
    assert.notEqual(redelivery.receiptHandle, first.receiptHandle);
    assert.equal(
      await runBackupJob({ ...deps, backupQueue: queue, artifactStore: store }, redelivery),
      'completed',
    );
    const final = await job();
    assert.equal(final.status, 'VERIFYING');
    assert.equal(final.attempt, 2);
    assert.equal(final.failureCategory, null);
    assert.equal(final.heartbeatAt, null);
    assert.equal(queue.pendingCount(), 0);
    const rows = await artifacts();
    assert.equal(rows.length, 1);
    const [artifact] = rows;
    assert.ok(artifact);
    assert.equal(artifact.s3Key, chunk.key, 'retry uses the same deterministic key');
    const bytes = store.getBytes(artifact.s3Key);
    assert.ok(bytes);
    assert.equal(BigInt(bytes.length), artifact.sizeBytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), artifact.sha256);
    const dir = mkdtempSync(join(tmpdir(), 'rp-crash-archive-'));
    try {
      const path = join(dir, 'retried.dump');
      writeFileSync(path, bytes);
      const toc = execFileSync(process.env.PG_RESTORE_BIN ?? 'pg_restore', ['--list', path], {
        encoding: 'utf8',
      });
      assert.match(toc, /TABLE DATA public big_table/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(await verificationCount(), 1);
    const finalAudits = await audits();
    assert.deepEqual(
      finalAudits.map(({ action }) => action),
      ['BACKUP_WORKER_LOST', 'BACKUP_COMPLETED'],
    );
    trace('retry-completed', {
      receiveCount: redelivery.approximateReceiveCount,
      attempt: final.attempt,
      status: final.status,
      artifactRows: rows.length,
      archiveBytes: bytes.length,
      checksumMatches: true,
      archiveListed: true,
      verificationRequests: 1,
      audit: finalAudits.map(({ action }) => action),
      unackedDeliveries: queue.pendingCount(),
    });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    // The parent injected the delivery into an isolated fake broker; don't
    // leave a second copy in the outer suite's outbox for later cases.
    await platformPrisma.outboxEvent.deleteMany({ where: scopedOutbox });
  }
}
