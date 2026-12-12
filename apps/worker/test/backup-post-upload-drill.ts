/**
 * The window between "the artifact is uploaded" and "the queue message is
 * acknowledged".
 *
 * A backup worker can die in that window in two materially different places, and
 * they fail differently:
 *
 *   after-upload   the object is in the bucket, nothing is committed. The retry
 *                  dumps and uploads again, to the same deterministic key.
 *   after-commit   the artifact row, the VERIFYING status, the verification
 *                  request and the completion audit are all committed; only the
 *                  queue acknowledgement is missing. The message comes back and
 *                  must be dropped, not run again.
 *
 * Both are reproduced by running a real backup in a child process that stops at
 * the production line for that point and then killing it with SIGKILL, so the
 * state the parent inspects was produced by the real code, in the real order,
 * rather than assembled by the test.
 */
import { strict as assert } from 'node:assert';
import { execFileSync, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { FakeJobQueue, type QueueMessage } from '@restorepoint/aws';
import type { PrismaClient } from '@restorepoint/database';
import type {
  BackupRequestedMessage,
  RestoreRequestedMessage,
  VerificationRequestedMessage,
} from '../src/aws.js';
import { startStaleJobScanner } from '../src/backup/stale-scanner.js';
import { runBackupJob, type BackupWorkerDeps } from '../src/backup/run-backup-job.js';
import { publishPendingOutboxEvents } from '../src/outbox/dispatcher.js';
import { createTempDir } from '../src/process/managed-child.js';
import { DrillRecorder } from './support/drill-evidence.js';
import { FileArtifactStore } from './support/file-artifact-store.js';
import { processIdentity, waitUntilNotRunning } from './support/process-state.js';

const STALE_MS = 1000;
const VISIBILITY_MS = 8000;
const BUCKET = 'restorepoint-fault-drill';

export type PostUploadStop = 'artifact.commit' | 'queue.ack';

interface DrillOptions {
  deps: BackupWorkerDeps;
  enqueueBackup: (key: string) => Promise<string>;
  platformPrisma: PrismaClient;
  workerUrl: string;
  stopAt: PostUploadStop;
}

interface ChildMessage {
  type: 'dump-chunk' | 'at-point';
  point?: string;
  key?: string;
  bytes?: number;
  context?: Record<string, unknown>;
}

export async function runPostUploadDrill(options: DrillOptions): Promise<void> {
  const { deps, enqueueBackup, platformPrisma, workerUrl, stopAt } = options;
  const scenario = stopAt === 'artifact.commit' ? 'after-upload' : 'after-commit';
  const evidence = new DrillRecorder(scenario);
  const jobId = await enqueueBackup(`manual:post-upload:${randomUUID()}`);
  const job = () => platformPrisma.backupJob.findUniqueOrThrow({ where: { id: jobId } });
  const scopedOutbox = { payload: { path: ['backupJobId'], equals: jobId } };
  const artifacts = () => platformPrisma.backupArtifact.findMany({ where: { backupJobId: jobId } });
  const audits = () =>
    platformPrisma.auditEvent.findMany({
      where: { resourceId: jobId },
      orderBy: { createdAt: 'asc' },
    });
  const verificationRequests = () =>
    platformPrisma.outboxEvent.count({
      where: { ...scopedOutbox, eventType: 'VERIFICATION_REQUESTED' },
    });

  const queue = new FakeJobQueue<BackupRequestedMessage>(VISIBILITY_MS);
  const verificationQueue = new FakeJobQueue<VerificationRequestedMessage>(50);
  const artifactsOnDisk = createTempDir(`rp-${scenario}-artifacts-`);
  const store = new FileArtifactStore(artifactsOnDisk.path, BUCKET);
  const correlationId = `00-${randomUUID().replace(/-/g, '')}-${randomUUID().slice(0, 16)}-01`;
  await queue.send({ backupJobId: jobId }, jobId, correlationId);
  const [first] = await queue.receive(1, 0);
  assert.ok(first, 'the broker delivered the job once');
  assert.equal(first.approximateReceiveCount, 1);

  const instance = await platformPrisma.databaseInstance.findUniqueOrThrow({
    where: { id: (await job()).databaseInstanceId },
  });
  const sourcePassword = await deps.secretStore.getDatabaseCredentials(
    instance.credentialSecretRef,
  );

  const child = fork(join(__dirname, 'backup-fault-child.ts'), {
    execArgv: ['--import', 'tsx'],
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const exited = new Promise<NodeJS.Signals | null>((resolve) =>
    child.once('exit', (_, signal) => resolve(signal)),
  );
  const workerId = `worker-${child.pid ?? 'unknown'}`;

  try {
    let dumpPid: number | undefined;
    let dumpStarttime: string | undefined;
    const reached = new Promise<ChildMessage>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error(`timed out waiting for the worker to reach ${stopAt}`)),
        30_000,
      );
      child.on('message', (message: ChildMessage & { pid?: number }) => {
        if (message.type === 'dump-pid') {
          dumpPid = message.pid;
          dumpStarttime = processIdentity(message.pid).starttime;
          return;
        }
        clearTimeout(timeout);
        resolve(message);
      });
      child.once('error', (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      void exited.then(() => {
        clearTimeout(timeout);
        reject(new Error(`worker exited before reaching ${stopAt}`));
      });
    });
    child.send({
      databaseUrl: workerUrl,
      secretRef: instance.credentialSecretRef,
      sourcePassword,
      jobId,
      dumpBin: deps.env.PG_DUMP_BIN,
      artifactRoot: artifactsOnDisk.path,
      bucket: BUCKET,
      stopAt,
    });

    const message = await reached;
    assert.equal(message.type, 'at-point', 'the worker stopped at the injected point');
    assert.equal(message.point, stopAt);
    const key = String(message.context?.key ?? '');
    assert.ok(key.length > 0, 'the worker reported the artifact key it was writing');

    const before = await job();
    const versionsBefore = store.versions(key);
    assert.equal(versionsBefore.length, 1, 'the upload completed before the process died');
    const uploadedVersion = versionsBefore[0];
    assert.ok(uploadedVersion);

    if (stopAt === 'artifact.commit') {
      // Uploaded, not committed: the object exists and nothing in the platform
      // knows about it yet.
      assert.equal(before.status, 'UPLOADING');
      assert.equal(before.attempt, 1);
      assert.equal((await artifacts()).length, 0, 'no artifact row before the commit');
      assert.equal(await verificationRequests(), 0);
      assert.equal((await audits()).length, 0);
    } else {
      // Committed, not acknowledged: everything the platform will ever need is
      // durable, and only the queue acknowledgement is missing.
      assert.equal(before.status, 'VERIFYING');
      assert.equal(before.attempt, 1);
      assert.equal(before.heartbeatAt, null, 'the commit released the worker lease');
      const rows = await artifacts();
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.s3Key, key);
      assert.equal(rows[0]?.s3VersionId, uploadedVersion.versionId);
      assert.equal(rows[0]?.sha256, uploadedVersion.sha256);
      assert.equal(await verificationRequests(), 1);
      const committed = await audits();
      assert.deepEqual(
        committed.map(({ action }) => action),
        ['BACKUP_COMPLETED'],
      );
    }
    assert.deepEqual(await queue.receive(1, 0), [], 'the delivery is still in flight');

    evidence.record({
      phase: 'stopped-at',
      jobId,
      workerId,
      pid: child.pid,
      correlationId,
      attempt: before.attempt,
      queueReceiveCount: first.approximateReceiveCount,
      jobStatus: before.status,
      artifact: {
        key,
        versionId: uploadedVersion.versionId,
        sha256: uploadedVersion.sha256,
        sizeBytes: uploadedVersion.sizeBytes,
      },
      detail: { point: stopAt, dumpPid },
    });

    assert.equal(child.kill('SIGKILL'), true);
    assert.equal(await exited, 'SIGKILL');
    assert.ok(dumpPid !== undefined, 'the worker reported its dump pid');
    const dumpState = await waitUntilNotRunning(dumpPid, 5_000, dumpStarttime);
    assert.notEqual(dumpState, 'running', 'pg_dump was not left running after the worker died');

    const afterDeath = await job();
    assert.equal(afterDeath.status, before.status, 'process death changed nothing by itself');
    assert.equal((await artifacts()).length, stopAt === 'queue.ack' ? 1 : 0);

    if (stopAt === 'artifact.commit') {
      // The object is orphaned until the retry. Wait for the real heartbeat to
      // go stale, recover, then let the broker redeliver and run the job again.
      await sleep(Math.max(0, (before.heartbeatAt?.getTime() ?? 0) + STALE_MS + 20 - Date.now()));
      // Recovered by the loop the worker runs, not by calling the recovery
      // function here.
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
      assert.ok(recoveredByScanner, 'the stale scanner re-queued the job');
      const recovered = await job();
      assert.equal(recovered.status, 'QUEUED');
      assert.equal(recovered.failureCategory, 'WORKER_LOST');
      const recoveredAt = new Date().toISOString();
      evidence.record({
        phase: 'recovered',
        jobId,
        workerId,
        correlationId,
        attempt: recovered.attempt,
        previousJobStatus: before.status,
        jobStatus: recovered.status,
        failureCategory: recovered.failureCategory,
        recoveryAt: recoveredAt,
      });

      const redelivery = await receiveWithin(queue, VISIBILITY_MS + 2000);
      assert.ok(redelivery, 'the broker redelivered the job');
      assert.equal(redelivery.approximateReceiveCount, 2);
      assert.equal(
        await runBackupJob({ ...deps, artifactStore: store, backupQueue: queue }, redelivery),
        'completed',
      );

      const final = await job();
      assert.equal(final.status, 'VERIFYING');
      assert.equal(final.attempt, 2);
      assert.equal(final.failureCategory, null);
      assert.equal(queue.pendingCount(), 0, 'the retry acknowledged the delivery');

      const rows = await artifacts();
      assert.equal(rows.length, 1, 'one artifact row after the retry, not two');
      const artifact = rows[0];
      assert.ok(artifact);
      assert.equal(artifact.s3Key, key, 'the retry wrote the same deterministic key');
      const versionsAfter = store.versions(key);
      assert.equal(
        versionsAfter.length,
        2,
        'the abandoned upload is still a version in the bucket',
      );
      const newest = versionsAfter[versionsAfter.length - 1];
      assert.ok(newest);
      assert.equal(artifact.s3VersionId, newest.versionId, 'the artifact points at the retry');
      assert.equal(artifact.sha256, newest.sha256);
      assert.equal(await verificationRequests(), 1, 'one verification request, not two');
      const finalAudits = await audits();
      assert.deepEqual(
        finalAudits.map(({ action }) => action),
        ['BACKUP_WORKER_LOST', 'BACKUP_COMPLETED'],
      );
      evidence.record({
        phase: 'retried',
        jobId,
        workerId,
        correlationId,
        attempt: final.attempt,
        queueReceiveCount: redelivery.approximateReceiveCount,
        previousJobStatus: recovered.status,
        jobStatus: final.status,
        failureCategory: null,
        artifact: {
          key,
          versionId: artifact.s3VersionId,
          sha256: artifact.sha256,
          sizeBytes: Number(artifact.sizeBytes),
        },
        detail: {
          dumpStateAfterKill: dumpState,
          versionsOnKey: versionsAfter.length,
          orphanVersionId: uploadedVersion.versionId,
          audits: finalAudits.map(({ action }) => action),
        },
      });

      // The archive the platform will verify is readable and is the retry's.
      const bytes = store.bytesFor(key, artifact.s3VersionId);
      assert.equal(BigInt(bytes.length), artifact.sizeBytes);
      const archive = createTempDir('rp-post-upload-archive-');
      try {
        const archivePath = join(archive.path, 'retry.dump');
        writeFileSync(archivePath, bytes);
        // The suite's PG_RESTORE_BIN, not the env default: pg_restore has to
        // be at least as new as the pg_dump that wrote the archive.
        const listing = execFileSync(
          process.env.PG_RESTORE_BIN ?? 'pg_restore',
          ['--list', archivePath],
          { encoding: 'utf8' },
        );
        assert.match(listing, /TABLE DATA public big_table/);
      } finally {
        archive.dispose();
      }
      // The abandoned version is still there: S3 lifecycle rules own that
      // residue, and the drill documents it rather than pretending it is gone.
      assert.ok(store.bytesFor(key, uploadedVersion.versionId).length > 0);
    } else {
      // Committed but unacknowledged. The redelivered message must be dropped
      // without re-running the job, and nothing may be duplicated.
      const redelivery = await receiveWithin(queue, VISIBILITY_MS + 2000);
      assert.ok(redelivery, 'the broker redelivered the unacknowledged message');
      assert.equal(redelivery.approximateReceiveCount, 2);
      assert.equal(
        await runBackupJob({ ...deps, artifactStore: store, backupQueue: queue }, redelivery),
        'not-claimed',
        'a job that already committed is not claimed again',
      );
      assert.equal(queue.pendingCount(), 0, 'the duplicate delivery is deleted, not retried');

      const final = await job();
      assert.equal(final.status, 'VERIFYING');
      assert.equal(final.attempt, 1, 'the duplicate delivery did not consume an attempt');
      const rows = await artifacts();
      assert.equal(rows.length, 1, 'still one artifact row');
      const artifact = rows[0];
      assert.ok(artifact);
      assert.equal(artifact.s3Key, key);
      assert.equal(
        artifact.s3VersionId,
        uploadedVersion.versionId,
        'the artifact was not rewritten',
      );
      assert.equal(artifact.sha256, uploadedVersion.sha256);
      assert.equal(store.versions(key).length, 1, 'no second upload happened');
      assert.equal(await verificationRequests(), 1, 'one verification request');
      const finalAudits = await audits();
      assert.deepEqual(
        finalAudits.map(({ action }) => action),
        ['BACKUP_COMPLETED'],
        'no worker-lost event, because the job was never stale',
      );

      // Publishing the outbox twice must still produce one verification message.
      await publishPendingOutboxEvents({
        prisma: deps.prisma,
        backupQueue: queue,
        verificationQueue,
        restoreQueue: new FakeJobQueue<RestoreRequestedMessage>(),
        log: () => undefined,
      });
      await publishPendingOutboxEvents({
        prisma: deps.prisma,
        backupQueue: queue,
        verificationQueue,
        restoreQueue: new FakeJobQueue<RestoreRequestedMessage>(),
        log: () => undefined,
      });
      // Another job in the suite may still have an unpublished verification
      // row, so count this job's messages rather than the whole queue.
      const sent = await verificationQueue.receive(20, 0);
      const forThisJob = sent.filter((message) => message.payload.backupJobId === jobId);
      assert.equal(forThisJob.length, 1, 'the verification request was sent once, not twice');

      evidence.record({
        phase: 'duplicate-dropped',
        jobId,
        workerId,
        correlationId,
        attempt: final.attempt,
        queueReceiveCount: redelivery.approximateReceiveCount,
        previousJobStatus: before.status,
        jobStatus: final.status,
        failureCategory: null,
        artifact: {
          key,
          versionId: artifact.s3VersionId,
          sha256: artifact.sha256,
          sizeBytes: Number(artifact.sizeBytes),
        },
        detail: {
          dumpStateAfterKill: dumpState,
          artifactRows: rows.length,
          verificationRequests: await verificationRequests(),
          verificationMessages: forThisJob.length,
          audits: finalAudits.map(({ action }) => action),
        },
      });
    }

    evidence.assertNoSecrets([sourcePassword, workerUrl, instance.credentialSecretRef]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    artifactsOnDisk.dispose();
    await platformPrisma.outboxEvent.deleteMany({ where: scopedOutbox });
  }
}

/** Waits for the broker to make an in-flight message visible again. */
async function receiveWithin(
  queue: FakeJobQueue<BackupRequestedMessage>,
  timeoutMs: number,
): Promise<QueueMessage<BackupRequestedMessage> | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const [message] = await queue.receive(1, 0);
    if (message) return message;
    if (Date.now() > deadline) return undefined;
    await sleep(50);
  }
}
