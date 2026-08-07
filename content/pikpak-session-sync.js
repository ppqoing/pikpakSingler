(function () {
  'use strict';

  if (!globalThis.PikPakAuthSession || !PikPakAuthSession.isAllowedSyncSender(location.href)) return;

  function readEntries() {
    const entries = [];
    try {
      for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index);
        const value = key && localStorage.getItem(key);
        if (key && value) entries.push([key, value]);
      }
    } catch { /* localStorage may be unavailable during navigation */ }
    return entries;
  }

  let lastSent = '';
  let lastIssue = '';
  async function sync() {
    const selected = PikPakAuthSession.selectSnapshot(readEntries(), { platform: 'pikpak' });
    if (!selected.ok) {
      const issue = { reason: selected.reason };
      const signature = JSON.stringify(issue);
      if (signature === lastIssue) return;
      try {
        await chrome.runtime.sendMessage({ type: 'TOKEN_SYNC_ISSUE', issue: { reason: PikPakAuthSession.redactSecrets(issue.reason) } });
        lastIssue = signature;
      } catch { /* retry during the next polling interval */ }
      return;
    }
    const snapshot = selected.snapshot;
    const signature = JSON.stringify([
      snapshot.sessionId,
      snapshot.accessToken,
      snapshot.refreshToken,
      snapshot.userId,
      snapshot.clientId,
      snapshot.deviceId,
      snapshot.accessExpiresAt,
      snapshot.captchaToken,
    ]);
    if (signature === lastSent) return;
    try {
      const response = await chrome.runtime.sendMessage({ type: 'TOKEN_SYNC', snapshot });
      if (response?.ok) {
        lastSent = signature;
        lastIssue = '';
      }
    } catch { /* retry during the next polling interval */ }
  }

  sync();
  setInterval(sync, 5_000);
})();
