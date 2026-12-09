import { Module } from '@nestjs/common';
import { DatabaseInstancesController } from './database-instances.controller';
import { DatabaseInstancesService } from './database-instances.service';

@Module({
  controllers: [DatabaseInstancesController],
  providers: [DatabaseInstancesService],
})
export class DatabaseInstancesModule {}
