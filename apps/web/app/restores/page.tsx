import { redirect } from 'next/navigation';
import { ApiError, sessionFetch } from '@/lib/api';
import { isSignedIn } from '@/lib/session';
import type { RestoreJob } from '@/lib/types';

const TERMINAL = new Set(['READY', 'FAILED', 'REJECTED']);

export default async function RestoresPage() {
  if (!(await isSignedIn())) redirect('/login');

  let restores: RestoreJob[] = [];
  let error: string | null = null;
  try {
    restores = await sessionFetch<RestoreJob[]>('/v1/restores');
  } catch (caught) {
    error = caught instanceof ApiError ? caught.message : 'the API could not be reached';
  }

  return (
    <div className="space-y-6">
      <h1 className="text-xl font-semibold">Restores</h1>
      {error ? (
        <p className="rounded border border-bad/40 bg-panel p-4 text-sm text-bad">{error}</p>
      ) : restores.length === 0 ? (
        <p className="rounded border border-line bg-panel p-4 text-sm text-muted">
          No restores have been requested in this organisation.
        </p>
      ) : (
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="border-b border-line text-left text-muted">
              <th className="py-2">Requested</th>
              <th className="py-2">Status</th>
              <th className="py-2">Target</th>
              <th className="py-2">RTO</th>
            </tr>
          </thead>
          <tbody>
            {restores.map((job) => (
              <tr key={job.id} className="border-b border-line/60">
                <td className="py-2 text-muted">{new Date(job.requestedAt).toLocaleString()}</td>
                <td className="py-2">
                  <span className={TERMINAL.has(job.status) ? 'text-muted' : 'text-warn'}>
                    {job.status}
                  </span>
                </td>
                <td className="py-2 text-muted">{job.targetDescription}</td>
                <td className="py-2 text-muted">
                  {job.rtoActualMinutes !== null
                    ? `${job.rtoActualMinutes}m${job.rtoTargetMinutes !== null ? ` / ${job.rtoTargetMinutes}m target` : ''}`
                    : job.rtoTargetMinutes !== null
                      ? `target ${job.rtoTargetMinutes}m`
                      : 'not measured'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
