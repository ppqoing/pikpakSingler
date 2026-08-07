import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';

test('manifest 只声明 PikPak 去重所需权限', async () => {
  const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions.sort(), ['alarms', 'storage', 'unlimitedStorage']);
  assert.deepEqual(manifest.host_permissions.sort(), [
    'https://api-drive.mypikpak.com/*',
    'https://mypikpak.com/*',
    'https://user.mypikpak.com/*',
  ]);
  assert.equal(manifest.background.type, 'module');
  assert.equal(manifest.content_scripts.length, 1);
  assert.deepEqual(manifest.content_scripts[0].matches, ['https://mypikpak.com/*']);
  await access(new URL(`../${manifest.background.service_worker}`, import.meta.url));
});
