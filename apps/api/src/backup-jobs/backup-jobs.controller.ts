import { Controller, Get, Headers, Param, Post, Query, UseGuards } from '@nestjs/common';
import { Role } from '@restorepoint/database';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles, RolesGuard } from '../auth/roles';
import { CurrentUser } from '../auth/session-user.decorator';
import { SessionUser } from '../auth/auth.types';
import { BackupJobsService } from './backup-jobs.service';

@Controller()
@UseGuards(JwtAuthGuard, RolesGuard)
export class BackupJobsController {
  constructor(private readonly backupJobs: BackupJobsService) {}

  @Post('database-instances/:id/backups')
  @Roles(Role.OPERATOR)
  requestBackup(
    @CurrentUser() user: SessionUser,
    @Param('id') instanceId: string,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.backupJobs.requestBackup(user, instanceId, idempotencyKey);
  }

  @Get('backup-jobs')
  list(@CurrentUser() user: SessionUser, @Query('databaseInstanceId') instanceId?: string) {
    return this.backupJobs.list(user, instanceId);
  }

  @Get('backup-jobs/:id')
  get(@CurrentUser() user: SessionUser, @Param('id') id: string) {
    return this.backupJobs.get(user, id);
  }
}
