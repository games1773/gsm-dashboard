#!/usr/bin/env node
/**
 * Manual integration check for the Paper install path. It starts a throw-away
 * dashboard, installs Paper with Geyser, Floodgate, ViaVersion and
 * ViaBackwards, starts the server once, checks the chosen Bedrock port and
 * plugin load lines, then deletes everything.
 *
 * This downloads about 70 MB and is not part of npm run smoke.
 */
import { execFile, spawn } from 'node:child_process';
import dgram from 'node:dgram';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const root = path.resolve(import.meta.dirname, '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let base = '';
let cookie = '';
let child = null;
let dataDir = '';
let serverId = '';
let serverName = '';
const childLog = [];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label ?? 'Value'} was ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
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

async function freeUdpPort() {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', () => {
      const port = socket.address().port;
      socket.close(() => resolve(port));
    });
  });
}

async function waitFor(label, fn, timeoutMs = 15_000, intervalMs = 500) {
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
    `${label} timed out after ${Math.round(timeoutMs / 1000)}s${lastError ? `: ${lastError.message}` : ''}`,
  );
}

async function api(method, apiPath, body, options = {}) {
  const headers = {};
  if (options.cookie !== false && cookie) headers.Cookie = cookie;
  const origin = options.origin ?? base;
  if (origin) headers.Origin = origin;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${base}${apiPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(options.timeoutMs ?? 300_000),
  });

  if (typeof response.headers.getSetCookie === 'function') {
    for (const setCookie of response.headers.getSetCookie()) {
      const match = /^gsm_session=([^;]*)/.exec(setCookie);
      if (match) cookie = `gsm_session=${match[1]}`;
    }
  }

  const contentType = response.headers.get('content-type') ?? '';
  const data = contentType.includes('application/json')
    ? await response.json().catch(() => null)
    : await response.text();
  const expected = options.expected ?? [];
  if (!response.ok && !expected.includes(response.status)) {
    const detail = typeof data === 'string' ? data : JSON.stringify(data);
    throw new Error(`${method} ${apiPath} -> ${response.status} ${String(detail).slice(0, 800)}`);
  }
  return { status: response.status, data };
}

function remember(chunk) {
  for (const line of chunk.toString('utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    childLog.push(line);
    if (childLog.length > 300) childLog.shift();
  }
}

async function cleanup() {
  if (serverId) {
    await api('POST', `/api/servers/${serverId}/actions/stop`, {}, { timeoutMs: 60_000 }).catch(() => {});
    await api('DELETE', `/api/servers/${serverId}`, { confirmName: serverName }).catch(() => {});
  }
  if (child && child.pid) {
    await execFileAsync('taskkill', ['/pid', String(child.pid), '/T', '/F']).catch(() => {});
  }
  if (dataDir) {
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function main() {
  const dashboardPort = await freePort();
  const gamePort = await freePort();
  const bedrockPort = await freeUdpPort();
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gsm-paper-check-'));
  base = `http://127.0.0.1:${dashboardPort}`;
  console.log(`Dashboard ${base}`);
  console.log(`Data      ${dataDir}`);

  child = spawn(process.execPath, [path.join(root, 'server', 'src', 'index.ts')], {
    cwd: root,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(dashboardPort),
      DATA_DIR: dataDir,
      GSM_SEED_DEMO: 'false',
      NODE_ENV: 'production',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', remember);
  child.stderr.on('data', remember);

  await waitFor(
    'dashboard startup',
    async () => {
      if (child.exitCode !== null) throw new Error(`dashboard exited ${child.exitCode}\n${childLog.slice(-20).join('\n')}`);
      const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
      return response?.ok ?? false;
    },
    30_000,
  );

  const password = 'paper-check-password';
  await api('POST', '/api/setup', {
    username: 'paper-check-admin',
    password,
    confirmPassword: password,
  });
  assert(cookie.startsWith('gsm_session='), 'setup did not issue a session cookie');

  const versions = await api('GET', '/api/minecraft/versions?software=paper');
  assert(Array.isArray(versions.data.versions) && versions.data.versions.length > 0, 'Paper version list is empty');
  assert(typeof versions.data.latest === 'string' && versions.data.latest.length > 0, 'Paper latest is missing');
  assert(
    versions.data.versions.some((entry) => entry.id === versions.data.latest),
    'Paper latest is not in the version list',
  );
  assert(
    !versions.data.versions.some((entry) => /-rc/i.test(String(entry.id))),
    'Paper candidate versions should not be offered',
  );
  console.log(`Paper versions: ${versions.data.versions.length}, latest ${versions.data.latest}`);

  const bad = await api(
    'POST',
    '/api/servers',
    {
      name: 'Bad Pack',
      minecraftVersion: '26.3',
      minecraftSoftware: 'vanilla',
      addGeyser: true,
      acceptEula: true,
      port: await freePort(),
    },
    { expected: [400] },
  );
  assertEqual(bad.status, 400, 'vanilla plugin guard status');
  assertEqual(bad.data?.error?.code, 'plugins_require_paper', 'vanilla plugin guard code');

  serverName = 'Paper Plugin Check';
  const created = await api('POST', '/api/servers', {
    name: serverName,
    description: 'temporary paper install check',
    port: gamePort,
    minecraftVersion: versions.data.latest,
    minecraftSoftware: 'paper',
    addGeyser: true,
    geyserPort: bedrockPort,
    addViaVersion: true,
    addViaBackwards: true,
    memoryMb: 2048,
    acceptEula: true,
    autoRestart: false,
    maxRestarts: 0,
    backupLimit: 3,
    tunnelProvider: 'mock',
    tunnelOptions: {},
    autoTunnel: false,
  });
  assertEqual(created.status, 201, 'create status');
  serverId = created.data.server.id;
  assertEqual(created.data.minecraft?.software, 'paper', 'installed software');
  assertEqual(created.data.minecraft?.bedrockPort, bedrockPort, 'reported Bedrock port');
  assert(created.data.minecraft?.plugins?.length === 4, 'expected four plugins');
  assert(
    created.data.minecraft.plugins.some((plugin) => plugin.id === 'floodgate'),
    'Floodgate is missing from the plugin list',
  );

  const dir = path.join(dataDir, 'servers', serverId);
  const jar = await fsp.stat(path.join(dir, 'server.jar'));
  assert(jar.size > 40_000_000, `Paper jar is too small: ${jar.size}`);
  const pluginFiles = (await fsp.readdir(path.join(dir, 'plugins'))).filter((file) => file.endsWith('.jar'));
  assert(pluginFiles.some((file) => file.startsWith('Geyser')), 'Geyser jar is missing');
  assert(pluginFiles.some((file) => /^floodgate/i.test(file)), 'Floodgate jar is missing');
  assert(pluginFiles.some((file) => file.startsWith('ViaVersion-')), 'ViaVersion jar is missing');
  assert(pluginFiles.some((file) => file.startsWith('ViaBackwards-')), 'ViaBackwards jar is missing');
  const geyserConfigPath = path.join(dir, 'plugins', 'Geyser-Spigot', 'config.yml');
  const geyserConfig = await fsp.readFile(geyserConfigPath, 'utf8');
  assert(
    new RegExp(`^\\s+port:\\s*${bedrockPort}\\s*$`, 'm').test(geyserConfig),
    `Geyser config does not use Bedrock port ${bedrockPort}:\n${geyserConfig}`,
  );
  assert(/^\s+auth-type:\s*floodgate\s*$/m.test(geyserConfig), 'Geyser config does not use Floodgate auth');
  console.log(`Server jar: ${Math.round(jar.size / 1024 / 1024)} MB`);
  console.log(`Plugins: ${pluginFiles.join(', ')}`);
  console.log(`Geyser config: Bedrock UDP ${bedrockPort}, auth-type floodgate`);

  await api('POST', `/api/servers/${serverId}/actions/start`, {});
  let lastLogCount = 0;
  const result = await waitFor(
    'Paper server and plugins ready',
    async () => {
      const current = await api('GET', `/api/servers/${serverId}`);
      if (current.data.server.runtime.state === 'crashed') {
        const logs = await api('GET', `/api/servers/${serverId}/logs?limit=300`);
        throw new Error(`server crashed\n${(logs.data.lines ?? []).slice(-30).map((line) => line.text).join('\n')}`);
      }
      const logs = await api('GET', `/api/servers/${serverId}/logs?limit=500`);
      const lines = (logs.data.lines ?? []).map((line) => String(line.text ?? ''));
      if (lines.length !== lastLogCount) {
        lastLogCount = lines.length;
        const recent = lines.slice(-4).join('\n');
        if (recent) console.log(`... ${recent.replace(/\n/g, ' | ').slice(0, 300)}`);
      }
      const text = lines.join('\n');
      const ready =
        /This server is running Paper/i.test(text) &&
        /Geyser-Spigot/i.test(text) &&
        /Floodgate/i.test(text) &&
        /ViaVersion/i.test(text) &&
        /ViaBackwards/i.test(text) &&
        /Done \(/i.test(text);
      return ready ? logs.data.lines : null;
    },
    240_000,
    2000,
  );

  const lines = result.map((line) => String(line.text ?? ''));
  const paperLine = lines.find((line) => /This server is running Paper/i.test(line));
  const floodgateLine = lines.find((line) => /Floodgate/i.test(line));
  const geyserLine = lines.find((line) =>
    /(Started Geyser on|Built-in signaling started on)/i.test(line),
  );
  assert(geyserLine, 'Geyser did not log its listener address');
  assert(geyserLine.includes(String(bedrockPort)), `Geyser did not bind to Bedrock port ${bedrockPort}: ${geyserLine}`);
  assert(
    !/Floodgate.*(not installed|failed|error|unable)/i.test(lines.join('\n')),
    'Geyser reported a Floodgate problem',
  );
  const floodgateKey = await fsp.stat(path.join(dir, 'plugins', 'floodgate', 'key.pem'));
  assert(floodgateKey.size > 0, 'Floodgate key is missing');
  const savedGeyserConfig = await fsp.readFile(geyserConfigPath, 'utf8');
  assert(
    new RegExp(`^\\s+port:\\s*${bedrockPort}\\s*$`, 'm').test(savedGeyserConfig),
    'Geyser config changed the chosen Bedrock port after startup',
  );
  assert(
    /^\s+auth-type:\s*floodgate\s*$/m.test(savedGeyserConfig),
    'Geyser config changed the Floodgate auth type after startup',
  );
  console.log(paperLine ?? 'Paper startup line found');
  console.log(floodgateLine ?? 'Floodgate plugin loaded');
  console.log(geyserLine ?? `Geyser listener on Bedrock port ${bedrockPort}`);
  console.log(`Floodgate key ready (${floodgateKey.size} bytes).`);
  console.log('All four plugins loaded.');

  await api('POST', `/api/servers/${serverId}/actions/stop`, {}, { timeoutMs: 90_000 });
  await waitFor(
    'server stopped',
    async () => {
      const current = await api('GET', `/api/servers/${serverId}`);
      return current.data.server.runtime.state === 'stopped';
    },
    30_000,
  );

  const removed = await api('DELETE', `/api/servers/${serverId}`, { confirmName: serverName });
  assertEqual(removed.status, 200, 'delete status');
  serverId = '';
  console.log('\nPAPER INSTALL CHECK PASSED');
}

try {
  await main();
} catch (error) {
  console.error('\nFAILED:', error.message);
  if (serverId) {
    const logs = await api('GET', `/api/servers/${serverId}/logs?limit=120`).catch(() => null);
    const lines = logs?.data?.lines ?? [];
    if (lines.length > 0) {
      console.error('\nServer log:');
      for (const line of lines.slice(-40)) console.error(`  ${line.text}`);
    }
  }
  if (childLog.length > 0) {
    console.error('\nDashboard log:');
    for (const line of childLog.slice(-20)) console.error(`  ${line}`);
  }
  process.exitCode = 1;
} finally {
  await cleanup();
}
