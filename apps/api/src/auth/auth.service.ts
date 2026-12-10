import { ConflictException, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as argon2 from 'argon2';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { writeAuditEvent } from '@restorepoint/database';
import { PrismaService } from '../prisma/prisma.service';
import { AccessTokenPayload, AuthTokens, SessionDescription } from './auth.types';
import { LoginDto, LogoutDto, RefreshDto, RegisterDto } from './dto';

const ACCESS_TOKEN_TTL_SECONDS = 15 * 60; // 15 minutes, per the threat model
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export interface RequestContext {
  ipAddress?: string;
  userAgent?: string;
}

/**
 * Authentication with sessions.
 *
 * A session is one sign-in. Every refresh token minted from it carries its id,
 * which is what makes three things possible: logout can end a sign-in instead
 * of a single token, a replayed rotated token revokes the whole family rather
 * than only being logged, and the access token carries the session id so the
 * guard can refuse a token whose session has ended.
 */
@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
  ) {}

  async register(dto: RegisterDto, context: RequestContext = {}): Promise<AuthTokens> {
    const passwordHash = await argon2.hash(dto.password, { type: argon2.argon2id });
    const slug = await this.uniqueSlug(dto.organisationName);

    try {
      const userId = await this.prisma.db.$transaction(async (tx) => {
        const organisation = await tx.organisation.create({
          data: { name: dto.organisationName, slug },
        });
        const user = await tx.user.create({
          data: { email: dto.email.toLowerCase(), name: dto.name, passwordHash },
        });
        await tx.membership.create({
          data: { organisationId: organisation.id, userId: user.id, role: 'OWNER' },
        });
        await writeAuditEvent(tx, {
          organisationId: organisation.id,
          actorUserId: user.id,
          action: 'auth.register',
          resourceType: 'organisation',
          resourceId: organisation.id,
          ipAddress: context.ipAddress,
        });
        return user.id;
      });
      return this.startSession(userId, dto.email.toLowerCase(), context);
    } catch (error) {
      // Unique violation on users.email: do not reveal which part conflicted.
      if (
        typeof error === 'object' &&
        error !== null &&
        (error as { code?: string }).code === 'P2002'
      ) {
        throw new ConflictException('registration failed');
      }
      throw error;
    }
  }

  async login(dto: LoginDto, context: RequestContext = {}): Promise<AuthTokens> {
    const email = dto.email.toLowerCase();
    const user = await this.prisma.db.user.findUnique({ where: { email } });
    // Verify against a dummy hash when the user does not exist so timing does
    // not reveal account existence.
    const hash =
      user?.passwordHash ??
      '$argon2id$v=19$m=65536,t=3,p=4$AAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const valid = await argon2.verify(hash, dto.password).catch(() => false);
    if (!user || !valid) {
      await this.prisma.db.auditEvent.create({
        data: {
          actorType: 'SYSTEM',
          action: 'auth.login_failed',
          metadata: { email },
          ipAddress: context.ipAddress,
        },
      });
      throw new UnauthorizedException('invalid credentials');
    }
    return this.startSession(user.id, email, context);
  }

  /**
   * Rotates a refresh token inside its session.
   *
   * A token that has already been rotated is the interesting case: either the
   * client is replaying one it should have thrown away, or someone else has a
   * copy. Both are treated the same way, because there is no way to tell them
   * apart, and the safe answer is to end the session: every token in the family
   * stops working and the real user signs in again.
   */
  async refresh(dto: RefreshDto, context: RequestContext = {}): Promise<AuthTokens> {
    const [id, secret] = dto.refreshToken.split('.');
    if (!id || !secret) {
      throw new UnauthorizedException('invalid refresh token');
    }
    const stored = await this.prisma.db.refreshToken.findUnique({
      where: { id },
      include: { session: true },
    });
    const tokenHash = this.hashRefreshSecret(secret);
    if (!stored || stored.tokenHash !== tokenHash) {
      await this.prisma.db.auditEvent.create({
        data: {
          actorType: 'SYSTEM',
          action: 'auth.refresh_rejected',
          ipAddress: context.ipAddress,
        },
      });
      throw new UnauthorizedException('invalid refresh token');
    }

    if (stored.revokedAt !== null) {
      await this.revokeSession(stored.sessionId, 'refresh_token_reuse', context);
      await this.prisma.db.auditEvent.create({
        data: {
          actorUserId: stored.userId,
          action: 'auth.refresh_reuse_detected',
          resourceType: 'session',
          resourceId: stored.sessionId,
          ipAddress: context.ipAddress,
        },
      });
      throw new UnauthorizedException('invalid refresh token');
    }

    if (stored.expiresAt < new Date() || stored.session.revokedAt !== null) {
      await this.prisma.db.auditEvent.create({
        data: {
          actorType: 'SYSTEM',
          action: 'auth.refresh_rejected',
          metadata: { expired: stored.expiresAt < new Date() },
          ipAddress: context.ipAddress,
        },
      });
      throw new UnauthorizedException('invalid refresh token');
    }

    const user = await this.prisma.db.user.findUniqueOrThrow({ where: { id: stored.userId } });
    const tokens = await this.mintTokens(stored.sessionId, user.id, user.email);
    await this.prisma.db.$transaction([
      this.prisma.db.refreshToken.update({
        where: { id: stored.id },
        data: { revokedAt: new Date() },
      }),
      this.prisma.db.session.update({
        where: { id: stored.sessionId },
        data: { lastSeenAt: new Date() },
      }),
    ]);
    return tokens;
  }

  /**
   * Ends the session the refresh token belongs to. Idempotent and quiet: an
   * unknown or already-revoked token returns the same nothing, so logout cannot
   * be used to probe which tokens exist.
   */
  async logout(dto: LogoutDto, context: RequestContext = {}): Promise<void> {
    const [id] = dto.refreshToken.split('.');
    if (!id) return;
    const stored = await this.prisma.db.refreshToken.findUnique({
      where: { id },
      include: { session: true },
    });
    if (!stored) return;
    if (stored.session.revokedAt === null) {
      await this.revokeSession(stored.sessionId, 'logout', context);
      await this.prisma.db.auditEvent.create({
        data: {
          actorUserId: stored.userId,
          action: 'auth.logout',
          resourceType: 'session',
          resourceId: stored.sessionId,
          ipAddress: context.ipAddress,
        },
      });
    }
  }

  /** Revokes a session and every refresh token minted from it. */
  private async revokeSession(
    sessionId: string,
    reason: string,
    context: RequestContext,
  ): Promise<void> {
    const now = new Date();
    await this.prisma.db.$transaction([
      this.prisma.db.session.updateMany({
        where: { id: sessionId, revokedAt: null },
        data: { revokedAt: now, revokedReason: reason },
      }),
      this.prisma.db.refreshToken.updateMany({
        where: { sessionId, revokedAt: null },
        data: { revokedAt: now },
      }),
    ]);
    void context;
  }

  private async startSession(
    userId: string,
    email: string,
    context: RequestContext,
  ): Promise<AuthTokens> {
    const session = await this.prisma.db.session.create({
      data: {
        userId,
        userAgent: context.userAgent?.slice(0, 500),
        ipAddress: context.ipAddress,
      },
    });
    const tokens = await this.mintTokens(session.id, userId, email);
    await this.prisma.db.auditEvent.create({
      data: {
        actorUserId: userId,
        action: 'auth.login',
        resourceType: 'session',
        resourceId: session.id,
        metadata: { email },
        ipAddress: context.ipAddress,
      },
    });
    return tokens;
  }

  /**
   * The caller's identity and the organisations they belong to.
   *
   * This is what lets a client name an organisation at all: the access token
   * carries the user and the session, never a membership, and the guard refuses
   * every other authenticated route until an organisation is named. Read
   * straight from the membership table so a role change shows up at once.
   */
  async describeSession(userId: string): Promise<SessionDescription> {
    const user = await this.prisma.db.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, name: true },
    });
    if (!user) throw new UnauthorizedException('session user no longer exists');
    const memberships = await this.prisma.db.membership.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
      select: { role: true, organisation: { select: { id: true, name: true, slug: true } } },
    });
    return {
      user,
      organisations: memberships.map((membership) => ({
        ...membership.organisation,
        role: membership.role,
      })),
    };
  }

  private async mintTokens(sessionId: string, userId: string, email: string): Promise<AuthTokens> {
    const payload: AccessTokenPayload = { sub: userId, email, type: 'access', sid: sessionId };
    const accessToken = await this.jwt.signAsync(payload, { expiresIn: ACCESS_TOKEN_TTL_SECONDS });

    const secret = randomBytes(32).toString('base64url');
    const id = randomUUID();
    await this.prisma.db.refreshToken.create({
      data: {
        id,
        userId,
        sessionId,
        tokenHash: this.hashRefreshSecret(secret),
        expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
      },
    });
    return {
      accessToken,
      refreshToken: `${id}.${secret}`,
      accessTokenExpiresInSeconds: ACCESS_TOKEN_TTL_SECONDS,
    };
  }

  private hashRefreshSecret(secret: string): string {
    return createHash('sha256').update(secret).digest('hex');
  }

  private async uniqueSlug(name: string): Promise<string> {
    const base =
      name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48) || 'org';
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const candidate = attempt === 0 ? base : `${base}-${randomBytes(2).toString('hex')}`;
      const existing = await this.prisma.db.organisation.findUnique({ where: { slug: candidate } });
      if (!existing) return candidate;
    }
    throw new ConflictException('could not allocate organisation slug');
  }
}
