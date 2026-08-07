export const FIXED_NOW = Date.UTC(2026, 7, 7, 12, 0, 0);

export function makeAuthSnapshot(overrides = {}) {
  return {
    schemaVersion: 2,
    platform: 'pikpak',
    accessToken: 'access-secret',
    refreshToken: 'refresh-secret',
    userId: 'user-1',
    clientId: 'web-client',
    deviceId: 'device-secret',
    deviceSign: 'device-sign-secret',
    clientVersion: '2.0.0',
    captchaToken: 'captcha-secret',
    accessIssuedAt: FIXED_NOW - 60_000,
    accessExpiresAt: FIXED_NOW + 3_600_000,
    sourceKey: 'credentials_web',
    capturedAt: FIXED_NOW - 60_000,
    sessionId: 'session-1',
    ...overrides
  };
}

export function createAuthStore(initialSnapshot = makeAuthSnapshot()) {
  let snapshot = initialSnapshot;
  const saved = [];
  let clearCount = 0;

  return {
    async get() {
      return snapshot;
    },
    async save(nextSnapshot) {
      snapshot = nextSnapshot;
      saved.push(nextSnapshot);
    },
    async clear() {
      snapshot = null;
      clearCount += 1;
    },
    get snapshot() {
      return snapshot;
    },
    get saved() {
      return saved;
    },
    get clearCount() {
      return clearCount;
    }
  };
}

export function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers }
  });
}

export function textResponse(body, { status = 200, headers = {} } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    async text() {
      if (body instanceof Error) throw body;
      return body;
    }
  };
}

export function createFetchHarness(steps) {
  const requests = [];
  let cursor = 0;

  return {
    requests,
    async fetchImpl(input, init = {}) {
      const headers = Object.fromEntries(new Headers(init.headers).entries());
      const request = {
        url: String(input),
        method: init.method || 'GET',
        headers,
        body: init.body
      };
      requests.push(request);

      if (cursor >= steps.length) throw new Error('测试响应已耗尽');
      const step = steps[cursor++];
      if (step instanceof Error) throw step;
      return typeof step === 'function' ? step(request) : step;
    }
  };
}

export function apiError(status, { retryAfterMs, kind = 'api', reason = `http-${status}` } = {}) {
  return { status, retryAfterMs, kind, reason };
}
