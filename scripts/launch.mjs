#!/usr/bin/env node
// One-click start: install and build when needed, run the dashboard, then open
// the browser at the address the server prints. Used by `GSM Dashboard.bat`.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const isWindows = process.platform === 'win32';
const noOpen = process.argv.includes('--no-open') || process.env.GSM_LAUNCH_NO_OPEN === '1';

function openBrowser(url) {
  if (noOpen) {
    console.log(`[launch] Open ${url} in your browser.`);
    return;
  }
  const [command, args] = isWindows
    ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin'
      ? ['open', [url]]
      : ['xdg-open', [url]];
  try {
    spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true }).unref();
  } catch {
    console.log(`[launch] Could not open a browser. Open ${url}`);
  }
}

function runNpm(args) {
  return new Promise((resolve, reject) => {
    const child = isWindows
      ? spawn(`npm.cmd ${args.join(' ')}`, { cwd: root, stdio: 'inherit', shell: true })
      : spawn('npm', args, { cwd: root, stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`npm ${args.join(' ')} exited with code ${code ?? 'null'}`));
    });
  });
}

function configuredPort() {
  const fromEnv = Number.parseInt(process.env.PORT ?? '', 10);
  if (Number.isFinite(fromEnv) && fromEnv >= 1 && fromEnv <= 65535) return fromEnv;
  for (const name of ['.env', '.env.local']) {
    try {
      const text = readFileSync(join(root, name), 'utf8');
      for (const line of text.split(/\r?\n/)) {
        const match = line.match(/^\s*PORT\s*=\s*['"]?(\d+)['"]?\s*$/);
        if (match) return Number(match[1]);
      }
    } catch {
      // No env file.
    }
  }
  return 8080;
}

async function alreadyRunning(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return false;
    const body = await response.json();
    return body?.ok === true;
  } catch {
    return false;
  }
}

async function main() {
  const [major] = process.versions.node.split('.').map(Number);
  if (major < 24) {
    console.error(`Node.js 24 or newer is required. This runtime is ${process.versions.node}.`);
    console.error('Install Node.js from https://nodejs.org/ and try again.');
    process.exitCode = 1;
    return;
  }

  const port = configuredPort();
  if (await alreadyRunning(port)) {
    const url = `http://127.0.0.1:${port}`;
    console.log(`[launch] GSM is already running at ${url}`);
    openBrowser(url);
    return;
  }

  if (!existsSync(join(root, 'node_modules', 'vite', 'package.json'))) {
    console.log('[launch] Installing packages. This can take a minute the first time...');
    await runNpm(['ci', '--no-audit', '--no-fund']);
  }

  if (!existsSync(join(root, 'dist', 'web', 'index.html'))) {
    console.log('[launch] Building the web page...');
    await runNpm(['run', 'build']);
  }

  console.log('[launch] Starting the dashboard. Press Ctrl+C to stop it.');
  const child = spawn(process.execPath, ['server/src/index.ts'], {
    cwd: root,
    env: { ...process.env, PORT: String(port) },
    stdio: ['inherit', 'pipe', 'inherit'],
  });

  // Let the dashboard stop its servers and tunnels before this window closes.
  process.on('SIGINT', () => {});
  process.on('SIGTERM', () => {});

  let output = '';
  let opened = false;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    process.stdout.write(chunk);
    if (opened) return;
    output += chunk;
    const match = output.match(/Web UI:\s+(http:\/\/[^\s]+)/);
    if (match) {
      opened = true;
      const url = match[1].replace('//0.0.0.0:', '//127.0.0.1:');
      openBrowser(url);
    }
  });

  child.on('error', (error) => {
    console.error(`[launch] Could not start the dashboard: ${error.message}`);
    process.exitCode = 1;
  });

  child.on('exit', (code, signal) => {
    if (signal) console.log(`[launch] The dashboard stopped (${signal}).`);
    process.exitCode = code ?? (signal ? 1 : 0);
  });
}

main().catch((error) => {
  console.error(`[launch] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
