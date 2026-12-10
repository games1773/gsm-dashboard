import type { Router } from '../router.ts';
import { db, countUsers, logActivity } from '../db.ts';
import {
  assertLoginAllowed,
  assertSignupAllowed,
  clearCookie,
  clearLoginFailures,
  createAccount,
  createSession,
  createUser,
  deleteOtherSessions,
  deleteSessionByToken,
  findUserByUsername,
  hashPassword,
  loginRateKey,
  recordLoginFailure,
  recordSignup,
  sessionTokenFromRequest,
  setSessionCookie,
  touchLastLogin,
  totalSessions,
  verifyPassword,
} from '../auth.ts';
import { config } from '../config.ts';
import { httpError, nowIso, requestIp, requireString, sendJson } from '../util.ts';

const USERNAME_PATTERN = /^[A-Za-z0-9._-]{3,32}$/;
const DUMMY_HASH = `scrypt$${'a'.repeat(32)}$${'b'.repeat(128)}`;

function passwordHashFor(userId: string): string | null {
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(userId) as
    | { password_hash: string }
    | undefined;
  return row?.password_hash ?? null;
}

export function registerAuthRoutes(router: Router): void {
  router.add('GET', '/api/health', (ctx) => {
    sendJson(ctx.res, 200, { ok: true, version: config.version, time: nowIso() });
  });

  router.add('GET', '/api/setup/status', (ctx) => {
    sendJson(ctx.res, 200, {
      needsSetup: countUsers() === 0,
      allowSignup: config.allowSignup,
      version: config.version,
      product: 'GSM Dashboard',
    });
  });

  router.add('POST', '/api/setup', async (ctx) => {
    if (countUsers() > 0) throw httpError(409, 'An account already exists. Sign in instead.', 'already_setup');
    const body = await ctx.body();
    const username = requireString(body.username, 'Username', {
      min: 3,
      max: 32,
      pattern: USERNAME_PATTERN,
    });
    const password = requireString(body.password, 'Password', { min: 8, max: 200, trim: false });
    if (typeof body.confirmPassword === 'string' && body.confirmPassword !== password) {
      throw httpError(400, 'Passwords do not match', 'invalid_input');
    }
    const user = await createUser(username, password);
    const { token, expiresAt } = createSession(user.id, ctx.req);
    touchLastLogin(user.id);
    setSessionCookie(ctx.res, token, expiresAt);
    logActivity(null, 'auth', 'info', `Initial admin account "${user.username}" created`);
    sendJson(ctx.res, 201, {
      user: { ...user, lastLoginAt: nowIso() },
      needsSetup: false,
    });
  });

  router.add('POST', '/api/auth/register', async (ctx) => {
    if (!config.allowSignup) {
      throw httpError(
        403,
        'Account creation is turned off. Ask the dashboard owner for an account.',
        'signup_disabled',
      );
    }
    const body = await ctx.body();
    const username = requireString(body.username, 'Username', {
      min: 3,
      max: 32,
      pattern: USERNAME_PATTERN,
    });
    const password = requireString(body.password, 'Password', { min: 8, max: 200, trim: false });
    if (typeof body.confirmPassword === 'string' && body.confirmPassword !== password) {
      throw httpError(400, 'Passwords do not match', 'invalid_input');
    }
    const rateKey = requestIp(ctx.req);
    assertSignupAllowed(rateKey);
    if (findUserByUsername(username)) {
      throw httpError(409, 'That username is already taken. Try another one.', 'username_taken');
    }
    const user = await createAccount(username, password);
    recordSignup(rateKey);
    const { token, expiresAt } = createSession(user.id, ctx.req);
    touchLastLogin(user.id);
    setSessionCookie(ctx.res, token, expiresAt);
    logActivity(null, 'auth', 'info', `Account "${user.username}" created from the sign-in page`);
    sendJson(ctx.res, 201, {
      user: { ...user, lastLoginAt: nowIso() },
      needsSetup: false,
    });
  });

  router.add('POST', '/api/auth/login', async (ctx) => {
    const body = await ctx.body();
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!username || !password || username.length > 64 || password.length > 400) {
      throw httpError(400, 'Username and password are required', 'invalid_input');
    }
    const rateKey = loginRateKey(ctx.req, username);
    assertLoginAllowed(rateKey);
    const userRow = findUserByUsername(username);
    const stored = userRow?.password_hash ?? DUMMY_HASH;
    const valid = await verifyPassword(password, stored);
    if (!userRow || !valid) {
      recordLoginFailure(rateKey);
      logActivity(null, 'auth', 'warn', `Failed sign-in attempt for "${username.slice(0, 40)}"`);
      throw httpError(401, 'Invalid username or password', 'invalid_credentials');
    }
    clearLoginFailures(rateKey);
    const { token, expiresAt } = createSession(userRow.id, ctx.req);
    touchLastLogin(userRow.id);
    setSessionCookie(ctx.res, token, expiresAt);
    logActivity(null, 'auth', 'info', `User "${userRow.username}" signed in`);
    sendJson(ctx.res, 200, {
      user: {
        id: userRow.id,
        username: userRow.username,
        role: userRow.role,
        createdAt: userRow.created_at,
        lastLoginAt: nowIso(),
      },
      expiresAt,
    });
  });

  router.add('POST', '/api/auth/logout', (ctx) => {
    const token = sessionTokenFromRequest(ctx.req);
    if (token) deleteSessionByToken(token);
    clearCookie(ctx.res);
    logActivity(null, 'auth', 'info', 'User signed out');
    sendJson(ctx.res, 200, { ok: true });
  });

  router.add('GET', '/api/auth/me', (ctx) => {
    if (!ctx.user) throw httpError(401, 'Authentication required', 'unauthorized');
    sendJson(ctx.res, 200, {
      user: ctx.user,
      sessionCount: totalSessions(ctx.user.id),
      version: config.version,
    });
  });

  router.add('POST', '/api/auth/password', async (ctx) => {
    if (!ctx.user) throw httpError(401, 'Authentication required', 'unauthorized');
    const body = await ctx.body();
    const currentPassword = requireString(body.currentPassword, 'Current password', { min: 1, max: 200, trim: false });
    const newPassword = requireString(body.newPassword, 'New password', { min: 8, max: 200, trim: false });
    const stored = passwordHashFor(ctx.user.id);
    if (!stored || !(await verifyPassword(currentPassword, stored))) {
      throw httpError(400, 'Current password is incorrect', 'invalid_password');
    }
    if (currentPassword === newPassword) {
      throw httpError(400, 'Choose a different password', 'invalid_input');
    }
    const hash = await hashPassword(newPassword);
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, ctx.user.id);
    if (ctx.sessionHash) deleteOtherSessions(ctx.user.id, ctx.sessionHash);
    logActivity(null, 'auth', 'info', `Password changed for "${ctx.user.username}"`);
    sendJson(ctx.res, 200, { ok: true });
  });
}
