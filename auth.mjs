import crypto from 'node:crypto';
import { readFile, writeFile, mkdir, chmod } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data');
const AUTH_FILE = path.join(DATA_DIR, 'auth.json');
const PASSWORD_FILE = path.join(DATA_DIR, 'password.txt');

const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
const MAX_FAILS = 5;
const LOCK_MS = 60 * 1000;

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('base64');
}

async function loadAuth() {
  await mkdir(DATA_DIR, { recursive: true });
  let stored = null;
  try {
    stored = JSON.parse(await readFile(AUTH_FILE, 'utf8'));
  } catch {}

  const envPassword = process.env.AGY_WEBUI_PASSWORD;
  if (envPassword && envPassword.length >= 8) {
    const salt = stored?.salt || crypto.randomBytes(16).toString('base64');
    const hash = hashPassword(envPassword, salt);
    if (stored?.hash !== hash) {
      stored = { salt, hash, secret: stored?.secret || b64url(crypto.randomBytes(32)) };
      await writeFile(AUTH_FILE, JSON.stringify(stored), { mode: 0o600 });
      await chmod(AUTH_FILE, 0o600);
    }
    return { ...stored, generated: false };
  }

  if (stored?.hash) return { ...stored, generated: false };

  // 首次启动: 生成随机密码，落盘到 0600 文件供用户查看
  const password = crypto.randomBytes(9).toString('base64url');
  const salt = crypto.randomBytes(16).toString('base64');
  const hash = hashPassword(password, salt);
  stored = { salt, hash, secret: b64url(crypto.randomBytes(32)) };
  await writeFile(AUTH_FILE, JSON.stringify(stored), { mode: 0o600 });
  await chmod(AUTH_FILE, 0o600);
  await writeFile(PASSWORD_FILE, password + '\n', { mode: 0o600 });
  await chmod(PASSWORD_FILE, 0o600);
  return { ...stored, generated: true, password };
}

const auth = await loadAuth();

if (auth.generated) {
  console.log(`[auth] 已生成访问密码: ${auth.password}`);
  console.log(`[auth] 同时保存在 ${PASSWORD_FILE}（0600）`);
} else if (process.env.AGY_WEBUI_PASSWORD) {
  console.log('[auth] 使用 AGY_WEBUI_PASSWORD 作为访问密码');
} else {
  console.log('[auth] 使用 data/auth.json 中已有的密码');
}

// ------------------------------------------------------------ password auth

const failures = new Map();
const FAILURES_MAX = 5000;

function clientIp(req) {
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf) return cf.trim();
  const real = req.headers['x-real-ip'];
  if (typeof real === 'string' && real) return real.trim();
  return req.socket?.remoteAddress || '';
}

function lockedUntil(ip) {
  const entry = failures.get(ip);
  if (!entry || entry.fails < MAX_FAILS) return 0;
  const extra = Math.min(entry.fails - MAX_FAILS, 5);
  return entry.at + LOCK_MS * (1 + extra);
}

export function checkPassword(req, password) {
  const ip = clientIp(req) || 'unknown';
  const until = lockedUntil(ip);
  const now = Date.now();
  if (until > now) {
    return { ok: false, retryAfter: Math.ceil((until - now) / 1000) };
  }
  const hash = hashPassword(String(password || ''), auth.salt);
  if (!safeEqual(hash, auth.hash)) {
    if (failures.size > FAILURES_MAX) {
      for (const [key, entry] of failures) {
        if (now - entry.at > LOCK_MS * 6) failures.delete(key);
      }
    }
    const entry = failures.get(ip) || { fails: 0, at: now };
    entry.fails += 1;
    entry.at = now;
    failures.set(ip, entry);
    const wait = Math.ceil((lockedUntil(ip) - now) / 1000);
    return { ok: false, retryAfter: wait > 0 ? wait : 0 };
  }
  failures.delete(ip);
  return { ok: true };
}

// ---------------------------------------------------------- session cookies

const COOKIE = 'agy_session';

function sign(payload) {
  return crypto.createHmac('sha256', auth.secret).update(payload).digest('base64url');
}

export function createSession() {
  const payload = b64url(
    JSON.stringify({ iat: Date.now(), exp: Date.now() + SESSION_TTL_MS, r: crypto.randomBytes(8).toString('hex') }),
  );
  return `${payload}.${sign(payload)}`;
}

export function readSession(req) {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== COOKIE) continue;
    const value = decodeURIComponent(part.slice(index + 1).trim());
    const [payload, signature] = value.split('.');
    if (!payload || !signature) return null;
    if (!safeEqual(signature, sign(payload))) return null;
    let data;
    try {
      data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    if (!data?.exp || data.exp < Date.now()) return null;
    return data;
  }
  return null;
}

function isHttps(req) {
  const visitor = req.headers['cf-visitor'];
  if (typeof visitor === 'string' && visitor.includes('https')) return true;
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0].trim() === 'https') return true;
  return false;
}

export function sessionCookie(req, value) {
  const parts = [
    `${COOKIE}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (isHttps(req)) parts.push('Secure');
  return parts.join('; ');
}

export function clearCookie(req) {
  const parts = [`${COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (isHttps(req)) parts.push('Secure');
  return parts.join('; ');
}

// ------------------------------------------------- optional Cloudflare Access

const CF_TEAM = process.env.CF_ACCESS_TEAM_DOMAIN || '';
const CF_AUD = process.env.CF_ACCESS_AUD || '';
const accessEnabled = Boolean(CF_TEAM && CF_AUD);

let jwksCache = { at: 0, keys: [] };

async function accessKeys() {
  if (Date.now() - jwksCache.at < 3600_000 && jwksCache.keys.length) return jwksCache.keys;
  try {
    const res = await fetch(`https://${CF_TEAM}/cdn-cgi/access/certs`);
    const data = await res.json();
    jwksCache = { at: Date.now(), keys: data.keys || [] };
  } catch (error) {
    console.error('[auth] 获取 Access 公钥失败:', error.message);
    jwksCache = { at: Date.now(), keys: jwksCache.keys || [] };
  }
  return jwksCache.keys;
}

export async function verifyAccessJwt(req) {
  if (!accessEnabled) return null;
  try {
    return await verifyAccessJwtInner(req);
  } catch {
    return null;
  }
}

async function verifyAccessJwtInner(req) {
  const token = req.headers['cf-access-jwt-assertion'];
  if (typeof token !== 'string' || !token) return null;
  const [headerB64, payloadB64, sigB64] = token.split('.');
  if (!headerB64 || !payloadB64 || !sigB64) return null;

  let header;
  let payload;
  try {
    header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (header.alg !== 'RS256' && header.alg !== 'RS384' && header.alg !== 'RS512') return null;

  const keys = await accessKeys();
  const jwk = keys.find((key) => key.kid === header.kid);
  if (!jwk) return null;

  const digest = { RS256: 'sha256', RS384: 'sha384', RS512: 'sha512' }[header.alg];
  const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const ok = crypto.verify(
    digest,
    Buffer.from(`${headerB64}.${payloadB64}`),
    publicKey,
    Buffer.from(sigB64, 'base64url'),
  );
  if (!ok) return null;

  const now = Math.floor(Date.now() / 1000);
  if (!payload.exp || payload.exp < now) return null;
  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!auds.includes(CF_AUD)) return null;
  if (payload.iss && !String(payload.iss).includes(CF_TEAM)) return null;

  return { email: payload.email || null, sub: payload.sub || null };
}

export const accessConfigured = accessEnabled;

export async function isAuthenticated(req) {
  if (accessEnabled) {
    const identity = await verifyAccessJwt(req);
    if (identity) return { via: 'access', identity };
  }
  const session = readSession(req);
  if (session) return { via: 'password', identity: null };
  return null;
}

export function authMode() {
  return accessEnabled ? 'cloudflare-access+password' : 'password';
}
