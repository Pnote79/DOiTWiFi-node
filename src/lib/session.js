'use strict';

/**
 * Session & Persistent Auto-Login Cookie Engine.
 * - Keeps users automatically logged in across browser restarts & container restarts
 *   via HMAC-SHA256 signed HttpOnly cookie `DOITWIFI_AUTO` (30 days)
 * - Automatically invalidates if password changes or user is deactivated
 * - Cleared immediately on explicit Logout (/simple/logout) or session reset
 */

const crypto = require('node:crypto');
const store = require('./db');

const COOKIE_NAME = 'DOITWIFISESS';
const AUTO_COOKIE = 'DOITWIFI_AUTO';
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days in-memory
const AUTO_TTL_SEC = 60 * 60 * 24 * 30; // 30 days persistent cookie
const sessions = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [sid, sess] of sessions.entries()) {
    if (now - sess._lastAccess > SESSION_TTL_MS) sessions.delete(sid);
  }
}, 30 * 60 * 1000).unref();

let cachedAutoSecret = null;
function getAutoSecret() {
  if (cachedAutoSecret) return cachedAutoSecret;
  try {
    let sec = store.getSetting('auto_login_secret', '').trim();
    if (!sec) {
      sec = crypto.randomBytes(32).toString('hex');
      store.setSetting('auto_login_secret', sec);
    }
    cachedAutoSecret = sec;
    return sec;
  } catch {
    return 'doitwifi-fallback-secret-key';
  }
}

function hashDigest(passwordHash) {
  return crypto.createHash('sha256').update(String(passwordHash || '')).digest('hex').slice(0, 16);
}

function signAutoToken(user) {
  const payload = Buffer.from(
    JSON.stringify({
      uid: Number(user.id),
      u: String(user.username || ''),
      ph: hashDigest(user.password_hash),
      exp: Math.floor(Date.now() / 1000) + AUTO_TTL_SEC,
    }),
    'utf8'
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', getAutoSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyAutoToken(raw) {
  if (!raw || typeof raw !== 'string' || !raw.includes('.')) return null;
  const [payload, sig] = raw.split('.', 2);
  if (!payload || !sig) return null;
  const expected = crypto.createHmac('sha256', getAutoSecret()).update(payload).digest('base64url');
  if (sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data || !data.uid || Number(data.exp || 0) < Math.floor(Date.now() / 1000)) return null;
    return data;
  } catch {
    return null;
  }
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  }
  return out;
}

function createSession() {
  const sid = crypto.randomBytes(24).toString('hex');
  const data = { _id: sid, _lastAccess: Date.now() };
  sessions.set(sid, data);
  return data;
}

function appendCookie(res, cookieStr) {
  const prev = res.getHeader('Set-Cookie');
  if (!prev) {
    res.setHeader('Set-Cookie', [cookieStr]);
  } else if (Array.isArray(prev)) {
    res.setHeader('Set-Cookie', [...prev, cookieStr]);
  } else {
    res.setHeader('Set-Cookie', [String(prev), cookieStr]);
  }
}

function setSessionCookie(res, sid, maxAge = Math.floor(SESSION_TTL_MS / 1000)) {
  appendCookie(res, `${COOKIE_NAME}=${encodeURIComponent(sid)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`);
}

function setAutoCookie(res, token, maxAge = AUTO_TTL_SEC) {
  appendCookie(res, `${AUTO_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`);
}

function hydrateSessionFromUser(sess, user) {
  const role = String(user.role || 'seller').trim().toLowerCase();
  const assignedRouterId = user.router_id ? Number(user.router_id) : 0;
  const isSuperAdmin = role === 'admin' && (Number(user.is_superadmin || 0) === 1 || assignedRouterId === 0);

  sess.login = true;
  sess.user_id = Number(user.id);
  sess.username = user.username;
  sess.role = role;
  sess.is_superadmin = isSuperAdmin ? 1 : 0;
  sess.assigned_router_id = assignedRouterId;

  if (assignedRouterId > 0) {
    sess.active_router_id = assignedRouterId;
  } else if (!sess.active_router_id) {
    const active = store.resolveActiveRouter();
    sess.active_router_id = Number(active.id || 0);
  }
}

function attachSession(req, res) {
  const cookies = parseCookies(req.headers.cookie);
  let sid = cookies[COOKIE_NAME];
  let sess = sid ? sessions.get(sid) : null;

  if (!sess || Date.now() - sess._lastAccess > SESSION_TTL_MS) {
    if (sid) sessions.delete(sid);
    sess = createSession();
    setSessionCookie(res, sess._id);
  } else {
    sess._lastAccess = Date.now();
  }

  // Auto-login restore from persistent signed cookie if not logged in yet
  const isLogoutReq = req.pathname === '/simple/logout' || (req.pathname === '/simple/login' && req.query?.reset === '1');
  if (!sess.login && !isLogoutReq && cookies[AUTO_COOKIE]) {
    const tokenData = verifyAutoToken(cookies[AUTO_COOKIE]);
    if (tokenData) {
      const user = store.findUserById(tokenData.uid);
      if (user && Number(user.is_active) === 1 && hashDigest(user.password_hash) === tokenData.ph) {
        hydrateSessionFromUser(sess, user);
        // Refresh sliding 30-day persistent cookie
        setAutoCookie(res, signAutoToken(user), AUTO_TTL_SEC);
      } else {
        setAutoCookie(res, '', 0);
      }
    } else {
      setAutoCookie(res, '', 0);
    }
  }

  req.session = sess;

  req.ensureCsrf = (key = 'csrf') => {
    if (!req.session[key]) req.session[key] = crypto.randomBytes(24).toString('hex');
    return req.session[key];
  };

  req.verifyCsrf = (sent, key = 'csrf') => {
    const expected = String(req.session[key] || '');
    const got = String(sent || '');
    if (!expected || !got || expected.length !== got.length) return false;
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(got));
  };

  req.regenerateSession = () => {
    const old = { ...req.session };
    delete old._id;
    delete old._lastAccess;
    sessions.delete(req.session._id);
    const fresh = createSession();
    Object.assign(fresh, old);
    req.session = fresh;
    setSessionCookie(res, fresh._id);
  };

  req.setAutoLogin = (user) => {
    if (!user || !user.id) return;
    hydrateSessionFromUser(req.session, user);
    setAutoCookie(res, signAutoToken(user), AUTO_TTL_SEC);
  };

  req.clearAutoLogin = () => {
    setAutoCookie(res, '', 0);
  };

  req.destroySession = () => {
    if (req.session && req.session._id) sessions.delete(req.session._id);
    req.session = {};
    setSessionCookie(res, '', 0);
    setAutoCookie(res, '', 0);
  };

  req.popFlash = (key) => {
    const val = req.session[key];
    delete req.session[key];
    return val;
  };
}

module.exports = { attachSession, hydrateSessionFromUser };
