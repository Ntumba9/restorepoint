import 'reflect-metadata';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { AppModule } from '../app.module';
import { HttpExceptionFilter } from '../common/http-exception.filter';

/**
 * The API application, configured exactly as it is served.
 *
 * The process entry point and the OpenAPI generator both go through here, so
 * the document describes the application that actually runs: the same prefix,
 * the same validation pipe, the same exception filter. A generator that built
 * its own app would document a second one, and the difference would show up as
 * a client finding a 404 for a path the document promised.
 */
export async function createApiApp(): Promise<INestApplication> {
  const app = await NestFactory.create(AppModule, { bufferLogs: true });
  app.useLogger(app.get(Logger));
  app.setGlobalPrefix('v1');
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
  );
  app.useGlobalFilters(new HttpExceptionFilter());
  // One hop of load balancer in front of the API: without this every request
  // carries the balancer's address and the auth rate limiter would put all
  // callers in one bucket.
  app.getHttpAdapter().getInstance().set('trust proxy', 1);
  return app;
}
