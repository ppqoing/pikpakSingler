import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertDashboardSnapshot,
  buildChromeArguments,
  findChromeExecutable,
  findInstalledExtensionId,
} from '../scripts/chrome-smoke-lib.mjs';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));

function commandFailure(result) {
  return [result.stdout, result.stderr].filter(Boolean).join('\n');
}

function listArchiveEntries(zipPath) {
  const escapedZipPath = zipPath.replaceAll("'", "''");
  const result = spawnSync('powershell', [
    '-NoProfile',
    '-Command',
    `Add-Type -AssemblyName System.IO.Compression.FileSystem; `
      + `$archive = [IO.Compression.ZipFile]::OpenRead('${escapedZipPath}'); `
      + 'try { $archive.Entries.FullName } finally { $archive.Dispose() }',
  ], { encoding: 'utf8' });
  assert.equal(result.status, 0, commandFailure(result));
  return result.stdout.trim().split(/\r?\n/).map((entry) => entry.replaceAll('\\', '/'));
}

test('Chrome 构建生成独立的可加载目录和仅含运行时文件的 ZIP', async () => {
  const tempParent = resolve(projectRoot, '.tmp');
  await mkdir(tempParent, { recursive: true });
  const outputRoot = await mkdtemp(resolve(tempParent, 'chrome-package-'));

  try {
    const build = spawnSync('powershell', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      resolve(projectRoot, 'scripts/build-package.ps1'),
      '-Browser',
      'chrome',
      '-OutputRoot',
      outputRoot,
    ], {
      cwd: resolve(projectRoot, 'tests'),
      encoding: 'utf8',
    });
    assert.equal(build.status, 0, commandFailure(build));

    await access(resolve(outputRoot, 'chrome-stage/manifest.json'));
    const entries = listArchiveEntries(resolve(
      outputRoot,
      'pikpak-deduplicator-chrome-1.0.0.zip',
    ));
    assert.ok(entries.includes('manifest.json'));
    assert.equal(entries.some((entry) => /^(?:tests|docs|scripts|node_modules)\//.test(entry)), false);
  } finally {
    await rm(outputRoot, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('Chrome 自动测试只接受显式 Chrome for Testing 或测试浏览器路径', () => {
  const explicit = 'D:\\Portable\\ChromeForTesting\\chrome.exe';
  const alternate = 'D:\\Portable\\Chromium\\chrome.exe';
  const standard = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const existing = new Set([explicit, alternate, standard]);

  assert.equal(findChromeExecutable({
    env: {
      CHROME_FOR_TESTING_PATH: explicit,
      CHROME_PATH: alternate,
      ProgramFiles: 'C:\\Program Files',
    },
    exists: (path) => existing.has(path),
  }), explicit);

  assert.equal(findChromeExecutable({
    env: { CHROME_PATH: alternate, ProgramFiles: 'C:\\Program Files' },
    exists: (path) => existing.has(path),
  }), alternate);

  assert.throws(() => findChromeExecutable({
    env: { ProgramFiles: 'C:\\Program Files' },
    exists: (path) => existing.has(path),
  }), /Chrome for Testing/);
});

test('Chrome 启动参数只加载目标扩展并使用隔离用户目录和动态调试端口', () => {
  assert.deepEqual(buildChromeArguments({
    userDataDir: 'C:\\Temp\\pikpak-profile',
    extensionDir: 'D:\\repo\\dist\\chrome-stage',
  }), [
    '--user-data-dir=C:\\Temp\\pikpak-profile',
    '--disable-extensions-except=D:\\repo\\dist\\chrome-stage',
    '--load-extension=D:\\repo\\dist\\chrome-stage',
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-component-update',
  ]);

  assert.deepEqual(buildChromeArguments({
    userDataDir: 'C:\\Temp\\installed-profile',
    extensionDir: 'D:\\repo\\dist\\chrome-stage',
    loadExtension: false,
  }), [
    '--user-data-dir=C:\\Temp\\installed-profile',
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-component-update',
  ]);
});

test('Chrome Preferences 只返回路径匹配且启用的扩展 ID', () => {
  const extensionDir = 'D:\\repo\\dist\\chrome-stage';
  const preferences = {
    extensions: {
      settings: {
        aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: {
          path: 'D:\\repo\\other-extension',
          state: 1,
        },
        bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb: {
          path: 'd:/repo/dist/chrome-stage',
          state: 1,
        },
        cccccccccccccccccccccccccccccccc: {
          path: extensionDir,
          state: 0,
        },
      },
    },
  };

  assert.equal(findInstalledExtensionId(preferences, extensionDir), 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
  assert.equal(findInstalledExtensionId({ extensions: { settings: {} } }, extensionDir), null);
});

test('Chrome 管理页快照必须包含关键控件和成功的脱敏 GET_STATE 响应', () => {
  const validSnapshot = {
    title: 'PikPak 云端去重',
    controls: {
      'open-login': true,
      'refresh-auth': true,
      'start-scan': true,
      'select-first': true,
      'select-non-first': true,
      'clear-selection': true,
      'open-trash-confirm': true,
      'export-logs': true,
    },
    messageResponse: {
      ok: true,
      authenticated: false,
      authMissingFields: ['accessToken', 'deviceId'],
      scan: null,
      job: null,
      sortDirection: 'asc',
      activeScanId: null,
      activeJobId: null,
    },
  };

  assert.doesNotThrow(() => assertDashboardSnapshot(validSnapshot));
  assert.throws(
    () => assertDashboardSnapshot({
      ...validSnapshot,
      controls: { ...validSnapshot.controls, 'start-scan': false },
    }),
    /start-scan/,
  );
  assert.throws(
    () => assertDashboardSnapshot({
      ...validSnapshot,
      messageResponse: { ...validSnapshot.messageResponse, accessToken: 'secret' },
    }),
    /accessToken/,
  );
});
