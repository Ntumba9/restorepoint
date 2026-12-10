'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';

/**
 * Sign-in. The password goes to this application's own route handler, which
 * calls the API and stores the tokens in httpOnly cookies; the browser never
 * holds a token.
 */
export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const response = await fetch('/api/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      const body = (await response.json()) as { error?: string };
      if (!response.ok) {
        setError(body.error ?? `sign-in failed (${response.status})`);
        return;
      }
      router.push('/instances');
      router.refresh();
    } catch {
      setError('the dashboard could not reach its own session endpoint');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      onSubmit={submit}
      className="mx-auto max-w-sm space-y-4 rounded border border-line bg-panel p-6"
    >
      <h1 className="text-lg font-semibold">Sign in</h1>
      <label className="block text-sm">
        <span className="text-muted">Email</span>
        <input
          type="email"
          required
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          className="mt-1 w-full rounded border border-line bg-surface px-3 py-2"
        />
      </label>
      <label className="block text-sm">
        <span className="text-muted">Password</span>
        <input
          type="password"
          required
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          className="mt-1 w-full rounded border border-line bg-surface px-3 py-2"
        />
      </label>
      {error ? <p className="text-sm text-bad">{error}</p> : null}
      <button
        type="submit"
        disabled={busy}
        className="w-full rounded bg-ink px-3 py-2 text-sm font-medium text-surface disabled:opacity-60"
      >
        {busy ? 'Signing in' : 'Sign in'}
      </button>
    </form>
  );
}
