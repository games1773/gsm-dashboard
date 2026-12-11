#!/usr/bin/env node
/**
 * Long-running console streaming test.
 *
 * Starts a throw-away dashboard and a server that prints a line every 100 ms.
 * It reads the WebSocket for 75 seconds, reconnects once after 30 seconds, and
 * fails if output ever stops for more than 10 seconds. This is the regression
 * test for the "console stops after a random time" report.
 *
 * Usage: npm run soak
 */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

const root = path.resolve(import.meta.dirname, '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const admin = { username: 'soak-admin', password: 'soak-test-password' };
const RUN_SECONDS = 75;
const CHECK_EVERY_MS = 5000;
const MAX_SILENCE_MS = 10_000;

const OUTPUT_SCRIPT = `let count = 0;
function tick() {
  count += 1;
  process.stdout.write('SOAK ' + count + ' ' + Date.now() + '\\n');
}
setInterval(tick, 100);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  if (String(chunk).trim() === 'stop') process.exit(0);
});
process.on('SIGTERM', () => process.exit(0));
`;

let base = '';
let cookie = '';
let child = null;
let dataDir = '';
let serverId = '';
const childLog = [];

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

async function connect() {
  const socket = new WebSocket(`ws://127.0.0.1:${new URL(base).port}/ws`, {
    origin: base,
    headers: { Cookie: cookie },
  });
  const messages = [];
  socket.on('message', (raw) => {
    try {
      messages.push(JSON.parse(raw.toString()));
    } catch {
      // Ignore malformed frames.
    }
  });
  await Promise.race([
    once(socket, 'open'),
    once(socket, 'error').then(([error]) => {
      throw error;
    }),
  ]);
  socket.send(JSON.stringify({ type: 'select', serverId }));
  return { socket, messages };
}

function soakLines(messages) {
  const lines = [];
  for (const message of messages) {
    if (message.type !== 'console' || !Array.isArray(message.lines)) continue;
    for (const line of message.lines) {
      const text = String(line.text ?? '');
      if (text.startsWith('SOAK ')) lines.push(text);
    }
  }
  return lines;
}

async function main() {
  console.log('\nGSM console soak test\n');
  const dashboardPort = await freePort();
  const gamePort = await freePort();
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gsm-soak-'));
  base = `http://127.0.0.1:${dashboardPort}`;
  console.log(`  Dashboard  ${base}`);
  console.log(`  Data       ${dataDir}`);
  console.log(`  Duration   ${RUN_SECONDS}s, reconnect after 30s\n`);

  child = spawn(process.execPath, [path.join(root, 'server', 'src', 'index.ts')], {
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
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const remember = (chunk) => {
    for (const line of chunk.toString('utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      childLog.push(line);
      if (childLog.length > 200) childLog.shift();
    }
  };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', remember);
  child.stderr.on('data', remember);

  await waitFor(
    'dashboard startup',
    async () => {
      if (child.exitCode !== null) {
        throw new Error(`dashboard exited with code ${child.exitCode}\n${childLog.slice(-12).join('\n')}`);
      }
      const response = await fetch(`${base}/api/health`, {
        signal: AbortSignal.timeout(1000),
      }).catch(() => null);
      return response?.ok ?? false;
    },
    30_000,
    300,
  );

  await api('POST', '/api/setup', {
    ...admin,
    confirmPassword: admin.password,
  });
  const created = await api('POST', '/api/servers', {
    name: 'Soak output',
    description: 'Console soak test',
    gameType: 'demo',
    startCommand: 'node soak-output.mjs',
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
  serverId = created.server.id;
  await fsp.writeFile(
    path.join(dataDir, 'servers', serverId, 'soak-output.mjs'),
    OUTPUT_SCRIPT,
    'utf8',
  );
  await api('POST', `/api/servers/${serverId}/actions/start`, {});
  await waitFor(
    'server running',
    async () => {
      const { server } = await api('GET', `/api/servers/${serverId}`);
      if (server.runtime.state === 'crashed') throw new Error('soak server crashed');
      return server.runtime.state === 'running';
    },
    20_000,
  );

  let connection = await connect();
  let lastCount = 0;
  let lastGrowthAt = Date.now();
  let totalLines = 0;
  const startedAt = Date.now();
  let reconnected = false;
  let checks = 0;

  while (Date.now() - startedAt < RUN_SECONDS * 1000) {
    await sleep(CHECK_EVERY_MS);
    const elapsed = Math.round((Date.now() - startedAt) / 1000);
    let lines = soakLines(connection.messages);
    if (lines.length === 0) {
      throw new Error(`no SOAK output arrived after ${elapsed}s`);
    }
    totalLines = Math.max(totalLines, lines.length);
    if (lines.length > lastCount) {
      lastCount = lines.length;
      lastGrowthAt = Date.now();
    }
    const silence = Date.now() - lastGrowthAt;
    if (silence > MAX_SILENCE_MS) {
      throw new Error(`console output stopped for ${Math.round(silence / 1000)}s at ${elapsed}s`);
    }
    checks += 1;
    console.log(
      `  ${String(elapsed).padStart(2, '0')}s  lines=${String(lines.length).padStart(4)}  silence=${Math.round(silence / 1000)}s  ${reconnected ? 'after reconnect' : 'first socket'}`,
    );

    if (!reconnected && elapsed >= 30) {
      connection.socket.close();
      await sleep(400);
      connection = await connect();
      lastCount = 0;
      lastGrowthAt = Date.now();
      reconnected = true;
      console.log('  reconnect  new socket opened, waiting for live output');
    }
  }

  assert(totalLines > 300, `expected a long stream, got ${totalLines} lines`);
  assert(checks >= 10, 'not enough checks ran');
  assert(reconnected, 'the reconnect step did not run');

  const snapshot = await waitFor(
    'final snapshot',
    async () => {
      const { server } = await api('GET', `/api/servers/${serverId}`);
      if (server.runtime.state !== 'running') {
        throw new Error(`server stopped during the soak (${server.runtime.state})`);
      }
      return true;
    },
    5000,
  );
  assert(snapshot, 'server state check failed');

  console.log(
    `\n  PASS: ${totalLines} lines over ${RUN_SECONDS}s, no gap over ${MAX_SILENCE_MS / 1000}s, reconnect worked.\n`,
  );
}

async function cleanup() {
  try {
    if (serverId) {
      await api('POST', `/api/servers/${serverId}/actions/stop`, {}).catch(() => {});
    }
  } catch {
    // The API may already be gone.
  }
  if (child && child.exitCode === null) {
    child.kill('SIGTERM');
    await Promise.race([once(child, 'exit'), sleep(7000)]);
    if (child.exitCode === null) {
      try {
        if (process.platform === 'win32') {
          spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
        } else {
          child.kill('SIGKILL');
        }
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

try {
  await main();
} catch (error) {
  console.error(`\n  FAILED: ${error.message}\n`);
  if (childLog.length > 0) {
    console.error('  Dashboard log (last lines):');
    for (const line of childLog.slice(-20)) console.error(`    ${line}`);
    console.error('');
  }
  process.exitCode = 1;
} finally {
  await cleanup();
}
