import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseArchiveToc } from '../../src/restore/post-checks.js';

/**
 * Unit tests for the `pg_restore --list` parser that drives the post-restore
 * schema-integrity check (apps/worker/src/restore/post-checks.ts). The entries
 * below are the shapes pg_restore emits, including the multi-word object types
 * that a naive split on whitespace gets wrong.
 */
describe('parseArchiveToc', () => {
  it('parses table, table data, index, sequence and materialized view entries', () => {
    const toc = parseArchiveToc([
      '214; 1259 16385 TABLE public ledger restorepoint',
      '215; 1259 16386 TABLE DATA public ledger restorepoint',
      '216; 1259 16387 INDEX public ledger_pkey restorepoint',
      '217; 0 0 SEQUENCE SET public ledger_id_seq restorepoint',
      '218; 1259 16388 MATERIALIZED VIEW DATA public daily_totals restorepoint',
    ]);

    assert.deepEqual(toc, [
      { type: 'TABLE', schema: 'public', name: 'ledger' },
      { type: 'TABLE DATA', schema: 'public', name: 'ledger' },
      { type: 'INDEX', schema: 'public', name: 'ledger_pkey' },
      { type: 'SEQUENCE SET', schema: 'public', name: 'ledger_id_seq' },
      { type: 'MATERIALIZED VIEW DATA', schema: 'public', name: 'daily_totals' },
    ]);
  });

  it('skips the comment and header lines pg_restore writes to stdout', () => {
    const toc = parseArchiveToc([
      ';',
      '; Archive created at 2026-12-10 10:00:00 UTC',
      ';     dbname: restorepoint',
      ';     TOC Entries: 12',
      '214; 1259 16385 TABLE public ledger restorepoint',
    ]);

    assert.deepEqual(toc, [{ type: 'TABLE', schema: 'public', name: 'ledger' }]);
  });

  it('skips entries too short to carry a type, schema and name', () => {
    assert.deepEqual(parseArchiveToc(['', '   ', '214; 1259 16385 TABLE']), []);
  });

  it('handles a schemaless entry without inventing a name', () => {
    assert.deepEqual(parseArchiveToc(['219; 0 0 DATABASE - restorepoint restorepoint']), [
      { type: 'DATABASE', schema: '-', name: 'restorepoint' },
    ]);
  });
});
