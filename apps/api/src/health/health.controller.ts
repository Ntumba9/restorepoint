import { Controller, Get } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

interface HealthResponse {
  status: 'ok' | 'degraded';
  service: string;
  phase: string;
  checks: {
    database: 'up' | 'down';
  };
  timestamp: string;
}

@Controller('health')
export class HealthController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async check(): Promise<HealthResponse> {
    let database: 'up' | 'down' = 'down';
    try {
      await this.prisma.db.$queryRaw`SELECT 1`;
      database = 'up';
    } catch {
      database = 'down';
    }
    return {
      // A down database reports 200 with status "degraded": the process is
      // alive, its dependency is not. Load balancers that need a failing
      // status code get one from the /readiness endpoint (Phase 4).
      status: database === 'up' ? 'ok' : 'degraded',
      service: 'restorepoint-api',
      phase: '3-backend-foundations',
      checks: { database },
      timestamp: new Date().toISOString(),
    };
  }
}
