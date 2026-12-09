import { Controller, Get } from '@nestjs/common';

interface HealthResponse {
  status: 'ok';
  service: string;
  phase: string;
  timestamp: string;
}

@Controller('health')
export class HealthController {
  @Get()
  check(): HealthResponse {
    return {
      status: 'ok',
      service: 'restorepoint-api',
      // Phase 2: no database or queue checks yet. This endpoint gains real
      // dependency probes (Postgres, SQS) in Phases 3-4 and must not claim
      // readiness it has not verified.
      phase: '2-scaffold',
      timestamp: new Date().toISOString(),
    };
  }
}
