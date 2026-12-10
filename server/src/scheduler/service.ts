import { randomUUID } from 'node:crypto';
import { bus } from '../bus.ts';
import { db, getServer, logActivity } from '../db.ts';
import type { ProcessManager } from '../process/manager.ts';
import type { BackupService } from '../backup/service.ts';
import type { ScheduleRecord, ScheduleRun, ServerConfig } from '../types.ts';
import { formatBytes, httpError, nowIso } from '../util.ts';
import { nextCronTime, parseCron } from './cron.ts';

export const SCHEDULE_TASKS = ['backup', 'restart', 'start', 'stop', 'command'] as const;
export type ScheduleTask = (typeof SCHEDULE_TASKS)[number];

interface ScheduleRow {
  id: string;
  server_id: string;
  name: string;
  task: string;
  command: string;
  cron: string;
  enabled: number;
  next_run_at: string | null;
  last_run_at: string | null;
  last_status: string | null;
  created_at: string;
}

interface RunRow {
  id: string;
  schedule_id: string;
  server_id: string;
  task: string;
  status: string;
  message: string;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
}

interface SchedulerDeps {
  processManager: ProcessManager;
  backupService: BackupService;
}

function mapSchedule(row: ScheduleRow): ScheduleRecord {
  return {
    id: row.id,
    serverId: row.server_id,
    name: row.name,
    task: row.task,
    command: row.command,
    cron: row.cron,
    enabled: Boolean(row.enabled),
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    lastStatus: row.last_status,
    createdAt: row.created_at,
  };
}

function mapRun(row: RunRow): ScheduleRun {
  return {
    id: row.id,
    scheduleId: row.schedule_id,
    serverId: row.server_id,
    task: row.task,
    status: row.status,
    message: row.message,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationMs: row.duration_ms,
  };
}

export interface TaskResult {
  status: 'success' | 'skipped';
  message: string;
}

export class SchedulerService {
  private timer: NodeJS.Timeout | null = null;
  private running = new Set<string>();
  private deps: SchedulerDeps;

  constructor(deps: SchedulerDeps) {
    this.deps = deps;
  }

  start(): void {
    this.initialize();
    this.timer = setInterval(() => {
      void this.tick();
    }, 10_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private initialize(): void {
    const rows = db.prepare('SELECT * FROM schedules').all() as unknown as ScheduleRow[];
    for (const row of rows) {
      if (!row.enabled) continue;
      try {
        const next = nextCronTime(row.cron).toISOString();
        db.prepare('UPDATE schedules SET next_run_at = ? WHERE id = ?').run(next, row.id);
      } catch (error) {
        db.prepare('UPDATE schedules SET enabled = 0, next_run_at = NULL, last_status = ? WHERE id = ?').run(
          'invalid cron',
          row.id,
        );
        logActivity(
          row.server_id,
          'schedule',
          'error',
          `Schedule "${row.name}" disabled: ${(error as Error).message}`,
        );
      }
    }
  }

  private async tick(): Promise<void> {
    const now = nowIso();
    const due = db
      .prepare(
        "SELECT * FROM schedules WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC",
      )
      .all(now) as unknown as ScheduleRow[];
    for (const row of due) {
      if (this.running.has(row.id)) continue;
      let next: string;
      try {
        next = nextCronTime(row.cron).toISOString();
      } catch (error) {
        db.prepare('UPDATE schedules SET enabled = 0, next_run_at = NULL, last_status = ? WHERE id = ?').run(
          'invalid cron',
          row.id,
        );
        logActivity(row.server_id, 'schedule', 'error', `Schedule "${row.name}" disabled: ${(error as Error).message}`);
        continue;
      }
      // Move the cursor first so a slow task cannot be triggered twice.
      db.prepare('UPDATE schedules SET next_run_at = ? WHERE id = ?').run(next, row.id);
      const run = this.beginRun(row, 'schedule');
      void this.executeRun(row, run);
    }
  }

  listForServer(serverId: string): ScheduleRecord[] {
    const rows = db
      .prepare('SELECT * FROM schedules WHERE server_id = ? ORDER BY created_at ASC')
      .all(serverId) as unknown as ScheduleRow[];
    return rows.map(mapSchedule);
  }

  getRow(scheduleId: string): ScheduleRow | null {
    const row = db.prepare('SELECT * FROM schedules WHERE id = ?').get(scheduleId) as
      | ScheduleRow
      | undefined;
    return row ?? null;
  }

  create(
    server: ServerConfig,
    input: { name: string; task: string; command?: string; cron: string; enabled: boolean },
  ): ScheduleRecord {
    if (!SCHEDULE_TASKS.includes(input.task as ScheduleTask)) {
      throw httpError(400, 'Unknown schedule task', 'invalid_task');
    }
    parseCron(input.cron);
    if (input.task === 'command' && !input.command?.trim()) {
      throw httpError(400, 'A console command is required for this task', 'invalid_input');
    }
    const id = randomUUID();
    const next = input.enabled ? nextCronTime(input.cron).toISOString() : null;
    db.prepare(
      `INSERT INTO schedules (id, server_id, name, task, command, cron, enabled, next_run_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      server.id,
      input.name,
      input.task,
      input.command?.trim() ?? '',
      input.cron.trim(),
      input.enabled ? 1 : 0,
      next,
      nowIso(),
    );
    logActivity(server.id, 'schedule', 'info', `Schedule "${input.name}" created (${input.cron})`);
    bus.emitEvent('schedule:changed', { serverId: server.id });
    return mapSchedule(this.getRow(id)!);
  }

  update(
    row: ScheduleRow,
    patch: { name?: string; task?: string; command?: string; cron?: string; enabled?: boolean },
  ): ScheduleRecord {
    const task = patch.task ?? row.task;
    if (!SCHEDULE_TASKS.includes(task as ScheduleTask)) {
      throw httpError(400, 'Unknown schedule task', 'invalid_task');
    }
    const cron = patch.cron ?? row.cron;
    parseCron(cron);
    const command = patch.command ?? row.command;
    if (task === 'command' && !command.trim()) {
      throw httpError(400, 'A console command is required for this task', 'invalid_input');
    }
    const enabled = patch.enabled ?? Boolean(row.enabled);
    const name = patch.name ?? row.name;
    const next = enabled ? nextCronTime(cron).toISOString() : null;
    db.prepare(
      'UPDATE schedules SET name = ?, task = ?, command = ?, cron = ?, enabled = ?, next_run_at = ? WHERE id = ?',
    ).run(name, task, command.trim(), cron.trim(), enabled ? 1 : 0, next, row.id);
    logActivity(row.server_id, 'schedule', 'info', `Schedule "${name}" updated`);
    bus.emitEvent('schedule:changed', { serverId: row.server_id });
    return mapSchedule(this.getRow(row.id)!);
  }

  remove(row: ScheduleRow): void {
    db.prepare('DELETE FROM schedules WHERE id = ?').run(row.id);
    logActivity(row.server_id, 'schedule', 'info', `Schedule "${row.name}" deleted`);
    bus.emitEvent('schedule:changed', { serverId: row.server_id });
  }

  runNow(scheduleId: string): ScheduleRun {
    const row = this.getRow(scheduleId);
    if (!row) throw httpError(404, 'Schedule not found', 'schedule_not_found');
    if (this.running.has(row.id)) throw httpError(409, 'This schedule is already running', 'already_running');
    const run = this.beginRun(row, 'manual');
    void this.executeRun(row, run);
    return run;
  }

  private beginRun(row: ScheduleRow, trigger: 'schedule' | 'manual'): ScheduleRun {
    const run: ScheduleRun = {
      id: randomUUID(),
      scheduleId: row.id,
      serverId: row.server_id,
      task: row.task,
      status: 'running',
      message: trigger === 'manual' ? 'Manual run started' : 'Scheduled run started',
      startedAt: nowIso(),
      finishedAt: null,
      durationMs: null,
    };
    db.prepare(
      `INSERT INTO schedule_runs (id, schedule_id, server_id, task, status, message, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(run.id, run.scheduleId, run.serverId, run.task, run.status, run.message, run.startedAt);
    bus.emitEvent('schedule:run', run);
    return run;
  }

  private finishRun(
    run: ScheduleRun,
    row: ScheduleRow,
    status: 'success' | 'failed' | 'skipped',
    message: string,
  ): void {
    const finishedAt = nowIso();
    const durationMs = Math.max(0, Date.now() - Date.parse(run.startedAt));
    db.prepare(
      'UPDATE schedule_runs SET status = ?, message = ?, finished_at = ?, duration_ms = ? WHERE id = ?',
    ).run(status, message.slice(0, 1000), finishedAt, durationMs, run.id);
    db.prepare('UPDATE schedules SET last_run_at = ?, last_status = ? WHERE id = ?').run(
      finishedAt,
      status,
      row.id,
    );
    const updated = this.getRun(run.id);
    if (updated) bus.emitEvent('schedule:run', updated);
    bus.emitEvent('schedule:changed', { serverId: row.server_id });
    db.prepare(
      `DELETE FROM schedule_runs WHERE schedule_id = ? AND id NOT IN (
         SELECT id FROM schedule_runs WHERE schedule_id = ? ORDER BY started_at DESC LIMIT 200
       )`,
    ).run(row.id, row.id);
  }

  private async executeRun(row: ScheduleRow, run: ScheduleRun): Promise<void> {
    this.running.add(row.id);
    try {
      const result = await this.executeTask(row);
      this.finishRun(run, row, result.status, result.message);
      logActivity(
        row.server_id,
        'schedule',
        result.status === 'success' ? 'info' : 'warn',
        `Schedule "${row.name}" ${result.status}: ${result.message}`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.finishRun(run, row, 'failed', message);
      logActivity(row.server_id, 'schedule', 'error', `Schedule "${row.name}" failed: ${message}`);
    } finally {
      this.running.delete(row.id);
    }
  }

  private async executeTask(row: ScheduleRow): Promise<TaskResult> {
    const server = getServer(row.server_id);
    if (!server) throw new Error('Server no longer exists');
    const manager = this.deps.processManager;
    const state = manager.getRuntime(server.id).state;

    switch (row.task as ScheduleTask) {
      case 'backup': {
        const backup = await this.deps.backupService.create(server, 'scheduled', `Schedule: ${row.name}`);
        return { status: 'success', message: `Backup created (${formatBytes(backup.size)})` };
      }
      case 'restart': {
        if (state !== 'running') {
          return { status: 'skipped', message: `Server was ${state}; restart skipped` };
        }
        await manager.restart(server);
        return { status: 'success', message: 'Server restarted' };
      }
      case 'start': {
        if (manager.isActive(server.id)) {
          return { status: 'skipped', message: 'Server is already running' };
        }
        await manager.start(server);
        return { status: 'success', message: 'Server started' };
      }
      case 'stop': {
        if (!manager.isActive(server.id)) {
          return { status: 'skipped', message: 'Server is already stopped' };
        }
        await manager.stop(server, { reason: `schedule "${row.name}"` });
        return { status: 'success', message: 'Server stopped' };
      }
      case 'command': {
        if (!manager.isRunning(server.id)) {
          return { status: 'skipped', message: 'Server is not running; command skipped' };
        }
        manager.sendCommand(server.id, row.command);
        return { status: 'success', message: `Command sent: ${row.command.slice(0, 120)}` };
      }
      default:
        throw new Error(`Unknown task "${row.task}"`);
    }
  }

  getRun(runId: string): ScheduleRun | null {
    const row = db.prepare('SELECT * FROM schedule_runs WHERE id = ?').get(runId) as RunRow | undefined;
    return row ? mapRun(row) : null;
  }

  listRuns(scheduleId: string, limit = 50): ScheduleRun[] {
    const rows = db
      .prepare('SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY started_at DESC LIMIT ?')
      .all(scheduleId, Math.min(200, Math.max(1, limit))) as unknown as RunRow[];
    return rows.map(mapRun);
  }

  listRunsForServer(serverId: string, limit = 40): ScheduleRun[] {
    const rows = db
      .prepare('SELECT * FROM schedule_runs WHERE server_id = ? ORDER BY started_at DESC LIMIT ?')
      .all(serverId, Math.min(200, Math.max(1, limit))) as unknown as RunRow[];
    return rows.map(mapRun);
  }

  deleteForServer(serverId: string): void {
    db.prepare('DELETE FROM schedules WHERE server_id = ?').run(serverId);
  }
}

export { mapRun, mapSchedule };
export type { ScheduleRow, RunRow };
