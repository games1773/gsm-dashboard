import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { scrypt as scryptNode } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { config } from './config.ts';
import { db, countUsers, logActivity } from './db.ts';
import { httpError, nowIso, parseCookies, requestIp, sha256 } from './util.ts';

const scrypt = promisify(scryptNode) as (
  password: string | Buffer,
  salt: string | Buffer,
  keylen: number,
) => Promise<Buffer>;

export interface SafeUser {
  id: string;
  username: string;
  role: string;
  createdAt: string;
  lastLoginAt: string | null;
}

interface UserRow {
  id: string;
  username: string;
  password_hash: string;
  role: string;
  created_at: string;
  last_login_at: string | null;
}

interface SessionRow {
  token_hash: string;
  user_id: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const key = await scrypt(password, salt, 64);
  return `scrypt$${salt}$${key.toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = parts[1] ?? '';
  const expected = Buffer.from(parts[2] ?? '', 'hex');
  if (expected.length === 0) return false;
  try {
    const actual = await scrypt(password, salt, expected.length);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function mapUser(row: UserRow): SafeUser {
  return {
    id: row.id,
    username: row.username,
    role: row.role,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
  };
}

export function findUserByUsername(username: string): UserRow | null {
  const row = db.prepare('SELECT * FROM users WHERE username = ?').get(username) as
    | UserRow
    | undefined;
  return row ?? null;
}

export function getUserById(id: string): SafeUser | null {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
  return row ? mapUser(row) : null;
}

function insertUserRecord(
  id: string,
  username: string,
  passwordHash: string,
  createdAt: string,
): void {
  db.prepare(
    'INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(id, username, passwordHash, 'admin', createdAt);
}

export async function createUser(username: string, password: string): Promise<SafeUser> {
  const passwordHash = await hashPassword(password);
  const id = randomUUID();
  const createdAt = nowIso();
  // Hash outside the transaction, then check and insert atomically so two
  // simultaneous setup requests cannot create two admins.
  db.exec('BEGIN IMMEDIATE');
  try {
    if (countUsers() > 0) throw httpError(409, 'An account already exists', 'already_setup');
    insertUserRecord(id, username, passwordHash, createdAt);
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The transaction may already be rolled back.
    }
    throw error;
  }
  return { id, username, role: 'admin', createdAt, lastLoginAt: null };
}

export async function createAccount(username: string, password: string): Promise<SafeUser> {
  const passwordHash = await hashPassword(password);
  const id = randomUUID();
  const createdAt = nowIso();
  try {
    insertUserRecord(id, username, passwordHash, createdAt);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/UNIQUE constraint failed: users\.username/i.test(message)) {
      throw httpError(409, 'That username is already taken. Try another one.', 'username_taken');
    }
    throw error;
  }
  return { id, username, role: 'admin', createdAt, lastLoginAt: null };
}

export function setUserPassword(userId: string, passwordHash: string): void {
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, userId);
}

export function touchLastLogin(userId: string): void {
  db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(nowIso(), userId);
}

export function createSession(userId: string, req: IncomingMessage): { token: string; expiresAt: string } {
  const token = randomBytes(32).toString('base64url');
  const tokenHash = sha256(token);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + config.sessionTtlHours * 3600 * 1000).toISOString();
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at, expires_at, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    tokenHash,
    userId,
    now.toISOString(),
    now.toISOString(),
    expiresAt,
    requestIp(req),
    String(req.headers['user-agent'] ?? '').slice(0, 300),
  );
  return { token, expiresAt };
}

export function sessionCookie(token: string, expiresAt: string): string {
  const maxAge = Math.max(
    1,
    Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000),
  );
  const parts = [
    `${config.cookieName}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (config.cookieSecure) parts.push('Secure');
  return parts.join('; ');
}

export function clearSessionCookie(): string {
  const parts = [`${config.cookieName}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (config.cookieSecure) parts.push('Secure');
  return parts.join('; ');
}

export function sessionTokenFromRequest(req: IncomingMessage): string | null {
  const cookies = parseCookies(req.headers.cookie);
  return cookies[config.cookieName] ?? null;
}

export interface AuthenticatedSession {
  user: SafeUser;
  tokenHash: string;
  expiresAt: string;
}

export function isSessionActive(tokenHash: string): boolean {
  const row = db.prepare('SELECT expires_at FROM sessions WHERE token_hash = ?').get(tokenHash) as
    | { expires_at: string }
    | undefined;
  if (!row) return false;
  const expires = new Date(row.expires_at).getTime();
  return Number.isFinite(expires) && expires > Date.now();
}

export function authenticateToken(token: string): AuthenticatedSession | null {
  if (!token || token.length > 500) return null;
  const tokenHash = sha256(token);
  const row = db
    .prepare(
      `SELECT s.token_hash, s.user_id, s.created_at, s.last_seen_at, s.expires_at,
              u.*
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`,
    )
    .get(tokenHash) as (UserRow & SessionRow) | undefined;
  if (!row) return null;
  const expires = new Date(row.expires_at).getTime();
  if (!Number.isFinite(expires) || expires < Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    return null;
  }
  return { user: mapUser(row), tokenHash, expiresAt: row.expires_at };
}

export function authenticate(req: IncomingMessage): AuthenticatedSession | null {
  const token = sessionTokenFromRequest(req);
  if (!token) return null;
  const session = authenticateToken(token);
  if (!session) return null;
  // Throttled keep-alive of the last-seen timestamp.
  try {
    db.prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?').run(
      nowIso(),
      session.tokenHash,
    );
  } catch {
    // Ignore.
  }
  return session;
}

export function deleteSessionByToken(token: string): void {
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
}

export function deleteOtherSessions(userId: string, keepTokenHash: string): void {
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(userId, keepTokenHash);
}

export function cleanupExpiredSessions(): void {
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(nowIso());
}

export function setSessionCookie(res: ServerResponse, token: string, expiresAt: string): void {
  res.setHeader('Set-Cookie', sessionCookie(token, expiresAt));
}

export function clearCookie(res: ServerResponse): void {
  res.setHeader('Set-Cookie', clearSessionCookie());
}

interface RateEntry {
  failures: number;
  resetAt: number;
}

const loginAttempts = new Map<string, RateEntry>();
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;

export function loginRateKey(req: IncomingMessage, username: string): string {
  return `${requestIp(req)}|${username.trim().toLowerCase()}`;
}

export function assertLoginAllowed(key: string): void {
  const entry = loginAttempts.get(key);
  if (!entry) return;
  if (entry.resetAt < Date.now()) {
    loginAttempts.delete(key);
    return;
  }
  if (entry.failures >= LOGIN_MAX_FAILURES) {
    const retry = Math.ceil((entry.resetAt - Date.now()) / 1000);
    throw httpError(429, `Too many failed sign-in attempts. Try again in ${retry} seconds.`, 'rate_limited');
  }
}

const signupAttempts = new Map<string, RateEntry>();
const SIGNUP_WINDOW_MS = 60 * 60 * 1000;
const SIGNUP_MAX_PER_WINDOW = 10;

export function assertSignupAllowed(key: string): void {
  const entry = signupAttempts.get(key);
  if (!entry) return;
  if (entry.resetAt < Date.now()) {
    signupAttempts.delete(key);
    return;
  }
  if (entry.failures >= SIGNUP_MAX_PER_WINDOW) {
    const retry = Math.max(1, Math.ceil((entry.resetAt - Date.now()) / 60000));
    throw httpError(
      429,
      `Too many new accounts were created from this address. Try again in ${retry} minutes.`,
      'rate_limited',
    );
  }
}

export function recordSignup(key: string): void {
  const now = Date.now();
  const entry = signupAttempts.get(key);
  if (!entry || entry.resetAt < now) {
    signupAttempts.set(key, { failures: 1, resetAt: now + SIGNUP_WINDOW_MS });
    if (signupAttempts.size > 5000) signupAttempts.clear();
    return;
  }
  entry.failures += 1;
}

export function recordLoginFailure(key: string): void {
  const now = Date.now();
  const entry = loginAttempts.get(key);
  if (!entry || entry.resetAt < now) {
    loginAttempts.set(key, { failures: 1, resetAt: now + LOGIN_WINDOW_MS });
    return;
  }
  entry.failures += 1;
  if (loginAttempts.size > 5000) loginAttempts.clear();
}

export function clearLoginFailures(key: string): void {
  loginAttempts.delete(key);
}

export async function bootstrapAdminFromEnv(): Promise<void> {
  if (countUsers() > 0) return;
  if (!config.adminUsername || !config.adminPassword) return;
  if (config.adminPassword.length < 8) {
    console.warn('[auth] GSM_ADMIN_PASSWORD is shorter than 8 characters; no admin was created.');
    return;
  }
  if (!/^[A-Za-z0-9._-]{3,32}$/.test(config.adminUsername)) {
    console.warn('[auth] GSM_ADMIN_USERNAME must be 3-32 characters (letters, digits, . _ -).');
    return;
  }
  await createUser(config.adminUsername, config.adminPassword);
  logActivity(null, 'auth', 'info', `Admin account "${config.adminUsername}" created from environment`);
  console.log(`[auth] Created admin account "${config.adminUsername}" from environment.`);
}

export function totalSessions(userId: string): number {
  const row = db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?').get(userId) as {
    c: number;
  };
  return Number(row.c);
}
