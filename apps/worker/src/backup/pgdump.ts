import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { pgSslEnv } from '@restorepoint/database';

export class PgDumpFailed extends Error {
  override name = 'PgDumpFailed';
  constructor(
    public readonly exitCode: number | null,
    stderrTail: string,
  ) {
    super(`pg_dump exited with code ${exitCode}: ${stderrTail}`);
  }
}

export class PgDumpVersionMismatch extends Error {
  override name = 'PgDumpVersionMismatch';
}

export interface PgDumpTarget {
  host: string;
  port: number;
  username: string;
  password: string;
  databaseName: string;
  sslMode: string;
  /** Path to a PEM bundle for verify-full; passed to libpq as PGSSLROOTCERT. */
  caPath?: string;
}

/**
 * Reads the major version of a pg_dump binary (`pg_dump (PostgreSQL) 19.0 ...`).
 */
export async function pgDumpMajorVersion(pgDumpBin: string): Promise<number> {
  const child = spawn(pgDumpBin, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
  const [code] = await once(child, 'close');
  if (code !== 0) throw new PgDumpFailed(code as number | null, 'pg_dump --version failed');
  const match = /PostgreSQL\)?\s+(\d+)(\.\d+)?/.exec(out.trim());
  if (!match) throw new PgDumpVersionMismatch(`cannot parse pg_dump version from: ${out.trim()}`);
  return Number(match[1]);
}

/**
 * Streams a pg_dump custom-format archive of the target database as an async
 * iterable of stdout chunks. The password is passed via PGPASSWORD in the
 * child environment only: never on the command line (visible in ps), never
 * logged, never written to disk. Throws PgDumpFailed on a non-zero exit with
 * the tail of stderr (pg_dump never prints the password to stderr).
 */
export async function* streamPgDump(
  pgDumpBin: string,
  target: PgDumpTarget,
): AsyncIterable<Uint8Array> {
  const args = [
    '--format=custom',
    '--no-password',
    `--host=${target.host}`,
    `--port=${String(target.port)}`,
    `--username=${target.username}`,
    `--dbname=${target.databaseName}`,
  ];
  const child = spawn(pgDumpBin, args, {
    env: {
      ...process.env,
      PGPASSWORD: target.password,
      ...pgSslEnv(target.sslMode, target.caPath),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderrTail = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
  });

  let streamError: unknown;
  child.on('error', (error) => {
    streamError = error;
  });

  let iterationError: unknown;
  try {
    for await (const chunk of child.stdout) {
      yield chunk as Uint8Array;
    }
  } catch (error) {
    iterationError = error;
  }
  const [exitCode] = (await once(child, 'close')) as [number | null];
  if (streamError) throw streamError;
  if (iterationError) throw iterationError;
  if (exitCode !== 0) throw new PgDumpFailed(exitCode, stderrTail.trim());
}
