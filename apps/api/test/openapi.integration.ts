/**
 * OpenAPI conformance: the committed document against the application that
 * serves it.
 *
 * Three things are checked, and each one fails the suite on its own:
 *
 * 1. Every route the HTTP router actually serves appears in the document, and
 *    the document contains no path the router does not serve. The router is
 *    read from the Express layer stack, which is a different source than the
 *    Nest metadata the document is built from, so the two agreeing means
 *    something.
 * 2. The document in the repository is exactly what the generator produces now.
 *    A document that is regenerated in CI but never committed is a document
 *    nobody reads; a committed one that has drifted is worse, because it is
 *    wrong and looks authoritative.
 * 3. Every operation declares its parameters and responses, and every path
 *    parameter in the template is declared.
 *
 * Run with: npx tsx apps/api/test/openapi.integration.ts
 */
import EmbeddedPostgres from 'embedded-postgres';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

const ROOT = join(__dirname, '..', '..', '..');
const PORT = 55501;

interface RouteLayer {
  route?: { path: string; methods: Record<string, boolean> };
}

function routerRoutes(app: { getHttpAdapter: () => { getInstance: () => unknown } }): string[] {
  const instance = app.getHttpAdapter().getInstance() as {
    _router?: { stack: RouteLayer[] };
    router?: { stack: RouteLayer[] };
  };
  const stack = instance._router?.stack ?? instance.router?.stack ?? [];
  // Express registers the global prefix as an `all` layer for `/v1` and
  // `/v1/*`. Those are middleware, not routes, and counting them would make
  // this check pass or fail for a reason that has nothing to do with the API.
  const standardMethods = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head']);
  const routes = new Set<string>();
  for (const layer of stack) {
    if (!layer.route) continue;
    if ((layer.route.methods as Record<string, boolean>).all) continue;
    for (const method of Object.keys(layer.route.methods)) {
      if (!standardMethods.has(method)) continue;
      const path = layer.route.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
      // The global prefix also registers `/v1` and `/v1/*` per method; those
      // are the prefix handler, not API routes.
      if (path.includes('$') || path.includes('*')) continue;
      routes.add(`${method} ${path}`);
    }
  }
  return [...routes].sort();
}

async function main(): Promise<void> {
  rmSync('/tmp/rp-pgdata-openapi', { recursive: true, force: true });
  const pg = new EmbeddedPostgres({
    databaseDir: '/tmp/rp-pgdata-openapi',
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

  process.env.DATABASE_URL = databaseUrl;
  process.env.JWT_SECRET = 'integration-test-secret-integration-test-secret';
  process.env.AWS_DRIVER = 'fake';
  process.env.LOG_LEVEL = 'error';

  // Imported after the environment is set: the application module validates it
  // at import time, exactly as it does when the process starts.
  // From the build output, not the sources: the DTO schemas depend on the
  // `design:paramtypes` metadata TypeScript emits, which a transpiler does not.
  const { createApiApp } = await import('../dist/openapi/bootstrap.js');
  const { buildOpenApiDocument } = await import('../dist/openapi/document.js');

  let failures = 0;
  const check = (name: string, ok: boolean, detail = ''): void => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` - ${detail}` : ''}`);
    if (!ok) failures += 1;
  };

  const app = await createApiApp();
  await app.init();
  const document = buildOpenApiDocument(app, '0.0.0-test');

  const documented = Object.entries(document.paths)
    .flatMap(([path, operations]) => Object.keys(operations).map((method) => `${method} ${path}`))
    .sort();
  const served = routerRoutes(app);

  const missing = served.filter((route) => !documented.includes(route));
  const extra = documented.filter((route) => !served.includes(route));
  check('every route the router serves is documented', missing.length === 0, missing.join(', '));
  check(
    'the document describes no route the router does not serve',
    extra.length === 0,
    extra.join(', '),
  );
  check(
    'route counts agree',
    served.length === documented.length,
    `router ${served.length}, document ${documented.length}`,
  );

  // The committed document, compared field for field with a fresh generation.
  const committed = JSON.parse(
    readFileSync(join(ROOT, 'docs', 'openapi.json'), 'utf8'),
  ) as typeof document;
  const generated = { ...document };
  const committedWithoutVersion = {
    ...committed,
    info: { ...committed.info, version: '0.0.0-test' },
  };
  check(
    'the committed document matches the generated one',
    JSON.stringify(committedWithoutVersion) === JSON.stringify(generated),
    'run npm run openapi:generate and commit docs/openapi.json',
  );

  // Structure: an operation without responses is not usable by a client
  // generator, and a path parameter that is not declared makes the URL
  // untemplatable.
  let structureProblems = 0;
  for (const [path, operations] of Object.entries(document.paths)) {
    const templateParams = [...path.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((match) => match[1]);
    for (const [method, operation] of Object.entries(operations)) {
      if (!operation.responses || Object.keys(operation.responses).length === 0) {
        console.log(`FAIL  ${method.toUpperCase()} ${path} declares no responses`);
        structureProblems += 1;
      }
      const declared = (operation.parameters ?? [])
        .filter((parameter) => parameter.in === 'path')
        .map((parameter) => parameter.name);
      for (const name of templateParams) {
        if (!declared.includes(name)) {
          console.log(
            `FAIL  ${method.toUpperCase()} ${path} does not declare path parameter ${name}`,
          );
          structureProblems += 1;
        }
      }
      if (method === 'post' && !operation.requestBody) {
        console.log(`NOTE  POST ${path} documents no request body`);
      }
    }
  }
  check('every operation declares its responses and path parameters', structureProblems === 0);

  // The DTO schemas are derived from class-validator, so a body with no schema
  // means a DTO lost its validators. That is worth knowing about.
  const bodies = documented.filter((route) => route.startsWith('post '));
  const withBody = Object.entries(document.paths).flatMap(([, operations]) =>
    Object.entries(operations).filter(
      ([method, operation]) => method === 'post' && operation.requestBody,
    ),
  );
  console.log(`NOTE  ${withBody.length} of ${bodies.length} POST routes document a request body`);

  await app.close();
  await admin.end();
  await pg.stop();

  console.log(failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
