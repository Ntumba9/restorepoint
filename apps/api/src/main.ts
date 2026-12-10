import 'reflect-metadata';
import { loadEnv } from '@restorepoint/config';
import { createApiApp } from './openapi/bootstrap';

async function bootstrap(): Promise<void> {
  const env = loadEnv(process.env);
  // One bootstrap for the process and for the OpenAPI generator, so the
  // document describes the application that is actually served.
  const app = await createApiApp();
  app.enableShutdownHooks();
  await app.listen(env.API_PORT);
}

void bootstrap();
