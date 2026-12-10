import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../prisma/prisma.service';
import { AuthenticatedTokenRequest, verifyAccessToken } from './access-token';

/**
 * Authenticates the bearer token without requiring an organisation.
 *
 * Only the session description uses it. Every other authenticated route names
 * an organisation in x-organisation-id, and a client cannot name one before it
 * has been told which organisations it belongs to.
 */
@Injectable()
export class AccessTokenGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedTokenRequest>();
    const payload = await verifyAccessToken(this.jwt, this.prisma, request);
    request.tokenUser = { userId: payload.sub, email: payload.email, sessionId: payload.sid };
    return true;
  }
}
