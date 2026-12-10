import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';
import { PrismaService } from '../prisma/prisma.service';
import { AccessTokenPayload } from './auth.types';

export interface TokenUser {
  userId: string;
  email: string;
  sessionId: string;
}

export interface AuthenticatedTokenRequest extends Request {
  tokenUser: TokenUser;
}

/**
 * Verifies the bearer access token and checks that the session it was minted
 * for is still live.
 *
 * Two guards need this and differ only in what they do next. JwtAuthGuard adds
 * the caller's membership in the organisation named by the x-organisation-id
 * header. AccessTokenGuard needs only the caller's identity, for the session
 * description that tells a client which organisations it may name at all.
 */
export async function verifyAccessToken(
  jwt: JwtService,
  prisma: PrismaService,
  request: Request,
): Promise<AccessTokenPayload> {
  const header = request.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    throw new UnauthorizedException('missing bearer token');
  }

  let payload: AccessTokenPayload;
  try {
    payload = await jwt.verifyAsync<AccessTokenPayload>(header.slice('Bearer '.length));
  } catch {
    throw new UnauthorizedException('invalid or expired token');
  }
  if (payload.type !== 'access') {
    throw new UnauthorizedException('wrong token type');
  }

  // The session is checked on every request so logout and reuse detection take
  // effect at once rather than when the access token expires. Tokens minted
  // before sessions existed carry no sid and are refused: deploying this signs
  // everyone out once.
  if (typeof payload.sid !== 'string' || payload.sid === '') {
    throw new UnauthorizedException('invalid or expired token');
  }
  const session = await prisma.db.session.findUnique({
    where: { id: payload.sid },
    select: { revokedAt: true, userId: true },
  });
  if (session === null || session.revokedAt !== null || session.userId !== payload.sub) {
    throw new UnauthorizedException('session ended');
  }

  return payload;
}
