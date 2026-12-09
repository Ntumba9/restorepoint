import { Module } from '@nestjs/common';
import { BackupJobsController } from './backup-jobs.controller';
import { BackupJobsService } from './backup-jobs.service';

@Module({
  controllers: [BackupJobsController],
  providers: [BackupJobsService],
})
export class BackupJobsModule {}
