import { Role } from '@restorepoint/database';

export interface AccessTokenPayload {
  sub: string; // user id
  email: string;
  type: 'access';
  /** Session the token was minted for; logout and reuse detection revoke it. */
  sid: string;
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
