import { Client } from 'pg';
import { buildTargetSsl } from '@restorepoint/database';
import { TargetUnavailable } from './failures.js';

/** Connection details for the server that hosts restore targets. */
export interface TargetServer {
  host: string;
  port: number;
  username: string;
  password: string;
  sslMode: string;
  maintenanceDatabase: string;
  /** Pinned address; the host above stays the identity for TLS. */
  address?: string;
  /** PEM bundle for verify-full; unset means the system trust store. */
  caPem?: string;
}

export interface RestoreTarget {
  /** Name of the throwaway database the restore lands in. */
  databaseName: string;
}

export interface TargetProvisioner {
  provision(jobId: string, prefix: string): Promise<RestoreTarget>;
  drop(target: RestoreTarget): Promise<void>;
  exists(target: RestoreTarget): Promise<boolean>;
}

/** Postgres database names: lowercase, digits, underscore, max 63 bytes. */
export function targetDatabaseName(prefix: string, jobId: string): string {
  const suffix = jobId
    .replace(/[^a-z0-9]/gi, '')
    .toLowerCase()
    .slice(0, 24);
  const name = `${prefix}${suffix}`.toLowerCase().replace(/[^a-z0-9_]/g, '_');
  return name.slice(0, 63);
}

function clientFor(server: TargetServer, database: string): Client {
  return new Client({
    host: server.address ?? server.host,
    port: server.port,
    user: server.username,
    password: server.password,
    database,
    ssl: buildTargetSsl(server.sslMode, server.caPem, server.host),
    connectionTimeoutMillis: 15_000,
  });
}

/**
 * Provisions an isolated database per restore on the restore target server.
 * The source database is never touched: a restore gets its own empty database,
 * created through the maintenance connection, and it is dropped again unless
 * the job ends in a verification mismatch (where the target is preserved for
 * inspection, per docs/restoration-lifecycle.md).
 */
export class PostgresTargetProvisioner implements TargetProvisioner {
  constructor(private readonly server: TargetServer) {}

  async provision(jobId: string, prefix: string): Promise<RestoreTarget> {
    const databaseName = targetDatabaseName(prefix, jobId);
    const admin = clientFor(this.server, this.server.maintenanceDatabase);
    try {
      await admin.connect();
      // A re-driven job may find the database left behind by the crashed
      // attempt; start from a clean slate rather than restoring on top of it.
      await admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
      await admin.query(`CREATE DATABASE "${databaseName}"`);
      return { databaseName };
    } catch (error) {
      throw new TargetUnavailable(
        `could not provision ${databaseName}: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      await admin.end().catch(() => undefined);
    }
  }

  async drop(target: RestoreTarget): Promise<void> {
    const admin = clientFor(this.server, this.server.maintenanceDatabase);
    try {
      await admin.connect();
      await admin.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
         WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [target.databaseName],
      );
      await admin.query(`DROP DATABASE IF EXISTS "${target.databaseName}"`);
    } finally {
      await admin.end().catch(() => undefined);
    }
  }

  async exists(target: RestoreTarget): Promise<boolean> {
    const admin = clientFor(this.server, this.server.maintenanceDatabase);
    try {
      await admin.connect();
      const result = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [
        target.databaseName,
      ]);
      return result.rowCount === 1;
    } catch {
      return false;
    } finally {
      await admin.end().catch(() => undefined);
    }
  }

  /** Opens a connection to the restored database for post-restore checks. */
  connect(target: RestoreTarget): Client {
    return clientFor(this.server, target.databaseName);
  }
}
