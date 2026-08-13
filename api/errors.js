const MAX_MESSAGE_LENGTH = 500;

export class ApiRequestError extends Error {
  constructor(message, {
    kind = 'api',
    status = 0,
    retryAfterMs,
    reason = 'api-error',
    apiCode = 0,
    operation
  } = {}) {
    super(String(message || 'PikPak API request failed'));
    this.name = 'ApiRequestError';
    this.kind = kind;
    this.status = Number(status) || 0;
    this.retryAfterMs = Number.isFinite(retryAfterMs) ? retryAfterMs : undefined;
    this.reason = String(reason || 'api-error');
    this.apiCode = Number(apiCode) || 0;
    this.operation = operation ? String(operation) : undefined;
  }
}

export function redactApiMessage(value, secrets = []) {
  let message = String(value ?? '');

  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 2) {
      message = message.replaceAll(secret, '[redacted]');
    }
  }

  message = message
    .replace(/(authorization\s*[:=]\s*bearer\s+)[^\s,;]+/gi, '$1[redacted]')
    .replace(/\bbearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
    .replace(/((?:access|refresh|captcha)[_-]?token|device[_-]?id)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]');

  return message.slice(0, MAX_MESSAGE_LENGTH);
}
