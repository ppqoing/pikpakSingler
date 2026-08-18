import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  REQUIRED_DASHBOARD_CONTROLS,
  assertDashboardSnapshot,
  buildChromeArguments,
  findChromeExecutable,
  findInstalledExtensionId,
} from './chrome-smoke-lib.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const extensionDir = resolve(projectRoot, 'dist/chrome-stage');
const waitTimeoutMs = 30_000;

class CdpSession {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    socket.addEventListener('message', (event) => this.#handleMessage(event.data));
    socket.addEventListener('close', () => this.#rejectPending(new Error('Chrome DevTools 连接已关闭')));
    socket.addEventListener('error', () => this.#rejectPending(new Error('Chrome DevTools 连接失败')));
  }

  static async connect(url) {
    const socket = new WebSocket(url);
    await new Promise((resolveOpen, rejectOpen) => {
      const timer = setTimeout(() => rejectOpen(new Error('连接 Chrome DevTools 超时')), 10_000);
      socket.addEventListener('open', () => {
        clearTimeout(timer);
        resolveOpen();
      }, { once: true });
      socket.addEventListener('error', () => {
        clearTimeout(timer);
        rejectOpen(new Error('无法连接 Chrome DevTools'));
      }, { once: true });
    });
    return new CdpSession(socket);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolveResult, rejectResult) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectResult(new Error(`Chrome DevTools 命令超时：${method}`));
      }, 10_000);
      this.pending.set(id, { resolveResult, rejectResult, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.close();
  }

  #handleMessage(rawMessage) {
    const message = JSON.parse(String(rawMessage));
    if (!message.id || !this.pending.has(message.id)) return;
    const pending = this.pending.get(message.id);
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      pending.rejectResult(new Error(message.error.message || 'Chrome DevTools 命令失败'));
    } else {
      pending.resolveResult(message.result);
    }
  }

  #rejectPending(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.rejectResult(error);
    }
    this.pending.clear();
  }
}

async function main() {
  await access(resolve(extensionDir, 'manifest.json'));
  const chromePath = findChromeExecutable();
  const configuredProfile = process.env.CHROME_USER_DATA_DIR?.trim();
  const ownsUserDataDir = !configuredProfile;
  const userDataDir = configuredProfile
    ? resolve(configuredProfile)
    : await mkdtemp(join(tmpdir(), 'pikpak-chrome-smoke-'));
  if (configuredProfile) await access(userDataDir);
  const output = [];
  let chromeProcess;
  let browserSession;
  let pageSession;

  try {
    const args = [
      ...buildChromeArguments({
        userDataDir,
        extensionDir,
        loadExtension: ownsUserDataDir,
      }),
      '--window-size=1280,900',
      'about:blank',
    ];
    chromeProcess = spawn(chromePath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: false,
    });
    captureOutput(chromeProcess.stdout, output);
    captureOutput(chromeProcess.stderr, output);
    chromeProcess.once('error', (error) => output.push(error.message));

    const port = await waitFor('Chrome 调试端口', async () => {
      assertChromeRunning(chromeProcess, output);
      const value = await readTextIfExists(resolve(userDataDir, 'DevToolsActivePort'));
      const parsed = Number(value?.split(/\r?\n/, 1)[0]);
      return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
    });
    const devToolsBase = `http://127.0.0.1:${port}`;

    const extensionId = await waitFor('Chrome 扩展注册', async () => {
      assertChromeRunning(chromeProcess, output);
      for (const filename of ['Preferences', 'Secure Preferences']) {
        const preferences = await readJsonIfExists(resolve(userDataDir, 'Default', filename));
        const id = findInstalledExtensionId(preferences, extensionDir);
        if (id) return id;
      }
      return null;
    });

    const version = await fetchJson(`${devToolsBase}/json/version`);
    browserSession = await CdpSession.connect(version.webSocketDebuggerUrl);

    const dashboardUrl = `chrome-extension://${extensionId}/dashboard/index.html`;
    const target = await fetchJson(
      `${devToolsBase}/json/new?${encodeURIComponent(dashboardUrl)}`,
      { method: 'PUT' },
    );
    pageSession = await CdpSession.connect(target.webSocketDebuggerUrl);

    const snapshot = await waitFor('Chrome 管理页与后台消息', async () => {
      const result = await pageSession.send('Runtime.evaluate', {
        expression: dashboardExpression(),
        awaitPromise: true,
        returnByValue: true,
      });
      if (result.exceptionDetails) return null;
      return result.result?.value || null;
    });
    assertDashboardSnapshot(snapshot);

    console.log(`Chrome 可执行文件：${chromePath}`);
    console.log(`Chrome 扩展 ID：${extensionId}`);
    console.log('Chrome 本地烟雾测试通过：管理页、关键控件和 GET_STATE 后台消息均正常。');
  } catch (error) {
    const diagnostics = output.join('').trim();
    if (diagnostics) console.error(`Chrome 输出：\n${diagnostics.slice(-8_000)}`);
    throw error;
  } finally {
    pageSession?.close();
    if (browserSession) {
      await browserSession.send('Browser.close').catch(() => {});
      browserSession.close();
    }
    if (chromeProcess?.exitCode === null) {
      await Promise.race([once(chromeProcess, 'exit'), delay(5_000)]).catch(() => {});
    }
    if (chromeProcess?.exitCode === null) chromeProcess.kill();
    if (ownsUserDataDir) {
      await rm(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    }
  }
}

function dashboardExpression() {
  return `(() => new Promise((resolveSnapshot) => {
    const controls = Object.fromEntries(${JSON.stringify(REQUIRED_DASHBOARD_CONTROLS)}
      .map((id) => [id, Boolean(document.getElementById(id))]));
    chrome.runtime.sendMessage({ type: 'GET_STATE' }, (messageResponse) => {
      const runtimeError = chrome.runtime.lastError?.message;
      resolveSnapshot({
        title: document.title,
        controls,
        messageResponse: runtimeError ? { ok: false, code: 'runtime-error', message: runtimeError } : messageResponse,
      });
    });
  }))()`;
}

async function waitFor(label, operation) {
  const deadline = Date.now() + waitTimeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await operation();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(200);
  }
  const suffix = lastError ? `：${lastError.message}` : '';
  throw new Error(`${label}等待超过 ${waitTimeoutMs / 1000} 秒${suffix}`);
}

function assertChromeRunning(chromeProcess, output) {
  if (chromeProcess.exitCode === null) return;
  const diagnostics = output.join('').trim().slice(-4_000);
  throw new Error(`Chrome 提前退出，代码 ${chromeProcess.exitCode}${diagnostics ? `：${diagnostics}` : ''}`);
}

function captureOutput(stream, output) {
  stream?.on('data', (chunk) => {
    output.push(String(chunk));
    if (output.length > 100) output.shift();
  });
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) throw new Error(`Chrome DevTools HTTP ${response.status}: ${url}`);
  return response.json();
}

async function readTextIfExists(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EBUSY') return null;
    throw error;
  }
}

async function readJsonIfExists(path) {
  const source = await readTextIfExists(path);
  if (!source) return null;
  try {
    return JSON.parse(source);
  } catch {
    return null;
  }
}

function delay(milliseconds) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

main().catch((error) => {
  console.error(`Chrome 本地烟雾测试失败：${error.message}`);
  process.exitCode = 1;
});
