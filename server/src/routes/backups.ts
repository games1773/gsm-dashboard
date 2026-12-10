import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import type { Router } from '../router.ts';
import type { AppDeps } from '../app-deps.ts';
import { httpError, sendJson } from '../util.ts';
import { getServerOr404 } from './servers.ts';
import { presentServer } from './presenter.ts';

export function registerBackupRoutes(router: Router, deps: AppDeps): void {
  router.add('GET', '/api/servers/:id/backups', (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    sendJson(ctx.res, 200, { backups: deps.backupService.list(server.id), limit: server.backupLimit });
  });

  router.add('POST', '/api/servers/:id/backups', async (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    const body = await ctx.body();
    const note = typeof body.note === 'string' ? body.note.slice(0, 200) : '';
    const backup = await deps.backupService.create(server, 'manual', note);
    sendJson(ctx.res, 201, { backup });
  });

  router.add('POST', '/api/servers/:id/backups/:backupId/restore', async (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    const body = await ctx.body();
    if (body.confirm !== true) {
      throw httpError(400, 'Restore must be confirmed', 'confirmation_required');
    }
    const result = await deps.backupService.restore(server, ctx.params.backupId as string);
    sendJson(ctx.res, 200, {
      ok: true,
      ...result,
      server: presentServer(getServerOr404(server.id), deps),
      message: result.stoppedServer
        ? 'Backup restored. The server was stopped and stays stopped.'
        : 'Backup restored. Start the server when you are ready.',
    });
  });

  router.add('DELETE', '/api/servers/:id/backups/:backupId', async (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    await deps.backupService.delete(server.id, ctx.params.backupId as string);
    sendJson(ctx.res, 200, { ok: true });
  });

  router.add('GET', '/api/servers/:id/backups/:backupId/download', async (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    const backup = deps.backupService.get(server.id, ctx.params.backupId as string);
    if (!backup) throw httpError(404, 'Backup not found', 'backup_not_found');
    const filePath = deps.backupService.filePath(server.id, backup);
    if (!fs.existsSync(filePath)) throw httpError(404, 'Backup file is missing on disk', 'backup_missing');
    const asciiName = backup.filename.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '');
    ctx.res.statusCode = 200;
    ctx.res.setHeader('Content-Type', 'application/gzip');
    ctx.res.setHeader(
      'Content-Disposition',
      `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(backup.filename)}`,
    );
    try {
      await pipeline(fs.createReadStream(filePath), ctx.res);
    } catch {
      ctx.res.destroy();
    }
  });
}
