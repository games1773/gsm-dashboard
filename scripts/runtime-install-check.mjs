#!/usr/bin/env node
/**
 * Manual check for the desktop Java and Node.js setup.
 *
 * Downloads both private runtimes into a temporary folder, checks their
 * versions and removes the folder. It uses about 90 MB of download.
 *
 * Usage: node scripts/runtime-install-check.mjs
 */
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { detectTools, formatMb, installRuntimes } from '../desktop/runtime-setup.mjs';

if (process.platform !== 'win32') {
  console.log('This check is for the Windows desktop app.');
  process.exit(0);
}

const root = await mkdtemp(path.join(os.tmpdir(), 'gsm-runtime-check-'));
console.log(`\nGSM desktop runtime check\n\n  Folder  ${root}\n`);

let failed = false;
try {
  let nextMark = 0;
  await installRuntimes({
    root,
    log: (line) => console.log(`  ${line}`),
    onProgress: (event) => {
      if (event.stage !== 'download' || event.total <= 0) return;
      const percent = Math.floor((event.received / event.total) * 100);
      if (percent >= nextMark) {
        console.log(`  ${event.label}: ${percent}% of ${formatMb(event.total)}`);
        nextMark = Math.min(100, Math.floor(percent / 20) * 20 + 20);
      }
    },
  });

  const status = await detectTools(root);
  console.log(`  Java:     ${status.java.ok ? 'OK' : 'FAIL'} ${status.java.version ?? status.java.message}`);
  console.log(`  Node.js:  ${status.node.ok ? 'OK' : 'FAIL'} ${status.node.version ?? status.node.message}`);
  if (!status.java.ok || !status.node.ok) failed = true;

  if (!failed) {
    const java = spawnSync(path.join(root, 'java', 'bin', 'java.exe'), ['-version'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    const node = spawnSync(path.join(root, 'node', 'node.exe'), ['--version'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    const javaText = `${java.stdout ?? ''}${java.stderr ?? ''}`.trim().split(/\r?\n/)[0];
    console.log(`  java -version: ${javaText || `exit ${java.status}`}`);
    console.log(`  node --version: ${(node.stdout ?? '').trim() || `exit ${node.status}`}`);
    if ((java.status ?? 1) !== 0 || (node.status ?? 1) !== 0) failed = true;
  }
} catch (error) {
  failed = true;
  console.error(`  FAILED: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await rm(root, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

if (failed) {
  console.error('\n  FAILED: the private runtimes are not ready.\n');
  process.exitCode = 1;
} else {
  console.log('\n  PASS: Java and Node.js downloaded, unpacked and ran.\n');
}
