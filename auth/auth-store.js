function redact(value) {
  return String(value ?? '')
    .replace(/((?:access|refresh|captcha)[_-]?token\s*[=:]\s*)[^\s,;}]+/gi, '$1[凭证已隐藏]')
    .replace(/[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[凭证已隐藏]');
}

function sanitizeIssue(issue) {
  if (!issue || typeof issue !== 'object') return { message: redact(issue) };
  if (Array.isArray(issue)) return issue.map(sanitizeIssueValue);
  return Object.fromEntries(Object.entries(issue).map(([key, value]) => [key, sanitizeIssueValue(value)]));
}

function sanitizeIssueValue(value) {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(sanitizeIssueValue);
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, sanitizeIssueValue(child)]),
  );
  return value;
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
