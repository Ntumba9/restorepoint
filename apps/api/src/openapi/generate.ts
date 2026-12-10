/**
 * Regenerates docs/openapi.json from the application itself.
 *
 * Run with: npm run openapi:generate (after a build)
 *
 * Compiled rather than interpreted on purpose: the request-body schemas come
 * from `design:paramtypes` metadata, which TypeScript emits and a fast
 * transpiler such as esbuild does not. Running this from the build output is
 * what makes the DTO schemas real instead of silently absent.
 *
 * No database is needed: the document is built from controller and validator
 * metadata, and the application is never initialised.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApiApp } from './bootstrap';
import { buildOpenApiDocument } from './document';

async function main(): Promise<void> {
  const app = await createApiApp();
  const root = process.cwd();
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };
  const document = buildOpenApiDocument(app, pkg.version);
  const target = join(root, 'docs', 'openapi.json');
  writeFileSync(target, `${JSON.stringify(document, null, 2)}\n`);
  const paths = Object.keys(document.paths).length;
  const operations = Object.values(document.paths).reduce(
    (total, methods) => total + Object.keys(methods).length,
    0,
  );
  const withBody = Object.values(document.paths).reduce(
    (total, methods) =>
      total +
      Object.values(methods).filter((operation) => operation.requestBody !== undefined).length,
    0,
  );
  console.log(
    `wrote ${target}: ${paths} paths, ${operations} operations, ${withBody} with a request body`,
  );
  await app.close();
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
