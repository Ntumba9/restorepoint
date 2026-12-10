/**
 * A real backup worker in its own process, for drills that need it to die.
 *
 * It runs the production backup runner with a real pg_dump against the real
 * embedded source database and the real platform database. The only substituted
 * pieces are the AWS boundary (a file-backed artifact store, in-memory queue,
 * secret store and key manager) and the failure injector, which is how the drill
 * chooses where the process stops.
 *
 * Two stop modes:
 *   'dump-chunk'  the storage adapter reports the first nonempty dump chunk and
 *                 then never returns, so the dump is streaming but nothing has
 *                 been uploaded or committed;
 *   a fault point the injector hangs at, so the run reaches that exact line in
 *                 the production code and stops there.
 *
 * In both cases the parent kills this process with SIGKILL. Nothing here catches
 * it, so no error handler or cleanup can run, which is the point.
 */
import { FakeJobQueue, FakeKeyManager, FakeSecretStore } from '@restorepoint/aws';
import { loadEnv } from '@restorepoint/config';
import { createPrismaClient } from '@restorepoint/database';
import type { BackupRequestedMessage } from '../src/aws.js';
import { runBackupJob } from '../src/backup/run-backup-job.js';
import { createFaultInjector, type FaultPoint } from '../src/faults.js';
import { FileArtifactStore } from './support/file-artifact-store.js';

interface Input {
  databaseUrl: string;
  secretRef: string;
  sourcePassword: string;
  jobId: string;
  dumpBin: string;
  artifactRoot: string;
  bucket: string;
  stopAt: 'dump-chunk' | FaultPoint;
}

process.once('message', (input: Input) => {
  void run(input).catch((error: unknown) => {
    console.error('Fault drill child failed:', error);
    process.exit(1);
  });
});

async function run(input: Input): Promise<void> {
  const prisma = createPrismaClient(input.databaseUrl);
  const secrets = new FakeSecretStore();
  secrets.getDatabaseCredentials = (ref) => {
    if (ref !== input.secretRef) return Promise.reject(new Error('unexpected secret reference'));
    return Promise.resolve(input.sourcePassword);
  };
  const artifactStore = new FileArtifactStore(input.artifactRoot, input.bucket);
  const backupQueue = new FakeJobQueue<BackupRequestedMessage>();
  const env = loadEnv({
    NODE_ENV: 'test',
    JWT_SECRET: 'itest-fake-fault-drill-signing-value',
    DATABASE_URL: input.databaseUrl,
    AWS_DRIVER: 'fake',
    ALLOW_PRIVATE_DATABASE_HOSTS: 'true',
    PG_DUMP_BIN: input.dumpBin,
    // The drill stops long before any periodic heartbeat extension matters; the
    // parent holds the in-flight receipt in its own queue.
    BACKUP_HEARTBEAT_INTERVAL_MS: '30000',
    BACKUP_CHILD_KILL_GRACE_MS: '500',
  });

  if (input.stopAt === 'dump-chunk') {
    artifactStore.uploadStream = async ({ body, key }) => {
      const first = await body[Symbol.asyncIterator]().next();
      if (first.done || first.value.length === 0) throw new Error('dump produced no bytes');
      process.send?.({ type: 'dump-chunk', key, bytes: first.value.length });
      return await new Promise<never>(() => undefined);
    };
  }

  const faults =
    input.stopAt === 'dump-chunk'
      ? undefined
      : createFaultInjector([{ point: input.stopAt, action: 'hang' }], { nodeEnv: 'test' });
  if (faults !== undefined) {
    const trip = faults.trip.bind(faults);
    faults.trip = async (point, context) => {
      // Only the armed point is reported; every other checkpoint returns at
      // once because the plan has nothing for it.
      if (point === input.stopAt) process.send?.({ type: 'at-point', point, context });
      return await trip(point, context);
    };
  }

  const outcome = await runBackupJob(
    {
      env,
      prisma,
      secretStore: secrets,
      artifactStore,
      backupQueue,
      keyManager: new FakeKeyManager(),
      // The dump's pid goes to the parent so it can check what happened to the
      // process after the worker is killed.
      log: (event, fields) => {
        if (event === 'dump_spawned') process.send?.({ type: 'dump-pid', pid: fields.pid });
      },
      ...(faults ? { faults } : {}),
    },
    {
      receiptHandle: 'fault-drill-in-flight',
      payload: { backupJobId: input.jobId },
      approximateReceiveCount: 1,
    },
  );
  // Reaching here means the drill did not stop where it was told to.
  throw new Error(`drill child finished the backup instead of stopping: ${outcome}`);
}
