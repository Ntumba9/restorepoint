import { CanActivate, ExecutionContext, HttpException, Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';

/**
 * Fixed-window rate limit for the authentication endpoints.
 *
 * Why this exists: register, login and refresh accepted unlimited attempts.
 * That left password guessing, credential stuffing and account-enumeration
 * probing unbounded, and each attempt costs a bcrypt comparison.
 *
 * Scope and limits, stated plainly:
 *  - The counter is in memory, per API process. With more than one API task the
 *    effective limit is per task, so the aggregate is (limit x tasks). A shared
 *    counter needs a Redis-style store, which is a new paid service and is
 *    therefore a decision rather than something this guard can assume.
 *  - The client address comes from `req.ip`, which is only the caller's address
 *    when Express trusts the load balancer hop. `main.ts` sets `trust proxy` to
 *    1 for that reason; without it every request would share one bucket and the
 *    limiter would lock out everyone at once.
 *  - A login attempt is also counted per account, so a single address cannot
 *    spray one account and a botnet cannot spread attempts without each address
 *    still paying the per-address price.
 */
export interface RateLimitOptions {
  /** Attempts allowed per key per window. */
  max: number;
  /** Window length in milliseconds. */
  windowMs: number;
  /** Requests per key retained before expired entries are swept. */
  maxKeys?: number;
}

interface Window {
  count: number;
  resetAt: number;
}

export class RateLimiter {
  private readonly windows = new Map<string, Window>();

  constructor(private readonly options: RateLimitOptions) {}

  /** Records a hit and returns the seconds to wait, or 0 when allowed. */
  hit(key: string, now: number = Date.now()): number {
    const existing = this.windows.get(key);
    if (existing === undefined || existing.resetAt <= now) {
      this.windows.set(key, { count: 1, resetAt: now + this.options.windowMs });
      this.sweepIfNeeded(now);
      return 0;
    }
    existing.count += 1;
    if (existing.count > this.options.max) {
      return Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
    }
    return 0;
  }

  private sweepIfNeeded(now: number): void {
    const cap = this.options.maxKeys ?? 10_000;
    if (this.windows.size <= cap) return;
    for (const [key, window] of this.windows) {
      if (window.resetAt <= now) this.windows.delete(key);
    }
  }
}

/** Keys a request by address, and additionally by the account it targets. */
export function rateLimitKeys(request: Request): string[] {
  const address = request.ip ?? request.socket.remoteAddress ?? 'unknown';
  const keys = [`ip:${request.method}:${request.path}:${address}`];
  const body = request.body as { email?: unknown } | undefined;
  if (typeof body?.email === 'string' && body.email !== '') {
    keys.push(`account:${request.path}:${body.email.toLowerCase().slice(0, 320)}`);
  }
  return keys;
}

@Injectable()
export class AuthRateLimitGuard implements CanActivate {
  constructor(private readonly limiter: RateLimiter) {}

  canActivate(context: ExecutionContext): boolean {
    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();

    let retryAfter = 0;
    for (const key of rateLimitKeys(request)) {
      retryAfter = Math.max(retryAfter, this.limiter.hit(key));
    }
    if (retryAfter === 0) return true;

    response.setHeader('Retry-After', String(retryAfter));
    throw new HttpException(
      {
        statusCode: 429,
        error: 'Too Many Requests',
        message: 'Too many attempts. Try again shortly.',
      },
      429,
    );
  }
}
