import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { all, one, run } from '../db/index.js';
import { newId, nowIso } from '../domain/ids.js';

/**
 * 账号与登录。
 *
 * 设计取舍（零依赖，node:crypto 就够）：
 * - 口令用 scrypt 加盐存 hash，不存明文；校验走 timingSafeEqual。
 * - 会话表存随机 token 的 SHA-256，cookie 里只放 token 本身；
 *   即便库泄露，也没法直接拿去登录（要先反推 token→hash 的前像，不划算）。
 * - 登录失败按「用户名 + IP」计数，5 次锁 60 秒，防止在线爆破。
 */

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };

export const SESSION_COOKIE = 'tiji_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function hashPassword(password) {
  const salt = randomBytes(16);
  const derived = scryptSync(String(password), salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
  });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('hex'), derived.toString('hex')].join('$');
}

export function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltHex, hashHex] = parts;
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  let derived;
  try {
    derived = scryptSync(String(password), salt, expected.length, {
      N: Number(n),
      r: Number(r),
      p: Number(p),
    });
  } catch {
    return false;
  }
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

const USERNAME_RE = /^[\w\u4e00-\u9fa5.-]{2,32}$/;
const MIN_PASSWORD = 8;

function badRequest(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

export function validateCredentials({ username, password }) {
  if (!USERNAME_RE.test(String(username ?? ''))) {
    throw badRequest('用户名只能是 2–32 个字母、数字、下划线、点、短横线或中文');
  }
  if (String(password ?? '').length < MIN_PASSWORD) {
    throw badRequest(`密码至少 ${MIN_PASSWORD} 位`);
  }
}

export function createUser(db, { username, password, role = 'user' }) {
  validateCredentials({ username, password });
  if (!['admin', 'user'].includes(role)) throw badRequest('角色只能是 admin 或 user');
  const exists = one(db, 'SELECT id FROM users WHERE username = ?', String(username));
  if (exists) throw badRequest('这个用户名已经存在', 409);
  const id = newId('user');
  run(
    db,
    `INSERT INTO users (id, username, password_hash, role, status, created_at)
     VALUES (?, ?, ?, ?, 'active', ?)`,
    id,
    String(username),
    hashPassword(password),
    role,
    nowIso(),
  );
  return getUser(db, id);
}

/**
 * 自助注册：只建普通用户，建完直接开一个会话（注册即登录）。
 * 是否开放由 config.registrationOpen 决定，路由层负责拦。
 */
export function registerUser(db, { username, password, ip = null, userAgent = null }) {
  const user = createUser(db, { username, password, role: 'user' });
  const session = createSession(db, user.id, { ip, userAgent });
  return { user, ...session };
}

export function getUser(db, id) {
  const row = one(
    db,
    'SELECT id, username, role, status, created_at, last_login_at FROM users WHERE id = ?',
    id,
  );
  return row ?? null;
}

export function listUsers(db) {
  return all(
    db,
    'SELECT id, username, role, status, created_at, last_login_at FROM users ORDER BY created_at, rowid',
  );
}

export function updateUser(db, id, { role, password, status } = {}) {
  const user = getUser(db, id);
  if (!user) throw badRequest('用户不存在', 404);
  if (role !== undefined) {
    if (!['admin', 'user'].includes(role)) throw badRequest('角色只能是 admin 或 user');
    if (user.role === 'admin' && role !== 'admin') {
      const admins = one(db, "SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'");
      if ((admins?.n ?? 0) <= 1) throw badRequest('至少要留一个可用的管理员', 409);
    }
    run(db, 'UPDATE users SET role = ? WHERE id = ?', role, id);
  }
  if (status !== undefined) {
    if (!['active', 'disabled'].includes(status)) throw badRequest('状态只能是 active 或 disabled');
    if (user.role === 'admin' && status === 'disabled') {
      const admins = one(db, "SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'");
      if ((admins?.n ?? 0) <= 1) throw badRequest('至少要留一个可用的管理员', 409);
    }
    run(db, 'UPDATE users SET status = ? WHERE id = ?', status, id);
    if (status === 'disabled') run(db, 'DELETE FROM sessions WHERE user_id = ?', id);
  }
  if (password !== undefined) {
    if (String(password).length < MIN_PASSWORD) throw badRequest(`密码至少 ${MIN_PASSWORD} 位`);
    run(db, 'UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(password), id);
    // 改密后踢掉所有旧会话
    run(db, 'DELETE FROM sessions WHERE user_id = ?', id);
  }
  return getUser(db, id);
}

export function countUsers(db) {
  return one(db, 'SELECT COUNT(*) AS n FROM users')?.n ?? 0;
}

export function getUserByName(db, username) {
  return (
    one(
      db,
      'SELECT id, username, role, status, created_at, last_login_at FROM users WHERE username = ?',
      String(username),
    ) ?? null
  );
}

/**
 * 首次启动没有账号时建一个管理员。
 * 密码优先取 TIJI_ADMIN_PASSWORD；没有就随机生成，并写进 data/initial-admin.txt。
 */
export function ensureBootstrapAdmin(db) {
  if (countUsers(db) > 0) return null;
  const password = process.env.TIJI_ADMIN_PASSWORD || randomBytes(9).toString('base64url');
  const user = createUser(db, { username: 'admin', password, role: 'admin' });
  const note = [
    '题迹初始管理员账号（只显示这一次，登录成功后请自行改密码）',
    '用户名：admin',
    `密码：  ${password}`,
    '',
  ].join('\n');
  const file = path.join(config.dataDir, 'initial-admin.txt');
  try {
    writeFileSync(file, note, 'utf8');
  } catch {
    /* 写不进去也不该挡住启动 */
  }
  console.log(note);
  return { user, password, file };
}

// ---------- 会话 ----------

/** 会话 token 只存 sha256：查表快，库泄露也拿不到能直接用的 cookie 值 */
function tokenHash(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

export function createSession(db, userId, { ip = null, userAgent = null } = {}) {
  const token = randomBytes(32).toString('base64url');
  const now = new Date();
  const expires = new Date(now.getTime() + SESSION_TTL_MS);
  run(
    db,
    `INSERT INTO sessions (token, user_id, created_at, expires_at, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?)`,
    tokenHash(token),
    userId,
    now.toISOString(),
    expires.toISOString(),
    ip,
    userAgent ? String(userAgent).slice(0, 200) : null,
  );
  run(db, 'UPDATE users SET last_login_at = ? WHERE id = ?', now.toISOString(), userId);
  return { token, expiresAt: expires.toISOString() };
}

/** 拿 cookie 里的 token 换用户；过期/停用/不存在都返回 null */
export function sessionUser(db, token) {
  if (!token) return null;
  const row = one(
    db,
    `SELECT s.token, s.expires_at, u.id, u.username, u.role, u.status
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token = ?`,
    tokenHash(token),
  );
  if (!row) return null;
  if (row.status !== 'active') return null;
  if (Date.parse(row.expires_at) <= Date.now()) {
    run(db, 'DELETE FROM sessions WHERE token = ?', row.token);
    return null;
  }
  return { id: row.id, username: row.username, role: row.role };
}

export function destroySession(db, token) {
  if (!token) return;
  run(db, 'DELETE FROM sessions WHERE token = ?', tokenHash(token));
}

export function cleanupSessions(db) {
  return run(db, 'DELETE FROM sessions WHERE expires_at <= ?', nowIso()).changes;
}

// ---------- 登录失败节流 ----------

const failures = new Map(); // key -> [timestamps ms]
const LOCK = { max: 5, windowMs: 5 * 60 * 1000, lockMs: 60 * 1000 };

function failureKey(username, ip) {
  return `${String(username ?? '').toLowerCase()}|${ip ?? '-'}`;
}

export function loginLockedFor(username, ip) {
  const key = failureKey(username, ip);
  const list = (failures.get(key) ?? []).filter((t) => Date.now() - t < LOCK.windowMs);
  if (list.length < LOCK.max) return 0;
  const last = list[list.length - 1];
  const left = LOCK.lockMs - (Date.now() - last);
  return left > 0 ? left : 0;
}

function noteFailure(username, ip) {
  const key = failureKey(username, ip);
  const list = (failures.get(key) ?? []).filter((t) => Date.now() - t < LOCK.windowMs);
  list.push(Date.now());
  failures.set(key, list);
}

function clearFailures(username, ip) {
  failures.delete(failureKey(username, ip));
}

export function login(db, { username, password, ip = null, userAgent = null }) {
  const locked = loginLockedFor(username, ip);
  if (locked > 0) {
    throw badRequest(`登录失败次数过多，请 ${Math.ceil(locked / 1000)} 秒后再试`, 429);
  }
  const user = one(db, 'SELECT * FROM users WHERE username = ?', String(username ?? ''));
  if (!user || user.status !== 'active' || !verifyPassword(password, user.password_hash)) {
    noteFailure(username, ip);
    throw badRequest('用户名或密码不正确', 401);
  }
  clearFailures(username, ip);
  const session = createSession(db, user.id, { ip, userAgent });
  return { user: { id: user.id, username: user.username, role: user.role }, ...session };
}
