import { Module } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';
import { loadEnv } from '@restorepoint/config';
import { AuthModule } from './auth/auth.module';
import { HealthModule } from './health/health.module';
import { OrganisationsModule } from './organisations/organisations.module';
import { PrismaModule } from './prisma/prisma.module';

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
    AuthModule,
    OrganisationsModule,
    HealthModule,
  ],
})
export class AppModule {}
