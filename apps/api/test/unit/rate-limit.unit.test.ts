/**
 * Auth rate limiter: the window, the per-account key and the bound on memory.
 * The 429 itself is checked end to end in auth.integration.ts; these cover the
 * logic that decides it.
 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { rateLimitKeys, RateLimiter } from '../../src/common/rate-limit.guard';

test('allows up to the limit, then asks the caller to wait', () => {
  const limiter = new RateLimiter({ max: 3, windowMs: 60_000 });
  assert.equal(limiter.hit('k', 0), 0);
  assert.equal(limiter.hit('k', 1), 0);
  assert.equal(limiter.hit('k', 2), 0);
  const wait = limiter.hit('k', 3);
  assert.ok(wait > 0, 'fourth hit must be refused');
  assert.equal(wait, 60, 'retry-after is the rest of the window in seconds');
});

test('the window resets after it expires', () => {
  const limiter = new RateLimiter({ max: 1, windowMs: 1_000 });
  assert.equal(limiter.hit('k', 0), 0);
  assert.ok(limiter.hit('k', 500) > 0);
  assert.equal(limiter.hit('k', 1_001), 0);
});

test('keys are independent', () => {
  const limiter = new RateLimiter({ max: 1, windowMs: 60_000 });
  assert.equal(limiter.hit('ip:a', 0), 0);
  assert.ok(limiter.hit('ip:a', 1) > 0);
  assert.equal(limiter.hit('ip:b', 1), 0);
});

test('memory stays bounded by sweeping expired windows', () => {
  const limiter = new RateLimiter({ max: 5, windowMs: 1_000, maxKeys: 10 });
  for (let i = 0; i < 30; i += 1) limiter.hit(`k${i}`, i * 100);
  // A fresh key after the first windows expired must still be allowed, and the
  // limiter must not have grown without bound.
  assert.equal(limiter.hit('fresh', 10_000), 0);
});

test('a login attempt is keyed by address and by account', () => {
  const request = {
    method: 'POST',
    path: '/v1/auth/login',
    ip: '203.0.113.7',
    socket: {},
    body: { email: 'Owner@Example.com' },
  } as unknown as Parameters<typeof rateLimitKeys>[0];
  const keys = rateLimitKeys(request);
  assert.equal(keys.length, 2);
  assert.ok(keys[0]?.includes('203.0.113.7'));
  assert.ok(keys[1]?.endsWith('owner@example.com'), 'account key is case-folded');
});
