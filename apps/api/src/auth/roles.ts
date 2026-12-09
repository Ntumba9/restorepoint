import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Role } from '@restorepoint/database';
import { AuthenticatedRequest } from './jwt-auth.guard';

export const ROLES_KEY = 'restorepoint.roles';
export const Roles = (...roles: Role[]): ReturnType<typeof SetMetadata> =>
  SetMetadata(ROLES_KEY, roles);

/** Role rank for "at least" comparisons. OWNER outranks ADMIN, and so on. */
const RANK: Record<Role, number> = { OWNER: 4, ADMIN: 3, OPERATOR: 2, VIEWER: 1 };

export function roleAtLeast(actual: Role, minimum: Role): boolean {
  const actualRank: number | undefined = RANK[actual];
  const minimumRank: number | undefined = RANK[minimum];
  if (actualRank === undefined || minimumRank === undefined) return false;
  return actualRank >= minimumRank;
}

/**
 * RBAC guard. @Roles(Role.OPERATOR) means "OPERATOR or above". Runs after
 * JwtAuthGuard, which has already resolved sessionUser.
 */
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const minimum = this.reflector.getAllAndOverride<Role[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!minimum || minimum.length === 0) return true;

    const { sessionUser } = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const allowed = minimum.some((role) => roleAtLeast(sessionUser.role, role));
    if (!allowed) {
      throw new ForbiddenException('insufficient role');
    }
    return true;
  }
}
