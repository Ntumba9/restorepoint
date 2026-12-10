/**
 * TLS behaviour for connections to registered customer databases.
 *
 * The point of these checks is the failure path: before this module, every
 * call site hardcoded `rejectUnauthorized: false`, so an instance registered
 * with sslMode=verify-full was connected to without verifying anything. The
 * handshake tests below start a real TLS server with a self-signed certificate
 * and assert that verify-full refuses it while require accepts it, which is
 * the libpq behaviour the pg_dump and pg_restore paths already follow.
 */
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer, connect, type Server } from 'node:tls';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildTargetSsl, loadTargetCa, pgSslEnv } from '../src/target-tls';

/**
 * The certificate is generated for this run rather than committed.
 *
 * It was a checked-in fixture until a secret scanner flagged it, correctly: a
 * private key in the repository is one careless copy away from being trusted,
 * and "it is only a test key" stops being true the moment someone reuses it.
 * Generating it keeps every assertion below identical and keeps the key out of
 * the tree. openssl is required, and is present in CI and on the dev machines.
 */
const CERT_DIR = mkdtempSync(join(tmpdir(), 'rp-target-tls-'));
process.on('exit', () => rmSync(CERT_DIR, { recursive: true, force: true }));
const KEY_PATH = join(CERT_DIR, 'self-signed-key.pem');
const CERT_PATH = join(CERT_DIR, 'self-signed-cert.pem');
execFileSync(
  'openssl',
  [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    KEY_PATH,
    '-out',
    CERT_PATH,
    '-days',
    '3650',
    '-subj',
    '/CN=restorepoint-test.invalid',
    '-addext',
    'subjectAltName=DNS:restorepoint-test.invalid',
  ],
  { stdio: 'pipe' },
);
const CERT = readFileSync(CERT_PATH, 'utf8');
const KEY = readFileSync(KEY_PATH, 'utf8');

test('disable means no TLS at all', () => {
  assert.equal(buildTargetSsl('disable'), false);
});

test('require encrypts without verifying, matching libpq', () => {
  const ssl = buildTargetSsl('require');
  assert.notEqual(ssl, false);
  assert.equal(typeof ssl === 'object' && ssl.rejectUnauthorized, false);
});

test('verify-full verifies against the system roots when no CA is configured', () => {
  const ssl = buildTargetSsl('verify-full');
  assert.notEqual(ssl, false);
  assert.equal(typeof ssl === 'object' && ssl.rejectUnauthorized, true);
  assert.equal(typeof ssl === 'object' && ssl.ca, undefined);
});

test('verify-full uses the configured CA bundle', () => {
  const ssl = buildTargetSsl('verify-full', CERT);
  assert.notEqual(ssl, false);
  assert.equal(typeof ssl === 'object' && ssl.ca, CERT);
});

test('loadTargetCa returns undefined when unset and throws on a non-PEM file', () => {
  assert.equal(loadTargetCa(undefined), undefined);
  assert.equal(loadTargetCa(''), undefined);
  assert.throws(() => loadTargetCa(KEY_PATH), /does not contain a PEM certificate/);
});

test('loadTargetCa reads a PEM bundle and caches it per path', () => {
  const pem = loadTargetCa(CERT_PATH);
  assert.equal(pem, CERT);
});

test('pg_dump env passes a root certificate only for verify-full', () => {
  assert.deepEqual(pgSslEnv('verify-full', '/etc/rp/ca.pem'), {
    PGSSLMODE: 'verify-full',
    PGSSLROOTCERT: '/etc/rp/ca.pem',
  });
  assert.deepEqual(pgSslEnv('require', '/etc/rp/ca.pem'), { PGSSLMODE: 'require' });
  assert.deepEqual(pgSslEnv('disable', undefined), { PGSSLMODE: 'disable' });
});

function withServer(fn: (port: number) => Promise<void>): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const server: Server = createServer({ cert: CERT, key: KEY }, (socket) => {
      socket.end();
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close();
        reject(new Error('no port'));
        return;
      }
      fn(address.port)
        .then(() => server.close(() => resolve()))
        .catch((error: unknown) => server.close(() => reject(error)));
    });
  });
}

test('verify-full rejects a self-signed certificate (failure path)', async () => {
  await withServer(async (port) => {
    const ssl = buildTargetSsl('verify-full');
    assert.notEqual(ssl, false);
    const error = await new Promise<Error | null>((resolve) => {
      const socket = connect(
        { host: '127.0.0.1', port, servername: 'restorepoint-test.invalid', ...ssl },
        () => {
          socket.destroy();
          resolve(null);
        },
      );
      socket.on('error', (err: Error) => resolve(err));
    });
    assert.notEqual(error, null, 'a self-signed certificate must not be accepted');
    assert.match(String(error), /self-signed|unable to verify|certificate/i);
  });
});

test('verify-full accepts the same server when its CA is configured', async () => {
  await withServer(async (port) => {
    const ssl = buildTargetSsl('verify-full', CERT);
    assert.notEqual(ssl, false);
    const error = await new Promise<Error | null>((resolve) => {
      const socket = connect(
        { host: '127.0.0.1', port, servername: 'restorepoint-test.invalid', ...ssl },
        () => {
          socket.destroy();
          resolve(null);
        },
      );
      socket.on('error', (err: Error) => resolve(err));
    });
    assert.equal(error, null);
  });
});

test('require accepts the same self-signed server, because it does not verify', async () => {
  await withServer(async (port) => {
    const ssl = buildTargetSsl('require');
    assert.notEqual(ssl, false);
    const error = await new Promise<Error | null>((resolve) => {
      const socket = connect(
        { host: '127.0.0.1', port, servername: 'restorepoint-test.invalid', ...ssl },
        () => {
          socket.destroy();
          resolve(null);
        },
      );
      socket.on('error', (err: Error) => resolve(err));
    });
    assert.equal(error, null);
  });
});

test('verify-full carries the registered hostname when the address is pinned', () => {
  const ssl = buildTargetSsl('verify-full', CERT, 'db.example.test');
  assert.notEqual(ssl, false);
  assert.equal(typeof ssl === 'object' && ssl.servername, 'db.example.test');
  assert.equal(typeof ssl === 'object' && ssl.rejectUnauthorized, true);
});

test('libpq gets the pinned address alongside the hostname', () => {
  assert.deepEqual(pgSslEnv('verify-full', '/etc/rp/ca.pem', '10.1.2.3'), {
    PGSSLMODE: 'verify-full',
    PGSSLROOTCERT: '/etc/rp/ca.pem',
    PGHOSTADDR: '10.1.2.3',
  });
  assert.deepEqual(pgSslEnv('require', undefined, '10.1.2.3'), {
    PGSSLMODE: 'require',
    PGHOSTADDR: '10.1.2.3',
  });
});
