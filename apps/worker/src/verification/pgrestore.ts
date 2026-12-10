import { spawn } from 'node:child_process';
import { once } from 'node:events';

export class PgRestoreFailed extends Error {
  override name = 'PgRestoreFailed';
  constructor(
    public readonly exitCode: number | null,
    stderrTail: string,
  ) {
    super(`pg_restore --list exited with code ${exitCode}: ${stderrTail}`);
  }
}

export interface ArchiveListing {
  /** Real table-of-contents entries (pg_restore's own comment lines excluded). */
  entries: string[];
  /** Every non-empty output line, comments included. */
  lineCount: number;
}

/**
 * Streams an archive's bytes into `pg_restore --list` over stdin and returns
 * its table of contents. Streaming matters: the artifact never has to sit in
 * memory or on the worker's disk to be structurally validated.
 *
 * pg_restore rejects a non-archive early and closes stdin, so a write can
 * fail with EPIPE while the real error is the exit code; the exit code wins.
 */
export async function listArchive(
  pgRestoreBin: string,
  body: AsyncIterable<Uint8Array>,
): Promise<ArchiveListing> {
  const child = spawn(pgRestoreBin, ['--list'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-2000);
  });
  // EPIPE is expected when the archive is rejected mid-stream: pg_restore
  // stops reading and exits, and the exit code (not the broken pipe) is the
  // real result. Track that instead of letting it reject the write loop.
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
  if (exitCode !== 0) throw new PgRestoreFailed(exitCode, stderr.trim());

  const lines = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return { entries: lines.filter((line) => !line.startsWith(';')), lineCount: lines.length };
}
