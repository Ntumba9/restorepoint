import { Role } from '@restorepoint/database';

export interface AccessTokenPayload {
  sub: string; // user id
  email: string;
  type: 'access';
}

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresInSeconds: number;
}

export interface SessionUser {
  userId: string;
  email: string;
  organisationId: string;
  role: Role;
}
