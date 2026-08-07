const FALLBACK_DELAYS = [5_000, 15_000, 30_000, 60_000, 120_000];
const MAX_DELAY_MS = 600_000;
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504, 509]);

function fallbackDelay(attempt) {
  const safeAttempt = Math.max(0, Math.trunc(Number(attempt) || 0));
  if (safeAttempt < FALLBACK_DELAYS.length) return FALLBACK_DELAYS[safeAttempt];

  const exponent = safeAttempt - (FALLBACK_DELAYS.length - 1);
  if (exponent >= 3) return MAX_DELAY_MS;
  return Math.min(FALLBACK_DELAYS.at(-1) * (2 ** exponent), MAX_DELAY_MS);
}

export function classifyRetry(error, { attempt, nowMs }) {
  if (error?.kind === 'auth' || error?.kind === 'captcha') {
    return { kind: 'pause-auth', reason: error.kind };
  }

  if (error?.kind === 'network' || RETRYABLE_STATUS.has(error?.status)) {
    const requestedDelay = Number.isFinite(error?.retryAfterMs)
      ? Math.max(0, error.retryAfterMs)
      : fallbackDelay(attempt);
    const delayMs = Math.min(requestedDelay, MAX_DELAY_MS);
    return {
      kind: 'retry',
      delayMs,
      nextRetryAt: Number(nowMs) + delayMs,
      reason: error?.reason || 'retryable-error'
    };
  }

  return { kind: 'terminal', reason: error?.reason || 'terminal-error' };
}
