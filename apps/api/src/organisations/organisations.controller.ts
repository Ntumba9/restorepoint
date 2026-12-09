import { Controller, Get, UseGuards } from '@nestjs/common';
import { Role } from '@restorepoint/database';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles, RolesGuard } from '../auth/roles';
import { CurrentUser } from '../auth/session-user.decorator';
import { SessionUser } from '../auth/auth.types';
import { OrganisationsService } from './organisations.service';

@Controller('organisations')
@UseGuards(JwtAuthGuard, RolesGuard)
export class OrganisationsController {
  constructor(private readonly organisations: OrganisationsService) {}

  @Get('current')
  getCurrent(@CurrentUser() user: SessionUser) {
    return this.organisations.getCurrent(user);
  }

  @Get('current/storage')
  getStorage(@CurrentUser() user: SessionUser) {
    return this.organisations.getStorage(user);
  }

  @Get('current/members')
  @Roles(Role.VIEWER)
  listMembers(@CurrentUser() user: SessionUser) {
    return this.organisations.listMembers(user);
  }
}
