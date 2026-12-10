import { app, BrowserWindow, Menu, dialog, shell } from 'electron';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

app.setName('GSM Dashboard');

const appRoot = app.getAppPath();
const portArg = process.argv.find((arg) => arg.startsWith('--port='));
const port = Number.parseInt(portArg?.slice('--port='.length) ?? '', 10) || 8080;
const origin = `http://127.0.0.1:${port}`;
const smokeArg = process.argv.find((arg) => arg.startsWith('--smoke='));
const shotArg = process.argv.find((arg) => arg.startsWith('--screenshot='));
const smokeFile = smokeArg ? smokeArg.slice('--smoke='.length) : null;
const shotFile = shotArg ? shotArg.slice('--screenshot='.length) : null;

let win = null;
let activeDataDir = '';
let serverStarted = false;
let stopping = false;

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

function saveSettings(value) {
  mkdirSync(path.dirname(settingsFile()), { recursive: true });
  writeFileSync(settingsFile(), `${JSON.stringify(value, null, 2)}\n`);
}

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
          label: 'About GSM',
          click: () => {
            void dialog.showMessageBox({
              type: 'info',
              title: 'About GSM',
              message: `GSM Dashboard ${app.getVersion()}`,
              detail: [
                `Data folder: ${activeDataDir}`,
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
    const window = createWindow(!shotFile);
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

  const window = createWindow(!shotFile);
  if (shotFile) {
    await capture(window, shotFile);
    app.quit();
  }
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
