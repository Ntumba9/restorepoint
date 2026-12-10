import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { Role } from '@restorepoint/database';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles, RolesGuard } from '../auth/roles';
import { CurrentUser } from '../auth/session-user.decorator';
import { SessionUser } from '../auth/auth.types';
import { CreateRetentionPolicyDto, CreateScheduleDto, UpdateScheduleDto } from './dto';
import { SchedulesService } from './schedules.service';

@Controller()
@UseGuards(JwtAuthGuard, RolesGuard)
export class SchedulesController {
  constructor(private readonly schedules: SchedulesService) {}

  @Post('database-instances/:id/schedules')
  @Roles(Role.OPERATOR)
  create(
    @CurrentUser() user: SessionUser,
    @Param('id') id: string,
    @Body() dto: CreateScheduleDto,
  ) {
    return this.schedules.create(user, id, dto);
  }

  @Get('database-instances/:id/schedules')
  list(@CurrentUser() user: SessionUser, @Param('id') id: string) {
    return this.schedules.list(user, id);
  }

  @Get('schedules/:id')
  get(@CurrentUser() user: SessionUser, @Param('id') id: string) {
    return this.schedules.get(user, id);
  }

  @Patch('schedules/:id')
  @Roles(Role.OPERATOR)
  update(
    @CurrentUser() user: SessionUser,
    @Param('id') id: string,
    @Body() dto: UpdateScheduleDto,
  ) {
    return this.schedules.update(user, id, dto);
  }

  @Delete('schedules/:id')
  @Roles(Role.OPERATOR)
  remove(@CurrentUser() user: SessionUser, @Param('id') id: string) {
    return this.schedules.remove(user, id);
  }

  @Post('retention-policies')
  @Roles(Role.OPERATOR)
  createRetentionPolicy(@CurrentUser() user: SessionUser, @Body() dto: CreateRetentionPolicyDto) {
    return this.schedules.createRetentionPolicy(user, dto);
  }

  @Get('retention-policies')
  listRetentionPolicies(@CurrentUser() user: SessionUser) {
    return this.schedules.listRetentionPolicies(user);
  }
}
