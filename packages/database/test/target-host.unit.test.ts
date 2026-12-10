/**
 * Registered-host policy: the addresses a customer database may not resolve to.
 *
 * These are the failure paths that matter. Before the policy existed, a
 * registration could point at the loopback interface, the cloud metadata
 * endpoint or the platform's own database, and the connection check would
 * happily dial it.
 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  assertTargetHostAllowed,
  checkAddress,
  resolveTargetHost,
  TargetHostRejected,
} from '../src/target-host';

test('loopback is refused by default and allowed for a local database on request', () => {
  assert.match(String(checkAddress('127.0.0.1')), /loopback/);
  assert.match(String(checkAddress('127.10.0.1')), /loopback/);
  assert.match(String(checkAddress('::1')), /loopback/);
  assert.match(String(checkAddress('::ffff:127.0.0.1')), /loopback/);
  assert.equal(checkAddress('127.0.0.1', { allowPrivate: true }), null);
  assert.equal(checkAddress('::1', { allowPrivate: true }), null);
});

test('link-local and metadata addresses are refused even when private hosts are allowed', () => {
  for (const address of ['169.254.169.254', '169.254.170.2', 'fe80::1', '224.0.0.1']) {
    assert.notEqual(checkAddress(address), null, address);
    assert.notEqual(checkAddress(address, { allowPrivate: true }), null, address);
  }
});

test('private ranges are refused by default and allowed only on request', () => {
  for (const address of ['10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.5', '100.64.0.1']) {
    assert.notEqual(checkAddress(address), null, `${address} must be refused`);
    assert.equal(checkAddress(address, { allowPrivate: true }), null, `${address} must be allowed`);
  }
  assert.match(String(checkAddress('fd00::1')), /unique-local/);
  assert.equal(checkAddress('fd00::1', { allowPrivate: true }), null);
});

test('public addresses are allowed', () => {
  assert.equal(checkAddress('8.8.8.8'), null);
  assert.equal(checkAddress('172.32.0.1'), null);
  assert.equal(checkAddress('2001:db8::1'), null);
});

test('a refused literal host never reaches the resolver', async () => {
  await assert.rejects(
    () => assertTargetHostAllowed('169.254.170.2'),
    (error: unknown) => error instanceof TargetHostRejected,
  );
  await assert.rejects(() => assertTargetHostAllowed('10.0.0.5'), TargetHostRejected);
});

test('a hostname that resolves to loopback is refused by default', async () => {
  await assert.rejects(() => assertTargetHostAllowed('localhost'), TargetHostRejected);
  await assertTargetHostAllowed('localhost', { allowPrivate: true });
});

test('a hostname that does not resolve is refused', async () => {
  await assert.rejects(() => assertTargetHostAllowed('no-such-host.invalid'), /does not resolve/);
});

test('malformed hosts are refused before any lookup', async () => {
  for (const host of [
    '',
    ' ',
    'bad host',
    'http://db.example.com',
    'db.example.com/path',
    'a'.repeat(254),
  ]) {
    await assert.rejects(() => assertTargetHostAllowed(host), TargetHostRejected, host);
  }
});

test('an allowed literal passes and private hosts pass when the deployment opts in', async () => {
  await assertTargetHostAllowed('8.8.8.8');
  await assertTargetHostAllowed('10.0.0.5', { allowPrivate: true });
  await assertTargetHostAllowed('127.0.0.1', { allowPrivate: true });
});

test('resolution returns the address to pin, not just a verdict', async () => {
  const pinned = await resolveTargetHost('localhost', { allowPrivate: true });
  assert.equal(pinned.host, 'localhost', 'the registered host stays the TLS identity');
  assert.ok(['127.0.0.1', '::1'].includes(pinned.address), pinned.address);

  const literal = await resolveTargetHost('8.8.8.8');
  assert.deepEqual(literal, { host: '8.8.8.8', address: '8.8.8.8' });
});

test('a refused host resolves to nothing', async () => {
  await assert.rejects(() => resolveTargetHost('169.254.169.254'), TargetHostRejected);
  await assert.rejects(() => resolveTargetHost('127.0.0.1'), TargetHostRejected);
});
