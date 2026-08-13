import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, readFile, readdir } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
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
const expectedPermissions = ['alarms', 'downloads', 'storage', 'unlimitedStorage'];
const expectedHostPermissions = [
  'https://api-drive.mypikpak.com/*',
  'https://mypikpak.com/*',
  'https://user.mypikpak.com/*',
];
const forbiddenPatterns = [
  ['永久删除路由 batchDelete', /batchDelete/i],
  ['清空回收站路由 trash:empty', /trash:empty/i],
  ['文件下载字段 web_content_link', /web_content_link/i],
  ['文件下载字段 download_url', /download_url/i],
  ['媒体下载链接', /medias[\s\S]{0,120}\blink\b/i],
  ['浏览器遥测接口 sendBeacon', /\bsendBeacon\b/i],
  ['常见遥测服务', /(?:google-analytics|sentry\.io|segment\.io|api\.mixpanel\.com|amplitude\.com)/i],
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
  const absoluteDirectory = resolve(projectRoot, directory);
  const entries = await readdir(absoluteDirectory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const child = resolve(absoluteDirectory, entry.name);
    if (entry.isDirectory()) return collectFiles(relative(projectRoot, child));
    return [child];
  }));
  return nested.flat();
}

function assertAllowedUrls(source, file) {
  const relativeFile = relative(projectRoot, file).replaceAll('\\', '/');
  for (const match of source.matchAll(/https?:\/\/[^\s"'`<>)]+/gi)) {
    if (relativeFile === 'lib/md5.js'
      && md5DocumentationUrls.has(match[0])) continue;
    if (nonNetworkParserUrls.get(relativeFile)?.has(match[0])) continue;
    const hostname = new URL(match[0]).hostname.toLowerCase();
    assert.ok(
      hostname === 'mypikpak.com' || hostname.endsWith('.mypikpak.com'),
      `${relative(projectRoot, file)} 包含非 PikPak 网络目标 ${match[0]}`,
    );
  }
}

function checkJavaScript(file) {
  const result = spawnSync(process.execPath, ['--check', file], {
    cwd: projectRoot,
    encoding: 'utf8',
  });
  assert.equal(
    result.status,
    0,
    `${relative(projectRoot, file)} 语法检查失败\n${result.stdout}${result.stderr}`,
  );
}

async function main() {
  const manifest = JSON.parse(await readFile(resolve(projectRoot, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3, 'manifest_version 必须为 3');
  assert.equal(manifest.version, '0.1.0', 'manifest 版本必须为 0.1.0');
  assert.deepEqual([...manifest.permissions].sort(), expectedPermissions, 'manifest permissions 不精确');
  assert.deepEqual([...manifest.host_permissions].sort(), expectedHostPermissions, 'manifest host_permissions 不精确');

  const referencedFiles = [
    manifest.background?.service_worker,
    ...manifest.content_scripts.flatMap(({ js = [] }) => js),
    'dashboard/index.html',
    'dashboard/styles.css',
    'dashboard/dashboard-model.js',
    'dashboard/virtual-list.js',
    'dashboard/app.js',
  ];
  assert.equal(referencedFiles.includes(undefined), false, 'manifest 缺少 service worker 引用');
  await Promise.all(referencedFiles.map((file) => access(resolve(projectRoot, file))));

  const dashboardHtml = await readFile(resolve(projectRoot, 'dashboard/index.html'), 'utf8');
  assert.match(dashboardHtml, /<link\b[^>]*href=["']styles\.css["']/i, '管理页未引用 styles.css');
  assert.match(
    dashboardHtml,
    /<script\b[^>]*type=["']module["'][^>]*src=["']app\.js["']/i,
    '管理页未以 module 引用 app.js',
  );

  const runtimeFiles = (await Promise.all(runtimeDirectories.map(collectFiles))).flat();
  let javascriptCount = 0;
  for (const file of runtimeFiles) {
    if (!/\.(?:js|html|css)$/i.test(file)) continue;
    const source = await readFile(file, 'utf8');
    for (const [label, pattern] of forbiddenPatterns) {
      assert.doesNotMatch(source, pattern, `${relative(projectRoot, file)} 包含${label}`);
    }
    assertAllowedUrls(source, file);

    if (file.endsWith('.js')) {
      checkJavaScript(file);
      javascriptCount += 1;
    }
  }

  console.log(`运行时检查通过：${javascriptCount} 个 JavaScript 文件语法正确，未发现危险路由、PikPak 云端文件下载、遥测或外域。`);
}

main().catch((error) => {
  console.error(`运行时检查失败：${error.message}`);
  process.exitCode = 1;
});
