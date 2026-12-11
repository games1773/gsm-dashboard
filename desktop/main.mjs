import { app, BrowserWindow, Menu, dialog, shell } from 'electron';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { applyRuntimes, detectTools, formatMb, installRuntimes } from './runtime-setup.mjs';

app.setName('GSM Dashboard');

const appRoot = app.getAppPath();
const portArg = process.argv.find((arg) => arg.startsWith('--port='));
const port = Number.parseInt(portArg?.slice('--port='.length) ?? '', 10) || 8080;
const origin = `http://127.0.0.1:${port}`;
const smokeArg = process.argv.find((arg) => arg.startsWith('--smoke='));
const shotArg = process.argv.find((arg) => arg.startsWith('--screenshot='));
const runtimeCheckArg = process.argv.find((arg) => arg.startsWith('--runtime-check='));
const runtimeAutoArg = process.argv.find((arg) => arg.startsWith('--runtime-auto-install='));
const headless = process.argv.includes('--headless');
const smokeFile = smokeArg ? smokeArg.slice('--smoke='.length) : null;
const shotFile = shotArg ? shotArg.slice('--screenshot='.length) : null;

const runtimeRoot =
  process.env.GSM_RUNTIME_DIR || path.join(app.getPath('userData'), 'runtime');
// Private runtimes, when present, must be visible to the dashboard server
// before it imports and to every child process it starts.
applyRuntimes(runtimeRoot);

let win = null;
let activeDataDir = '';
let serverStarted = false;
let stopping = false;
let runtimeSetupPromise = null;

function settingsFile() {
  return path.join(app.getPath('userData'), 'desktop.json');
}

function loadSettings() {
  try {
    return JSON.parse(readFileSync(settingsFile(), 'utf8'));
  } catch {
    return {};
  }
}

function saveSettings(patch) {
  const next = { ...loadSettings(), ...patch };
  mkdirSync(path.dirname(settingsFile()), { recursive: true });
  writeFileSync(settingsFile(), `${JSON.stringify(next, null, 2)}\n`);
}

function logCrash(kind, error) {
  try {
    const dir = path.join(app.getPath('userData'), 'logs');
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'crash.log');
    try {
      if (statSync(file).size > 2 * 1024 * 1024) writeFileSync(file, '');
    } catch {
      // No previous log.
    }
    const text = error instanceof Error ? error.stack ?? error.message : String(error);
    appendFileSync(file, `${new Date().toISOString()} ${kind}\n${text}\n\n`, 'utf8');
  } catch {
    // Logging must never break the app.
  }
}

process.on('uncaughtExceptionMonitor', (error) => logCrash('uncaughtException', error));
process.on('unhandledRejection', (reason) => logCrash('unhandledRejection', reason));

function nearbyProjectData() {
  let dir = path.dirname(process.execPath);
  for (let depth = 0; depth < 4; depth += 1) {
    try {
      const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
      const data = path.join(dir, 'data');
      if (pkg.name === 'gsm-dashboard' && existsSync(data)) return data;
    } catch {
      // Keep walking up.
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function resolveDataDir() {
  const chosen = process.env.GSM_DATA_DIR || loadSettings().dataDir;
  if (chosen) return chosen;
  if (!app.isPackaged) return path.join(appRoot, 'data');
  return nearbyProjectData() ?? path.join(app.getPath('userData'), 'data');
}

async function health() {
  try {
    const response = await fetch(`${origin}/api/health`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return null;
    const body = await response.json();
    return body?.ok === true && typeof body.version === 'string' ? body : null;
  } catch {
    return null;
  }
}

function portIsFree() {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

async function waitForHealth(timeoutMs = 25000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await health()) return true;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return false;
}

function writeResult(value) {
  if (!smokeFile) return;
  writeFileSync(smokeFile, `${JSON.stringify(value, null, 2)}\n`);
}

function createWindow(show) {
  win = new BrowserWindow({
    width: 1360,
    height: 900,
    minWidth: 1040,
    minHeight: 680,
    backgroundColor: '#0b0e14',
    title: 'GSM · Game Server Manager',
    show,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // A minimized window must keep drawing console output. Chromium would
      // otherwise slow the page timers down after a few minutes.
      backgroundThrottling: false,
    },
  });
  win.loadURL(origin);
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.on('closed', () => {
    win = null;
  });
  return win;
}

function createSetupWindow() {
  const progress = new BrowserWindow({
    width: 480,
    height: 190,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    backgroundColor: '#0b0e14',
    title: 'Setting up Java and Node.js',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>Setting up GSM</title><style>
html,body{height:100%;margin:0}
body{box-sizing:border-box;display:flex;flex-direction:column;justify-content:center;gap:14px;
  padding:26px 28px;background:#0b0e14;color:#e9eff9;
  font:13px/1.5 "Segoe UI",system-ui,sans-serif;-webkit-app-region:drag}
h1{font-size:15px;margin:0;font-weight:600}
p{margin:0;color:#93a1b6;font-size:12px;min-height:18px}
.bar{height:6px;border-radius:3px;background:#1d2635;overflow:hidden}
.fill{height:100%;width:0;background:#3ddc97;transition:width .2s}
</style></head><body>
<h1>Setting up GSM</h1>
<p id="status">Preparing...</p>
<div class="bar"><div class="fill" id="fill"></div></div>
<script>
window.setStatus = function (text, fraction) {
  document.getElementById('status').textContent = text;
  var bar = document.getElementById('fill');
  var value = Math.max(0, Math.min(1, Number(fraction) || 0));
  bar.style.width = (value * 100).toFixed(1) + '%';
  bar.style.opacity = value > 0 ? '1' : '0.3';
};
</script></body></html>`;
  const loaded = progress.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  progress.once('ready-to-show', () => progress.show());
  let closed = false;
  return {
    update(text, fraction) {
      if (closed || progress.isDestroyed()) return;
      const script = `window.setStatus(${JSON.stringify(String(text))}, ${Number(fraction) || 0})`;
      void loaded
        .then(() => progress.webContents.executeJavaScript(script))
        .catch(() => {
          // The window may have closed during the download.
        });
    },
    close() {
      closed = true;
      if (!progress.isDestroyed()) progress.destroy();
    },
  };
}

async function showBox(options) {
  if (win && !win.isDestroyed()) return dialog.showMessageBox(win, options);
  return dialog.showMessageBox(options);
}

async function runRuntimeSetup({ force = false } = {}) {
  applyRuntimes(runtimeRoot);
  let status = await detectTools(runtimeRoot);
  const needJava = !status.java.ok;
  const needNode = !status.node.ok;

  if (!needJava && !needNode) {
    if (force) {
      await showBox({
        type: 'info',
        title: 'Java and Node.js',
        message: 'Java and Node.js are ready.',
        detail: [
          `Java: ${status.java.version ?? 'unknown'}`,
          `Node.js: ${status.node.version ?? 'unknown'}`,
          '',
          `Location: ${runtimeRoot}`,
        ].join('\n'),
        buttons: ['OK'],
      });
    }
    return status;
  }

  const settings = loadSettings();
  if (!force && settings.runtimePromptSkip === true) return status;

  const missing = [];
  if (needJava) {
    missing.push(
      status.java.major
        ? `Java: found version ${status.java.version}. GSM needs 21 or newer.`
        : 'Java: not found.',
    );
  }
  if (needNode) {
    missing.push(
      status.node.major
        ? `Node.js: found version ${status.node.version}. GSM needs 24 or newer.`
        : 'Node.js: not found.',
    );
  }
  const setupJava = needJava;
  const setupNode = needNode;
  const title =
    setupJava && setupNode ? 'Set up Java and Node.js' : setupJava ? 'Set up Java' : 'Set up Node.js';
  const answer = await showBox({
    type: 'question',
    title,
    message: `${title} for GSM?`,
    detail: `${missing.join('\n')}\n\nGSM can download private copies into:\n${runtimeRoot}\n\nThis uses about 90 MB and needs no administrator rights. Java runs Minecraft servers. Node.js runs script servers.`,
    buttons: ['Download and install', 'Not now'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  });
  if (answer.response !== 0) {
    saveSettings({ runtimePromptSkip: true });
    return status;
  }
  saveSettings({ runtimePromptSkip: false });

  const progress = createSetupWindow();
  let failure = null;
  try {
    await installRuntimes({
      root: runtimeRoot,
      needJava: setupJava,
      needNode: setupNode,
      log: (line) => console.log('[runtime]', line),
      onProgress: (event) => {
        if (event.stage === 'download') {
          const received = formatMb(event.received);
          const total = event.total > 0 ? ` / ${formatMb(event.total)}` : '';
          const fraction = event.total > 0 ? event.received / event.total : 0.02;
          progress.update(`Downloading ${event.label}... ${received}${total}`, fraction);
        } else if (event.stage === 'extract') {
          progress.update(`Unpacking ${event.label}...`, 0.97);
        } else {
          progress.update(`${event.label} is ready.`, 1);
        }
      },
    });
  } catch (error) {
    failure = error;
  }
  progress.close();
  applyRuntimes(runtimeRoot);
  status = await detectTools(runtimeRoot);

  if (failure || !status.java.ok || !status.node.ok) {
    const reason =
      failure instanceof Error ? failure.message : 'The download did not finish.';
    await showBox({
      type: 'error',
      title: 'Java and Node.js setup',
      message: 'GSM could not set up Java and Node.js.',
      detail: [
        reason,
        '',
        'You can install them yourself:',
        'Java: https://adoptium.net/temurin/releases/',
        'Node.js: https://nodejs.org/en/download',
        '',
        'Then start GSM again.',
      ].join('\n'),
      buttons: ['OK'],
    });
  } else {
    await showBox({
      type: 'info',
      title: 'Java and Node.js',
      message: 'Java and Node.js are ready.',
      detail: [
        `Java: ${status.java.version ?? 'unknown'}`,
        `Node.js: ${status.node.version ?? 'unknown'}`,
        '',
        `Location: ${runtimeRoot}`,
      ].join('\n'),
      buttons: ['OK'],
    });
  }
  return status;
}

function ensureRuntimes(options = {}) {
  if (runtimeSetupPromise) return runtimeSetupPromise;
  runtimeSetupPromise = runRuntimeSetup(options).finally(() => {
    runtimeSetupPromise = null;
  });
  return runtimeSetupPromise;
}

/** Test mode: install missing runtimes without a dialog and write a report. */
async function autoInstallRuntimes(file) {
  applyRuntimes(runtimeRoot);
  let status = await detectTools(runtimeRoot);
  try {
    await installRuntimes({
      root: runtimeRoot,
      needJava: !status.java.ok,
      needNode: !status.node.ok,
      log: (line) => console.log('[runtime]', line),
    });
    applyRuntimes(runtimeRoot);
    status = await detectTools(runtimeRoot);
    writeFileSync(
      file,
      `${JSON.stringify({ ok: status.java.ok && status.node.ok, runtimeRoot, ...status }, null, 2)}\n`,
    );
    app.exit(status.java.ok && status.node.ok ? 0 : 1);
  } catch (error) {
    writeFileSync(
      file,
      `${JSON.stringify(
        {
          ok: false,
          runtimeRoot,
          error: error instanceof Error ? error.message : String(error),
        },
        null,
        2,
      )}\n`,
    );
    app.exit(1);
  }
}

async function chooseDataFolder() {
  const picked = await dialog.showOpenDialog({
    title: 'Choose the GSM data folder',
    defaultPath: activeDataDir,
    properties: ['openDirectory', 'createDirectory'],
  });
  if (picked.canceled || !picked.filePaths[0]) return;
  const answer = await dialog.showMessageBox({
    type: 'warning',
    buttons: ['Restart GSM', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    message: 'GSM will close so it can use the new data folder.',
    detail: 'Stop any running game servers first. Start the app again after it closes.',
  });
  if (answer.response !== 0) return;
  saveSettings({ dataDir: picked.filePaths[0] });
  app.quit();
}

function buildMenu() {
  const template = [
    {
      label: 'File',
      submenu: [
        { label: 'Choose data folder…', click: () => void chooseDataFolder() },
        {
          label: 'Open data folder',
          click: () => void shell.openPath(activeDataDir),
        },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'toggleDevTools' },
      ],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Set up Java & Node.js…',
          click: () => void ensureRuntimes({ force: true }),
        },
        { type: 'separator' },
        {
          label: 'About GSM',
          click: () => {
            void dialog.showMessageBox({
              type: 'info',
              title: 'About GSM',
              message: `GSM Dashboard ${app.getVersion()}`,
              detail: [
                `Data folder: ${activeDataDir}`,
                `Java: ${runtimeRoot}`,
                `Electron ${process.versions.electron} · Node ${process.versions.node}`,
              ].join('\n'),
              buttons: ['OK'],
            });
          },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function capture(window, file) {
  if (window.webContents.isLoading()) {
    await new Promise((resolve) => window.webContents.once('did-finish-load', resolve));
  }
  await new Promise((resolve) => setTimeout(resolve, 3500));
  const image = await window.webContents.capturePage();
  writeFileSync(file, image.toPNG());
}

async function start() {
  if (runtimeAutoArg) {
    await autoInstallRuntimes(runtimeAutoArg.slice('--runtime-auto-install='.length));
    return;
  }
  if (runtimeCheckArg) {
    const file = runtimeCheckArg.slice('--runtime-check='.length);
    applyRuntimes(runtimeRoot);
    const status = await detectTools(runtimeRoot);
    writeFileSync(file, `${JSON.stringify({ runtimeRoot, ...status }, null, 2)}\n`);
    app.quit();
    return;
  }

  activeDataDir = resolveDataDir();
  buildMenu();

  const running = await health();
  if (running) {
    if (running.version !== app.getVersion()) {
      dialog.showErrorBox(
        'A different GSM version is running',
        `GSM ${running.version} already uses port ${port}. Close that dashboard, then start this app again. Closing a running dashboard stops its game servers.`,
      );
      app.quit();
      return;
    }
    if (smokeFile) {
      writeResult({ ok: true, external: true, port, dataDir: activeDataDir });
      app.quit();
      return;
    }
    const window = createWindow(!shotFile && !headless);
    if (shotFile) {
      await capture(window, shotFile);
      app.quit();
    }
    return;
  }

  if (!(await portIsFree())) {
    dialog.showErrorBox(
      'Port is busy',
      `Another program uses port ${port}. Stop it and start GSM again.`,
    );
    app.exit(1);
    return;
  }

  process.env.HOST = '127.0.0.1';
  process.env.PORT = String(port);
  process.env.DATA_DIR = activeDataDir;
  process.env.GSM_ROOT = appRoot;
  serverStarted = true;
  await import('./server.mjs');

  if (!(await waitForHealth())) {
    dialog.showErrorBox(
      'GSM did not start',
      'The dashboard server did not answer. Check the data folder and try again.',
    );
    app.exit(1);
    return;
  }

  if (smokeFile) {
    writeResult({ ok: true, external: false, port, dataDir: activeDataDir });
    app.quit();
    return;
  }

  const window = createWindow(!shotFile && !headless);
  if (shotFile) {
    await capture(window, shotFile);
    app.quit();
    return;
  }
  // First start on a new computer: offer private Java and Node.js copies.
  // Headless runs are automated checks and have nobody to answer a dialog.
  if (!headless) void ensureRuntimes().catch((error) => logCrash('runtime setup', error));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  app.whenReady().then(start).catch((error) => {
    dialog.showErrorBox('GSM could not start', String(error?.stack ?? error));
    app.exit(1);
  });
}

app.on('window-all-closed', () => app.quit());

app.on('before-quit', (event) => {
  if (!serverStarted || stopping) return;
  stopping = true;
  event.preventDefault();
  process.emit('SIGINT');
  setTimeout(() => app.exit(0), 20000);
});
