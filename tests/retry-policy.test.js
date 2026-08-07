import assert from 'node:assert/strict';
import test from 'node:test';

import { classifyRetry } from '../core/retry-policy.js';
import { apiError } from './helpers/pikpak-fixtures.js';

test('Retry-After 优先且封顶十分钟', () => {
  const result = classifyRetry(apiError(429, { retryAfterMs: 120_000 }), { attempt: 0, nowMs: 1_000 });
  assert.deepEqual(result, {
    kind: 'retry',
    delayMs: 120_000,
    nextRetryAt: 121_000,
    reason: 'http-429'
  });

  assert.equal(
    classifyRetry(apiError(429, { retryAfterMs: 900_000 }), { attempt: 0, nowMs: 0 }).delayMs,
    600_000
  );
});

test('退避在第九次后仍无限可重试且单次封顶十分钟', () => {
  assert.equal(classifyRetry(apiError(503), { attempt: 0, nowMs: 0 }).delayMs, 5_000);
  assert.equal(classifyRetry(apiError(503), { attempt: 4, nowMs: 0 }).delayMs, 120_000);
  assert.equal(classifyRetry(apiError(503), { attempt: 9, nowMs: 0 }).delayMs, 600_000);
  assert.equal(classifyRetry(apiError(503), { attempt: 100, nowMs: 0 }).delayMs, 600_000);
});

test('429、500、502、503、504、509 与网络错误均可重试', () => {
  for (const status of [429, 500, 502, 503, 504, 509]) {
    assert.equal(classifyRetry(apiError(status), { attempt: 0, nowMs: 0 }).kind, 'retry');
  }
  assert.equal(
    classifyRetry(apiError(0, { kind: 'network', reason: 'network-error' }), { attempt: 0, nowMs: 0 }).kind,
    'retry'
  );
});

test('认证与验证码错误暂停，权限错误终止', () => {
  assert.deepEqual(
    classifyRetry(apiError(401, { kind: 'auth', reason: 'expired' }), { attempt: 0, nowMs: 0 }),
    { kind: 'pause-auth', reason: 'auth' }
  );
  assert.deepEqual(
    classifyRetry(apiError(400, { kind: 'captcha', reason: 'captcha-required' }), { attempt: 0, nowMs: 0 }),
    { kind: 'pause-auth', reason: 'captcha' }
  );
  assert.deepEqual(classifyRetry(apiError(403), { attempt: 0, nowMs: 0 }), {
    kind: 'terminal',
    reason: 'http-403'
  });
});
