import { redirect } from 'next/navigation';
import { ApiError, sessionFetch } from '@/lib/api';
import { isSignedIn } from '@/lib/session';
import type { DatabaseInstance, RecoveryPointStatus } from '@/lib/types';

function humanAge(seconds: number | null): string {
  if (seconds === null) return 'no verified backup';
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

export default async function InstancePage({ params }: { params: Promise<{ id: string }> }) {
  if (!(await isSignedIn())) redirect('/login');
  const { id } = await params;

  let instance: DatabaseInstance | null = null;
  let rpo: RecoveryPointStatus | null = null;
  let error: string | null = null;
  try {
    [instance, rpo] = await Promise.all([
      sessionFetch<DatabaseInstance>(`/v1/database-instances/${id}`),
      sessionFetch<RecoveryPointStatus>(`/v1/database-instances/${id}/rpo`),
    ]);
  } catch (caught) {
    error =
      caught instanceof ApiError && caught.status === 404
        ? 'That instance does not exist in this organisation.'
        : caught instanceof ApiError
          ? caught.message
          : 'the API could not be reached';
  }

  if (error) {
    return <p className="rounded border border-bad/40 bg-panel p-4 text-sm text-bad">{error}</p>;
  }
  if (!instance || !rpo) return null;

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-xl font-semibold">{instance.name}</h1>
        <p className="mt-1 text-sm text-muted">
          {instance.host}:{instance.port}/{instance.databaseName} - {instance.engine} -{' '}
          {instance.environmentTag}
        </p>
      </div>

      <section className="grid grid-cols-1 gap-4 sm:grid-cols-4">
        <Stat label="Recovery point age" value={humanAge(rpo.ageSeconds)} />
        <Stat label="Verified backups" value={String(rpo.verifiedBackups)} />
        <Stat label="Retired by retention" value={String(rpo.expiredBackups)} />
        <Stat label="Failed or unverified" value={String(rpo.unverifiedOrFailedBackups)} />
      </section>

      <section className="rounded border border-line bg-panel p-5 text-sm">
        <h2 className="font-medium">Connection</h2>
        <dl className="mt-3 grid grid-cols-2 gap-2 text-muted">
          <dt>Status</dt>
          <dd className="text-ink">{instance.status}</dd>
          <dt>Last check</dt>
          <dd className="text-ink">
            {instance.lastConnectionCheckAt
              ? new Date(instance.lastConnectionCheckAt).toLocaleString()
              : 'never'}
          </dd>
          <dt>SSL mode</dt>
          <dd className="text-ink">{instance.sslMode}</dd>
          <dt>User</dt>
          <dd className="text-ink">{instance.username}</dd>
        </dl>
        {instance.lastConnectionError ? (
          <p className="mt-3 text-bad">Last error: {instance.lastConnectionError}</p>
        ) : null}
      </section>

      {rpo.verifiedBackups === 0 ? (
        <p className="text-sm text-muted">
          This instance has no verified backup that still exists, so there is no recovery point to
          restore to. A backup becomes a recovery point only after verification.
        </p>
      ) : null}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded border border-line bg-panel p-4">
      <div className="text-sm text-muted">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums">{value}</div>
    </div>
  );
}
