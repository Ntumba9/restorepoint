import Link from 'next/link';
import { redirect } from 'next/navigation';
import { ApiError, sessionFetch } from '@/lib/api';
import { isSignedIn } from '@/lib/session';
import type { DatabaseInstance } from '@/lib/types';

export default async function InstancesPage() {
  if (!(await isSignedIn())) redirect('/login');

  let instances: DatabaseInstance[] = [];
  let error: string | null = null;
  try {
    instances = await sessionFetch<DatabaseInstance[]>('/v1/database-instances');
  } catch (caught) {
    error = caught instanceof ApiError ? caught.message : 'the API could not be reached';
  }

  return (
    <div className="space-y-6">
      <h1 className="text-xl font-semibold">Database instances</h1>
      {error ? (
        <p className="rounded border border-bad/40 bg-panel p-4 text-sm text-bad">{error}</p>
      ) : instances.length === 0 ? (
        <p className="rounded border border-line bg-panel p-4 text-sm text-muted">
          No instances are registered in this organisation yet.
        </p>
      ) : (
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="border-b border-line text-left text-muted">
              <th className="py-2">Name</th>
              <th className="py-2">Environment</th>
              <th className="py-2">Host</th>
              <th className="py-2">Status</th>
              <th className="py-2">Last check</th>
            </tr>
          </thead>
          <tbody>
            {instances.map((instance) => (
              <tr key={instance.id} className="border-b border-line/60">
                <td className="py-2">
                  <Link href={`/instances/${instance.id}`} className="hover:underline">
                    {instance.name}
                  </Link>
                </td>
                <td className="py-2 text-muted">{instance.environmentTag}</td>
                <td className="py-2 text-muted">
                  {instance.host}:{instance.port}/{instance.databaseName}
                </td>
                <td className="py-2">
                  <span
                    className={
                      instance.status === 'ACTIVE'
                        ? 'text-ok'
                        : instance.status === 'UNREACHABLE'
                          ? 'text-bad'
                          : 'text-warn'
                    }
                  >
                    {instance.status}
                  </span>
                </td>
                <td className="py-2 text-muted">
                  {instance.lastConnectionCheckAt
                    ? new Date(instance.lastConnectionCheckAt).toLocaleString()
                    : 'never'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
