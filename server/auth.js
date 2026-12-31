import crypto from 'node:crypto';
import { db } from './db.js';
import { ADMIN_SSO_SUBS, PUBLIC_BASE_URL, SECRET } from './config.js';

const SESSION_DAYS = 30;
const COOKIE = 'momreads_session';
const SECURE = PUBLIC_BASE_URL.startsWith('https://') ? '; Secure' : '';

export function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map(s => s.trim().split('=')).filter(p => p[0])
    .map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
}

export function publicUser(u) {
  return u && { id: u.id, email: u.email, name: u.name, username: u.username, childName: u.child_name, isAdmin: !!u.is_admin };
}

/** SSO 로그인 결과(검증된 id_token 클레임)로 로컬 사용자를 찾거나 만든다. 이메일로 자동 연결하지 않는다. */
export function upsertSsoUser(claims) {
  const name = String(claims.name || claims.preferred_username || '엄마').slice(0, 60);
  const existing = db.prepare('SELECT * FROM users WHERE sso_sub = ?').get(claims.sub);
  if (existing) {
    db.prepare('UPDATE users SET name = ?, email = ?, username = ? WHERE id = ?')
      .run(name, claims.email || existing.email, claims.preferred_username || existing.username, existing.id);
    return db.prepare('SELECT * FROM users WHERE id = ?').get(existing.id);
  }
  // 관리자: ADMIN_SSO_SUBS 에 있거나, 관리자가 아무도 없을 때 처음 들어온 사람
  const noAdmin = !db.prepare('SELECT 1 FROM users WHERE is_admin = 1 LIMIT 1').get();
  const isAdmin = ADMIN_SSO_SUBS.includes(claims.sub) || noAdmin ? 1 : 0;
  const r = db.prepare('INSERT INTO users (sso_sub, email, username, name, is_admin) VALUES (?, ?, ?, ?, ?)')
    .run(claims.sub, claims.email || null, claims.preferred_username || null, name, isAdmin);
  return db.prepare('SELECT * FROM users WHERE id = ?').get(r.lastInsertRowid);
}

export function revokeSessions(userId) {
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
}

export function startSession(res, user) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = Date.now() + SESSION_DAYS * 86400_000;
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(token, user.id, expires);
  res.append('Set-Cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${SECURE}`);
}

export function endSession(req, res) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  res.append('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${SECURE}`);
}

export function sessionMiddleware(req, _res, next) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (token) {
    const row = db.prepare(`SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
                            WHERE s.token = ? AND s.expires_at > ?`).get(token, Date.now());
    if (row) req.user = row;
  }
  next();
}

export function requireUser(req, _res, next) {
  if (!req.user) return next(httpError(401, '로그인이 필요해요.'));
  next();
}
export function requireAdmin(req, _res, next) {
  if (!req.user?.is_admin) return next(httpError(403, '관리자만 사용할 수 있어요.'));
  next();
}

// RunPod 워커용 서명 토큰: 특정 작업·용도에만 쓰이고 기한이 있다
export function signWorkerToken(jobId, purpose, ttlSec = 6 * 3600) {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const payload = `${jobId}.${purpose}.${exp}`;
  const sig = crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
  return `${exp}.${sig}`;
}
export function verifyWorkerToken(jobId, purpose, token = '') {
  const [exp, sig] = String(token).split('.');
  if (!exp || !sig || Number(exp) < Date.now() / 1000) return false;
  const expected = crypto.createHmac('sha256', SECRET).update(`${jobId}.${purpose}.${exp}`).digest('base64url');
  return sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}

export function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}
