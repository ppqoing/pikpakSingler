(function (root) {
  'use strict';

  const FIELD_MAP = Object.freeze({
    access_token: 'accessToken', accesstoken: 'accessToken',
    refresh_token: 'refreshToken', refreshtoken: 'refreshToken',
    user_id: 'userId', userid: 'userId', sub: 'userId',
    client_id: 'clientId', clientid: 'clientId',
    device_id: 'deviceId', deviceid: 'deviceId', _deviceid: 'deviceId',
    captcha_token: 'captchaToken', captchatoken: 'captchaToken',
  });
  const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

  function decodeJwt(token) {
    if (!JWT_RE.test(String(token || ''))) return null;
    try {
      const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      return JSON.parse(atob(payload + '='.repeat((4 - payload.length % 4) % 4)));
    } catch {
      return null;
    }
  }

  function add(group, field, value) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (typeof item === 'string' && item && !group[field].includes(item)) group[field].push(item);
    }
  }

  function collect(value, group, depth = 0) {
    if (!value || typeof value !== 'object' || depth > 6) return;
    for (const [key, child] of Object.entries(value)) {
      const field = FIELD_MAP[key.toLowerCase()];
      if (field) add(group, field, child);
      if (child && typeof child === 'object') collect(child, group, depth + 1);
      if (typeof child === 'string' && /^[{[]/.test(child.trim())) {
        try { collect(JSON.parse(child), group, depth + 1); } catch { /* ignore non-JSON values */ }
      }
    }
  }

  function normalizeDirectDeviceId(key, value) {
    const normalizedKey = String(key).toLowerCase();
    const raw = String(value || '');
    if (normalizedKey !== 'deviceid' && normalizedKey !== '_deviceid') return raw;
    const tail = raw.split('.').pop() || '';
    return tail.substring(0, 32);
  }

  function missingSnapshotFields(snapshot) {
    const missing = ['accessToken', 'refreshToken', 'userId', 'clientId', 'deviceId']
      .filter((field) => !snapshot[field]);
    if (!Number.isFinite(Number(snapshot.accessExpiresAt))) missing.push('accessExpiresAt');
    return missing;
  }

  function selectSnapshot(entries, { now = Date.now() } = {}) {
    const candidates = [];
    const deviceIds = new Set((entries || [])
      .filter((entry) => Array.isArray(entry) && entry.length >= 2 && ['device_id', 'deviceid', '_deviceid'].includes(String(entry[0]).toLowerCase()))
      .map((entry) => normalizeDirectDeviceId(entry[0], entry[1]))
      .filter(Boolean));
    if (deviceIds.size > 1) return { ok: false, reason: 'ambiguous_device_context' };
    const groups = [];
    for (const entry of entries || []) {
      if (!Array.isArray(entry) || entry.length < 2 || typeof entry[1] !== 'string') continue;
      let parsed;
      try { parsed = JSON.parse(entry[1]); } catch { continue; }
      const group = { accessToken: [], refreshToken: [], userId: [], clientId: [], deviceId: [], captchaToken: [] };
      collect(parsed, group);
      if (group.deviceId.length > 1) return { ok: false, reason: 'ambiguous_device_context' };
      for (const deviceId of group.deviceId) deviceIds.add(deviceId);
      groups.push({ sourceKey: String(entry[0]), group });
    }
    if (deviceIds.size > 1) return { ok: false, reason: 'ambiguous_device_context' };
    const supplementalDeviceId = [...deviceIds][0] || '';
    for (const { sourceKey, group } of groups) {
      if (!group.deviceId.length && supplementalDeviceId) group.deviceId.push(supplementalDeviceId);
      if (!group.refreshToken.length) continue;
      for (const accessToken of group.accessToken) {
        const claims = decodeJwt(accessToken);
        const expiresAt = Number(claims?.exp || 0) * 1000;
        if (!claims || expiresAt <= now - 60_000) continue;
        for (const refreshToken of group.refreshToken) {
          const userId = String(claims.sub || group.userId[0] || '');
          const clientId = String(claims.client_id || claims.azp || group.clientId[0] || '');
          const deviceId = group.deviceId[0] || '';
          candidates.push({
            schemaVersion: 2, platform: 'pikpak', accessToken, refreshToken, userId, clientId, deviceId,
            captchaToken: group.captchaToken[0] || '', accessExpiresAt: expiresAt,
            accessIssuedAt: Number(claims.iat || 0) * 1000, sourceKey, capturedAt: now,
            sessionId: ['pikpak', userId, clientId, deviceId, sourceKey].join(':'),
          });
        }
      }
    }
    if (!candidates.length) return { ok: false, reason: 'missing_snapshot' };
    const completeCandidates = candidates.filter((candidate) => missingSnapshotFields(candidate).length === 0);
    if (!completeCandidates.length) {
      candidates.sort((a, b) => b.accessExpiresAt - a.accessExpiresAt || b.accessIssuedAt - a.accessIssuedAt);
      return {
        ok: false,
        reason: 'incomplete_snapshot',
        diagnostics: { missingFields: missingSnapshotFields(candidates[0]) },
      };
    }
    completeCandidates.sort((a, b) => b.accessExpiresAt - a.accessExpiresAt || b.accessIssuedAt - a.accessIssuedAt);
    const best = completeCandidates[0];
    const identityFields = ['sessionId', 'sourceKey', 'deviceId', 'accessToken', 'refreshToken', 'captchaToken'];
    if (completeCandidates.slice(1).some((item) => item.accessExpiresAt === best.accessExpiresAt && item.accessIssuedAt === best.accessIssuedAt && identityFields.some((field) => item[field] !== best[field]))) {
      return { ok: false, reason: 'ambiguous_snapshot' };
    }
    return { ok: true, snapshot: best };
  }

  function mergeSnapshot(current, incoming) {
    if (!current || current.sessionId !== incoming.sessionId) return { ...incoming };
    const accessChanged = incoming.accessToken && incoming.accessToken !== current.accessToken;
    const merged = { ...current, ...Object.fromEntries(Object.entries(incoming).filter(([, value]) => value !== '' && value != null)) };
    if (accessChanged && !incoming.captchaToken) merged.captchaToken = '';
    return merged;
  }

  function isAllowedSyncSender(url) {
    try { return new URL(url).origin === 'https://mypikpak.com'; } catch { return false; }
  }

  function redactSecrets(value) {
    return String(value ?? '')
      .replace(/[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[凭证已隐藏]')
      .replace(/((?:access|refresh|captcha)[_-]?token\s*[=:]\s*)[^\s,;}]+/gi, '$1[凭证已隐藏]');
  }

  root.PikPakAuthSession = Object.freeze({ decodeJwt, selectSnapshot, mergeSnapshot, isAllowedSyncSender, redactSecrets });
})(globalThis);
