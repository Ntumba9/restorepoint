import { ConflictException, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as argon2 from 'argon2';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { writeAuditEvent } from '@restorepoint/database';
import { PrismaService } from '../prisma/prisma.service';
import { AccessTokenPayload, AuthTokens } from './auth.types';
import { LoginDto, RefreshDto, RegisterDto } from './dto';

const ACCESS_TOKEN_TTL_SECONDS = 15 * 60; // 15 minutes, per the threat model
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
  ) {}

  async register(dto: RegisterDto, ipAddress?: string): Promise<AuthTokens> {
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
          ipAddress,
        });
        return user.id;
      });
      return this.issueTokens(userId, dto.email.toLowerCase());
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

  async login(dto: LoginDto, ipAddress?: string): Promise<AuthTokens> {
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
        data: { actorType: 'SYSTEM', action: 'auth.login_failed', metadata: { email }, ipAddress },
      });
      throw new UnauthorizedException('invalid credentials');
    }
    return this.issueTokens(user.id, email, ipAddress);
  }

  async refresh(dto: RefreshDto, ipAddress?: string): Promise<AuthTokens> {
    const [id, secret] = dto.refreshToken.split('.');
    if (!id || !secret) {
      throw new UnauthorizedException('invalid refresh token');
    }
    const stored = await this.prisma.db.refreshToken.findUnique({ where: { id } });
    const tokenHash = this.hashRefreshSecret(secret);
    if (
      !stored ||
      stored.tokenHash !== tokenHash ||
      stored.revokedAt ||
      stored.expiresAt < new Date()
    ) {
      await this.prisma.db.auditEvent.create({
        data: { actorType: 'SYSTEM', action: 'auth.refresh_rejected', ipAddress },
      });
      throw new UnauthorizedException('invalid refresh token');
    }

    const user = await this.prisma.db.user.findUniqueOrThrow({ where: { id: stored.userId } });
    const tokens = await this.issueTokens(user.id, user.email, ipAddress);
    await this.prisma.db.refreshToken.update({
      where: { id: stored.id },
      data: { revokedAt: new Date() },
    });
    return tokens;
  }

  private async issueTokens(
    userId: string,
    email: string,
    ipAddress?: string,
  ): Promise<AuthTokens> {
    const payload: AccessTokenPayload = { sub: userId, email, type: 'access' };
    const accessToken = await this.jwt.signAsync(payload, { expiresIn: ACCESS_TOKEN_TTL_SECONDS });

    const secret = randomBytes(32).toString('base64url');
    const id = randomUUID();
    await this.prisma.db.refreshToken.create({
      data: {
        id,
        userId,
        tokenHash: this.hashRefreshSecret(secret),
        expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
      },
    });
    await this.prisma.db.auditEvent.create({
      data: {
        actorUserId: userId,
        action: 'auth.login',
        metadata: { email },
        ipAddress,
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
