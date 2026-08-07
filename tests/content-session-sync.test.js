import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../content/pikpak-session-sync.js', import.meta.url), 'utf8');

test('token 不变但设备上下文后到时重新同步完整快照', async () => {
  const sent = [];
  let deviceId = '';
  let poll;
  let selectOptions;
  const base = {
    accessToken: 'access',
    refreshToken: 'refresh',
    userId: 'user',
    clientId: 'client',
    accessExpiresAt: 1_800_000_000_000,
    captchaToken: '',
  };
  const context = {
    location: { href: 'https://mypikpak.com/drive' },
    localStorage: { length: 0, key() { return null; }, getItem() { return null; } },
    PikPakAuthSession: {
      isAllowedSyncSender: () => true,
      selectSnapshot: (_entries, options) => {
        selectOptions = options;
        return { ok: true, snapshot: { ...base, deviceId } };
      },
      redactSecrets: value => String(value),
    },
    chrome: { runtime: { async sendMessage(message) { sent.push(message); return { ok: true }; } } },
    setInterval(callback) { poll = callback; },
  };
  vm.createContext(context);
  vm.runInContext(source, context);
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(selectOptions.platform, 'pikpak');

  deviceId = '0123456789abcdef0123456789abcdef';
  await poll();

  assert.equal(sent.length, 2);
  assert.equal(sent[0].snapshot.deviceId, '');
  assert.equal(sent[1].snapshot.deviceId, deviceId);
});
