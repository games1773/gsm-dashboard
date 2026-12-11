#!/usr/bin/env node
/**
 * Checks the packaged Windows app can run a Node.js game server.
 *
 * The desktop app bundles Node.js inside Electron, so process.execPath is
 * GSM.exe. This test proves a "node" start command runs in Node mode and that
 * its console output arrives, instead of starting a second app instance.
 *
 * Usage: npm run build:desktop && node scripts/desktop-node-check.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const exe = path.join(root, 'desktop-dist', 'out', 'GSM-win32-x64', 'GSM.exe');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (process.platform !== 'win32') {
  console.log('This check is for the Windows app.');
  process.exit(0);
}
if (!existsSync(exe)) {
  console.error('Build the desktop app first: npm run build:desktop');
  process.exit(1);
}

let child = null;
let dataDir = '';
let profileDir = '';
let cookie = '';
let base = '';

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

async function waitFor(label, fn, timeoutMs = 30_000, intervalMs = 300) {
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
  if (typeof response.headers.getSetCookie === 'function') {
    for (const setCookie of response.headers.getSetCookie()) {
      const match = /^gsm_session=([^;]*)/.exec(setCookie);
      if (match) cookie = `gsm_session=${match[1]}`;
    }
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(`${method} ${apiPath} -> ${response.status} ${JSON.stringify(data)}`);
  }
  return data;
}

async function main() {
  console.log('\nGSM packaged app Node server check\n');
  const port = await freePort();
  const gamePort = await freePort();
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gsm-desktop-data-'));
  profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gsm-desktop-profile-'));
  base = `http://127.0.0.1:${port}`;
  console.log(`  App    ${exe}`);
  console.log(`  Port   ${port}`);
  console.log(`  Data   ${dataDir}\n`);

  child = spawn(
    exe,
    ['--headless', `--port=${port}`, `--user-data-dir=${profileDir}`],
    {
      env: {
        ...process.env,
        GSM_DATA_DIR: dataDir,
        GSM_SEED_DEMO: 'false',
        GSM_ALLOW_LEGACY_CREATE: 'true',
      },
      stdio: 'ignore',
      windowsHide: true,
    },
  );

  await waitFor(
    'packaged app startup',
    async () => {
      if (child.exitCode !== null) {
        throw new Error(`app exited with code ${child.exitCode}`);
      }
      const response = await fetch(`${base}/api/health`, {
        signal: AbortSignal.timeout(1500),
      }).catch(() => null);
      return response?.ok ?? false;
    },
    45_000,
  );

  const health = await (await fetch(`${base}/api/health`)).json();
  console.log(`  Health  ${health.version}`);

  await api('POST', '/api/setup', {
    username: 'desktop-check',
    password: 'desktop-check-password',
    confirmPassword: 'desktop-check-password',
  });
  const created = await api('POST', '/api/servers', {
    name: 'Desktop node check',
    description: 'Packaged app node spawn',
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

  await waitFor(
    'packaged node server',
    async () => {
      const { server } = await api('GET', `/api/servers/${serverId}`);
      if (server.runtime.state === 'crashed' || server.runtime.state === 'stopped') {
        const { lines } = await api('GET', `/api/servers/${serverId}/logs?limit=30`);
        throw new Error(
          `server is ${server.runtime.state}: ${(lines ?? []).map((line) => line.text).join(' | ')}`,
        );
      }
      return server.runtime.state === 'running';
    },
    20_000,
  );

  const logs = await waitFor(
    'console output',
    async () => {
      const { lines } = await api('GET', `/api/servers/${serverId}/logs?limit=100`);
      const found = (lines ?? []).find((line) =>
        String(line.text ?? '').includes('Starting Desktop node check'),
      );
      return found ?? null;
    },
    15_000,
  );

  console.log(`  Console ${logs.text.slice(0, 70)}`);
  await api('POST', `/api/servers/${serverId}/actions/stop`, {}).catch(() => {});
  console.log('\n  PASS: the packaged app ran a node server and streamed its console.\n');
}

async function cleanup() {
  if (child && child.exitCode === null) {
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {
      // Best effort.
    }
    await Promise.race([sleep(2000)]);
  }
  for (const dir of [dataDir, profileDir]) {
    if (!dir) continue;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await fsp.rm(dir, { recursive: true, force: true });
        break;
      } catch {
        await sleep(400);
      }
    }
  }
}

try {
  await main();
} catch (error) {
  console.error(`\n  FAILED: ${error.message}\n`);
  process.exitCode = 1;
} finally {
  await cleanup();
}
