import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { pgSslEnv } from '@restorepoint/database';
import { ManagedChild } from '../process/managed-child.js';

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

/**
 * The dump was stopped because the job ran past its deadline. Distinct from a
 * dump that failed on its own: nothing is wrong with the database, the dump
 * simply did not finish in the time the platform allows.
 */
export class PgDumpAborted extends Error {
  override name = 'PgDumpAborted';
  constructor(public readonly reason: string) {
    super(`pg_dump stopped: ${reason}`);
  }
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
  /** Pinned address; libpq connects here and uses host for the certificate. */
  address?: string;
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
export interface StreamPgDumpOptions {
  signal?: AbortSignal;
  /**
   * How long pg_dump gets between SIGTERM and SIGKILL when the dump is stopped.
   * Passed in from configuration so an operator can tune it per environment.
   */
  killGraceMs?: number;
  /** Called with pg_dump's pid, for logs and for tests that watch the process. */
  onSpawn?: (pid: number) => void;
}

export async function* streamPgDump(
  pgDumpBin: string,
  target: PgDumpTarget,
  options: StreamPgDumpOptions = {},
): AsyncIterable<Uint8Array> {
  const args = [
    '--format=custom',
    '--no-password',
    `--host=${target.host}`,
    `--port=${String(target.port)}`,
    `--username=${target.username}`,
    `--dbname=${target.databaseName}`,
  ];
  // ManagedChild owns the process: its own process group, SIGTERM then SIGKILL
  // on stop, and the exit is always awaited so the child is reaped.
  const child = new ManagedChild({
    command: pgDumpBin,
    args,
    env: {
      ...process.env,
      PGPASSWORD: target.password,
      ...pgSslEnv(target.sslMode, target.caPath, target.address),
    },
    killGraceMs: options.killGraceMs ?? 5_000,
    ...(options.onSpawn ? { onSpawn: options.onSpawn } : {}),
  });

  let stderrTail = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
  });

  // A dump with no deadline can hold a worker and a half-written multipart
  // upload indefinitely. Aborting terminates the child and unblocks the
  // iteration immediately: waiting for the pipe to close would wait for the
  // child's own children too.
  let rejectAbort: ((error: Error) => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  aborted.catch(() => undefined);
  const onAbort = (): void => {
    void child.stop();
    (child.stdout as { destroy?: () => void } | null)?.destroy?.();
    rejectAbort?.(
      new PgDumpAborted(
        `deadline reached; stderr tail: ${stderrTail.trim().slice(-300) || 'none'}`,
      ),
    );
  };
  if (options.signal?.aborted === true) {
    onAbort();
  } else {
    options.signal?.addEventListener('abort', onAbort, { once: true });
  }

  let iterationError: unknown;
  const stdout = child.stdout;
  try {
    if (stdout === null) {
      // The spawn itself failed (a missing binary, for instance). The error is
      // on the exit promise; surfacing it here keeps one error path.
      await child.wait();
    } else {
      const iterator = stdout[Symbol.asyncIterator]();
      for (;;) {
        const next = await Promise.race([iterator.next(), aborted]);
        if (next.done === true) break;
        yield next.value as Uint8Array;
      }
    }
  } catch (error) {
    iterationError = error;
  }
  const exit = await Promise.race([child.wait(), aborted]);
  options.signal?.removeEventListener('abort', onAbort);
  if (iterationError) throw iterationError;
  if (exit.code !== 0) throw new PgDumpFailed(exit.code, stderrTail.trim());
}
