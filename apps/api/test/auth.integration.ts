/**
 * Auth + RBAC integration check against a real API instance backed by an
 * embedded Postgres with the migrations applied.
 *
 * Covers: register, login, wrong-password rejection, refresh rotation,
 * organisation read with a valid token, cross-organisation rejection, and the
 * audit trail rows these flows must write.
 *
 * Run with: npx tsx apps/api/test/auth.integration.ts
 */
import EmbeddedPostgres from 'embedded-postgres';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

const ROOT = join(__dirname, '..', '..', '..');
const PORT = 55497;
const API_PORT = 3999;

async function main(): Promise<void> {
  rmSync('/tmp/rp-pgdata-auth', { recursive: true, force: true });
  const pg = new EmbeddedPostgres({
    databaseDir: '/tmp/rp-pgdata-auth',
    user: 'restorepoint',
    password: 'restorepoint',
    port: PORT,
  });
  await pg.initialise();
  await pg.start();

  const databaseUrl = `postgresql://restorepoint:restorepoint@localhost:${PORT}/postgres`;
  const admin = new Client({ connectionString: databaseUrl });
  await admin.connect();
  const migrationsDir = join(ROOT, 'packages/database/prisma/migrations');
  for (const file of readdirSync(migrationsDir).sort()) {
    await admin.query(readFileSync(join(migrationsDir, file), 'utf8'));
  }

  // Boot the compiled API against the embedded database.
  process.env.DATABASE_URL = databaseUrl;
  process.env.JWT_SECRET = 'integration-test-secret-integration-test-secret';
  process.env.API_PORT = String(API_PORT);
  process.env.AWS_DRIVER = 'fake';
  // Low limit so the rate-limit check below is deterministic; every other
  // request in this suite stays well inside it.
  process.env.AUTH_RATE_LIMIT_MAX = '5';
  process.env.AUTH_RATE_LIMIT_WINDOW_MS = '60000';
  const { spawn } = await import('node:child_process');
  const api = spawn('node', [join(ROOT, 'apps/api/dist/main.js')], {
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let apiStderr = '';
  api.stderr?.on('data', (chunk: Buffer) => {
    apiStderr += chunk.toString();
  });
  api.stdout?.on('data', (chunk: Buffer) => {
    apiStderr += chunk.toString();
  });

  let failures = 0;
  const check = (name: string, ok: boolean, detail = ''): void => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` - ${detail}` : ''}`);
    if (!ok) failures += 1;
  };

  const base = `http://localhost:${API_PORT}/v1`;
  const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    return {
      status: res.status,
      body: (await res.json().catch(() => ({}))) as Record<string, unknown>,
      headers: Object.fromEntries(res.headers.entries()),
    };
  };
  const get = async (path: string, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}${path}`, { headers });
    return {
      status: res.status,
      body: (await res.json().catch(() => ({}))) as Record<string, unknown>,
    };
  };

  try {
    // Wait for the API to listen.
    let up = false;
    for (let i = 0; i < 40; i += 1) {
      const res = await fetch(`${base}/health`).catch(() => null);
      if (res?.ok) {
        up = true;
        const health = (await res.json()) as { status: string; checks: { database: string } };
        check(
          'health endpoint reports database up',
          health.checks.database === 'up' && health.status === 'ok',
        );
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!up) {
      check('api boots', false, 'never answered /v1/health');
      throw new Error('api did not start');
    }

    // Register two organisations.
    const regA = await post('/auth/register', {
      email: 'OwnerA@Example.com',
      name: 'Owner A',
      password: 'correct horse battery',
      organisationName: 'Org A',
    });
    check(
      'register org A returns tokens',
      regA.status === 201 && typeof regA.body.accessToken === 'string',
      `status=${regA.status}`,
    );
    const regB = await post('/auth/register', {
      email: 'ownerb@example.com',
      name: 'Owner B',
      password: 'correct horse battery',
      organisationName: 'Org B',
    });
    check('register org B returns tokens', regB.status === 201, `status=${regB.status}`);

    // Duplicate email rejected without detail.
    const dup = await post('/auth/register', {
      email: 'ownera@example.com',
      name: 'Copy',
      password: 'correct horse battery',
      organisationName: 'Copy Org',
    });
    check('duplicate email rejected with 409', dup.status === 409, `status=${dup.status}`);

    // Short password rejected by validation.
    const weak = await post('/auth/register', {
      email: 'weak@example.com',
      name: 'Weak',
      password: 'short',
      organisationName: 'Weak Org',
    });
    check('short password rejected with 400', weak.status === 400, `status=${weak.status}`);

    // Login: right and wrong password.
    const login = await post('/auth/login', {
      email: 'OwnerA@Example.com',
      password: 'correct horse battery',
    });
    check(
      'login succeeds (email case-insensitive)',
      login.status === 200 && typeof login.body.accessToken === 'string',
      `status=${login.status}`,
    );
    const badLogin = await post('/auth/login', {
      email: 'ownera@example.com',
      password: 'wrong password wrong',
    });
    check('wrong password rejected with 401', badLogin.status === 401, `status=${badLogin.status}`);

    const tokenA = (login.body.accessToken ?? regA.body.accessToken) as string;

    // Resolve org A id through the database for header use.
    const orgARow = await admin.query("SELECT id FROM organisations WHERE slug = 'org-a'");
    const orgAId = orgARow.rows[0]?.id as string;
    const orgBRow = await admin.query("SELECT id FROM organisations WHERE slug = 'org-b'");
    const orgBId = orgBRow.rows[0]?.id as string;

    // Authenticated read with org context.
    const orgRead = await get('/organisations/current', {
      authorization: `Bearer ${tokenA}`,
      'x-organisation-id': orgAId,
    });
    check(
      'org read with valid token + membership',
      orgRead.status === 200 && (orgRead.body as { slug?: string }).slug === 'org-a',
      `status=${orgRead.status}`,
    );

    // Cross-organisation access: org A's token against org B's id.
    const cross = await get('/organisations/current', {
      authorization: `Bearer ${tokenA}`,
      'x-organisation-id': orgBId,
    });
    check('cross-org access rejected with 401', cross.status === 401, `status=${cross.status}`);

    // No token at all.
    const anon = await get('/organisations/current', { 'x-organisation-id': orgAId });
    check('anonymous request rejected with 401', anon.status === 401, `status=${anon.status}`);

    // The session description. This is the one authenticated route that takes
    // no organisation header: it exists to tell a client which organisations it
    // may name, and it reads the membership table rather than the token.
    const me = await get('/auth/me', { authorization: `Bearer ${tokenA}` });
    const meBody = me.body as {
      user?: { email?: string; name?: string };
      organisations?: { id?: string; slug?: string; role?: string }[];
    };
    check(
      'session description names the caller and the organisation they may use',
      me.status === 200 &&
        meBody.user?.email === 'ownera@example.com' &&
        meBody.organisations?.length === 1 &&
        meBody.organisations[0]?.id === orgAId &&
        meBody.organisations[0]?.role === 'OWNER',
      `status=${me.status} orgs=${meBody.organisations?.length ?? 0}`,
    );
    const meAnon = await get('/auth/me');
    check(
      'session description without a token rejected with 401',
      meAnon.status === 401,
      `status=${meAnon.status}`,
    );

    // Members list.
    const members = await get('/organisations/current/members', {
      authorization: `Bearer ${tokenA}`,
      'x-organisation-id': orgAId,
    });
    check(
      'members list returns the owner',
      members.status === 200 &&
        Array.isArray(members.body) &&
        (members.body as unknown[]).length === 1,
      `status=${members.status}`,
    );

    // Refresh rotation: old token works once, then is dead.
    const refreshToken = login.body.refreshToken as string;
    const refreshed = await post('/auth/refresh', { refreshToken });
    check(
      'refresh rotates and returns new tokens',
      refreshed.status === 200 &&
        typeof refreshed.body.refreshToken === 'string' &&
        refreshed.body.refreshToken !== refreshToken,
      `status=${refreshed.status}`,
    );
    const reuse = await post('/auth/refresh', { refreshToken });
    check('reused refresh token rejected with 401', reuse.status === 401, `status=${reuse.status}`);

    // Reuse detection ends the family, not just the replayed token.
    const afterReuse = await post('/auth/refresh', {
      refreshToken: refreshed.body.refreshToken as string,
    });
    check(
      'reuse detection revokes the rest of the family',
      afterReuse.status === 401,
      `status=${afterReuse.status}`,
    );
    const deadAccess = await get('/organisations/current', {
      authorization: `Bearer ${refreshed.body.accessToken as string}`,
      'x-organisation-id': orgAId,
    });
    check(
      'access token from a revoked session is rejected',
      deadAccess.status === 401,
      `status=${deadAccess.status}`,
    );

    // Logout ends the session the refresh token belongs to.
    const secondLogin = await post('/auth/login', {
      email: 'ownera@example.com',
      password: 'correct horse battery',
    });
    const logout = await post('/auth/logout', {
      refreshToken: secondLogin.body.refreshToken as string,
    });
    check('logout returns 204', logout.status === 204, `status=${logout.status}`);
    const refreshAfterLogout = await post('/auth/refresh', {
      refreshToken: secondLogin.body.refreshToken as string,
    });
    check(
      'refresh after logout rejected with 401',
      refreshAfterLogout.status === 401,
      `status=${refreshAfterLogout.status}`,
    );
    const accessAfterLogout = await get('/organisations/current', {
      authorization: `Bearer ${secondLogin.body.accessToken as string}`,
      'x-organisation-id': orgAId,
    });
    check(
      'access token after logout rejected with 401',
      accessAfterLogout.status === 401,
      `status=${accessAfterLogout.status}`,
    );
    const meAfterLogout = await get('/auth/me', {
      authorization: `Bearer ${secondLogin.body.accessToken as string}`,
    });
    check(
      'session description after logout rejected with 401',
      meAfterLogout.status === 401,
      `status=${meAfterLogout.status}`,
    );
    const logoutAgain = await post('/auth/logout', {
      refreshToken: secondLogin.body.refreshToken as string,
    });
    check('logout is idempotent', logoutAgain.status === 204, `status=${logoutAgain.status}`);

    // Audit trail.
    const audit = await admin.query(
      'SELECT action, count(*)::int AS n FROM audit_events GROUP BY action ORDER BY action',
    );
    const actions = Object.fromEntries(
      audit.rows.map((r: { action: string; n: number }) => [r.action, r.n]),
    );
    check(
      'audit: auth.register written for both orgs',
      actions['auth.register'] === 2,
      JSON.stringify(actions),
    );
    check('audit: auth.login written', (actions['auth.login'] ?? 0) >= 1);
    check(
      'audit: auth.login_failed written for wrong password',
      (actions['auth.login_failed'] ?? 0) >= 1,
    );
    check(
      'audit: auth.refresh_reuse_detected written',
      (actions['auth.refresh_reuse_detected'] ?? 0) >= 1,
      JSON.stringify(actions),
    );
    check('audit: auth.logout written', (actions['auth.logout'] ?? 0) >= 1);
    const sessions = await admin.query('SELECT count(*)::int AS n FROM sessions');
    check(
      'every sign-in created a session',
      Number(sessions.rows[0]?.n ?? 0) >= 3,
      String(sessions.rows[0]?.n),
    );
    // Rate limiting: a burst of failed logins must stop being answered.
    let limited = 0;
    let retryAfter = '';
    for (let i = 0; i < 10; i += 1) {
      const attempt = await post('/auth/login', {
        email: 'ownera@example.com',
        password: 'wrong-password',
      });
      if (attempt.status === 429) {
        limited += 1;
        retryAfter = String(attempt.headers['retry-after'] ?? '');
      }
    }
    check('burst of failed logins is rate limited with 429', limited > 0, `limited=${limited}`);
    check('429 carries a Retry-After header', Number(retryAfter) > 0, `retry-after=${retryAfter}`);
  } finally {
    api.kill('SIGINT');
    await admin.end();
    await pg.stop();
  }

  console.log(failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`);
  if (failures > 0) {
    console.log('--- api stderr (tail) ---');
    console.log(apiStderr.split('\n').slice(-15).join('\n'));
  }
  process.exit(failures === 0 ? 0 : 1);
}

void main();
