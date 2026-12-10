import { Body, Controller, Get, Headers, HttpCode, Ip, Post, Req, UseGuards } from '@nestjs/common';
import { AuthRateLimitGuard } from '../common/rate-limit.guard';
import { AuthService } from './auth.service';
import { AuthenticatedTokenRequest } from './access-token';
import { AccessTokenGuard } from './access-token.guard';
import { AuthTokens, SessionDescription } from './auth.types';
import { LoginDto, LogoutDto, RefreshDto, RegisterDto } from './dto';

@Controller('auth')
@UseGuards(AuthRateLimitGuard)
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('register')
  register(
    @Body() dto: RegisterDto,
    @Ip() ip: string,
    @Headers('user-agent') userAgent?: string,
  ): Promise<AuthTokens> {
    return this.auth.register(dto, { ipAddress: ip, userAgent });
  }

  /**
   * Who the caller is and which organisations they may name in
   * x-organisation-id. The one authenticated route that does not take that
   * header, because it exists to tell a client what to put there.
   */
  @Get('me')
  @UseGuards(AccessTokenGuard)
  me(@Req() request: AuthenticatedTokenRequest): Promise<SessionDescription> {
    return this.auth.describeSession(request.tokenUser.userId);
  }

  @Post('login')
  @HttpCode(200)
  login(
    @Body() dto: LoginDto,
    @Ip() ip: string,
    @Headers('user-agent') userAgent?: string,
  ): Promise<AuthTokens> {
    return this.auth.login(dto, { ipAddress: ip, userAgent });
  }

  @Post('refresh')
  @HttpCode(200)
  refresh(@Body() dto: RefreshDto, @Ip() ip: string): Promise<AuthTokens> {
    return this.auth.refresh(dto, { ipAddress: ip });
  }

  /**
   * Ends the session behind the supplied refresh token. Deliberately does not
   * require a valid access token: a client whose access token has expired must
   * still be able to sign out.
   */
  @Post('logout')
  @HttpCode(204)
  logout(@Body() dto: LogoutDto, @Ip() ip: string): Promise<void> {
    return this.auth.logout(dto, { ipAddress: ip });
  }
}
