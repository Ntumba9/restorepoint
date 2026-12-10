import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';
import { PrismaService } from '../prisma/prisma.service';
import { AccessTokenPayload, SessionUser } from './auth.types';

export interface AuthenticatedRequest extends Request {
  sessionUser: SessionUser;
}

/**
 * Verifies the bearer access token and resolves the caller's membership in
 * the organisation named by the x-organisation-id header. The membership is
 * loaded from the database on every request: role changes take effect
 * immediately rather than at token expiry.
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const header = request.headers.authorization;
    if (!header?.startsWith('Bearer ')) {
      throw new UnauthorizedException('missing bearer token');
    }

    let payload: AccessTokenPayload;
    try {
      payload = await this.jwt.verifyAsync<AccessTokenPayload>(header.slice('Bearer '.length));
    } catch {
      throw new UnauthorizedException('invalid or expired token');
    }
    if (payload.type !== 'access') {
      throw new UnauthorizedException('wrong token type');
    }

    // The session is checked on every request so logout and reuse detection
    // take effect at once rather than when the access token expires. Tokens
    // minted before sessions existed carry no sid and are refused: deploying
    // this signs everyone out once.
    if (typeof payload.sid !== 'string' || payload.sid === '') {
      throw new UnauthorizedException('invalid or expired token');
    }
    const session = await this.prisma.db.session.findUnique({
      where: { id: payload.sid },
      select: { revokedAt: true, userId: true },
    });
    if (session === null || session.revokedAt !== null || session.userId !== payload.sub) {
      throw new UnauthorizedException('session ended');
    }

    const organisationId = request.headers['x-organisation-id'];
    if (typeof organisationId !== 'string' || organisationId.length === 0) {
      throw new UnauthorizedException('x-organisation-id header required');
    }

    const membership = await this.prisma.db.membership.findUnique({
      where: { organisationId_userId: { organisationId, userId: payload.sub } },
    });
    if (!membership) {
      // Deliberately the same status as a bad token: no existence leakage.
      throw new UnauthorizedException('no access to this organisation');
    }

    request.sessionUser = {
      userId: payload.sub,
      email: payload.email,
      organisationId,
      role: membership.role,
    };
    return true;
  }
}
