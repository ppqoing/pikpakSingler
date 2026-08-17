import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const runtimeDirectories = [
  'auth',
  'content',
  'api',
  'lib',
  'core',
  'storage',
  'tasks',
  'background',
  'dashboard',
  'diagnostics',
];
const md5DocumentationUrls = new Set([
  'https://github.com/blueimp/JavaScript-MD5',
  'https://blueimp.net',
  'https://opensource.org/licenses/MIT',
  'http://pajhome.org.uk/crypt/md5',
]);
const nonNetworkParserUrls = new Map([
  ['diagnostics/diagnostic-logger.js', new Set(['https://diagnostic.invalid'])],
]);

async function collectFiles(directory) {
  const entries = await readdir(resolve(projectRoot, directory), { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const child = `${directory}/${entry.name}`;
    return entry.isDirectory() ? collectFiles(child) : [child];
  }));
  return files.flat();
}

function commandFailure(result) {
  return [result.stdout, result.stderr].filter(Boolean).join('\n');
}

test('manifest 只声明 PikPak 去重所需权限', async () => {
  const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, '1.0.0');
  assert.deepEqual(manifest.permissions.sort(), ['alarms', 'downloads', 'storage', 'unlimitedStorage']);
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

test('manifest 和管理页引用的运行时文件全部存在', async () => {
  const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
  const manifestScripts = [
    manifest.background.service_worker,
    ...manifest.content_scripts.flatMap(({ js = [] }) => js),
  ];
  const dashboardAssets = [
    'dashboard/index.html',
    'dashboard/styles.css',
    'dashboard/dashboard-model.js',
    'dashboard/virtual-list.js',
    'dashboard/app.js',
  ];

  await Promise.all([...manifestScripts, ...dashboardAssets].map((path) => (
    access(resolve(projectRoot, path))
  )));

  const dashboardHtml = await readFile(resolve(projectRoot, 'dashboard/index.html'), 'utf8');
  assert.match(dashboardHtml, /<link\b[^>]*href=["']styles\.css["']/i);
  assert.match(dashboardHtml, /<script\b[^>]*type=["']module["'][^>]*src=["']app\.js["']/i);
  assert.match(dashboardHtml, /<button\b[^>]*id=["']export-logs["'][^>]*>\s*导出诊断日志\s*<\/button>/i);
});

test('运行时不包含永久删除、PikPak 云端文件下载、遥测或 PikPak 以外的网络目标', async () => {
  const files = (await Promise.all(runtimeDirectories.map(collectFiles))).flat();
  const forbidden = [
    ['永久删除路由 batchDelete', /batchDelete/i],
    ['清空回收站路由 trash:empty', /trash:empty/i],
    ['文件下载字段 web_content_link', /web_content_link/i],
    ['文件下载字段 download_url', /download_url/i],
    ['媒体下载链接', /medias[\s\S]{0,120}\blink\b/i],
    ['浏览器遥测接口 sendBeacon', /\bsendBeacon\b/i],
    ['常见遥测服务', /(?:google-analytics|sentry\.io|segment\.io|api\.mixpanel\.com|amplitude\.com)/i],
  ];

  for (const file of files) {
    if (!/\.(?:js|html|css)$/i.test(file)) continue;
    const source = await readFile(resolve(projectRoot, file), 'utf8');
    for (const [label, pattern] of forbidden) {
      assert.doesNotMatch(source, pattern, `${file} 包含${label}`);
    }

    for (const match of source.matchAll(/https?:\/\/[^\s"'`<>)]+/gi)) {
      if (file === 'lib/md5.js' && md5DocumentationUrls.has(match[0])) continue;
      if (nonNetworkParserUrls.get(file)?.has(match[0])) continue;
      const hostname = new URL(match[0]).hostname.toLowerCase();
      assert.ok(
        hostname === 'mypikpak.com' || hostname.endsWith('.mypikpak.com'),
        `${file} 包含非 PikPak 网络目标 ${match[0]}`,
      );
    }
  }
});

test('运行时检查脚本对当前扩展执行完整检查', () => {
  const result = spawnSync(process.execPath, [resolve(projectRoot, 'scripts/check-runtime.mjs')], {
    cwd: resolve(projectRoot, 'tests'),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, commandFailure(result));
});

test('打包脚本从任意工作目录构建仅含运行时文件的 ZIP', async () => {
  const buildScript = resolve(projectRoot, 'scripts/build-package.ps1');
  const tempParent = resolve(projectRoot, '.tmp');
  await mkdir(tempParent, { recursive: true });
  const outputRoot = await mkdtemp(resolve(tempParent, 'edge-package-'));

  try {
    const build = spawnSync('powershell', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      buildScript,
      '-Browser',
      'edge',
      '-OutputRoot',
      outputRoot,
    ], {
      cwd: resolve(projectRoot, 'tests'),
      encoding: 'utf8',
    });
    assert.equal(build.status, 0, commandFailure(build));

    const zipPath = resolve(outputRoot, 'pikpak-deduplicator-1.0.0.zip');
    const escapedZipPath = zipPath.replaceAll("'", "''");
    const listArchive = spawnSync('powershell', [
      '-NoProfile',
      '-Command',
      `Add-Type -AssemblyName System.IO.Compression.FileSystem; `
        + `$archive = [IO.Compression.ZipFile]::OpenRead('${escapedZipPath}'); `
        + 'try { $archive.Entries.FullName } finally { $archive.Dispose() }',
    ], { encoding: 'utf8' });
    assert.equal(listArchive.status, 0, commandFailure(listArchive));

    const actualEntries = listArchive.stdout.trim().split(/\r?\n/).map((path) => path.replaceAll('\\', '/')).sort();
    const expectedEntries = ['manifest.json'];
    for (const directory of runtimeDirectories) {
      expectedEntries.push(...await collectFiles(directory));
    }
    expectedEntries.sort();

    assert.deepEqual(actualEntries, expectedEntries);
    assert.ok(actualEntries.includes('manifest.json'));
    assert.equal(actualEntries.some((path) => /^(?:tests|docs|scripts|node_modules)\//.test(path)), false);
    assert.equal(actualEntries.some((path) => path.startsWith(`${basename(projectRoot)}/`)), false);
  } finally {
    await rm(outputRoot, { recursive: true, force: true, maxRetries: 3 });
  }
});
