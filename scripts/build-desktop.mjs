#!/usr/bin/env node
// Builds the web page and the server bundle, then packs the Windows app.
import { packager } from '@electron/packager';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));

const vite = spawnSync(process.execPath, [path.join(root, 'node_modules', 'vite', 'bin', 'vite.js'), 'build'], {
  cwd: root,
  stdio: 'inherit',
});
if (vite.status !== 0) {
  console.error('[desktop] The web build failed.');
  process.exit(1);
}

const bundle = spawnSync(process.execPath, [path.join(root, 'scripts', 'build-server.mjs')], {
  cwd: root,
  stdio: 'inherit',
});
if (bundle.status !== 0) {
  console.error('[desktop] The server bundle failed.');
  process.exit(1);
}

const staging = path.join(root, 'desktop-dist', 'staging');
await rm(staging, { recursive: true, force: true });
await mkdir(path.join(staging, 'desktop'), { recursive: true });
await cp(path.join(root, 'desktop', 'main.mjs'), path.join(staging, 'desktop', 'main.mjs'));
await cp(
  path.join(root, 'desktop', 'runtime-setup.mjs'),
  path.join(staging, 'desktop', 'runtime-setup.mjs'),
);
await cp(path.join(root, 'desktop', 'server.mjs'), path.join(staging, 'desktop', 'server.mjs'));
await cp(path.join(root, 'dist', 'web'), path.join(staging, 'dist', 'web'), { recursive: true });
await cp(path.join(root, 'LICENSE'), path.join(staging, 'LICENSE'));
await writeFile(
  path.join(staging, 'package.json'),
  `${JSON.stringify(
    {
      name: 'gsm-dashboard',
      productName: 'GSM Dashboard',
      version: pkg.version,
      main: 'desktop/main.mjs',
      type: 'module',
    },
    null,
    2,
  )}\n`,
);

const results = await packager({
  dir: staging,
  out: path.join(root, 'desktop-dist', 'out'),
  name: 'GSM',
  platform: 'win32',
  arch: 'x64',
  appVersion: pkg.version,
  win32metadata: {
    CompanyName: 'games1773',
    FileDescription: 'GSM - Game Server Manager',
    ProductName: 'GSM Dashboard',
    OriginalFilename: 'GSM.exe',
  },
  appCopyright: 'Copyright (c) 2026 games1773. MIT License.',
  asar: false,
  overwrite: true,
  prune: false,
  quiet: true,
});

console.log('[desktop] Built:', results.join(', '));
