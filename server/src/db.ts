import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.ts';
import { bus } from './bus.ts';
import type { ActivityRecord, ServerConfig, ServerRow } from './types.ts';
import { nowIso } from './util.ts';

fs.mkdirSync(config.dataDir, { recursive: true });

export const db = new DatabaseSync(config.dbFile);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA busy_timeout = 5000;');

function migrate(): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  const current = Number(row?.user_version ?? 0);
  if (current >= 1) return;

  db.exec(`
    BEGIN;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'admin',
      created_at TEXT NOT NULL,
      last_login_at TEXT
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      ip TEXT,
      user_agent TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

    CREATE TABLE IF NOT EXISTS servers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      game_type TEXT NOT NULL DEFAULT 'generic',
      start_command TEXT NOT NULL,
      stop_command TEXT NOT NULL DEFAULT 'stop',
      stop_timeout_sec INTEGER NOT NULL DEFAULT 20,
      port INTEGER NOT NULL DEFAULT 25565,
      env TEXT NOT NULL DEFAULT '{}',
      auto_restart INTEGER NOT NULL DEFAULT 0,
      max_restarts INTEGER NOT NULL DEFAULT 3,
      tunnel_provider TEXT NOT NULL DEFAULT 'mock',
      tunnel_options TEXT NOT NULL DEFAULT '{}',
      auto_tunnel INTEGER NOT NULL DEFAULT 0,
      backup_limit INTEGER NOT NULL DEFAULT 10,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS backups (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
      filename TEXT NOT NULL,
      size INTEGER NOT NULL,
      kind TEXT NOT NULL DEFAULT 'manual',
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_backups_server ON backups(server_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      task TEXT NOT NULL,
      command TEXT NOT NULL DEFAULT '',
      cron TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      next_run_at TEXT,
      last_run_at TEXT,
      last_status TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS schedule_runs (
      id TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
      server_id TEXT NOT NULL,
      task TEXT NOT NULL,
      status TEXT NOT NULL,
      message TEXT NOT NULL DEFAULT '',
      started_at TEXT NOT NULL,
      finished_at TEXT,
      duration_ms INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_runs_schedule ON schedule_runs(schedule_id, started_at DESC);

    CREATE TABLE IF NOT EXISTS activity (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      server_id TEXT,
      category TEXT NOT NULL,
      level TEXT NOT NULL DEFAULT 'info',
      message TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_activity_ts ON activity(ts DESC);

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    PRAGMA user_version = 1;
    COMMIT;
  `);
}

migrate();

function parseJson<T>(value: string, fallback: T): T {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as T;
    return fallback;
  } catch {
    return fallback;
  }
}

export function mapServerRow(row: ServerRow): ServerConfig {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    gameType: row.game_type,
    startCommand: row.start_command,
    stopCommand: row.stop_command,
    stopTimeoutSec: row.stop_timeout_sec,
    port: row.port,
    env: parseJson<Record<string, string>>(row.env, {}),
    autoRestart: Boolean(row.auto_restart),
    maxRestarts: row.max_restarts,
    tunnelProvider: row.tunnel_provider,
    tunnelOptions: parseJson<Record<string, unknown>>(row.tunnel_options, {}),
    autoTunnel: Boolean(row.auto_tunnel),
    backupLimit: row.backup_limit,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listServers(): ServerConfig[] {
  const rows = db.prepare('SELECT * FROM servers ORDER BY created_at ASC').all() as unknown as ServerRow[];
  return rows.map(mapServerRow);
}

export function getServer(id: string): ServerConfig | null {
  const row = db.prepare('SELECT * FROM servers WHERE id = ?').get(id) as ServerRow | undefined;
  return row ? mapServerRow(row) : null;
}

export function insertServer(server: {
  id: string;
  name: string;
  description: string;
  gameType: string;
  startCommand: string;
  stopCommand: string;
  stopTimeoutSec: number;
  port: number;
  env: Record<string, string>;
  autoRestart: boolean;
  maxRestarts: number;
  tunnelProvider: string;
  tunnelOptions: Record<string, unknown>;
  autoTunnel: boolean;
  backupLimit: number;
}): void {
  const now = nowIso();
  db.prepare(
    `INSERT INTO servers (id, name, description, game_type, start_command, stop_command,
      stop_timeout_sec, port, env, auto_restart, max_restarts, tunnel_provider, tunnel_options,
      auto_tunnel, backup_limit, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    server.id,
    server.name,
    server.description,
    server.gameType,
    server.startCommand,
    server.stopCommand,
    server.stopTimeoutSec,
    server.port,
    JSON.stringify(server.env),
    server.autoRestart ? 1 : 0,
    server.maxRestarts,
    server.tunnelProvider,
    JSON.stringify(server.tunnelOptions),
    server.autoTunnel ? 1 : 0,
    server.backupLimit,
    now,
    now,
  );
}

const SERVER_FIELD_COLUMNS: Record<string, string> = {
  name: 'name',
  description: 'description',
  gameType: 'game_type',
  startCommand: 'start_command',
  stopCommand: 'stop_command',
  stopTimeoutSec: 'stop_timeout_sec',
  port: 'port',
  env: 'env',
  autoRestart: 'auto_restart',
  maxRestarts: 'max_restarts',
  tunnelProvider: 'tunnel_provider',
  tunnelOptions: 'tunnel_options',
  autoTunnel: 'auto_tunnel',
  backupLimit: 'backup_limit',
};

export function updateServer(id: string, patch: Record<string, unknown>): ServerConfig | null {
  const sets: string[] = [];
  const values: Array<string | number> = [];
  for (const [key, column] of Object.entries(SERVER_FIELD_COLUMNS)) {
    if (!(key in patch)) continue;
    const value = patch[key];
    let stored: string | number | boolean;
    if (key === 'env' || key === 'tunnelOptions') {
      stored = JSON.stringify(value ?? {});
    } else if (typeof value === 'boolean') {
      stored = value ? 1 : 0;
    } else {
      stored = value as string | number;
    }
    sets.push(`${column} = ?`);
    values.push(stored as string | number);
  }
  if (sets.length === 0) return getServer(id);
  sets.push('updated_at = ?');
  values.push(nowIso());
  values.push(id);
  db.prepare(`UPDATE servers SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  return getServer(id);
}

export function deleteServerRecord(id: string): void {
  db.prepare('DELETE FROM servers WHERE id = ?').run(id);
}

let activityCounter = 0;

export function logActivity(
  serverId: string | null,
  category: string,
  level: 'info' | 'warn' | 'error',
  message: string,
): ActivityRecord {
  const ts = nowIso();
  const info = db
    .prepare('INSERT INTO activity (ts, server_id, category, level, message) VALUES (?, ?, ?, ?, ?)')
    .run(ts, serverId, category, level, message.slice(0, 500));
  const id = Number(info.lastInsertRowid);
  activityCounter += 1;
  if (activityCounter % 50 === 0) {
    try {
      db.exec('DELETE FROM activity WHERE id <= (SELECT COALESCE(MAX(id), 0) - 3000 FROM activity)');
    } catch {
      // Pruning is best effort.
    }
  }
  const record: ActivityRecord = { id, ts, serverId, category, level, message };
  bus.emitEvent('activity', record);
  return record;
}

export function recentActivity(limit = 40): ActivityRecord[] {
  const rows = db
    .prepare('SELECT id, ts, server_id, category, level, message FROM activity ORDER BY id DESC LIMIT ?')
    .all(Math.min(200, Math.max(1, limit))) as Array<
    Record<string, unknown>
  >;
  return rows.map((row) => ({
    id: Number(row.id),
    ts: String(row.ts),
    serverId: row.server_id === null ? null : String(row.server_id),
    category: String(row.category),
    level: String(row.level),
    message: String(row.message),
  }));
}

export function getSetting(key: string): string | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

export function setSetting(key: string, value: string): void {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}

export function countUsers(): number {
  const row = db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number };
  return Number(row.c);
}
