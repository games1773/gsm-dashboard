import type { Router } from '../router.ts';
import type { AppDeps } from '../app-deps.ts';
import { httpError, optionalBool, requireString, sendJson } from '../util.ts';
import { SCHEDULE_TASKS, mapSchedule } from '../scheduler/service.ts';
import { getServerOr404 } from './servers.ts';

function requireTask(value: unknown): string {
  const task = requireString(value, 'Task', { max: 32 });
  if (!SCHEDULE_TASKS.includes(task as (typeof SCHEDULE_TASKS)[number])) {
    throw httpError(400, 'Task must be one of: backup, restart, start, stop, command', 'invalid_task');
  }
  return task;
}

export function registerScheduleRoutes(router: Router, deps: AppDeps): void {
  const scheduler = deps.scheduler;

  router.add('GET', '/api/servers/:id/schedules', (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    sendJson(ctx.res, 200, { schedules: scheduler.listForServer(server.id) });
  });

  router.add('POST', '/api/servers/:id/schedules', async (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    const body = await ctx.body();
    const created = scheduler.create(server, {
      name: requireString(body.name, 'Schedule name', { min: 1, max: 80 }),
      task: requireTask(body.task),
      command: typeof body.command === 'string' ? body.command.trim() : '',
      cron: requireString(body.cron, 'Cron expression', { min: 1, max: 120 }),
      enabled: optionalBool(body.enabled, 'Enabled') ?? true,
    });
    sendJson(ctx.res, 201, { schedule: created });
  });

  router.add('PATCH', '/api/schedules/:scheduleId', async (ctx) => {
    const row = scheduler.getRow(ctx.params.scheduleId as string);
    if (!row) throw httpError(404, 'Schedule not found', 'schedule_not_found');
    const body = await ctx.body();
    const patch: {
      name?: string;
      task?: string;
      command?: string;
      cron?: string;
      enabled?: boolean;
    } = {};
    if (body.name !== undefined) patch.name = requireString(body.name, 'Schedule name', { min: 1, max: 80 });
    if (body.task !== undefined) patch.task = requireTask(body.task);
    if (body.command !== undefined) {
      if (typeof body.command !== 'string') throw httpError(400, 'Command must be text', 'invalid_input');
      patch.command = body.command;
    }
    if (body.cron !== undefined) {
      patch.cron = requireString(body.cron, 'Cron expression', { min: 1, max: 120 });
    }
    if (body.enabled !== undefined) patch.enabled = optionalBool(body.enabled, 'Enabled') ?? false;
    const updated = scheduler.update(row, patch);
    sendJson(ctx.res, 200, { schedule: updated });
  });

  router.add('DELETE', '/api/schedules/:scheduleId', (ctx) => {
    const row = scheduler.getRow(ctx.params.scheduleId as string);
    if (!row) throw httpError(404, 'Schedule not found', 'schedule_not_found');
    scheduler.remove(row);
    sendJson(ctx.res, 200, { ok: true });
  });

  router.add('POST', '/api/schedules/:scheduleId/run', (ctx) => {
    const row = scheduler.getRow(ctx.params.scheduleId as string);
    if (!row) throw httpError(404, 'Schedule not found', 'schedule_not_found');
    const run = scheduler.runNow(row.id);
    sendJson(ctx.res, 202, { run });
  });

  router.add('GET', '/api/schedules/:scheduleId/runs', (ctx) => {
    const row = scheduler.getRow(ctx.params.scheduleId as string);
    if (!row) throw httpError(404, 'Schedule not found', 'schedule_not_found');
    const limit = Number.parseInt(ctx.query.get('limit') ?? '50', 10);
    sendJson(ctx.res, 200, {
      schedule: mapSchedule(row),
      runs: scheduler.listRuns(row.id, Number.isFinite(limit) ? limit : 50),
    });
  });

  router.add('GET', '/api/servers/:id/schedule-runs', (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    sendJson(ctx.res, 200, { runs: scheduler.listRunsForServer(server.id) });
  });
}
