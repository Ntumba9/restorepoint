import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { LoggerModule } from 'nestjs-pino';
import { loadEnv } from '@restorepoint/config';
import { AuthModule } from './auth/auth.module';
import { AwsModule } from './aws/aws.module';
import { BackupJobsModule } from './backup-jobs/backup-jobs.module';
import { DatabaseInstancesModule } from './database-instances/database-instances.module';
import { HealthModule } from './health/health.module';
import { OrganisationsModule } from './organisations/organisations.module';
import { PrismaModule } from './prisma/prisma.module';
import { TraceInterceptor } from './common/trace.interceptor';
import { RestoresModule } from './restores/restores.module';
import { SchedulesModule } from './schedules/schedules.module';

const env = loadEnv(process.env);

@Module({
  imports: [
    LoggerModule.forRoot({
      pinoHttp: {
        level: env.LOG_LEVEL,
        // Structured JSON logs. Authorization headers are redacted so tokens
        // never land in log output.
        redact: ['req.headers.authorization', 'req.headers["x-organisation-id"]'],
        transport: env.LOG_FORMAT === 'pretty' ? { target: 'pino-pretty' } : undefined,
      },
    }),
    PrismaModule,
    AwsModule,
    AuthModule,
    DatabaseInstancesModule,
    BackupJobsModule,
    RestoresModule,
    SchedulesModule,
    OrganisationsModule,
    HealthModule,
  ],
  providers: [{ provide: APP_INTERCEPTOR, useClass: TraceInterceptor }],
})
export class AppModule {}
