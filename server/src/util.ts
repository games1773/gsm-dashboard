import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import { config } from './config.ts';

export class HttpError extends Error {
  status: number;
  code: string;

  constructor(status: number, message: string, code = 'error') {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

export function httpError(status: number, message: string, code = 'error'): HttpError {
  return new HttpError(status, message, code);
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest();
  const right = createHash('sha256').update(b).digest();
  return timingSafeEqual(left, right);
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    if (!key) continue;
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      result[key] = decodeURIComponent(value);
    } catch {
      result[key] = value;
    }
  }
  return result;
}

export function requestIp(req: IncomingMessage): string {
  if (config.trustProxy) {
    const forwarded = req.headers['x-forwarded-for'];
    const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    if (raw) {
      const first = raw.split(',')[0]?.trim();
      if (first) return first;
    }
  }
  return req.socket.remoteAddress ?? 'unknown';
}

export function normalizeLoopbackHost(host: string): string {
  return host === 'localhost' || host === '[::1]' || host === '::1' ? '127.0.0.1' : host;
}

const VIRTUAL_ADAPTER = /tailscale|vethernet|vmware|virtualbox|hyper-v|wsl|docker|podman|loopback|tun|tap/i;

function lanScore(adapter: string, address: string): number {
  if (VIRTUAL_ADAPTER.test(adapter)) return -1;
  if (address.startsWith('169.254.')) return -1;
  if (address.startsWith('192.168.')) return 3;
  if (address.startsWith('10.')) return 2;
  const match = /^172\.(\d{1,2})\./.exec(address);
  if (match) {
    const second = Number(match[1]);
    if (second >= 16 && second <= 31) return 1;
  }
  return 0;
}

/** Pick the best LAN IPv4 address for share links. */
export function lanAddress(): string | null {
  let best: { address: string; score: number } | null = null;
  for (const [adapter, entries] of Object.entries(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      const score = lanScore(adapter, entry.address);
      if (score < 0) continue;
      if (!best || score > best.score) best = { address: entry.address, score };
    }
  }
  return best?.address ?? null;
}

/** Rejects cross-origin state-changing requests (CSRF protection for cookie auth). */
export function assertSameOrigin(req: IncomingMessage): void {
  const origin = req.headers.origin;
  if (!origin) return;
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    throw httpError(403, 'Invalid request origin', 'csrf');
  }
  if (config.allowedOrigins.includes(origin)) return;
  const hostHeader = req.headers.host ?? '';
  const hostUrl = new URL(`http://${hostHeader}`);
  const sameHost =
    normalizeLoopbackHost(originUrl.hostname) === normalizeLoopbackHost(hostUrl.hostname) &&
    originUrl.port === hostUrl.port;
  if (!sameHost) {
    throw httpError(403, 'Cross-origin request rejected', 'csrf');
  }
}

export function setCommonHeaders(res: import('node:http').ServerResponse): void {
  const csp = [
    "default-src 'self'",
    "img-src 'self' data: blob:",
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self'",
    "connect-src 'self' ws: wss:",
    "font-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
  res.setHeader('Content-Security-Policy', csp);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
}

export function sendJson(res: import('node:http').ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(payload);
}

export function readJsonBody(req: IncomingMessage, limit = config.maxJsonBytes): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const declared = Number.parseInt(String(req.headers['content-length'] ?? ''), 10);
    if (Number.isFinite(declared) && declared > limit) {
      reject(httpError(413, 'Request body is too large', 'body_too_large'));
      return;
    }
    let size = 0;
    const chunks: Buffer[] = [];
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        reject(httpError(413, 'Request body is too large', 'body_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (size === 0) {
        resolve({});
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(httpError(400, 'Request body must be valid JSON', 'invalid_json'));
      }
    });
    req.on('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

export function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

export function requireString(
  value: unknown,
  name: string,
  options: { min?: number; max?: number; pattern?: RegExp; trim?: boolean } = {},
): string {
  if (typeof value !== 'string') throw httpError(400, `${name} is required`, 'invalid_input');
  const text = options.trim === false ? value : value.trim();
  const min = options.min ?? 1;
  const max = options.max ?? 2000;
  if (text.length < min) {
    throw httpError(400, `${name} must be at least ${min} character(s)`, 'invalid_input');
  }
  if (text.length > max) {
    throw httpError(400, `${name} must be at most ${max} characters`, 'invalid_input');
  }
  if (options.pattern && !options.pattern.test(text)) {
    throw httpError(400, `${name} has an invalid format`, 'invalid_input');
  }
  if (text.includes('\u0000')) throw httpError(400, `${name} contains invalid characters`, 'invalid_input');
  return text;
}

export function requireInt(
  value: unknown,
  name: string,
  options: { min?: number; max?: number } = {},
): number {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    throw httpError(400, `${name} must be a whole number`, 'invalid_input');
  }
  const min = options.min ?? Number.MIN_SAFE_INTEGER;
  const max = options.max ?? Number.MAX_SAFE_INTEGER;
  if (parsed < min || parsed > max) {
    throw httpError(400, `${name} must be between ${min} and ${max}`, 'invalid_input');
  }
  return parsed;
}

export function optionalBool(value: unknown, name: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw httpError(400, `${name} must be true or false`, 'invalid_input');
  return value;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / Math.pow(1024, index);
  return `${value >= 10 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`;
}

/** Basic tokenizer for start commands. No shell is ever involved. */
export function parseCommandLine(input: string): { exe: string; args: string[] } {
  const text = input.trim();
  if (!text) throw httpError(400, 'Start command is empty', 'invalid_command');
  if (text.length > 2000) throw httpError(400, 'Start command is too long', 'invalid_command');
  if (/[\u0000\r\n]/.test(text)) throw httpError(400, 'Start command contains invalid characters', 'invalid_command');

  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i] as string;
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === '\\' && quote === '"') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ' ' || char === '\t') {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    if (char === '`' || char === '$' || char === '&' || char === '|' || char === ';' || char === '<' || char === '>') {
      throw httpError(
        400,
        'Start command contains shell special characters. Shell syntax is not supported; quote the value or use a script file.',
        'invalid_command',
      );
    }
    current += char;
  }
  if (quote) throw httpError(400, 'Start command has an unclosed quote', 'invalid_command');
  if (escaped) current += '\\';
  if (current) tokens.push(current);
  if (tokens.length === 0) throw httpError(400, 'Start command is empty', 'invalid_command');
  const [exe, ...args] = tokens;
  if (!exe) throw httpError(400, 'Start command is empty', 'invalid_command');
  return { exe, args };
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
