import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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
