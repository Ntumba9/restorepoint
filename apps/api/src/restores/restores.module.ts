import { Module } from '@nestjs/common';
import { RestoresController } from './restores.controller';
import { RestoresService } from './restores.service';

@Module({
  controllers: [RestoresController],
  providers: [RestoresService],
})
export class RestoresModule {}
