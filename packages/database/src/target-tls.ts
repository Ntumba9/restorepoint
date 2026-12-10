import { readFileSync } from 'node:fs';

/**
 * TLS settings for connections to registered customer databases (as opposed to
 * the platform database, which is configured through DATABASE_URL).
 *
 * The mapping follows libpq, so the Node clients behave the same way as the
 * pg_dump and pg_restore child processes they run beside:
 *
 *   disable      no TLS at all
 *   require      TLS, encrypted but the server certificate is NOT verified
 *                (libpq `require` does not verify either)
 *   verify-full  TLS with the server certificate verified against the
 *                configured CA (or the system roots) and the hostname checked
 *
 * Before this module existed every call site hardcoded
 * `{ rejectUnauthorized: false }`, so a user who selected verify-full got no
 * verification at all and no warning.
 */
export type TargetSslMode = 'disable' | 'require' | 'verify-full';

export interface TargetSslOptions {
  rejectUnauthorized: boolean;
  ca?: string;
  servername?: string;
}

export function buildTargetSsl(
  sslMode: string,
  caPem?: string,
  servername?: string,
): false | TargetSslOptions {
  if (sslMode === 'disable') return false;
  // The connection is opened against a pinned address, so the registered
  // hostname has to be supplied explicitly for the certificate to be checked
  // against it rather than against the address.
  const name = servername === undefined ? {} : { servername };
  if (sslMode === 'verify-full') {
    // With no explicit CA the client verifies against the system trust store.
    return caPem === undefined
      ? { rejectUnauthorized: true, ...name }
      : { rejectUnauthorized: true, ca: caPem, ...name };
  }
  // 'require' and anything unrecognised: encrypt without verifying, which is
  // the libpq meaning of require. Registration validates sslMode, so the
  // fallback only covers rows written before that validation existed.
  return { rejectUnauthorized: false, ...name };
}

let cachedCa: { path: string; pem: string } | undefined;

/**
 * Reads the CA bundle configured for customer databases, once per process.
 * A configured path that cannot be read is a hard failure: silently falling
 * back to the system roots would turn a broken mount into unverified TLS.
 */
export function loadTargetCa(path: string | undefined): string | undefined {
  if (path === undefined || path === '') return undefined;
  if (cachedCa !== undefined && cachedCa.path === path) return cachedCa.pem;
  const pem = readFileSync(path, 'utf8');
  if (!pem.includes('BEGIN CERTIFICATE')) {
    throw new Error(`TARGET_CA_PEM_PATH does not contain a PEM certificate: ${path}`);
  }
  cachedCa = { path, pem };
  return pem;
}

/**
 * Environment additions for pg_dump and pg_restore. PGSSLMODE alone is not
 * enough for verify-full: without PGSSLROOTCERT libpq looks for
 * ~/.postgresql/root.crt and fails, so a configured CA must be passed too.
 */
export function pgSslEnv(
  sslMode: string,
  caPath: string | undefined,
  address?: string,
): Record<string, string> {
  const env: Record<string, string> = { PGSSLMODE: sslMode };
  if (caPath !== undefined && caPath !== '' && sslMode === 'verify-full') {
    env.PGSSLROOTCERT = caPath;
  }
  // libpq connects to PGHOSTADDR when it is set and still uses the --host value
  // for the certificate identity, which is the same split the Node clients use.
  if (address !== undefined && address !== '') env.PGHOSTADDR = address;
  return env;
}
