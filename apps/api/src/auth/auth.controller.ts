import { Body, Controller, HttpCode, Ip, Post, UseGuards } from '@nestjs/common';
import { AuthRateLimitGuard } from '../common/rate-limit.guard';
import { AuthService } from './auth.service';
import { AuthTokens } from './auth.types';
import { LoginDto, RefreshDto, RegisterDto } from './dto';

@Controller('auth')
@UseGuards(AuthRateLimitGuard)
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('register')
  register(@Body() dto: RegisterDto, @Ip() ip: string): Promise<AuthTokens> {
    return this.auth.register(dto, ip);
  }

  @Post('login')
  @HttpCode(200)
  login(@Body() dto: LoginDto, @Ip() ip: string): Promise<AuthTokens> {
    return this.auth.login(dto, ip);
  }

  @Post('refresh')
  @HttpCode(200)
  refresh(@Body() dto: RefreshDto, @Ip() ip: string): Promise<AuthTokens> {
    return this.auth.refresh(dto, ip);
  }
}
