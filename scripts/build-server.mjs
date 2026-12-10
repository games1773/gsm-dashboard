#!/usr/bin/env node
// Bundles the API server into one file for the Electron app.
import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

await build({
  absWorkingDir: root,
  entryPoints: ['server/src/index.ts'],
  outfile: 'desktop/server.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  external: ['bufferutil', 'utf-8-validate'],
  banner: {
    js: "import { createRequire as __gsmCreateRequire } from 'node:module';\nconst require = __gsmCreateRequire(import.meta.url);",
  },
  logLevel: 'info',
});
