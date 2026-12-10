import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.env.GSM_ROOT
  ? path.resolve(process.env.GSM_ROOT)
  : path.resolve(import.meta.dirname, '..', '..');

function loadEnvFile(file: string): void {
  if (!fs.existsSync(file)) return;
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (key in process.env) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

loadEnvFile(path.join(ROOT, '.env'));
loadEnvFile(path.join(ROOT, '.env.local'));

function envInt(name: string, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function envBool(name: string, fallback: boolean): boolean {
  const value = (process.env[name] ?? '').trim().toLowerCase();
  if (!value) return fallback;
  return value === '1' || value === 'true' || value === 'yes' || value === 'on';
}

function resolveDir(value: string, fallback: string): string {
  const target = value.trim() || fallback;
  return path.isAbsolute(target) ? path.normalize(target) : path.resolve(ROOT, target);
}

let version = '1.1.0';
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
    version?: string;
  };
  if (pkg.version) version = pkg.version;
} catch {
  // Keep the default version.
}

const dataDir = resolveDir(process.env.DATA_DIR ?? '', 'data');

export const config = {
  rootDir: ROOT,
  version,
  isProduction: process.env.NODE_ENV === 'production',
  host: (process.env.HOST ?? '127.0.0.1').trim() || '127.0.0.1',
  port: envInt('PORT', 8080, 1, 65535),
  dataDir,
  dbFile: path.join(dataDir, 'dashboard.db'),
  serversDir: path.join(dataDir, 'servers'),
  backupsDir: path.join(dataDir, 'backups'),
  logsDir: path.join(dataDir, 'logs'),
  tmpDir: path.join(dataDir, 'tmp'),
  trashDir: path.join(dataDir, 'trash'),
  runtimeFile: path.join(dataDir, 'runtime.json'),
  webDistDir: path.join(ROOT, 'dist', 'web'),
  sessionTtlHours: envInt('SESSION_TTL_HOURS', 168, 1, 24 * 365),
  cookieSecure: envBool('COOKIE_SECURE', false),
  trustProxy: envBool('TRUST_PROXY', false),
  allowedOrigins: (process.env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean),
  consoleBuffer: envInt('GSM_CONSOLE_BUFFER', 3000, 200, 20000),
  seedDemo: envBool('GSM_SEED_DEMO', false),
  allowLegacyCreate: envBool('GSM_ALLOW_LEGACY_CREATE', false),
  allowSignup: envBool('GSM_ALLOW_SIGNUP', true),
  adminUsername: (process.env.GSM_ADMIN_USERNAME ?? '').trim(),
  adminPassword: process.env.GSM_ADMIN_PASSWORD ?? '',
  cookieName: 'gsm_session',
  maxUploadBytes: 256 * 1024 * 1024,
  maxJsonBytes: 2 * 1024 * 1024,
  maxConsoleLine: 8000,
} as const;

export function ensureDataDirs(): void {
  for (const dir of [
    config.dataDir,
    config.serversDir,
    config.backupsDir,
    config.logsDir,
    config.tmpDir,
    config.trashDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

ensureDataDirs();

export type AppConfig = typeof config;
