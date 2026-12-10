import type { Client } from 'pg';

/**
 * Post-restore verification. A completed `pg_restore` is not a successful
 * restore: these checks decide (docs/restoration-lifecycle.md, stage 6).
 *
 * Every check is recorded, including the informational ones, so an operator
 * reading a READY restore can see what was proven and what was only reported.
 */

export interface TocObject {
  type: string;
  schema: string;
  name: string;
}

export interface PostRestoreCheck {
  method: string;
  passed: boolean;
  report: Record<string, unknown>;
}

const SYSTEM_SCHEMAS = ['pg_catalog', 'information_schema'];

/**
 * Parses `pg_restore --list` output. An entry line looks like
 * `214; 1259 16385 TABLE public ledger restorepoint`: the dump id, then the
 * catalog oid, object oid, object type, schema, name and owner.
 *
 * The type is not always one token (`TABLE DATA`, `SEQUENCE SET`,
 * `MATERIALIZED VIEW DATA`, `FK CONSTRAINT`), so the type is whatever sits
 * between the oids and the trailing schema/name/owner triple. Entries that do
 * not carry that triple (ACL and comment rows) are skipped: the checks below
 * only compare tables, indexes and sequences.
 */
export function parseArchiveToc(entries: string[]): TocObject[] {
  const objects: TocObject[] = [];
  for (const entry of entries) {
    // pg_restore writes a comment header (archive time, dbname, TOC count)
    // before the entries; those lines are not objects.
    if (entry.trimStart().startsWith(';')) continue;
    const afterId = entry.includes('; ') ? entry.slice(entry.indexOf('; ') + 2) : entry;
    const tokens = afterId.split(/\s+/).filter((token) => token.length > 0);
    if (tokens.length < 6) continue;
    const type = tokens.slice(2, -3).join(' ');
    const schema = tokens[tokens.length - 3];
    const name = tokens[tokens.length - 2];
    if (!type || !schema || !name) continue;
    objects.push({ type, schema, name });
  }
  return objects;
}

function quoteIdent(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

interface TableRef {
  schema: string;
  name: string;
}

async function listTables(client: Client): Promise<TableRef[]> {
  const result = await client.query<{ table_schema: string; table_name: string }>(
    `SELECT table_schema, table_name FROM information_schema.tables
     WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
       AND table_type = 'BASE TABLE'
     ORDER BY table_schema, table_name`,
  );
  return result.rows.map((row) => ({ schema: row.table_schema, name: row.table_name }));
}

async function schemaIntegrity(client: Client, toc: TocObject[]): Promise<PostRestoreCheck> {
  const expectedTables = toc.filter(
    (object) => object.type === 'TABLE' && !SYSTEM_SCHEMAS.includes(object.schema),
  );
  const expectedIndexes = toc.filter(
    (object) => object.type === 'INDEX' && !SYSTEM_SCHEMAS.includes(object.schema),
  );
  const expectedSequences = toc.filter(
    (object) => object.type === 'SEQUENCE' && !SYSTEM_SCHEMAS.includes(object.schema),
  );

  const actualTables = await listTables(client);
  const actualTableKeys = new Set(actualTables.map((table) => `${table.schema}.${table.name}`));
  const missingTables = expectedTables
    .map((object) => `${object.schema}.${object.name}`)
    .filter((key) => !actualTableKeys.has(key));

  const indexResult = await client.query<{ schemaname: string; indexname: string }>(
    `SELECT schemaname, indexname FROM pg_indexes
     WHERE schemaname NOT IN ('pg_catalog', 'information_schema')`,
  );
  const actualIndexKeys = new Set(
    indexResult.rows.map((row) => `${row.schemaname}.${row.indexname}`),
  );
  const missingIndexes = expectedIndexes
    .map((object) => `${object.schema}.${object.name}`)
    .filter((key) => !actualIndexKeys.has(key));

  const sequenceResult = await client.query<{ sequence_schema: string; sequence_name: string }>(
    `SELECT sequence_schema, sequence_name FROM information_schema.sequences
     WHERE sequence_schema NOT IN ('pg_catalog', 'information_schema')`,
  );
  const actualSequenceKeys = new Set(
    sequenceResult.rows.map((row) => `${row.sequence_schema}.${row.sequence_name}`),
  );
  const missingSequences = expectedSequences
    .map((object) => `${object.schema}.${object.name}`)
    .filter((key) => !actualSequenceKeys.has(key));

  const passed =
    missingTables.length === 0 && missingIndexes.length === 0 && missingSequences.length === 0;

  return {
    method: 'SCHEMA_INTEGRITY',
    passed,
    report: {
      expectedTables: expectedTables.length,
      restoredTables: actualTables.length,
      missingTables,
      expectedIndexes: expectedIndexes.length,
      missingIndexes,
      expectedSequences: expectedSequences.length,
      missingSequences,
    },
  };
}

async function rowCounts(client: Client, tables: TableRef[]): Promise<PostRestoreCheck> {
  const counts: Record<string, number> = {};
  const failures: string[] = [];
  for (const table of tables) {
    try {
      const result = await client.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ${quoteIdent(table.schema)}.${quoteIdent(table.name)}`,
      );
      counts[`${table.schema}.${table.name}`] = Number(result.rows[0]?.n ?? 0);
    } catch (error) {
      failures.push(
        `${table.schema}.${table.name}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return {
    method: 'ROW_COUNTS',
    passed: failures.length === 0,
    // No dump-time baseline exists yet (the archive records no row counts), so
    // these are recorded for the operator, not compared. Labelled as such
    // rather than presented as a comparison that did not happen.
    report: { compared: false, reason: 'no dump-time baseline in the archive', counts, failures },
  };
}

async function smokeQueries(client: Client, tables: TableRef[]): Promise<PostRestoreCheck> {
  const failures: string[] = [];
  for (const table of tables) {
    try {
      await client.query(
        `SELECT 1 FROM ${quoteIdent(table.schema)}.${quoteIdent(table.name)} LIMIT 1`,
      );
    } catch (error) {
      failures.push(
        `${table.schema}.${table.name}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return {
    method: 'SMOKE_QUERIES',
    passed: failures.length === 0,
    report: { queried: tables.length, failures },
  };
}

async function freshness(client: Client): Promise<PostRestoreCheck> {
  const columns = await client.query<{
    table_schema: string;
    table_name: string;
    column_name: string;
  }>(
    `SELECT table_schema, table_name, column_name FROM information_schema.columns
     WHERE data_type IN ('timestamp without time zone', 'timestamp with time zone', 'date')
       AND table_schema NOT IN ('pg_catalog', 'information_schema')
     ORDER BY table_schema, table_name, column_name
     LIMIT 20`,
  );
  const newest: Record<string, string | null> = {};
  const failures: string[] = [];
  for (const column of columns.rows) {
    const key = `${column.table_schema}.${column.table_name}.${column.column_name}`;
    try {
      const result = await client.query<{ newest: string | null }>(
        `SELECT max(${quoteIdent(column.column_name)})::text AS newest
         FROM ${quoteIdent(column.table_schema)}.${quoteIdent(column.table_name)}`,
      );
      newest[key] = result.rows[0]?.newest ?? null;
    } catch (error) {
      failures.push(`${key}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return {
    // Reported, never enforced: a restore of an old backup legitimately has
    // old timestamps, so a stale max is information for the operator.
    method: 'FRESHNESS',
    passed: failures.length === 0,
    report: { enforced: false, newestTimestampPerColumn: newest, failures },
  };
}

/** Runs every post-restore check against the restored database. */
export async function runPostRestoreChecks(
  client: Client,
  toc: TocObject[],
): Promise<PostRestoreCheck[]> {
  const tables = await listTables(client);
  const checks: PostRestoreCheck[] = [];
  checks.push(await schemaIntegrity(client, toc));
  checks.push(await rowCounts(client, tables));
  checks.push(await smokeQueries(client, tables));
  checks.push(await freshness(client));
  return checks;
}
