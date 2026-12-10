import { NextResponse } from 'next/server';
import { apiFetch } from '@/lib/api';
import {
  ACCESS_COOKIE,
  ORGANISATION_COOKIE,
  ORGANISATION_NAME_COOKIE,
  REFRESH_COOKIE,
} from '@/lib/session';

interface LoginResponse {
  accessToken: string;
  refreshToken: string;
}

interface SessionDescription {
  user: { id: string; email: string; name: string };
  organisations: { id: string; name: string; slug: string; role: string }[];
}

/**
 * Logs in against the API and keeps the tokens in httpOnly cookies.
 *
 * The browser never sees a token: it posts credentials here, this handler calls
 * the API, and the cookies are set on the response. A failed login is returned
 * with the API's own message, so the form can show the real reason rather than a
 * generic one.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const body = (await request.json().catch(() => null)) as {
    email?: string;
    password?: string;
  } | null;
  if (!body?.email || !body.password) {
    return NextResponse.json({ error: 'email and password are required' }, { status: 400 });
  }
  try {
    const tokens = await apiFetch<LoginResponse>('/v1/auth/login', {
      method: 'POST',
      body: { email: body.email, password: body.password },
    });
    // Which organisation the session works in. The API requires it on every
    // other call and the token does not carry it, so it is asked for once here.
    const session = await apiFetch<SessionDescription>('/v1/auth/me', {
      token: tokens.accessToken,
    });
    const organisation = session.organisations[0];
    if (!organisation) {
      return NextResponse.json(
        { error: 'this account belongs to no organisation, so there is nothing to show' },
        { status: 409 },
      );
    }

    const response = NextResponse.json({ ok: true });
    const secure = process.env.NODE_ENV === 'production';
    response.cookies.set(ACCESS_COOKIE, tokens.accessToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure,
      path: '/',
      maxAge: 60 * 15,
    });
    response.cookies.set(ORGANISATION_COOKIE, organisation.id, {
      httpOnly: true,
      sameSite: 'lax',
      secure,
      path: '/',
      maxAge: 60 * 60 * 24 * 30,
    });
    response.cookies.set(ORGANISATION_NAME_COOKIE, organisation.name, {
      sameSite: 'lax',
      secure,
      path: '/',
      maxAge: 60 * 60 * 24 * 30,
    });
    response.cookies.set(REFRESH_COOKIE, tokens.refreshToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure,
      path: '/',
      maxAge: 60 * 60 * 24 * 30,
    });
    return response;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'sign-in failed';
    const status = (error as { status?: number }).status ?? 500;
    return NextResponse.json({ error: message }, { status });
  }
}

export async function DELETE(): Promise<NextResponse> {
  const response = NextResponse.json({ ok: true });
  response.cookies.delete(ACCESS_COOKIE);
  response.cookies.delete(REFRESH_COOKIE);
  response.cookies.delete(ORGANISATION_COOKIE);
  response.cookies.delete(ORGANISATION_NAME_COOKIE);
  return response;
}
