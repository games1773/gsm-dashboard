import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { authenticate, type SafeUser } from './auth.ts';
import { config } from './config.ts';
import {
  HttpError,
  asRecord,
  assertSameOrigin,
  readJsonBody,
  sendJson,
  setCommonHeaders,
} from './util.ts';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

const PUBLIC_ROUTES = new Set([
  'GET /api/health',
  'GET /api/setup/status',
  'POST /api/setup',
  'POST /api/auth/register',
  'POST /api/auth/login',
  'POST /api/auth/logout',
]);

const FALLBACK_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>GSM Dashboard</title>
<style>
  :root { color-scheme: dark; }
  body { margin:0; min-height:100vh; display:grid; place-items:center; background:#0b0e14; color:#e6edf7;
    font:15px/1.6 ui-sans-serif, system-ui, sans-serif; }
  main { max-width:560px; padding:32px; border:1px solid #232c3b; border-radius:16px; background:#11151f; }
  h1 { font-size:20px; margin:0 0 8px; } code { background:#1a2130; padding:2px 6px; border-radius:6px; color:#7dd3fc; }
  p { color:#9aa7bb; } pre { background:#0b0e14; padding:16px; border-radius:10px; overflow:auto; border:1px solid #1e2635; }
</style></head><body><main>
<h1>GSM Dashboard API is running</h1>
<p>The web interface has not been built yet. Build it once, or use the Vite dev server:</p>
<pre>npm run build
npm start</pre>
<p>Or for development:</p>
<pre>npm run dev</pre>
<p>Then open the address shown by Vite (usually http://127.0.0.1:5173).</p>
</main></body></html>`;

export interface RequestContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  pathname: string;
  params: Record<string, string>;
  query: URLSearchParams;
  user: SafeUser | null;
  sessionHash: string | null;
  body: () => Promise<Record<string, unknown>>;
}

export type RouteHandler = (context: RequestContext) => Promise<void> | void;

interface Route {
  method: string;
  pattern: string;
  segments: string[];
  handler: RouteHandler;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, 'Malformed URL', 'bad_url');
  }
}

function isInsideFile(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export class Router {
  private routes: Route[] = [];

  add(method: string, pattern: string, handler: RouteHandler): void {
    this.routes.push({
      method: method.toUpperCase(),
      pattern,
      segments: pattern.split('/').filter(Boolean),
      handler,
    });
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    setCommonHeaders(res);
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      const pathname = safeDecode(url.pathname);
      const isApi = pathname === '/api' || pathname.startsWith('/api/');
      if (!isApi) {
        await this.serveStatic(req, res, url);
        return;
      }

      const method = (req.method ?? 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') assertSameOrigin(req);
      const session = authenticate(req);
      if (!session && !PUBLIC_ROUTES.has(`${method} ${pathname}`)) {
        sendJson(res, 401, {
          error: { message: 'Authentication required', code: 'unauthorized' },
        });
        return;
      }

      let cachedBody: Record<string, unknown> | null = null;
      const body = async (): Promise<Record<string, unknown>> => {
        if (cachedBody) return cachedBody;
        cachedBody = asRecord(await readJsonBody(req));
        return cachedBody;
      };

      const segments = pathname.split('/').filter(Boolean);
      let methodMismatch = false;
      for (const route of this.routes) {
        if (route.segments.length !== segments.length) continue;
        const params: Record<string, string> = {};
        let matched = true;
        for (let index = 0; index < route.segments.length; index += 1) {
          const patternSegment = route.segments[index] as string;
          const value = segments[index] as string;
          if (patternSegment.startsWith(':')) {
            params[patternSegment.slice(1)] = value;
          } else if (patternSegment !== value) {
            matched = false;
            break;
          }
        }
        if (!matched) continue;
        if (route.method !== method) {
          methodMismatch = true;
          continue;
        }
        await route.handler({
          req,
          res,
          url,
          pathname,
          params,
          query: url.searchParams,
          user: session?.user ?? null,
          sessionHash: session?.tokenHash ?? null,
          body,
        });
        return;
      }

      if (methodMismatch) {
        sendJson(res, 405, { error: { message: 'Method not allowed', code: 'method_not_allowed' } });
        return;
      }
      sendJson(res, 404, { error: { message: 'API route not found', code: 'not_found' } });
    } catch (error) {
      this.handleError(res, error);
    }
  }

  private handleError(res: ServerResponse, error: unknown): void {
    const status = error instanceof HttpError ? error.status : 500;
    const message =
      error instanceof HttpError
        ? error.message
        : 'The dashboard hit an unexpected error. Check the server logs.';
    if (status >= 500) console.error('[http]', error);
    if (res.headersSent) {
      res.destroy();
      return;
    }
    sendJson(res, status, {
      error: {
        message,
        code: error instanceof HttpError ? error.code : 'internal_error',
      },
    });
  }

  private async serveStatic(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      res.statusCode = 405;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Method Not Allowed');
      return;
    }
    const dist = path.resolve(config.webDistDir);
    const indexPath = path.join(dist, 'index.html');
    if (!fs.existsSync(indexPath)) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.end(FALLBACK_HTML);
      return;
    }
    const decoded = safeDecode(url.pathname);
    const relativePath = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
    let candidate = path.resolve(dist, relativePath);
    if (!isInsideFile(dist, candidate)) {
      res.statusCode = 403;
      res.end('Forbidden');
      return;
    }
    let stat = await fsp.stat(candidate).catch(() => null);
    if (!stat || !stat.isFile()) {
      if (path.extname(decoded)) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end('Not found');
        return;
      }
      candidate = indexPath;
      stat = await fsp.stat(indexPath);
    }
    const extension = path.extname(candidate).toLowerCase();
    res.statusCode = 200;
    res.setHeader('Content-Type', MIME_TYPES[extension] ?? 'application/octet-stream');
    res.setHeader(
      'Cache-Control',
      decoded.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    );
    res.setHeader('Content-Length', String(stat.size));
    if (method === 'HEAD') {
      res.end();
      return;
    }
    try {
      await pipeline(fs.createReadStream(candidate), res);
    } catch {
      res.destroy();
    }
  }
}
