import fs from 'node:fs';
import path from 'node:path';

/**
 * A small, dependency-free TCP "game server" that gives the dashboard something
 * real to start, stop, tunnel to, back up and restore on a fresh install.
 * It reads commands from stdin and speaks a tiny JSON line protocol over TCP.
 */
const DEMO_SCRIPT = String.raw`#!/usr/bin/env node
// Demo game server for the GSM dashboard. Not for production use.
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const PORT = Number(process.env.PORT || process.env.GAME_PORT || 25566);
const NAME = process.env.GSM_SERVER_NAME || 'Demo Sandbox';
const startedAt = Date.now();
const players = new Set();
let stopping = false;
let ballast = [];

function stamp() {
  return new Date().toISOString().slice(11, 19);
}
function log(level, message) {
  process.stdout.write('[' + stamp() + '] [Server thread/' + level + ']: ' + message + '\n');
}
function saveWorld() {
  const payload = {
    name: NAME,
    savedAt: new Date().toISOString(),
    players: players.size,
    seed: 1337,
    version: 1,
  };
  fs.writeFileSync(path.join(process.cwd(), 'world.dat'), JSON.stringify(payload, null, 2) + '\n');
  log('INFO', 'World saved to world.dat');
}

const server = net.createServer((socket) => {
  const id = String(socket.remoteAddress) + ':' + String(socket.remotePort);
  players.add(id);
  log('INFO', id + ' connected (' + players.size + ' online)');
  socket.write(JSON.stringify({ type: 'welcome', server: NAME, motd: 'Welcome to the demo world' }) + '\n');
  socket.on('data', (chunk) => {
    const lines = chunk.toString('utf8').split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      if (line === 'ping') {
        socket.write(JSON.stringify({ type: 'pong', ts: Date.now(), uptimeMs: Date.now() - startedAt }) + '\n');
      } else if (line === 'status') {
        socket.write(JSON.stringify({ type: 'status', players: players.size, uptimeMs: Date.now() - startedAt }) + '\n');
      } else {
        socket.write(JSON.stringify({ type: 'error', message: 'unknown command: ' + line }) + '\n');
      }
    }
  });
  socket.on('close', () => {
    players.delete(id);
    log('INFO', id + ' disconnected (' + players.size + ' online)');
  });
  socket.on('error', () => {});
});

server.on('error', (error) => {
  log('ERROR', 'Listener failed: ' + error.message);
  process.exit(1);
});

function shutdown(reason) {
  if (stopping) return;
  stopping = true;
  log('INFO', 'Stopping server (' + reason + ')...');
  saveWorld();
  log('INFO', 'Goodbye.');
  setTimeout(() => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 800);
  }, 250);
}

server.listen(PORT, '127.0.0.1', () => {
  log('INFO', 'Starting ' + NAME + ' (demo runtime)');
  log('INFO', 'Listening on 127.0.0.1:' + PORT);
  log('INFO', 'Done! Type "help" for console commands.');
});

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', (raw) => {
  const line = raw.trim();
  if (!line) return;
  const parts = line.split(' ');
  const command = parts[0];
  const argument = parts.slice(1).join(' ');
  if (command === 'stop' || command === 'shutdown') {
    shutdown('console command');
    return;
  }
  switch (command) {
    case 'help':
      log('INFO', 'Commands: help, status, say <message>, players, save, kick <id>, mem <mb>, crash, stop');
      break;
    case 'status':
      log('INFO', 'Online: ' + players.size + ' | Uptime: ' + Math.round((Date.now() - startedAt) / 1000) + 's | Heap ballast: ' + ballast.length + 'MB');
      break;
    case 'say':
      log('INFO', '[Broadcast] ' + (argument || '(empty message)'));
      for (const player of players) {
        log('INFO', 'Sent broadcast to ' + player);
      }
      break;
    case 'players':
      if (players.size === 0) log('INFO', 'No players online.');
      for (const player of players) log('INFO', ' - ' + player);
      break;
    case 'save':
      saveWorld();
      break;
    case 'kick': {
      const target = players.has(argument) ? argument : Array.from(players)[0];
      if (!target) {
        log('WARN', 'No players online to kick.');
      } else {
        players.delete(target);
        log('INFO', 'Kicked ' + target);
      }
      break;
    }
    case 'mem': {
      const mb = Math.max(0, Math.min(256, Number(argument) || 16));
      ballast.push(Buffer.alloc(mb * 1024 * 1024, 1));
      log('INFO', 'Allocated ' + mb + 'MB of demo memory.');
      break;
    }
    case 'crash':
      log('ERROR', 'Simulating a crash on request.');
      process.exit(1);
      break;
    case 'help ':
      break;
    default:
      log('WARN', 'Unknown command "' + command + '". Type "help".');
  }
});

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

setInterval(() => {
  if (!stopping) log('INFO', 'Heartbeat: ' + players.size + ' player(s) online, uptime ' + Math.round((Date.now() - startedAt) / 1000) + 's');
}, 30000).unref();
`;

const SERVER_PROPERTIES = `# Demo Sandbox - example game configuration
# Edit this file from the dashboard File Manager to try the editor.
motd=Welcome to the Demo Sandbox
max-players=20
gamemode=survival
difficulty=normal
pvp=true
online-mode=false
view-distance=10
server-port=25566
`;

const FEATURES_YML = `# Example YAML config used by the demo sandbox.
features:
  pvp: true
  keepInventory: false
  spawnProtection: 16
world:
  seed: 1337
  type: normal
`;

function writeIfMissing(file: string, content: string): void {
  if (fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

export function ensureDemoFiles(serverDir: string): void {
  fs.mkdirSync(serverDir, { recursive: true });
  writeIfMissing(path.join(serverDir, 'demo-server.mjs'), DEMO_SCRIPT);
  writeIfMissing(path.join(serverDir, 'server.properties'), SERVER_PROPERTIES);
  writeIfMissing(path.join(serverDir, 'config', 'features.yml'), FEATURES_YML);
}

export { DEMO_SCRIPT, SERVER_PROPERTIES, FEATURES_YML };
