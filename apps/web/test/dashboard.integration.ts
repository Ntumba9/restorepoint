/**
 * The dashboard against a real API.
 *
 * No mocks and no fixtures: an embedded PostgreSQL with the real migrations, the
 * real API process, the real Next.js server, and HTTP requests against the pages
 * as a browser would make them. What it proves is the part that breaks quietly:
 * that the dashboard signs in through its own route handler, that the session
 * cookie is what lets it read, that a page with no rows says so, that a page
 * with rows shows the rows the API returned, and that a missing resource is
 * reported rather than rendered as an empty page.
 *
 * Run with: npx tsx apps/web/test/dashboard.integration.ts
 * (needs `npm run build` first: the API and the dashboard both run from their
 * build output, which is what the containers run)
 */
import EmbeddedPostgres from 'embedded-postgres';
import { spawn, type ChildProcess } from 'node:child_process';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

const ROOT = join(__dirname, '..', '..', '..');
const PG_PORT = 55503;
const API_PORT = 3997;
const WEB_PORT = 3996;

function waitFor(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = async (): Promise<void> => {
      try {
        await fetch(url);
        resolve();
      } catch (error) {
        if (Date.now() > deadline) {
          reject(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        setTimeout(() => void attempt(), 250);
      }
    };
    void attempt();
  });
}

async function main(): Promise<void> {
  rmSync('/tmp/rp-pgdata-dashboard', { recursive: true, force: true });
  const pg = new EmbeddedPostgres({
    databaseDir: '/tmp/rp-pgdata-dashboard',
    user: 'restorepoint',
    password: 'restorepoint',
    port: PG_PORT,
  });
  await pg.initialise();
  await pg.start();

  const databaseUrl = `postgresql://restorepoint:restorepoint@localhost:${PG_PORT}/postgres`;
  const admin = new Client({ connectionString: databaseUrl });
  await admin.connect();
  const migrationsDir = join(ROOT, 'packages/database/prisma/migrations');
  for (const file of readdirSync(migrationsDir).sort()) {
    await admin.query(readFileSync(join(migrationsDir, file), 'utf8'));
  }

  const api: ChildProcess = spawn('node', [join(ROOT, 'apps/api/dist/main.js')], {
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      JWT_SECRET: 'integration-test-secret-integration-test-secret',
      API_PORT: String(API_PORT),
      AWS_DRIVER: 'fake',
      // The instance registered below is the embedded PostgreSQL this test
      // already runs, so the connection check is real and the row lands ACTIVE.
      // Loopback targets are refused unless the deployment opts in.
      ALLOW_PRIVATE_DATABASE_HOSTS: 'true',
      LOG_LEVEL: 'error',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let apiOutput = '';
  api.stdout?.on('data', (chunk: Buffer) => (apiOutput += chunk.toString()));
  api.stderr?.on('data', (chunk: Buffer) => (apiOutput += chunk.toString()));

  const web: ChildProcess = spawn(
    'node',
    [join(ROOT, 'node_modules/next/dist/bin/next'), 'start', '-p', String(WEB_PORT)],
    {
      cwd: join(ROOT, 'apps/web'),
      env: {
        ...process.env,
        API_URL: `http://localhost:${API_PORT}`,
        NODE_ENV: 'production',
        PORT: String(WEB_PORT),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let webOutput = '';
  web.stdout?.on('data', (chunk: Buffer) => (webOutput += chunk.toString()));
  web.stderr?.on('data', (chunk: Buffer) => (webOutput += chunk.toString()));

  let failures = 0;
  const check = (name: string, ok: boolean, detail = ''): void => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` - ${detail}` : ''}`);
    if (!ok) failures += 1;
  };

  try {
    await waitFor(`http://localhost:${API_PORT}/v1/health`, 30_000);
    await waitFor(`http://localhost:${WEB_PORT}/login`, 60_000);

    // An account and an instance, through the API the dashboard uses.
    const credentials = {
      email: 'dashboard@example.test',
      name: 'Dashboard Test',
      password: 'correct-horse-battery-staple',
      organisationName: 'Dashboard Test Org',
    };
    const registered = await fetch(`http://localhost:${API_PORT}/v1/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(credentials),
    });
    check(
      'account created against the real API',
      registered.status === 201,
      String(registered.status),
    );

    // Signed out: the dashboard sends the visitor to the sign-in page. Next
    // answers a redirect thrown inside a server component with a 200 whose
    // payload carries the destination, so the proof is the destination itself,
    // not the status line.
    const signedOut = await fetch(`http://localhost:${WEB_PORT}/instances`, { redirect: 'follow' });
    const signedOutHtml = await signedOut.text();
    const signedOutLocation = signedOut.headers.get('location') ?? '';
    check(
      'a signed-out visitor is sent to sign in',
      signedOutLocation.includes('/login') || signedOutHtml.includes('/login'),
      `${signedOut.status} ${signedOutLocation}`,
    );

    const login = await fetch(`http://localhost:${WEB_PORT}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: credentials.email, password: credentials.password }),
    });
    const cookies = (login.headers.getSetCookie?.() ?? []).map((cookie) => cookie.split(';')[0]);
    const cookieHeader = cookies.join('; ');
    const cookieValue = (name: string): string =>
      cookies.find((cookie) => cookie.startsWith(`${name}=`))?.slice(name.length + 1) ?? '';
    const accessToken = cookieValue('rp_access');
    const organisationId = cookieValue('rp_org');
    check('the dashboard session endpoint signs in', login.status === 200, String(login.status));
    check(
      'the organisation the session works in is resolved at sign-in',
      organisationId.length === 36,
      organisationId,
    );
    check(
      'the access token is set as an httpOnly cookie',
      (login.headers.getSetCookie?.() ?? []).some(
        (cookie) => cookie.startsWith('rp_access=') && cookie.toLowerCase().includes('httponly'),
      ),
    );

    // Empty state: a real organisation with no instances says so.
    const empty = await fetch(`http://localhost:${WEB_PORT}/instances`, {
      headers: { cookie: cookieHeader },
    });
    const emptyHtml = await empty.text();
    check(
      'the instances page renders for a signed-in user',
      empty.status === 200,
      String(empty.status),
    );
    check(
      'an organisation with no instances gets the empty state, not a blank table',
      emptyHtml.includes('No instances are registered in this organisation yet.'),
    );

    // Success state: a row that exists shows up.
    const created = await fetch(`http://localhost:${API_PORT}/v1/database-instances`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
        'x-organisation-id': organisationId,
      },
      body: JSON.stringify({
        name: 'dashboard-db',
        host: '127.0.0.1',
        port: PG_PORT,
        databaseName: 'postgres',
        username: 'restorepoint',
        password: 'restorepoint',
        sslMode: 'disable',
        environmentTag: 'development',
      }),
    });
    check(
      'an instance is registered through the API',
      created.status === 201,
      String(created.status),
    );

    const withRow = await fetch(`http://localhost:${WEB_PORT}/instances`, {
      headers: { cookie: cookieHeader },
    });
    const withRowHtml = await withRow.text();
    check('the instance the API returned is on the page', withRowHtml.includes('dashboard-db'));

    // Error state: a resource that does not exist is reported, not rendered blank.
    const missing = await fetch(
      `http://localhost:${WEB_PORT}/instances/00000000-0000-4000-8000-000000000000`,
      { headers: { cookie: cookieHeader } },
    );
    const missingHtml = await missing.text();
    check(
      'a missing instance is reported rather than shown empty',
      missingHtml.includes('does not exist in this organisation'),
    );

    // Signing out clears the cookies and the page goes back to the sign-in redirect.
    const signedOutAgain = await fetch(`http://localhost:${WEB_PORT}/api/session`, {
      method: 'DELETE',
      headers: { cookie: cookieHeader },
    });
    const cleared = (signedOutAgain.headers.getSetCookie?.() ?? []).join(';');
    check(
      'signing out clears the session cookies',
      ['rp_access=', 'rp_refresh=', 'rp_org='].every((name) => cleared.includes(name)),
      cleared.replace(/rp_[a-z_]+=[^;]*/g, 'rp_*'),
    );
  } catch (error) {
    console.log(`FAIL  the dashboard run threw: ${String(error)}`);
    console.log(apiOutput.slice(-2000));
    console.log(webOutput.slice(-2000));
    failures += 1;
  } finally {
    api.kill('SIGTERM');
    web.kill('SIGTERM');
    await admin.end();
    await pg.stop();
  }

  console.log(failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
