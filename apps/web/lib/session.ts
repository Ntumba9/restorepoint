import { cookies } from 'next/headers';

/**
 * The session lives in httpOnly cookies set by the route handler that logs in.
 * The access token never reaches browser JavaScript, so a script injected into a
 * page cannot read it, and the server components call the API on the user's
 * behalf.
 */
export const ACCESS_COOKIE = 'rp_access';
export const REFRESH_COOKIE = 'rp_refresh';
export const ORGANISATION_COOKIE = 'rp_org';
export const ORGANISATION_NAME_COOKIE = 'rp_org_name';

export async function accessToken(): Promise<string | null> {
  const store = await cookies();
  return store.get(ACCESS_COOKIE)?.value ?? null;
}

/**
 * The organisation every API call names in x-organisation-id.
 *
 * The access token carries the user and the session but no membership, so the
 * id is resolved once at sign-in from the API's session description and kept
 * next to the token. It is not a secret: the API checks the membership on every
 * request regardless of what this cookie says.
 */
export async function organisationId(): Promise<string | null> {
  const store = await cookies();
  return store.get(ORGANISATION_COOKIE)?.value ?? null;
}

export async function organisationName(): Promise<string | null> {
  const store = await cookies();
  return store.get(ORGANISATION_NAME_COOKIE)?.value ?? null;
}

export async function isSignedIn(): Promise<boolean> {
  const [token, organisation] = await Promise.all([accessToken(), organisationId()]);
  return token !== null && organisation !== null;
}
