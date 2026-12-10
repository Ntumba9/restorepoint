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

/**
 * What a client needs to start using the API: who it is signed in as, and the
 * organisations it may name in x-organisation-id.
 */
export interface SessionDescription {
  user: { id: string; email: string; name: string };
  organisations: { id: string; name: string; slug: string; role: Role }[];
}
