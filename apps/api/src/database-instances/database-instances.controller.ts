import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { Role } from '@restorepoint/database';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles, RolesGuard } from '../auth/roles';
import { CurrentUser } from '../auth/session-user.decorator';
import { SessionUser } from '../auth/auth.types';
import { DatabaseInstancesService } from './database-instances.service';
import { RegisterDatabaseInstanceDto } from './dto';

@Controller('database-instances')
@UseGuards(JwtAuthGuard, RolesGuard)
export class DatabaseInstancesController {
  constructor(private readonly instances: DatabaseInstancesService) {}

  @Post()
  @Roles(Role.OPERATOR)
  register(@CurrentUser() user: SessionUser, @Body() dto: RegisterDatabaseInstanceDto) {
    return this.instances.register(user, dto);
  }

  @Get()
  list(@CurrentUser() user: SessionUser) {
    return this.instances.list(user);
  }

  @Get(':id')
  get(@CurrentUser() user: SessionUser, @Param('id') id: string) {
    return this.instances.get(user, id);
  }

  @Get(':id/rpo')
  @Roles(Role.VIEWER)
  rpo(@CurrentUser() user: SessionUser, @Param('id') id: string) {
    return this.instances.rpo(user, id);
  }

  @Post(':id/check')
  @Roles(Role.OPERATOR)
  recheck(@CurrentUser() user: SessionUser, @Param('id') id: string) {
    return this.instances.recheck(user, id);
  }
}
