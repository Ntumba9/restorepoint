/** A separate process so the parent can stop a real backup without running its catch/finally. */
import {
  FakeArtifactStore,
  FakeJobQueue,
  FakeKeyManager,
  FakeSecretStore,
} from '@restorepoint/aws';
import { loadEnv } from '@restorepoint/config';
import { createPrismaClient } from '@restorepoint/database';
import type { BackupRequestedMessage } from '../src/aws.js';
import { runBackupJob } from '../src/backup/run-backup-job.js';

type Input = {
  databaseUrl: string;
  secretRef: string;
  sourcePassword: string;
  jobId: string;
  dumpBin: string;
};

process.once('message', (input: Input) => {
  void run(input).catch((error: unknown) => {
    console.error('Crash child failed:', error);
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
  const artifactStore = new FakeArtifactStore('restorepoint-crash-test');
  const backupQueue = new FakeJobQueue<BackupRequestedMessage>();
  const env = loadEnv({
    NODE_ENV: 'test',
    JWT_SECRET: 'itest-fake-crash-drill-signing-value',
    DATABASE_URL: input.databaseUrl,
    AWS_DRIVER: 'fake',
    ALLOW_PRIVATE_DATABASE_HOSTS: 'true',
    PG_DUMP_BIN: input.dumpBin,
    // The barrier is before any periodic heartbeat extension; the parent
    // holds the in-flight receipt in its own fake queue.
    BACKUP_HEARTBEAT_INTERVAL_MS: '30000',
  });
  artifactStore.uploadStream = async ({ body, key }) => {
    const first = await body[Symbol.asyncIterator]().next();
    if (first.done || first.value.length === 0) throw new Error('dump produced no bytes');
    process.send?.({ type: 'dump-chunk', key, bytes: first.value.length });
    // No object commits. The parent kills this process at this barrier.
    // Do not close the iterator or throw: neither models sudden process loss.
    return await new Promise<never>(() => {});
  };
  const result = await runBackupJob(
    {
      env,
      prisma,
      secretStore: secrets,
      artifactStore,
      backupQueue,
      keyManager: new FakeKeyManager(),
      log: (event, fields) => {
        if (event === 'dump_spawned') process.send?.({ type: 'dump-pid', pid: fields.pid });
      },
    },
    {
      receiptHandle: 'crash-drill-in-flight',
      payload: { backupJobId: input.jobId },
      approximateReceiveCount: 1,
    },
  );
  throw new Error(`crash child exited backup unexpectedly: ${result}`);
}
