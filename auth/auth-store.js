function redact(value) {
  return String(value ?? '')
    .replace(/((?:access|refresh|captcha)[_-]?token\s*[=:]\s*)[^\s,;}]+/gi, '$1[凭证已隐藏]')
    .replace(/[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[凭证已隐藏]');
}

function sanitizeIssue(issue) {
  if (!issue || typeof issue !== 'object') return { message: redact(issue) };
  if (Array.isArray(issue)) return issue.map((child) => sanitizeIssueValue(child));
  return Object.fromEntries(Object.entries(issue).map(([key, value]) => [key, sanitizeIssueValue(value, key)]));
}

function sanitizeIssueValue(value, key = '') {
  const normalizedKey = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (normalizedKey.includes('token') || normalizedKey.includes('cookie') || normalizedKey.includes('authorization') || normalizedKey === 'deviceid' || normalizedKey === 'devicesign') {
    return '[凭证已隐藏]';
  }
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((child) => sanitizeIssueValue(child));
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.entries(value).map(([childKey, child]) => [childKey, sanitizeIssueValue(child, childKey)]),
  );
  return value;
}

const REQUIRED_AUTH_FIELDS = Object.freeze([
  'accessToken',
  'refreshToken',
  'userId',
  'clientId',
  'deviceId',
]);

export function getMissingAuthFields(auth) {
  const missing = REQUIRED_AUTH_FIELDS.filter(field => !auth?.[field]);
  if (!Number.isFinite(Number(auth?.accessExpiresAt))) missing.push('accessExpiresAt');
  return missing;
}

export function createAuthStore(chromeApi) {
  return {
    async get() {
      return (await chromeApi.storage.local.get('pikpakAuth')).pikpakAuth || null;
    },
    async save(snapshot) {
      await chromeApi.storage.local.set({ pikpakAuth: snapshot, pikpakAuthIssue: null });
    },
    async clear() {
      await chromeApi.storage.local.remove(['pikpakAuth', 'pikpakAuthIssue']);
    },
    async saveIssue(issue) {
      await chromeApi.storage.local.set({ pikpakAuthIssue: sanitizeIssue(issue) });
    },
  };
}
