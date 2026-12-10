import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from '../config.ts';
import { bus } from '../bus.ts';
import { db, getServer, logActivity } from '../db.ts';
import type { BackupRecord, ServerConfig } from '../types.ts';
import { formatBytes, httpError, nowIso } from '../util.ts';
import { backupsRoot, serverRoot } from '../paths.ts';
import { createTarGz, extractTarGz } from './tar.ts';
import { syncMinecraftServerProperties } from '../minecraft/versions.ts';

interface BackupDeps {
  isActive: (serverId: string) => boolean;
  stopServer: (server: ServerConfig) => Promise<void>;
}

const SAFE_FILENAME = /^[A-Za-z0-9._-]+\.tar\.gz$/;

export class BackupService {
  private chains = new Map<string, Promise<unknown>>();
  private deps: BackupDeps;

  constructor(deps: BackupDeps) {
    this.deps = deps;
  }

  private locked<T>(serverId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(serverId) ?? Promise.resolve();
    const next = previous.then(task, task);
    this.chains.set(
      serverId,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  }

  list(serverId: string): BackupRecord[] {
    const rows = db
      .prepare('SELECT * FROM backups WHERE server_id = ? ORDER BY created_at DESC')
      .all(serverId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      serverId: String(row.server_id),
      filename: String(row.filename),
      size: Number(row.size),
      kind: String(row.kind),
      note: String(row.note),
      createdAt: String(row.created_at),
    }));
  }

  get(serverId: string, backupId: string): BackupRecord | null {
    const row = db
      .prepare('SELECT * FROM backups WHERE id = ? AND server_id = ?')
      .get(backupId, serverId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      serverId: String(row.server_id),
      filename: String(row.filename),
      size: Number(row.size),
      kind: String(row.kind),
      note: String(row.note),
      createdAt: String(row.created_at),
    };
  }

  filePath(serverId: string, backup: BackupRecord): string {
    if (!SAFE_FILENAME.test(backup.filename) || path.basename(backup.filename) !== backup.filename) {
      throw httpError(400, 'Invalid backup file name', 'invalid_backup');
    }
    return path.join(backupsRoot(serverId), backup.filename);
  }

  async create(server: ServerConfig, kind: 'manual' | 'scheduled', note = ''): Promise<BackupRecord> {
    return this.locked(server.id, async () => {
      const root = serverRoot(server.id);
      const backupDir = backupsRoot(server.id);
      await fsp.mkdir(root, { recursive: true });
      await fsp.mkdir(backupDir, { recursive: true });

      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const filename = `${stamp}-${kind}-${randomUUID().slice(0, 6)}.tar.gz`;
      const fullPath = path.join(backupDir, filename);
      const archive = await createTarGz(root, fullPath, {
        exclude: ['logs'],
        onWarning: (message) => console.warn(`[backup] ${server.name}: ${message}`),
      });
      const stat = await fsp.stat(fullPath);
      const record: BackupRecord = {
        id: randomUUID(),
        serverId: server.id,
        filename,
        size: stat.size,
        kind,
        note: note.slice(0, 200),
        createdAt: nowIso(),
      };
      db.prepare(
        'INSERT INTO backups (id, server_id, filename, size, kind, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(record.id, record.serverId, record.filename, record.size, record.kind, record.note, record.createdAt);

      logActivity(
        server.id,
        'backup',
        'info',
        `${kind === 'scheduled' ? 'Scheduled' : 'Manual'} backup created (${archive.files} files, ${formatBytes(record.size)})`,
      );
      await this.prune(server);
      bus.emitEvent('backup:changed', { serverId: server.id });
      return record;
    });
  }

  /** Apply the current retention limit, for example after it is lowered. */
  async enforceRetention(server: ServerConfig): Promise<number> {
    return this.locked(server.id, async () => {
      const removed = await this.prune(server);
      if (removed > 0) bus.emitEvent('backup:changed', { serverId: server.id });
      return removed;
    });
  }

  private async prune(server: ServerConfig): Promise<number> {
    const limit = Math.max(1, server.backupLimit);
    const rows = this.list(server.id);
    const extras = rows.slice(limit);
    for (const backup of extras) {
      try {
        await fsp.rm(this.filePath(server.id, backup), { force: true });
      } catch {
        // Missing files are still removed from the index.
      }
      db.prepare('DELETE FROM backups WHERE id = ?').run(backup.id);
    }
    if (extras.length > 0) {
      logActivity(
        server.id,
        'backup',
        'info',
        `Retention removed ${extras.length} old backup(s); keeping ${limit}`,
      );
    }
    return extras.length;
  }

  async restore(
    server: ServerConfig,
    backupId: string,
  ): Promise<{ files: number; directories: number; bytes: number; warnings: string[]; stoppedServer: boolean }> {
    return this.locked(server.id, async () => {
      const backup = this.get(server.id, backupId);
      if (!backup) throw httpError(404, 'Backup not found', 'backup_not_found');
      const archiveFile = this.filePath(server.id, backup);
      await fsp.access(archiveFile).catch(() => {
        throw httpError(404, 'Backup file is missing on disk', 'backup_missing');
      });

      const stopNeeded = this.deps.isActive(server.id);
      if (stopNeeded) {
        await this.deps.stopServer(server);
      }

      const tmpDir = path.join(config.tmpDir, `restore-${server.id}-${Date.now()}`);
      const root = serverRoot(server.id);
      const oldDir = path.join(config.trashDir, `pre-restore-${server.id}-${Date.now()}`);
      await fsp.rm(tmpDir, { recursive: true, force: true });
      await fsp.mkdir(config.trashDir, { recursive: true });

      let extracted;
      try {
        extracted = await extractTarGz(archiveFile, tmpDir);
      } catch (error) {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        throw httpError(400, `Restore failed: ${(error as Error).message}`, 'restore_failed');
      }

      let movedOld = false;
      try {
        if (fs.existsSync(root)) {
          await fsp.rename(root, oldDir);
          movedOld = true;
        }
        await fsp.rename(tmpDir, root);
      } catch (error) {
        if (movedOld) {
          await fsp.rename(oldDir, root).catch(() => {});
        }
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        throw httpError(500, `Restore failed: ${(error as Error).message}`, 'restore_failed');
      }

      await fsp.mkdir(path.join(root, 'logs'), { recursive: true });
      if (server.gameType === 'minecraft') {
        await syncMinecraftServerProperties(root, {
          port: server.port,
          motd: server.name,
        }).catch((error: unknown) => {
          console.warn(`[minecraft] Could not update server.properties after restore:`, error);
        });
      }
      fsp.rm(oldDir, { recursive: true, force: true }).catch(() => {});
      logActivity(
        server.id,
        'backup',
        'warn',
        `Backup restored (${extracted.files} files, ${formatBytes(extracted.bytes)}). Server left stopped.`,
      );
      bus.emitEvent('backup:changed', { serverId: server.id });
      return { ...extracted, stoppedServer: stopNeeded };
    });
  }

  async delete(serverId: string, backupId: string): Promise<void> {
    await this.locked(serverId, async () => {
      const backup = this.get(serverId, backupId);
      if (!backup) throw httpError(404, 'Backup not found', 'backup_not_found');
      await fsp.rm(this.filePath(serverId, backup), { force: true }).catch(() => {});
      db.prepare('DELETE FROM backups WHERE id = ?').run(backupId);
      logActivity(serverId, 'backup', 'info', `Backup deleted (${backup.filename})`);
      bus.emitEvent('backup:changed', { serverId });
    });
  }

  async deleteAllForServer(serverId: string): Promise<void> {
    for (const backup of this.list(serverId)) {
      await fsp.rm(this.filePath(serverId, backup), { force: true }).catch(() => {});
    }
    await fsp.rm(backupsRoot(serverId), { recursive: true, force: true }).catch(() => {});
  }

  getServerOrThrow(serverId: string): ServerConfig {
    const server = getServer(serverId);
    if (!server) throw httpError(404, 'Server not found', 'server_not_found');
    return server;
  }
}
