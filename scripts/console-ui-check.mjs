#!/usr/bin/env node
/**
 * UI check for the console connection banner and reconnect.
 *
 * Starts a temporary dashboard, opens the console in a hidden Electron window,
 * blocks the WebSocket once, checks the warning banner, then unblocks it and
 * checks that history and live output come back.
 *
 * Usage: npm run console:ui
 * Screenshots go to the system temp folder.
 */
import { app, BrowserWindow, session } from 'electron';
import { spawn, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

app.disableHardwareAcceleration();

const root = path.resolve(import.meta.dirname, '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const offlineShot = path.join(os.tmpdir(), 'gsm-console-offline.png');
const onlineShot = path.join(os.tmpdir(), 'gsm-console-online.png');

let child = null;
let dataDir = '';
let base = '';
let cookie = '';
let win = null;
let blockWs = true;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(label, fn, timeoutMs = 15_000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `${label} timed out after ${Math.round(timeoutMs / 1000)}s${
      lastError ? `: ${lastError.message}` : ''
    }`,
  );
}

async function api(method, apiPath, body) {
  const headers = { Origin: base };
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${base}${apiPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const setCookies =
    typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
  for (const setCookie of setCookies) {
    const match = /^gsm_session=([^;]*)/.exec(setCookie);
    if (match?.[1]) cookie = `gsm_session=${match[1]}`;
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(`${method} ${apiPath} -> ${response.status} ${JSON.stringify(data)}`);
  }
  return data;
}

async function pageValue(expression) {
  if (!win) return null;
  return win.webContents.executeJavaScript(expression, true).catch(() => null);
}

async function waitForPage(expression, timeoutMs = 20_000) {
  return waitFor(
    'page condition',
    async () => pageValue(expression),
    timeoutMs,
    300,
  );
}

async function run() {
  console.log('\nGSM console UI check\n');
  const dashboardPort = await freePort();
  const gamePort = await freePort();
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gsm-ui-check-'));
  base = `http://127.0.0.1:${dashboardPort}`;
  console.log(`  Dashboard  ${base}`);
  console.log(`  Data       ${dataDir}\n`);

  child = spawn(process.env.npm_node_execpath || 'node', [
    path.join(root, 'server', 'src', 'index.ts'),
  ], {
    cwd: root,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(dashboardPort),
      DATA_DIR: dataDir,
      GSM_SEED_DEMO: 'false',
      GSM_ALLOW_LEGACY_CREATE: 'true',
      NODE_ENV: 'production',
    },
    stdio: 'ignore',
    windowsHide: true,
  });

  await waitFor('dashboard startup', async () => {
    const response = await fetch(`${base}/api/health`, {
      signal: AbortSignal.timeout(1000),
    }).catch(() => null);
    return response?.ok ?? false;
  }, 30_000);

  await api('POST', '/api/setup', {
    username: 'ui-check',
    password: 'ui-check-password',
    confirmPassword: 'ui-check-password',
  });
  const created = await api('POST', '/api/servers', {
    name: 'Console UI check',
    description: 'Console UI test',
    gameType: 'demo',
    startCommand: 'node demo-server.mjs',
    stopCommand: 'stop',
    stopTimeoutSec: 10,
    port: gamePort,
    env: {},
    autoRestart: false,
    maxRestarts: 0,
    backupLimit: 1,
    tunnelProvider: 'mock',
    tunnelOptions: {},
    autoTunnel: false,
  });
  const serverId = created.server.id;
  await api('POST', `/api/servers/${serverId}/actions/start`, {});
  await waitFor('demo server', async () => {
    const { server } = await api('GET', `/api/servers/${serverId}`);
    return server.runtime.state === 'running';
  });
  await api('POST', `/api/servers/${serverId}/command`, {
    command: 'say line before the disconnect',
  });

  const partition = `gsm-ui-check-${Date.now()}`;
  const ses = session.fromPartition(partition);
  const token = cookie.replace(/^gsm_session=/, '');
  await ses.cookies.set({
    url: base,
    name: 'gsm_session',
    value: token,
    httpOnly: true,
    sameSite: 'lax',
  });
  ses.webRequest.onBeforeRequest(
    { urls: [`ws://127.0.0.1:${dashboardPort}/ws`] },
    (_details, callback) => callback({ cancel: blockWs }),
  );

  win = new BrowserWindow({
    width: 1400,
    height: 900,
    show: false,
    backgroundColor: '#0b0e14',
    webPreferences: {
      partition,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  await win.loadURL(`${base}/#/server/${serverId}/console`);
  await waitForPage(`Boolean(document.querySelector('.console-card'))`, 15_000);

  const warning = await waitForPage(
    `document.querySelector('.console-stream-warning')?.textContent ?? null`,
    20_000,
  );
  console.log(`  Offline banner: ${String(warning).trim()}`);
  const offlineLines = await pageValue(`document.querySelectorAll('.console-line').length`);
  console.log(`  Offline lines:  ${offlineLines}`);
  const offlineImage = await win.webContents.capturePage();
  writeFileSync(offlineShot, offlineImage.toPNG());
  console.log(`  Screenshot:     ${offlineShot}`);

  blockWs = false;
  const recovered = await waitFor(
    'console reconnect',
    async () => {
      const state = await pageValue(`({
        warning: Boolean(document.querySelector('.console-stream-warning')),
        lines: document.querySelectorAll('.console-line').length,
      })`);
      return state && !state.warning && state.lines > 0 ? state : null;
    },
    30_000,
    500,
  );
  console.log(`  Reconnected:    ${recovered.lines} lines`);
  await api('POST', `/api/servers/${serverId}/command`, {
    command: 'say line after the reconnect',
  });
  await waitForPage(
    `Array.from(document.querySelectorAll('.console-text')).some((node) => node.textContent.includes('[Broadcast] line after the reconnect'))`,
    15_000,
  );
  const onlineImage = await win.webContents.capturePage();
  writeFileSync(onlineShot, onlineImage.toPNG());
  console.log(`  Screenshot:     ${onlineShot}`);

  await api('POST', `/api/servers/${serverId}/actions/stop`, {}).catch(() => {});
  console.log('\n  PASS: the console showed the pause warning and recovered with live output.\n');
}

async function cleanup() {
  if (win && !win.isDestroyed()) win.destroy();
  if (child && child.exitCode === null) {
    child.kill('SIGTERM');
    await sleep(1500);
    if (child.exitCode === null) {
      try {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
      } catch {
        // Best effort.
      }
    }
  }
  if (dataDir) {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await fsp.rm(dataDir, { recursive: true, force: true });
        break;
      } catch {
        await sleep(400);
      }
    }
  }
}

app.whenReady().then(async () => {
  let failed = false;
  try {
    await run();
  } catch (error) {
    failed = true;
    console.error(`\n  FAILED: ${error.message}\n`);
  } finally {
    await cleanup();
    app.exit(failed ? 1 : 0);
  }
});
