import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import type { Router } from '../router.ts';
import type { AppDeps } from '../app-deps.ts';
import { config } from '../config.ts';
import { httpError, requireString, sendJson } from '../util.ts';
import { getServerOr404 } from './servers.ts';

export function registerFileRoutes(router: Router, deps: AppDeps): void {
  const files = deps.fileService;

  router.add('GET', '/api/servers/:id/files', async (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    const listing = await files.list(server.id, ctx.query.get('path') ?? '');
    sendJson(ctx.res, 200, listing);
  });

  router.add('GET', '/api/servers/:id/files/read', async (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    const result = await files.readText(server.id, ctx.query.get('path') ?? '');
    sendJson(ctx.res, 200, result);
  });

  router.add('PUT', '/api/servers/:id/files/write', async (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    const body = await ctx.body();
    const filePath = requireString(body.path, 'Path', { max: 1024 });
    if (typeof body.content !== 'string') throw httpError(400, 'Content is required', 'invalid_input');
    const result = await files.writeText(server.id, filePath, body.content);
    sendJson(ctx.res, 200, result);
  });

  router.add('POST', '/api/servers/:id/files/mkdir', async (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    const body = await ctx.body();
    const folder = requireString(body.path, 'Path', { max: 1024 });
    const result = await files.mkdir(server.id, folder);
    sendJson(ctx.res, 201, result);
  });

  router.add('DELETE', '/api/servers/:id/files', async (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    const target = ctx.query.get('path');
    if (!target) throw httpError(400, 'Path is required', 'invalid_path');
    const recursive = ['1', 'true', 'yes'].includes((ctx.query.get('recursive') ?? '').toLowerCase());
    const result = await files.remove(server.id, target, recursive);
    sendJson(ctx.res, 200, result);
  });

  router.add('GET', '/api/servers/:id/files/download', async (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    const target = ctx.query.get('path');
    if (!target) throw httpError(400, 'Path is required', 'invalid_path');
    const file = await files.statForDownload(server.id, target);
    const asciiName = file.name.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '');
    ctx.res.statusCode = 200;
    ctx.res.setHeader('Content-Type', 'application/octet-stream');
    ctx.res.setHeader(
      'Content-Disposition',
      `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    );
    ctx.res.setHeader('Content-Length', String(file.size));
    try {
      await pipeline(fs.createReadStream(file.abs), ctx.res);
    } catch {
      ctx.res.destroy();
    }
  });

  router.add('POST', '/api/servers/:id/files/upload', async (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    const target = ctx.query.get('path');
    if (!target) throw httpError(400, 'A target file path is required', 'invalid_path');
    const declared = Number.parseInt(String(ctx.req.headers['content-length'] ?? ''), 10);
    if (Number.isFinite(declared) && declared > config.maxUploadBytes) {
      throw httpError(413, 'Upload is larger than the 256 MB limit', 'file_too_large');
    }
    const overwrite = ['1', 'true', 'yes'].includes((ctx.query.get('overwrite') ?? '').toLowerCase());
    const result = await files.upload(server.id, target, ctx.req, {
      maxBytes: config.maxUploadBytes,
      overwrite,
    });
    sendJson(ctx.res, 201, result);
  });
}
