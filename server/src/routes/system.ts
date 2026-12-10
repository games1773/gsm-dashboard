import os from 'node:os';
import type { Router } from '../router.ts';
import type { AppDeps } from '../app-deps.ts';
import { db, listServers, recentActivity } from '../db.ts';
import { config } from '../config.ts';
import { hrtime } from 'node:process';
import { sendJson } from '../util.ts';

const startedAt = new Date();
const startedHr = process.hrtime.bigint();

export function registerSystemRoutes(router: Router, deps: AppDeps): void {
  router.add('GET', '/api/system', (ctx) => {
    const servers = listServers();
    const running = servers.filter((server) => deps.processManager.isRunning(server.id)).length;
    const backupsRow = db.prepare('SELECT COUNT(*) AS c FROM backups').get() as { c: number };
    const schedulesRow = db.prepare('SELECT COUNT(*) AS c FROM schedules WHERE enabled = 1').get() as {
      c: number;
    };
    const memory = process.memoryUsage();
    sendJson(ctx.res, 200, {
      product: 'GSM Dashboard',
      version: config.version,
      startedAt: startedAt.toISOString(),
      uptimeSec: Math.round(Number(hrtime.bigint() - startedHr) / 1_000_000_000),
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      hostname: os.hostname(),
      cpuCores: os.cpus().length,
      totalMemory: os.totalmem(),
      freeMemory: os.freemem(),
      dashboardMemory: memory.rss,
      dataDir: config.dataDir,
      listen: `${config.host}:${config.port}`,
      stats: {
        servers: servers.length,
        running,
        backups: Number(backupsRow.c),
        activeSchedules: Number(schedulesRow.c),
      },
      limits: {
        maxUploadBytes: config.maxUploadBytes,
        consoleBuffer: config.consoleBuffer,
        sessionTtlHours: config.sessionTtlHours,
      },
      tunnelProviders: deps.tunnelManager.listProviderInfo().map((provider) => provider.id),
    });
  });

  router.add('GET', '/api/activity', (ctx) => {
    const limitRaw = Number.parseInt(ctx.query.get('limit') ?? '40', 10);
    const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, limitRaw)) : 40;
    const serverId = ctx.query.get('serverId');
    const activity = recentActivity(200)
      .filter((entry) => !serverId || entry.serverId === serverId)
      .slice(0, limit);
    sendJson(ctx.res, 200, { activity });
  });
}
