import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { pgSslEnv } from '@restorepoint/database';
import { RestoreError } from './failures.js';

export interface RestoreConnection {
  host: string;
  port: number;
  username: string;
  password: string;
  databaseName: string;
  sslMode: string;
  /** Path to a PEM bundle for verify-full; passed to libpq as PGSSLROOTCERT. */
  caPath?: string;
  /** Pinned address; libpq connects here and uses host for the certificate. */
  address?: string;
}

export interface RestoreResult {
  stderrTail: string;
}

/**
 * Runs `pg_restore` into the isolated target, streaming the archive from an
 * async iterable so the artifact never has to be buffered in memory.
 *
 * `--clean --if-exists` makes the restore idempotent against a target that
 * already holds objects (a re-driven attempt), `--no-owner --no-privileges`
 * keeps the restore independent of the source's roles, which do not exist on
 * the restore server. The password travels in the child environment only,
 * never on the command line.
 *
 * pg_restore can close stdin early on a fatal error, so a write failure with
 * EPIPE is expected; the exit code is the result.
 */
export async function restoreArchive(
  pgRestoreBin: string,
  connection: RestoreConnection,
  body: AsyncIterable<Uint8Array>,
): Promise<RestoreResult> {
  const args = [
    '--format=custom',
    '--clean',
    '--if-exists',
    '--no-owner',
    '--no-privileges',
    '--no-password',
    `--host=${connection.host}`,
    `--port=${String(connection.port)}`,
    `--username=${connection.username}`,
    `--dbname=${connection.databaseName}`,
  ];
  const child = spawn(pgRestoreBin, args, {
    env: {
      ...process.env,
      PGPASSWORD: connection.password,
      ...pgSslEnv(connection.sslMode, connection.caPath, connection.address),
    },
    stdio: ['pipe', 'ignore', 'pipe'],
  });

  let stderrTail = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4000);
  });

  let stdinClosed = false;
  child.stdin.on('error', () => {
    stdinClosed = true;
  });
  child.stdin.on('close', () => {
    stdinClosed = true;
  });

  const closed = once(child, 'close') as Promise<[number | null]>;
  for await (const chunk of body) {
    if (stdinClosed) break;
    if (!child.stdin.write(chunk)) {
      await new Promise<void>((resolve) => {
        const done = () => {
          child.stdin.off('drain', done);
          child.stdin.off('close', done);
          resolve();
        };
        child.stdin.once('drain', done);
        child.stdin.once('close', done);
      });
    }
  }
  if (!stdinClosed) child.stdin.end();

  const [exitCode] = await closed;
  if (exitCode !== 0) {
    // stderr from pg_restore names objects and SQL, never the password.
    throw new RestoreError(`pg_restore exited with code ${exitCode}: ${stderrTail.trim()}`);
  }
  return { stderrTail: stderrTail.trim() };
}
