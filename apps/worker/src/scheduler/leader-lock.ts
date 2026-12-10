import { Client } from 'pg';

/**
 * One scheduler across a worker fleet, elected in the database.
 *
 * Every worker task runs the same loop. Each one asks Postgres for the same
 * advisory lock; exactly one gets it and becomes the leader, the rest sit
 * idle and keep asking. The lock is held by the leader's own connection, so a
 * leader that dies releases it the moment its socket closes and another task
 * takes over within one poll interval.
 *
 * The key is derived from a name with FNV-1a rather than written down as a
 * magic number, and it is split into two int4 halves because that is the
 * advisory-lock form Postgres takes without a bigint cast.
 */
export interface LeaderLock {
  /** Idempotent. Unlocks and closes the dedicated connection. */
  release(): Promise<void>;
}

export interface LeaderLockOptions {
  connectionString: string;
  /** Lock namespace, so another feature can use the same mechanism safely. */
  name?: string;
  /** Called if the holding connection drops: leadership is gone at that point. */
  onLost?: () => void;
}

export function leaderLockKey(name = 'restorepoint:scheduler'): [number, number] {
  let first = 0x811c9dc5;
  let second = 0x01000193;
  for (const character of name) {
    const code = character.charCodeAt(0);
    first = Math.imul(first ^ code, 16_777_619) >>> 0;
    second = Math.imul(second + code, 2_246_822_519) >>> 0;
  }
  return [first & 0x7fffffff, second & 0x7fffffff];
}

/**
 * Tries to become the leader. Returns null when another process holds the lock
 * or the database cannot be reached: either way, this process does not lead.
 */
export async function tryAcquireLeaderLock(options: LeaderLockOptions): Promise<LeaderLock | null> {
  const [first, second] = leaderLockKey(options.name);
  const client = new Client({ connectionString: options.connectionString });
  try {
    await client.connect();
  } catch {
    return null;
  }

  let released = false;
  const lose = (): void => {
    if (released) return;
    released = true;
    options.onLost?.();
  };
  client.on('error', lose);
  client.on('end', lose);

  try {
    const result = await client.query<{ ok: boolean }>(
      'SELECT pg_try_advisory_lock($1, $2) AS ok',
      [first, second],
    );
    if (result.rows[0]?.ok !== true) {
      released = true;
      await client.end().catch(() => undefined);
      return null;
    }
  } catch {
    released = true;
    await client.end().catch(() => undefined);
    return null;
  }

  return {
    async release() {
      if (released) return;
      released = true;
      // Unlock before closing so the lock is free immediately rather than when
      // the server notices the socket went away.
      await client
        .query('SELECT pg_advisory_unlock($1, $2)', [first, second])
        .catch(() => undefined);
      await client.end().catch(() => undefined);
    },
  };
}
