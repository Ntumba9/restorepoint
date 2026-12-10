import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { loadEnv } from '@restorepoint/config';
import { AuthRateLimitGuard, RateLimiter } from '../common/rate-limit.guard';
import { AccessTokenGuard } from './access-token.guard';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { JwtAuthGuard } from './jwt-auth.guard';
import { RolesGuard } from './roles';

const env = loadEnv(process.env);

@Module({
  imports: [
    JwtModule.register({
      global: true,
      secret: env.JWT_SECRET,
      signOptions: { issuer: 'restorepoint-api' },
    }),
  ],
  controllers: [AuthController],
  providers: [
    AuthService,
    AccessTokenGuard,
    JwtAuthGuard,
    RolesGuard,
    {
      provide: RateLimiter,
      useFactory: () =>
        new RateLimiter({
          max: env.AUTH_RATE_LIMIT_MAX,
          windowMs: env.AUTH_RATE_LIMIT_WINDOW_MS,
        }),
    },
    AuthRateLimitGuard,
  ],
  exports: [JwtAuthGuard, RolesGuard],
})
export class AuthModule {}
