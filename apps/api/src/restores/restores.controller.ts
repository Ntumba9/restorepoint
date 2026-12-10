import { Body, Controller, Get, Headers, Param, Post, UseGuards } from '@nestjs/common';
import { Role } from '@restorepoint/database';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles, RolesGuard } from '../auth/roles';
import { CurrentUser } from '../auth/session-user.decorator';
import { SessionUser } from '../auth/auth.types';
import { RestoresService } from './restores.service';
import { CompleteRestoreDto, CreateRestoreDto, RejectRestoreDto } from './dto';

@Controller('restores')
@UseGuards(JwtAuthGuard, RolesGuard)
export class RestoresController {
  constructor(private readonly restores: RestoresService) {}

  @Post()
  @Roles(Role.OPERATOR)
  request(
    @CurrentUser() user: SessionUser,
    @Body() dto: CreateRestoreDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.restores.request(user, dto, idempotencyKey);
  }

  @Get()
  list(@CurrentUser() user: SessionUser) {
    return this.restores.list(user);
  }

  @Get(':id')
  get(@CurrentUser() user: SessionUser, @Param('id') id: string) {
    return this.restores.get(user, id);
  }

  @Post(':id/approve')
  @Roles(Role.ADMIN)
  approve(@CurrentUser() user: SessionUser, @Param('id') id: string) {
    return this.restores.approve(user, id);
  }

  @Post(':id/reject')
  @Roles(Role.ADMIN)
  reject(@CurrentUser() user: SessionUser, @Param('id') id: string, @Body() dto: RejectRestoreDto) {
    return this.restores.reject(user, id, dto);
  }

  @Post(':id/complete')
  @Roles(Role.OPERATOR)
  complete(
    @CurrentUser() user: SessionUser,
    @Param('id') id: string,
    @Body() dto: CompleteRestoreDto,
  ) {
    return this.restores.complete(user, id, dto);
  }
}
