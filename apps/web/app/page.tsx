import Link from 'next/link';
import { redirect } from 'next/navigation';
import { ApiError, sessionFetch } from '@/lib/api';
import { isSignedIn } from '@/lib/session';
import type { DatabaseInstance, RestoreJob } from '@/lib/types';

/**
 * Overview: counts from the API, and nothing else.
 *
 * Every number on this page comes from a request the API answered. When it does
 * not answer, the page says that instead of showing a zero, because a zero is a
 * claim about the platform and an outage is not.
 */
export default async function OverviewPage() {
  if (!(await isSignedIn())) redirect('/login');

  let instances: DatabaseInstance[] = [];
  let restores: RestoreJob[] = [];
  let error: string | null = null;
  try {
    [instances, restores] = await Promise.all([
      sessionFetch<DatabaseInstance[]>('/v1/database-instances'),
      sessionFetch<RestoreJob[]>('/v1/restores'),
    ]);
  } catch (caught) {
    error = caught instanceof ApiError ? caught.message : 'the API could not be reached';
  }

  if (error) {
    return (
      <section className="rounded border border-bad/40 bg-panel p-6">
        <h1 className="text-lg font-semibold">Could not load the overview</h1>
        <p className="mt-2 text-sm text-muted">{error}</p>
        <p className="mt-4 text-sm text-muted">
          Nothing on this page is cached or estimated. Reload when the API is reachable.
        </p>
      </section>
    );
  }

  const active = restores.filter(
    (job) => !['READY', 'FAILED', 'REJECTED'].includes(job.status),
  ).length;

  return (
    <div className="space-y-8">
      <h1 className="text-xl font-semibold">Overview</h1>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <Panel label="Database instances" value={instances.length} href="/instances" />
        <Panel label="Restores in flight" value={active} href="/restores" />
        <Panel label="Restores recorded" value={restores.length} href="/restores" />
      </div>
      {instances.length === 0 ? (
        <p className="text-sm text-muted">
          No database instances are registered yet. Register one through the API (
          <code>POST /v1/database-instances</code>) and it appears here.
        </p>
      ) : null}
    </div>
  );
}

function Panel({ label, value, href }: { label: string; value: number; href: string }) {
  return (
    <Link href={href} className="rounded border border-line bg-panel p-5 hover:border-muted">
      <div className="text-sm text-muted">{label}</div>
      <div className="mt-1 text-3xl font-semibold tabular-nums">{value}</div>
    </Link>
  );
}
