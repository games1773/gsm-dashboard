#!/usr/bin/env node
/**
 * End-to-end smoke test for the GSM dashboard.
 *
 * Starts a throw-away dashboard on a random loopback port with a temporary
 * data folder, then exercises setup, server lifecycle, console, tunnel relay,
 * backups/restore, schedules and the main security guards.
 *
 * Usage: npm run smoke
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
const admin = { username: 'smoke-admin', password: 'smoke-test-password' };

let base = '';
let cookie = '';
let child = null;
let dataDir = '';
let serverId = '';
let serverName = 'Smoke Demo';
const childLog = [];
let stepNumber = 0;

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
    signal: AbortSignal.timeout(30_000),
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
    throw new Error(`${method} ${apiPath} -> ${response.status} ${String(detail).slice(0, 400)}`);
  }
  return { status: response.status, data };
}

async function step(name, fn) {
  stepNumber += 1;
  process.stdout.write(`  ${stepNumber}. ${name.padEnd(38, '.')} `);
  const started = Date.now();
  const detail = await fn();
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`PASS  (${elapsed}s${detail ? `, ${detail}` : ''})`);
}

async function openConsoleSocket() {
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
  return { socket, messages };
}

async function waitForSocketMessage(messages, predicate, timeoutMs = 10_000) {
  return waitFor(
    'WebSocket message',
    async () => messages.find(predicate),
    timeoutMs,
    100,
  );
}

function startRelayProbe(address) {
  const separator = address.lastIndexOf(':');
  const host = address.slice(0, separator);
  const port = Number(address.slice(separator + 1));
  const state = { received: '' };
  const promise = new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`relay timed out; received: ${state.received.slice(0, 160) || '(nothing)'}`));
    }, 8000);
    socket.once('connect', () => socket.write('ping\n'));
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on('data', (chunk) => {
      state.received += chunk.toString('utf8');
      if (state.received.includes('"type":"pong"')) {
        clearTimeout(timer);
        socket.end();
        resolve(state.received);
      }
    });
    socket.once('close', () => {
      clearTimeout(timer);
      resolve(state.received);
    });
  });
  return { promise, state };
}

async function main() {
  console.log('\nGSM Dashboard smoke test\n');

  const dashboardPort = await freePort();
  const gamePort = await freePort();
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gsm-smoke-'));
  base = `http://127.0.0.1:${dashboardPort}`;
  console.log(`  Dashboard  ${base}`);
  console.log(`  Data       ${dataDir}\n`);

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
      if (childLog.length > 160) childLog.shift();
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
      const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
      return response?.ok ?? false;
    },
    30_000,
    300,
  );

  await step('First-run setup and session cookie', async () => {
    const status = await api('GET', '/api/setup/status', undefined, { cookie: false });
    assertEqual(status.data.needsSetup, true, 'needsSetup');
    const created = await api(
      'POST',
      '/api/setup',
      { ...admin, confirmPassword: admin.password },
      { cookie: false },
    );
    assertEqual(created.status, 201, 'setup status');
    assertEqual(created.data.user.username, admin.username, 'username');
    assert(cookie.includes('gsm_session='), 'No session cookie was issued');
    return 'admin created';
  });

  await step('Create and start a demo server', async () => {
    const created = await api('POST', '/api/servers', {
      name: serverName,
      description: 'Created by npm run smoke',
      gameType: 'demo',
      startCommand: 'node demo-server.mjs',
      stopCommand: 'stop',
      stopTimeoutSec: 10,
      port: gamePort,
      env: { SMOKE_TEST: '1' },
      autoRestart: false,
      maxRestarts: 0,
      backupLimit: 3,
      tunnelProvider: 'mock',
      tunnelOptions: { bind: 'loopback', ttlMinutes: 120 },
      autoTunnel: false,
    });
    assert(
      !('ttlMinutes' in (created.data.server.tunnelOptions ?? {})),
      'stale ttlMinutes was not dropped for the Local relay',
    );
    serverId = created.data.server.id;
    const started = await api('POST', `/api/servers/${serverId}/actions/start`, {});
    assert(['starting', 'running'].includes(started.data.runtime.state), 'unexpected start state');
    await waitFor(
      'server running',
      async () => {
        const { data } = await api('GET', `/api/servers/${serverId}`);
        if (data.server.runtime.state === 'running') return data.server;
        if (data.server.runtime.state === 'crashed') {
          throw new Error('demo server crashed during startup');
        }
        return null;
      },
      15_000,
    );
    return `port ${gamePort}`;
  });

  await step('Console command reaches the process', async () => {
    await api('POST', `/api/servers/${serverId}/command`, { command: 'say smoke console works' });
    const line = await waitFor(
      'console output',
      async () => {
        const { data } = await api('GET', `/api/servers/${serverId}/logs?limit=200`);
        return (data.lines ?? []).find((entry) =>
          String(entry.text ?? '').includes('[Broadcast] smoke console works'),
        );
      },
      10_000,
    );
    return 'broadcast received';
  });

  await step('Realtime console streams and reconnects', async () => {
    const first = await openConsoleSocket();
    try {
      first.socket.send(JSON.stringify({ type: 'select', serverId }));
      await waitForSocketMessage(
        first.messages,
        (message) => message.type === 'snapshot' && message.serverId === serverId,
      );
      first.socket.send(JSON.stringify({ type: 'ping' }));
      await waitForSocketMessage(first.messages, (message) => message.type === 'pong', 5000);
      await api('POST', `/api/servers/${serverId}/command`, {
        command: 'say realtime stream works',
      });
      await waitForSocketMessage(
        first.messages,
        (message) =>
          message.type === 'console' &&
          Array.isArray(message.lines) &&
          message.lines.some((line) =>
            String(line.text ?? '').includes('[Broadcast] realtime stream works'),
          ),
        10_000,
      );
    } finally {
      first.socket.close();
    }

    // A new socket must receive the history snapshot and new output, which is
    // what the browser does after a reconnect or a wake-up.
    const second = await openConsoleSocket();
    try {
      second.socket.send(JSON.stringify({ type: 'select', serverId }));
      const snapshot = await waitForSocketMessage(
        second.messages,
        (message) => message.type === 'snapshot' && message.serverId === serverId,
      );
      assert(
        Array.isArray(snapshot.logs) && snapshot.logs.length > 0,
        'Reconnect snapshot had no console history',
      );
      await api('POST', `/api/servers/${serverId}/command`, {
        command: 'say reconnected console works',
      });
      await waitForSocketMessage(
        second.messages,
        (message) =>
          message.type === 'console' &&
          Array.isArray(message.lines) &&
          message.lines.some((line) =>
            String(line.text ?? '').includes('[Broadcast] reconnected console works'),
          ),
        10_000,
      );
      return `snapshot ${snapshot.logs.length} lines`;
    } finally {
      second.socket.close();
    }
  });

  await step('Tunnel keeps ports across restarts', async () => {
    const providers = await api('GET', '/api/tunnel/providers');
    const mock = (providers.data.providers ?? []).find((provider) => provider.id === 'mock');
    assert(mock, 'Local relay provider is missing');
    assert(
      !mock.options.some((option) => option.key === 'ttlMinutes'),
      'Local relay still exposes a session expiry option',
    );
    await api('POST', `/api/servers/${serverId}/tunnel/start`, {});
    const tunnel = await waitFor(
      'tunnel active',
      async () => {
        const { data } = await api('GET', `/api/servers/${serverId}/tunnel`);
        if (data.tunnel.state === 'active') return data.tunnel;
        if (data.tunnel.state === 'error') throw new Error(data.tunnel.error ?? 'tunnel error');
        return null;
      },
      20_000,
    );
    assert(tunnel.address, 'Tunnel has no address');
    assertEqual(tunnel.expiresAt, null, 'Local relay expiresAt');
    const firstAddress = tunnel.address;
    const saved = (await api('GET', `/api/servers/${serverId}`)).data.server;
    assert(
      Number(saved.tunnelOptions.relayPort) > 0,
      `Relay port was not saved: ${JSON.stringify(saved.tunnelOptions)}`,
    );
    assertEqual(saved.port, gamePort, 'Game port after tunnel start');

    await api('POST', `/api/servers/${serverId}/tunnel/stop`, {});
    await api('POST', `/api/servers/${serverId}/tunnel/start`, {});
    const again = await waitFor(
      'tunnel active after restart',
      async () => {
        const { data } = await api('GET', `/api/servers/${serverId}/tunnel`);
        if (data.tunnel.state === 'active') return data.tunnel;
        if (data.tunnel.state === 'error') throw new Error(data.tunnel.error ?? 'tunnel error');
        return null;
      },
      20_000,
    );
    assertEqual(again.address, firstAddress, 'Local relay address after restart');
    assertEqual(again.expiresAt, null, 'Local relay expiresAt after restart');

    const probe = startRelayProbe(again.address);
    const received = await probe.promise;
    assert(received.includes('"type":"welcome"'), 'relay did not deliver the game welcome banner');
    assert(received.includes('"type":"pong"'), 'relay did not deliver the pong reply');

    await api('POST', `/api/servers/${serverId}/actions/stop`, {});
    await waitFor(
      'server stopped for port check',
      async () => {
        const { data } = await api('GET', `/api/servers/${serverId}`);
        return data.server.runtime.state === 'stopped';
      },
      15_000,
    );
    await api('POST', `/api/servers/${serverId}/actions/start`, {});
    await waitFor(
      'server running after restart',
      async () => {
        const { data } = await api('GET', `/api/servers/${serverId}`);
        if (data.server.runtime.state === 'running') return data.server;
        if (data.server.runtime.state === 'crashed') {
          throw new Error('demo server crashed after restart');
        }
        return null;
      },
      15_000,
    );
    await api('POST', `/api/servers/${serverId}/tunnel/start`, {});
    const restarted = await waitFor(
      'tunnel active after server restart',
      async () => {
        const { data } = await api('GET', `/api/servers/${serverId}/tunnel`);
        if (data.tunnel.state === 'active') return data.tunnel;
        if (data.tunnel.state === 'error') throw new Error(data.tunnel.error ?? 'tunnel error');
        return null;
      },
      20_000,
    );
    const afterServerRestart = (await api('GET', `/api/servers/${serverId}`)).data.server;
    assertEqual(afterServerRestart.port, gamePort, 'Game port after server restart');
    assertEqual(
      afterServerRestart.tunnelOptions.relayPort,
      saved.tunnelOptions.relayPort,
      'Relay port after server restart',
    );
    assertEqual(restarted.address, firstAddress, 'Local relay address after server restart');
    assertEqual(restarted.expiresAt, null, 'Local relay expiresAt after server restart');

    const clone = await api('POST', `/api/servers/${serverId}/clone`, {
      name: `${serverName} clone`,
      copyFiles: false,
    });
    assertEqual(clone.status, 201, 'clone status');
    const cloneId = clone.data.server.id;
    const cloneName = clone.data.server.name;
    try {
      assertEqual(Number(clone.data.server.tunnelOptions.relayPort), 0, 'Clone relay port');
      assert(clone.data.server.port !== gamePort, 'Clone should get a new game port');
    } finally {
      await api('DELETE', `/api/servers/${cloneId}`, { confirmName: cloneName }).catch(() => {});
    }

    return `same port ${saved.tunnelOptions.relayPort}`;
  });

  await step('Backup, edit and restore server files', async () => {
    const filePath = '/api/servers/' + serverId + '/files/read?path=server.properties';
    const original = (await api('GET', filePath)).data.content;
    assert(original.includes('motd='), 'demo server.properties is missing');
    const backup = (await api('POST', `/api/servers/${serverId}/backups`, { note: 'smoke backup' })).data
      .backup;
    assert(backup.size > 0, 'backup is empty');

    const edited = `${original}\n# smoke edit\n`;
    await api('PUT', `/api/servers/${serverId}/files/write`, {
      path: 'server.properties',
      content: edited,
    });
    const afterEdit = (await api('GET', filePath)).data.content;
    assertEqual(afterEdit, edited, 'edited content');

    const restored = await api(
      'POST',
      `/api/servers/${serverId}/backups/${backup.id}/restore`,
      { confirm: true },
    );
    assert(restored.data.ok === true, 'restore did not report success');
    const afterRestore = (await api('GET', filePath)).data.content;
    assertEqual(afterRestore, original, 'restored content');
    await waitFor(
      'server stopped after restore',
      async () => {
        const { data } = await api('GET', `/api/servers/${serverId}`);
        return data.server.runtime.state === 'stopped';
      },
      10_000,
    );
    return `${Math.round(backup.size / 1024)} KB archive`;
  });

  await step('Schedule runs a backup on demand', async () => {
    const created = await api('POST', `/api/servers/${serverId}/schedules`, {
      name: 'Smoke backup',
      task: 'backup',
      command: '',
      cron: '*/30 * * * *',
      enabled: false,
    });
    const scheduleId = created.data.schedule.id;
    await api('POST', `/api/schedules/${scheduleId}/run`, {});
    const run = await waitFor(
      'schedule run',
      async () => {
        const { data } = await api('GET', `/api/schedules/${scheduleId}/runs`);
        const latest = data.runs?.[0];
        if (latest?.status === 'success') return latest;
        if (latest?.status === 'failed') throw new Error(latest.message);
        return null;
      },
      20_000,
    );
    return run.message;
  });

  await step('Auth, CSRF and path traversal blocked', async () => {
    const unauthenticated = await fetch(`${base}/api/servers`, { signal: AbortSignal.timeout(5000) });
    assertEqual(unauthenticated.status, 401, 'unauthenticated status');

    const evil = await fetch(`${base}/api/servers/${serverId}/actions/start`, {
      method: 'POST',
      headers: { Origin: 'http://evil.example', Cookie: cookie },
      signal: AbortSignal.timeout(5000),
    });
    assertEqual(evil.status, 403, 'cross-origin status');

    const traversalPath = encodeURIComponent('../../package.json');
    const traversal = await api(
      'GET',
      `/api/servers/${serverId}/files/read?path=${traversalPath}`,
      undefined,
      { expected: [400, 403] },
    );
    assert([400, 403].includes(traversal.status), 'traversal was not rejected');
    return '401 / 403 / 400';
  });

  await step('Minecraft install choices are guarded', async () => {
    const vanillaPlugins = await api(
      'POST',
      '/api/servers',
      {
        name: 'Bad plugin setup',
        minecraftVersion: '26.3',
        minecraftSoftware: 'vanilla',
        addGeyser: true,
        acceptEula: true,
        port: gamePort,
      },
      { expected: [400] },
    );
    assertEqual(vanillaPlugins.status, 400, 'plugin guard status');
    assertEqual(vanillaPlugins.data?.error?.code, 'plugins_require_paper', 'plugin guard code');

    const badSoftware = await api(
      'POST',
      '/api/servers',
      {
        name: 'Bad software',
        minecraftVersion: '26.3',
        minecraftSoftware: 'forge',
        acceptEula: true,
        port: gamePort,
      },
      { expected: [400] },
    );
    assertEqual(badSoftware.status, 400, 'software guard status');

    const badBedrockPort = await api(
      'POST',
      '/api/servers',
      {
        name: 'Bad Bedrock port',
        minecraftVersion: '26.3',
        minecraftSoftware: 'paper',
        addGeyser: true,
        geyserPort: 0,
        acceptEula: true,
        port: gamePort,
      },
      { expected: [400] },
    );
    assertEqual(badBedrockPort.status, 400, 'Bedrock port guard status');
    assertEqual(badBedrockPort.data?.error?.code, 'invalid_input', 'Bedrock port guard code');

    const oldPaper = await api(
      'POST',
      '/api/servers',
      {
        name: 'Old Paper Geyser',
        minecraftVersion: '1.20.4',
        minecraftSoftware: 'paper',
        addGeyser: true,
        geyserPort: 19199,
        acceptEula: true,
        port: gamePort,
      },
      { expected: [400] },
    );
    assertEqual(oldPaper.status, 400, 'Geyser version guard status');
    assertEqual(oldPaper.data?.error?.code, 'geyser_version_unsupported', 'Geyser version guard code');

    const badVersionSoftware = await api(
      'GET',
      '/api/minecraft/versions?software=forge',
      undefined,
      { expected: [400] },
    );
    assertEqual(badVersionSoftware.status, 400, 'version guard status');

    // A hand-edited config with a quoted port, comments and its clone show
    // that the reader is tolerant and that clones get a different Bedrock port.
    const geyserServer = await api('POST', '/api/servers', {
      name: 'Geyser smoke',
      gameType: 'minecraft',
      startCommand: 'java -Xms1G -Xmx2G -jar server.jar nogui',
      stopCommand: 'stop',
      stopTimeoutSec: 30,
      port: await freePort(),
      env: {},
      autoRestart: false,
      maxRestarts: 0,
      backupLimit: 3,
      tunnelProvider: 'mock',
      tunnelOptions: {},
      autoTunnel: false,
    });
    assertEqual(geyserServer.status, 201, 'Geyser test server status');
    const geyserServerId = geyserServer.data.server.id;
    const geyserConfigDir = path.join(
      dataDir,
      'servers',
      geyserServerId,
      'plugins',
      'Geyser-Spigot',
    );
    await fsp.mkdir(geyserConfigDir, { recursive: true });
    await fsp.writeFile(
      path.join(geyserConfigDir, 'config.yml'),
      [
        'bedrock:',
        '  # Edited by hand.',
        '  address: 0.0.0.0',
        '  port: "19199"',
        '  clone-remote-port: false',
        'remote:',
        '  address: auto',
        'config-version: 4',
        '',
      ].join('\n'),
      'utf8',
    );
    const listed = await api('GET', '/api/servers');
    const listedGeyser = (listed.data.servers ?? []).find(
      (server) => server.id === geyserServerId,
    );
    assertEqual(listedGeyser?.bedrockPort, 19199, 'presented Bedrock port');

    const cloned = await api('POST', `/api/servers/${geyserServerId}/clone`, {
      name: 'Geyser smoke copy',
    });
    assertEqual(cloned.status, 201, 'Geyser clone status');
    const geyserCloneId = cloned.data.server.id;
    assertEqual(cloned.data.server.bedrockPort, 19132, 'clone Bedrock port');

    const duplicatePort = await api(
      'POST',
      '/api/servers',
      {
        name: 'Duplicate Bedrock port',
        minecraftVersion: '26.3',
        minecraftSoftware: 'paper',
        addGeyser: true,
        geyserPort: 19132,
        acceptEula: true,
        port: gamePort,
      },
      { expected: [400] },
    );
    assertEqual(duplicatePort.status, 400, 'Bedrock duplicate status');
    assertEqual(duplicatePort.data?.error?.code, 'bedrock_port_conflict', 'Bedrock duplicate code');

    await api('DELETE', `/api/servers/${geyserCloneId}`, { confirmName: 'Geyser smoke copy' });
    await api('DELETE', `/api/servers/${geyserServerId}`, { confirmName: 'Geyser smoke' });
    return '400 / 400 / 400 / 400 / 400 / 400 + clone';
  });

  await step('Delete server and clean up', async () => {
    await api('POST', `/api/servers/${serverId}/tunnel/stop`, {}).catch(() => {});
    await api('POST', `/api/servers/${serverId}/actions/stop`, {}).catch(() => {});
    const removed = await api('DELETE', `/api/servers/${serverId}`, { confirmName: serverName });
    assertEqual(removed.status, 200, 'delete status');
    const list = await api('GET', '/api/servers');
    assert(
      !(list.data.servers ?? []).some((server) => server.id === serverId),
      'server still exists after delete',
    );
    serverId = '';
    return 'removed';
  });

  console.log(`\n  All ${stepNumber} checks passed.\n`);
}

function forceKillChild() {
  if (!child || child.exitCode !== null) return;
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

async function cleanup() {
  if (child && child.exitCode === null) {
    try {
      if (serverId) {
        await api('POST', `/api/servers/${serverId}/tunnel/stop`, {}).catch(() => {});
        await api('POST', `/api/servers/${serverId}/actions/stop`, {}).catch(() => {});
      }
    } catch {
      // The API may already be gone.
    }
    child.kill('SIGTERM');
    await Promise.race([once(child, 'exit'), sleep(7000)]);
    if (child.exitCode === null) forceKillChild();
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
