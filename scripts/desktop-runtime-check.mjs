#!/usr/bin/env node
/**
 * Checks the packaged Windows app can download Java and Node.js itself.
 *
 * The app runs with an empty runtime folder and a minimal PATH, so its system
 * lookups fail. A test flag makes it install without dialogs and write a
 * report. This uses about 90 MB of download.
 *
 * Usage: npm run build:desktop && npm run desktop:runtime
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const exe = path.join(root, 'desktop-dist', 'out', 'GSM-win32-x64', 'GSM.exe');

if (process.platform !== 'win32') {
  console.log('This check is for the Windows app.');
  process.exit(0);
}
if (!existsSync(exe)) {
  console.error('Build the desktop app first: npm run build:desktop');
  process.exit(1);
}

const runtimeDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gsm-desktop-runtime-'));
const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gsm-desktop-profile-'));
const reportFile = path.join(runtimeDir, 'report.json');
const env = {};
for (const [key, value] of Object.entries(process.env)) {
  const name = key.toLowerCase();
  if (name === 'path' || name === 'java_home' || name === 'node_options') continue;
  env[key] = value;
}
env.PATH = 'C:\\Windows\\System32';
env.GSM_RUNTIME_DIR = runtimeDir;

console.log('\nGSM packaged app runtime setup check\n');
console.log(`  App     ${exe}`);
console.log(`  Runtime ${runtimeDir}\n`);

let failed = false;
try {
  const child = spawn(
    exe,
    [`--runtime-auto-install=${reportFile}`, `--user-data-dir=${profileDir}`],
    { env, stdio: 'ignore', windowsHide: true },
  );
  const exitCode = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('runtime setup timed out after 8 minutes'));
    }, 8 * 60 * 1000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code ?? 1);
    });
  });

  const reportText = await fsp.readFile(reportFile, 'utf8').catch(() => '{}');
  const report = JSON.parse(reportText);
  if (!report.ok) {
    failed = true;
    console.error(`  FAILED: ${report.error ?? `exit code ${exitCode}`}`);
  } else {
    console.log(`  Java:    ${report.java.version}`);
    console.log(`  Node.js: ${report.node.version}`);
    console.log(`  Exit:    ${exitCode}`);
  }
} catch (error) {
  failed = true;
  console.error(`  FAILED: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  for (const dir of [runtimeDir, profileDir]) {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await fsp.rm(dir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  }
}

if (failed) {
  console.error('\n  FAILED: the packaged app did not set up Java and Node.js.\n');
  process.exitCode = 1;
} else {
  console.log('\n  PASS: the packaged app downloaded and used Java and Node.js.\n');
}
