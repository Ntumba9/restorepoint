import { Global, Module } from '@nestjs/common';
import { buildAwsDrivers, type AwsDrivers } from './drivers';

export const AWS_DRIVERS = Symbol('AWS_DRIVERS');

/**
 * Process-wide AWS boundary. The API uses the SecretStore (instance
 * registration) and, in Phase 4, no queues directly: job enqueue goes
 * through the transactional outbox and the worker's dispatcher publishes.
 */
@Global()
@Module({
  providers: [{ provide: AWS_DRIVERS, useFactory: (): AwsDrivers => buildAwsDrivers() }],
  exports: [AWS_DRIVERS],
})
export class AwsModule {}
