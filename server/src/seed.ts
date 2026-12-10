import { randomUUID } from 'node:crypto';
import { config } from './config.ts';
import { getSetting, insertServer, listServers, logActivity, setSetting } from './db.ts';
import { ensureDemoFiles } from './templates/demo.ts';
import { serverRoot } from './paths.ts';

/**
 * Creates one working example server on a fresh install so the dashboard has
 * something real to start, tunnel, back up and restore immediately.
 */
const SEED_MARKER = 'seed.demo_server.v1';

export async function seedDemoServer(): Promise<void> {
  if (!config.seedDemo) return;
  // Seed once per data directory. Deleting the demo (or every server) must not
  // bring it back on the next start.
  if (getSetting(SEED_MARKER)) return;
  if (listServers().length > 0) {
    setSetting(SEED_MARKER, nowMarker());
    return;
  }
  const id = randomUUID();
  insertServer({
    id,
    name: 'Demo Sandbox',
    description: 'Example TCP game server included with the dashboard. Safe to delete.',
    gameType: 'demo',
    startCommand: 'node demo-server.mjs',
    stopCommand: 'stop',
    stopTimeoutSec: 15,
    port: 25566,
    env: {},
    autoRestart: true,
    maxRestarts: 3,
    tunnelProvider: 'mock',
    tunnelOptions: { bind: 'loopback' },
    autoTunnel: false,
    backupLimit: 10,
  });
  ensureDemoFiles(serverRoot(id));
  logActivity(id, 'system', 'info', 'Example server "Demo Sandbox" created on first run');
  setSetting(SEED_MARKER, nowMarker());
  console.log('[seed] Created "Demo Sandbox" example server on port 25566');
}

function nowMarker(): string {
  return new Date().toISOString();
}
