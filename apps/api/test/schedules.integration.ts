/**
 * Backup schedule API against a real API instance and embedded Postgres with
 * the real migrations applied.
 *
 * Covers the write path a person actually uses: creating a schedule with a cron
 * expression and an explicit zone, having the next run computed for them,
 * changing it, disabling and re-enabling it, deleting it, and the refusals that
 * matter (bad expression, bad zone, unknown field, insufficient role, another
 * organisation's instance). The scheduler that executes these rows has its own
 * suite in apps/worker/test/scheduler.integration.ts.
 *
 * Run with: npx tsx apps/api/test/schedules.integration.ts
 */
import EmbeddedPostgres from 'embedded-postgres';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

const ROOT = join(__dirname, '..', '..', '..');
const PORT = 55504;
const API_PORT = 3997;

async function main(): Promise<void> {
  rmSync('/tmp/rp-pgdata-schedules', { recursive: true, force: true });
  const pg = new EmbeddedPostgres({
    databaseDir: '/tmp/rp-pgdata-schedules',
    user: 'restorepoint',
    password: 'itest-fake-platform-password',
    port: PORT,
  });
  await pg.initialise();
  await pg.start();

  const databaseUrl = `postgresql://restorepoint:itest-fake-platform-password@localhost:${PORT}/postgres`;
  const admin = new Client({ connectionString: databaseUrl });
  await admin.connect();
  const migrationsDir = join(ROOT, 'packages/database/prisma/migrations');
  for (const file of readdirSync(migrationsDir).sort()) {
    await admin.query(readFileSync(join(migrationsDir, file), 'utf8'));
  }

  process.env.DATABASE_URL = databaseUrl;
  process.env.JWT_SECRET = 'integration-test-secret-integration-test-secret';
  process.env.API_PORT = String(API_PORT);
  process.env.AWS_DRIVER = 'fake';
  const { spawn } = await import('node:child_process');
  const api = spawn('node', [join(ROOT, 'apps/api/dist/main.js')], {
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let apiStderr = '';
  api.stderr.on('data', (chunk: Buffer) => {
    apiStderr += chunk.toString();
  });

  let failures = 0;
  const check = (name: string, ok: boolean, detail = ''): void => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` - ${detail}` : ''}`);
    if (!ok) failures += 1;
  };

  const base = `http://localhost:${API_PORT}/v1`;
  const waitForApi = async (): Promise<void> => {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      try {
        const response = await fetch(`${base}/health`);
        if (response.ok) return;
      } catch {
        // not up yet
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(
      `API did not start. stderr tail:\n${apiStderr.split('\n').slice(-20).join('\n')}`,
    );
  };

  const call = async (
    method: string,
    path: string,
    options: { token?: string; organisationId?: string; body?: unknown } = {},
  ): Promise<{ status: number; body: unknown }> => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    if (options.organisationId) headers['x-organisation-id'] = options.organisationId;
    const response = await fetch(`${base}${path}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const text = await response.text();
    let body: unknown = null;
    try {
      body = text === '' ? null : JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: response.status, body };
  };

  try {
    await waitForApi();

    const owner = await call('POST', '/auth/register', {
      body: {
        email: 'schedules-owner@example.com',
        name: 'Schedules Owner',
        password: 'correct horse battery',
        organisationName: 'Schedules Org',
      },
    });
    const token = (owner.body as { accessToken?: string }).accessToken ?? '';
    // Registration returns tokens, not the organisation: read the ids back.
    const orgRow = await admin.query(`SELECT id FROM organisations WHERE name = 'Schedules Org'`);
    const organisationId = String(orgRow.rows[0]?.id ?? '');
    check('owner registered', owner.status === 201 && token !== '', `status=${owner.status}`);

    const other = await call('POST', '/auth/register', {
      body: {
        email: 'schedules-other@example.com',
        name: 'Other Owner',
        password: 'correct horse battery',
        organisationName: 'Other Org',
      },
    });
    const otherToken = (other.body as { accessToken?: string }).accessToken ?? '';
    const otherOrgRow = await admin.query(`SELECT id FROM organisations WHERE name = 'Other Org'`);
    const otherOrgId = String(otherOrgRow.rows[0]?.id ?? '');

    // A database instance, seeded directly: registering one would need a live
    // source database, and this suite is about schedules.
    const instanceId = randomUUID();
    await admin.query(
      `INSERT INTO database_instances
         (id, organisation_id, name, host, port, database_name, username,
          credential_secret_ref, ssl_mode, environment_tag, status, created_at, updated_at)
       VALUES ($1, $2, 'schedules-instance', 'db.example.com', 5432, 'appdb', 'app',
               'restorepoint/db-credentials/itest', 'require', 'test', 'ACTIVE', now(), now())`,
      [instanceId, organisationId],
    );
    const otherInstanceId = randomUUID();
    await admin.query(
      `INSERT INTO database_instances
         (id, organisation_id, name, host, port, database_name, username,
          credential_secret_ref, ssl_mode, environment_tag, status, created_at, updated_at)
       VALUES ($1, $2, 'other-instance', 'db.example.com', 5432, 'appdb', 'app',
               'restorepoint/db-credentials/itest', 'require', 'test', 'ACTIVE', now(), now())`,
      [otherInstanceId, otherOrgId],
    );

    // --- Validation ------------------------------------------------------
    const badCron = await call('POST', `/database-instances/${instanceId}/schedules`, {
      token,
      organisationId,
      body: { cronExpression: '61 * * * *', timezone: 'Africa/Johannesburg' },
    });
    check('an impossible minute is refused', badCron.status === 400, `status=${badCron.status}`);
    check(
      'and the message says what is wrong',
      String((badCron.body as { message?: string }).message ?? '').includes('minute'),
      JSON.stringify(badCron.body),
    );

    const badZone = await call('POST', `/database-instances/${instanceId}/schedules`, {
      token,
      organisationId,
      body: { cronExpression: '0 2 * * *', timezone: 'Mars/Phobos' },
    });
    check('an unknown time zone is refused', badZone.status === 400, `status=${badZone.status}`);

    const offsetZone = await call('POST', `/database-instances/${instanceId}/schedules`, {
      token,
      organisationId,
      body: { cronExpression: '0 2 * * *', timezone: '+02:00' },
    });
    check(
      'a UTC offset is refused in favour of a named zone',
      offsetZone.status === 400,
      `status=${offsetZone.status}`,
    );

    const unknownField = await call('POST', `/database-instances/${instanceId}/schedules`, {
      token,
      organisationId,
      body: { cronExpression: '0 2 * * *', timezone: 'UTC', surprise: true },
    });
    check(
      'an unknown field is refused',
      unknownField.status === 400,
      `status=${unknownField.status}`,
    );

    // --- Create ----------------------------------------------------------
    const created = await call('POST', `/database-instances/${instanceId}/schedules`, {
      token,
      organisationId,
      body: { cronExpression: '0 2 * * *', timezone: 'Africa/Johannesburg' },
    });
    const schedule = created.body as {
      id?: string;
      nextRunAt?: string;
      timezone?: string;
      enabled?: boolean;
      retentionPolicyId?: string;
    };
    check('a valid schedule is created', created.status === 201, `status=${created.status}`);
    check(
      'it echoes the zone',
      schedule.timezone === 'Africa/Johannesburg',
      String(schedule.timezone),
    );
    check('it is enabled by default', schedule.enabled === true);
    check('a next run is computed at write time', typeof schedule.nextRunAt === 'string');
    check('a retention policy was attached', typeof schedule.retentionPolicyId === 'string');
    const nextRun = new Date(String(schedule.nextRunAt));
    check(
      'the next run is in the future',
      nextRun.getTime() > Date.now(),
      String(schedule.nextRunAt),
    );
    const nextHour = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Africa/Johannesburg',
      hourCycle: 'h23',
      hour: '2-digit',
      minute: '2-digit',
    }).format(nextRun);
    check('and it is 02:00 in Johannesburg', nextHour === '02:00', nextHour);

    const scheduleId = String(schedule.id);

    const listed = await call('GET', `/database-instances/${instanceId}/schedules`, {
      token,
      organisationId,
    });
    check(
      'the schedule is listed for its instance',
      listed.status === 200 &&
        Array.isArray(listed.body) &&
        (listed.body as unknown[]).length === 1,
      `status=${listed.status}`,
    );

    // --- Update ----------------------------------------------------------
    const retimed = await call('PATCH', `/schedules/${scheduleId}`, {
      token,
      organisationId,
      body: { cronExpression: '30 4 * * *' },
    });
    const retimedBody = retimed.body as { nextRunAt?: string; cronExpression?: string };
    check('the expression can be changed', retimed.status === 200, `status=${retimed.status}`);
    check(
      'the next run is recomputed for the new expression',
      retimedBody.cronExpression === '30 4 * * *' &&
        new Date(String(retimedBody.nextRunAt)).getTime() !== nextRun.getTime(),
      JSON.stringify(retimedBody),
    );
    const retimedHour = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Africa/Johannesburg',
      hourCycle: 'h23',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(String(retimedBody.nextRunAt)));
    check('the recomputed run is 04:30 local', retimedHour === '04:30', retimedHour);

    const disabled = await call('PATCH', `/schedules/${scheduleId}`, {
      token,
      organisationId,
      body: { enabled: false },
    });
    const disabledBody = disabled.body as { enabled?: boolean; nextRunAt?: string | null };
    check('a schedule can be disabled', disabled.status === 200 && disabledBody.enabled === false);
    check('a disabled schedule has no next run', disabledBody.nextRunAt === null);

    const enabledAgain = await call('PATCH', `/schedules/${scheduleId}`, {
      token,
      organisationId,
      body: { enabled: true },
    });
    const enabledBody = enabledAgain.body as { enabled?: boolean; nextRunAt?: string | null };
    check(
      're-enabling recomputes the next run',
      enabledAgain.status === 200 &&
        enabledBody.enabled === true &&
        typeof enabledBody.nextRunAt === 'string' &&
        new Date(enabledBody.nextRunAt).getTime() > Date.now(),
      JSON.stringify(enabledBody),
    );

    // --- Retention policies ---------------------------------------------
    const policies = await call('GET', '/retention-policies', { token, organisationId });
    const policyList = (policies.body ?? []) as { name?: string }[];
    check(
      'the default retention policy exists after the first schedule',
      policies.status === 200 && policyList.some((policy) => policy.name === 'default'),
      JSON.stringify(policyList),
    );
    const duplicatePolicy = await call('POST', '/retention-policies', {
      token,
      organisationId,
      body: { name: 'default' },
    });
    check(
      'a duplicate retention policy name is refused',
      duplicatePolicy.status === 409,
      `status=${duplicatePolicy.status}`,
    );

    // --- Roles and isolation --------------------------------------------
    // The other owner becomes a VIEWER in the first organisation, so role
    // enforcement is checked against a real membership rather than a stub.
    await admin.query(
      `INSERT INTO memberships (organisation_id, user_id, role, created_at)
       VALUES ($1, (SELECT id FROM users WHERE email = 'schedules-other@example.com'), 'VIEWER', now())`,
      [organisationId],
    );
    const viewerDenied = await call('POST', `/database-instances/${instanceId}/schedules`, {
      token: otherToken,
      organisationId,
      body: { cronExpression: '0 2 * * *', timezone: 'UTC' },
    });
    check(
      'a VIEWER cannot create a schedule',
      viewerDenied.status === 403,
      `status=${viewerDenied.status}`,
    );
    const viewerCanRead = await call('GET', `/database-instances/${instanceId}/schedules`, {
      token: otherToken,
      organisationId,
    });
    check(
      'a VIEWER can read schedules in their organisation',
      viewerCanRead.status === 200,
      `status=${viewerCanRead.status}`,
    );

    const crossOrg = await call('POST', `/database-instances/${otherInstanceId}/schedules`, {
      token,
      organisationId,
      body: { cronExpression: '0 2 * * *', timezone: 'UTC' },
    });
    check(
      "another organisation's instance is not reachable",
      crossOrg.status === 404,
      `status=${crossOrg.status}`,
    );
    const crossOrgRead = await call('GET', `/schedules/${scheduleId}`, {
      token: otherToken,
      organisationId: otherOrgId,
    });
    check(
      "another organisation's schedule is not readable",
      crossOrgRead.status === 404,
      `status=${crossOrgRead.status}`,
    );

    // --- Delete ----------------------------------------------------------
    const removed = await call('DELETE', `/schedules/${scheduleId}`, { token, organisationId });
    check('a schedule can be deleted', removed.status === 200, `status=${removed.status}`);
    const gone = await call('GET', `/schedules/${scheduleId}`, { token, organisationId });
    check('the deleted schedule is gone', gone.status === 404, `status=${gone.status}`);
    const deleteAgain = await call('DELETE', `/schedules/${scheduleId}`, { token, organisationId });
    check(
      'deleting twice is a 404, not a crash',
      deleteAgain.status === 404,
      `status=${deleteAgain.status}`,
    );

    // --- Audit -----------------------------------------------------------
    const audit = await admin.query(
      `SELECT action, count(*)::int AS n FROM audit_events
       WHERE resource_type = 'backup_schedule' GROUP BY action ORDER BY action`,
    );
    const actions = Object.fromEntries(
      audit.rows.map((row: { action: string; n: number }) => [row.action, row.n]),
    );
    check(
      'creating, changing and deleting a schedule are audited',
      (actions['SCHEDULE_CREATED'] ?? 0) >= 1 &&
        (actions['SCHEDULE_UPDATED'] ?? 0) >= 2 &&
        (actions['SCHEDULE_DELETED'] ?? 0) >= 1,
      JSON.stringify(actions),
    );
  } finally {
    api.kill('SIGINT');
    await admin.end().catch(() => undefined);
    await pg.stop();
  }

  console.log(failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`);
  if (failures > 0) {
    console.log('--- api stderr (tail) ---');
    console.log(apiStderr.split('\n').slice(-20).join('\n'));
  }
  process.exit(failures === 0 ? 0 : 1);
}

void main();
