import '../lib/md5.js';
import { ApiRequestError, redactApiMessage } from './errors.js';

const DRIVE_BASE = 'https://api-drive.mypikpak.com';
const USER_BASE = 'https://user.mypikpak.com';
const REFRESH_WINDOW_MS = 60_000;
const WEB_CLIENT_ID = 'YUMx5nI8ZU8Ap8pm';
const WEB_CLIENT_SECRET = 'dbw2OtmVEeuUvIptb1Coyg';
const CLIENT_VERSION = '2.0.0';
const PACKAGE_NAME = 'mypikpak.com';
const WEB_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/117.0.0.0 Safari/537.36';
const ACCESS_ERROR_CODES = new Set([4122, 4121, 16]);

const WEB_ALGORITHMS = [
  'C9qPpZLN8ucRTaTiUMWYS9cQvWOE',
  '+r6CQVxjzJV6LCV',
  'F',
  'pFJRC',
  '9WXYIDGrwTCz2OiVlgZa90qpECPD6olt',
  '/750aCr4lm/Sly/c',
  'RB+DT/gZCrbV',
  '',
  'CyLsf7hdkIRxRm215hl',
  '7xHvLi2tOYP0Y92b',
  'ZGTXXxu8E/MIWaEDB+Sm/',
  '1UI3',
  'E7fP5Pfijd+7K+t6Tg/NhuLq0eEUVChpJSkrKxpO',
  'ihtqpG6FMt65+Xk+tWUH2',
  'NhXXU9rg4XXdzo7u5o'
];

const REVIEW_FIELDS = [
  'id',
  'kind',
  'name',
  'parent_id',
  'size',
  'hash',
  'md5_checksum',
  'trashed',
  'phase'
];

function currentTime(now) {
  const value = typeof now === 'function' ? now() : Date.now();
  return Number(value);
}

function captchaSign(clientId, deviceId, timestamp) {
  let value = clientId + CLIENT_VERSION + PACKAGE_NAME + deviceId + timestamp;
  for (const algorithm of WEB_ALGORITHMS) value = globalThis.NSMD5(value + algorithm);
  return `1.${value}`;
}

function effectiveClientId(auth) {
  return auth?.clientId || WEB_CLIENT_ID;
}

function secretsFrom(auth) {
  return [auth?.accessToken, auth?.refreshToken, auth?.captchaToken, auth?.deviceId];
}

function pickReviewFields(file) {
  const result = {};
  for (const field of REVIEW_FIELDS) {
    if (Object.hasOwn(file || {}, field)) result[field] = file[field];
  }
  return result;
}

function retryAfterMs(response, nowMs) {
  const value = response.headers.get('Retry-After');
  if (!value) return undefined;

  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1_000);

  const retryAt = Date.parse(value);
  return Number.isFinite(retryAt) ? Math.max(0, retryAt - nowMs) : undefined;
}

function invalidResponseError(reason, response, nowMs) {
  const messages = {
    'response-read-error': 'PikPak response body could not be read',
    'empty-response': 'PikPak response body was empty',
    'invalid-json-response': 'PikPak response body was not valid JSON'
  };
  const hasHttpError = !response.ok;
  return new ApiRequestError(messages[reason], {
    kind: hasHttpError ? classifyApiKind(response.status, {}) : 'network',
    status: response.status,
    retryAfterMs: hasHttpError ? retryAfterMs(response, nowMs) : undefined,
    reason: hasHttpError ? `http-${response.status}` : reason
  });
}

async function readJson(response, { allowEmpty = false, nowMs } = {}) {
  let text;
  try {
    text = await response.text();
  } catch {
    throw invalidResponseError('response-read-error', response, nowMs);
  }

  if (!text) {
    if (!response.ok || allowEmpty) return {};
    throw invalidResponseError('empty-response', response, nowMs);
  }

  try {
    return JSON.parse(text);
  } catch {
    if (!response.ok) return {};
    throw invalidResponseError('invalid-json-response', response, nowMs);
  }
}

function payloadHasError(payload) {
  return Boolean(payload?.error || payload?.error_code);
}

function classifyApiKind(status, payload) {
  const code = String(payload?.error || payload?.error_code || '').toLowerCase();
  if (status === 401 || code === 'invalid_grant') return 'auth';
  if (code.includes('captcha') || code === '9') return 'captcha';
  return 'api';
}

function safeReason(status, payload, secrets) {
  const rawReason = payload?.error || payload?.error_code || `http-${status}`;
  const reason = redactApiMessage(rawReason, secrets).trim();
  return reason || `http-${status}`;
}

function safeErrorMessage(status, payload, secrets) {
  const detail = payload?.error_description || payload?.message || payload?.error || '';
  const sanitized = redactApiMessage(detail, secrets).trim();
  return sanitized
    ? `PikPak API request failed (HTTP ${status}): ${sanitized}`
    : `PikPak API request failed (HTTP ${status})`;
}

function driveHeaders(auth, withJson = false) {
  const headers = {
    Authorization: `Bearer ${auth.accessToken}`,
    'User-Agent': WEB_USER_AGENT,
    'X-Client-ID': effectiveClientId(auth)
  };
  if (auth.deviceId) headers['X-Device-ID'] = auth.deviceId;
  if (auth.captchaToken) headers['X-Captcha-Token'] = auth.captchaToken;
  if (withJson) headers['Content-Type'] = 'application/json';
  return headers;
}

function decodeJwtTimes(token) {
  try {
    const payload = token.split('.')[1];
    if (!payload) return {};
    const normalized = payload.replaceAll('-', '+').replaceAll('_', '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    const bytes = Uint8Array.from(globalThis.atob(padded), (character) => character.charCodeAt(0));
    const claims = JSON.parse(new TextDecoder().decode(bytes));
    return {
      issuedAt: Number(claims.iat) * 1_000,
      expiresAt: Number(claims.exp) * 1_000
    };
  } catch {
    return {};
  }
}

export function createPikPakClient({ fetchImpl = globalThis.fetch, authStore, now = Date.now }) {
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
  if (!authStore || ['get', 'save', 'clear'].some((name) => typeof authStore[name] !== 'function')) {
    throw new TypeError('authStore must provide get/save/clear');
  }

  async function requestJson(url, init, auth, { allowEmpty = false } = {}) {
    const operation = `${String(init?.method || 'GET').toUpperCase()} ${new URL(url).pathname}`;
    let response;
    try {
      response = await fetchImpl(url, { credentials: 'omit', ...init });
    } catch {
      throw new ApiRequestError('PikPak network request failed', {
        kind: 'network',
        reason: 'network-error',
        operation
      });
    }

    let payload;
    try {
      payload = await readJson(response, { allowEmpty, nowMs: currentTime(now) });
    } catch (error) {
      if (error instanceof ApiRequestError && !error.operation) error.operation = operation;
      throw error;
    }
    if (!response.ok || payloadHasError(payload)) {
      const secrets = secretsFrom(auth);
      throw new ApiRequestError(safeErrorMessage(response.status, payload, secrets), {
        kind: classifyApiKind(response.status, payload),
        status: response.status,
        retryAfterMs: retryAfterMs(response, currentTime(now)),
        reason: safeReason(response.status, payload, secrets),
        apiCode: payload?.error_code,
        operation
      });
    }
    return payload;
  }

  async function refreshAuth(auth) {
    const clientId = effectiveClientId(auth);
    if (!auth.refreshToken) {
      throw new ApiRequestError('PikPak login state is incomplete', {
        kind: 'auth',
        reason: 'missing-refresh-context'
      });
    }
    if (clientId !== WEB_CLIENT_ID) {
      throw new ApiRequestError('PikPak client identity is incompatible with the web client', {
        kind: 'auth',
        reason: 'client-mismatch'
      });
    }

    const url = new URL('/v1/auth/token', USER_BASE);
    url.searchParams.set('client_id', clientId);

    let payload;
    try {
      payload = await requestJson(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: clientId,
          client_secret: WEB_CLIENT_SECRET,
          grant_type: 'refresh_token',
          refresh_token: auth.refreshToken
        })
      }, auth);
    } catch (error) {
      if (error instanceof ApiRequestError && error.reason === 'invalid_grant') {
        await authStore.clear();
      }
      if (error instanceof ApiRequestError && (error.status === 403 || error.apiCode === 7)) {
        await authStore.clear();
        throw new ApiRequestError('PikPak login refresh was rejected', {
          kind: 'auth',
          status: error.status,
          reason: 'refresh-rejected',
          apiCode: error.apiCode,
          operation: error.operation
        });
      }
      throw error;
    }

    if (!payload.access_token) {
      throw new ApiRequestError('PikPak token response is incomplete', {
        reason: 'invalid-token-response'
      });
    }

    const nowMs = currentTime(now);
    const jwtTimes = decodeJwtTimes(payload.access_token);
    const expiresInMs = Number(payload.expires_in) * 1_000;
    const nextAuth = {
      ...auth,
      accessToken: payload.access_token,
      refreshToken: payload.refresh_token || auth.refreshToken,
      accessIssuedAt: Number.isFinite(jwtTimes.issuedAt) ? jwtTimes.issuedAt : nowMs,
      accessExpiresAt: Number.isFinite(jwtTimes.expiresAt)
        ? jwtTimes.expiresAt
        : nowMs + (Number.isFinite(expiresInMs) ? expiresInMs : 3_600_000),
      capturedAt: nowMs,
      captchaToken: ''
    };
    await authStore.save(nextAuth);
    return nextAuth;
  }

  async function getUsableAuth() {
    const auth = await authStore.get();
    const expiresAt = Number(auth?.accessExpiresAt);
    if (
      !auth?.accessToken
      || !auth?.deviceId
      || !Number.isFinite(expiresAt)
    ) {
      throw new ApiRequestError('PikPak login state is missing', {
        kind: 'auth',
        reason: 'missing-auth-context'
      });
    }

    if (expiresAt <= currentTime(now) + REFRESH_WINDOW_MS) {
      return { auth: await refreshAuth(auth), refreshedAccess: true };
    }
    return { auth, refreshedAccess: false };
  }

  async function refreshCaptcha(action, auth) {
    const clientId = effectiveClientId(auth);
    if (clientId !== WEB_CLIENT_ID) {
      throw new ApiRequestError('PikPak client identity is incompatible with the web client', {
        kind: 'auth',
        reason: 'client-mismatch'
      });
    }

    const timestamp = String(currentTime(now));
    const url = new URL('/v1/shield/captcha/init', USER_BASE);
    url.searchParams.set('client_id', clientId);
    const payload = await requestJson(url, {
      method: 'POST',
      headers: driveHeaders(auth, true),
      body: JSON.stringify({
        action,
        captcha_token: '',
        client_id: clientId,
        device_id: auth.deviceId,
        meta: {
          client_version: CLIENT_VERSION,
          package_name: PACKAGE_NAME,
          user_id: auth.userId || '',
          timestamp,
          captcha_sign: captchaSign(clientId, auth.deviceId, timestamp)
        },
        redirect_uri: 'xlaccsdk01://xbase.cloud/callback?state=harbor'
      })
    }, auth);

    if (payload.url || !payload.captcha_token) {
      throw new ApiRequestError('PikPak captcha initialization requires web verification', {
        kind: 'captcha',
        reason: 'captcha-init-failed'
      });
    }

    const nextAuth = { ...auth, captchaToken: payload.captcha_token, capturedAt: currentTime(now) };
    await authStore.save(nextAuth);
    return nextAuth;
  }

  async function driveRequest(path, { method = 'GET', body, allowEmpty = false } = {}) {
    let { auth, refreshedAccess } = await getUsableAuth();
    let refreshedCaptcha = false;

    while (true) {
      try {
        return await requestJson(new URL(path, DRIVE_BASE), {
          method,
          headers: driveHeaders(auth, body !== undefined),
          ...(body === undefined ? {} : { body: JSON.stringify(body) })
        }, auth, { allowEmpty });
      } catch (error) {
        if (!refreshedAccess && error instanceof ApiRequestError && ACCESS_ERROR_CODES.has(error.apiCode)) {
          auth = await refreshAuth(auth);
          refreshedAccess = true;
          continue;
        }
        if (!refreshedCaptcha && error instanceof ApiRequestError && error.apiCode === 9) {
          auth = await refreshCaptcha(`${method}:${path}`, auth);
          refreshedCaptcha = true;
          continue;
        }
        throw error;
      }
    }
  }

  return {
    async checkLogin() {
      const about = await driveRequest('/drive/v1/about');
      return { ok: true, about };
    },

    async listFolderPage({ parentId, pageToken } = {}) {
      const url = new URL('/drive/v1/files', DRIVE_BASE);
      url.searchParams.set('parent_id', String(parentId || ''));
      url.searchParams.set('limit', '500');
      url.searchParams.set('with_audit', 'true');
      url.searchParams.set('filters', JSON.stringify({
        phase: { eq: 'PHASE_TYPE_COMPLETE' },
        trashed: { eq: false }
      }));
      if (pageToken) url.searchParams.set('page_token', String(pageToken));

      const page = await driveRequest(`${url.pathname}${url.search}`);
      return {
        files: Array.isArray(page.files) ? page.files.map(pickReviewFields) : [],
        nextPageToken: page.next_page_token || ''
      };
    },

    async getFile(fileId) {
      const file = await driveRequest(`/drive/v1/files/${encodeURIComponent(String(fileId))}`);
      return pickReviewFields(file);
    },

    async trashFiles(fileIds) {
      if (!Array.isArray(fileIds) || fileIds.length === 0 || fileIds.some((id) => typeof id !== 'string' || !id)) {
        throw new TypeError('fileIds must be a non-empty string array');
      }
      return driveRequest('/drive/v1/files:batchTrash', {
        method: 'POST',
        body: { ids: fileIds },
        allowEmpty: true
      });
    }
  };
}
