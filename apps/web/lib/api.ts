/**
 * The API client.
 *
 * Every call goes through the API the workers and the API tests use, with no
 * fixtures, no sample rows and no invented numbers: if the API does not answer,
 * the page says so rather than showing something that looks like data.
 */
import { accessToken, organisationId } from './session';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export function apiBaseUrl(): string {
  const url = process.env.API_URL ?? process.env.NEXT_PUBLIC_API_URL;
  if (!url) {
    throw new ApiError(500, 'API_URL is not set: the dashboard does not know where the API is');
  }
  return url.replace(/\/$/, '');
}

export async function apiFetch<T>(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    token?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json', ...options.headers };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.token) headers.authorization = `Bearer ${options.token}`;

  const response = await fetch(`${apiBaseUrl()}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    cache: 'no-store',
  });

  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try {
      const body = (await response.json()) as { message?: unknown };
      if (typeof body.message === 'string') message = body.message;
      else if (Array.isArray(body.message)) message = body.message.join('; ');
    } catch {
      // A non-JSON error body keeps the status line, which is still the truth.
    }
    throw new ApiError(response.status, message);
  }

  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

/**
 * A call made on behalf of the signed-in user: the token and the organisation
 * come from the session cookies, so a page never assembles headers itself and
 * cannot forget the organisation header the API requires.
 */
export async function sessionFetch<T>(
  path: string,
  options: { method?: string; body?: unknown } = {},
): Promise<T> {
  const [token, organisation] = await Promise.all([accessToken(), organisationId()]);
  if (!token || !organisation) {
    throw new ApiError(401, 'not signed in');
  }
  return apiFetch<T>(path, {
    ...options,
    token,
    headers: { 'x-organisation-id': organisation },
  });
}
