'use strict';

/**
 * Auth Module — 100% Parity with simple/login.php, simple/auth/login.php,
 * simple/auth/logout.php, simple/includes/connect.php + Persistent Auto-Login.
 */

const store = require('../lib/db');
const RouterOSAPI = require('../lib/routeros');
const { e, splitDnsBrand, verifyPassword } = require('../lib/utils');

const DEFAULT_FAVICON =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%230f172a'/%3E%3Cpath d='M18 28a20 20 0 0 1 28 0M24 36a12 12 0 0 1 16 0' stroke='%2338bdf8' stroke-width='4.5' stroke-linecap='round' fill='none'/%3E%3Ccircle cx='32' cy='45' r='4' fill='%2322c55e'/%3E%3C/svg%3E";

// Per-IP login throttle: Map<ip, { count, until }>
const loginThrottle = new Map();

function isLoggedIn(req) {
  return Boolean(req.session && req.session.login === true && req.session.user_id);
}

function requireAdmin(req, res, isJson = false) {
  if (!isLoggedIn(req) || String(req.session.role || '').toLowerCase() !== 'admin') {
    if (isJson) res.json({ ok: false, error: 'Unauthorized (admin required)' }, 401);
    else res.redirect('/simple/login');
    return false;
  }
  return true;
}

function requireSellerOrAdmin(req, res, isJson = false) {
  const role = String(req.session?.role || '').toLowerCase();
  if (!isLoggedIn(req) || (role !== 'seller' && role !== 'admin')) {
    if (isJson) res.json({ ok: false, error: 'Unauthorized' }, 401);
    else res.redirect('/simple/login');
    return false;
  }
  return true;
}

function renderLoginPage(req, res) {
  if (req.query.reset === '1') {
    req.destroySession();
    return res.redirect('/simple/login?action=logout');
  }

  // Auto-redirect if already logged in (including restored persistent auto-login!)
  if (isLoggedIn(req)) {
    const role = String(req.session.role || '').toLowerCase();
    if (role === 'admin') return res.redirect('/simple/admin');
    if (role === 'seller') return res.redirect('/simple/seller');
    if (role === 'teknisi') return res.redirect('/simple/teknisi');
  }

  const router = store.resolveActiveRouter(req);
  const brand = splitDnsBrand(router.hotspot_dns || router.name || 'DOiT@WiFi');
  const csrf = req.ensureCsrf('login_csrf');
  const errCode = String(req.query.error || '');
  const action = String(req.query.action || '');
  const loginFavicon = store.getSetting('media_favicon', '') || DEFAULT_FAVICON;
  const loginLogo = store.getSetting('media_logo', '');
  const loginBg = store.getSetting('media_login_bg', '');

  const errorMessages = {
    '1': 'Username atau password salah.',
    '2': 'Router MikroTik sedang offline / tidak terjangkau.',
    '3': 'Sesi form kedaluwarsa. Silakan coba lagi.',
    '4': 'Terlalu banyak percobaan gagal atau akun dinonaktifkan.',
  };

  let alertHtml = '';
  if (errorMessages[errCode]) {
    alertHtml = `<div class="login-err" role="alert">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>
      </svg>
      <span>${e(errorMessages[errCode])}</span>
    </div>`;
  } else if (action === 'logout') {
    alertHtml = `<div class="login-err" role="alert" style="background:rgba(14,165,233,.12);border-color:rgba(14,165,233,.35);color:var(--th-accent,#0284c7);">
      <span>👋 Anda telah keluar dari sesi.</span>
    </div>`;
  }

  const html = `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex, nofollow">
  <title>${e(brand.brandName)} — Login</title>
  <link rel="icon" href="${e(loginFavicon)}">
  <link rel="stylesheet" href="/assets/backend/css/themes.css">
  <link rel="stylesheet" href="/assets/backend/css/panel.css">
  <script src="/assets/backend/js/theme.js"></script>
  <style>
    body.login-page { background: var(--th-bg) !important; color: var(--th-text); }
    body.login-page .login-card { background: var(--th-card) !important; border-color: var(--th-border) !important; color: var(--th-text) !important; box-shadow: var(--th-shadow) !important; }
    body.login-page .login-input { background: var(--th-card2) !important; border-color: var(--th-border) !important; color: var(--th-text) !important; }
    body.login-page .login-brand p, body.login-page .login-field label { color: var(--th-muted) !important; }
    ${loginBg ? `body.login-page { background: linear-gradient(rgba(15,23,42,.68), rgba(15,23,42,.78)), url('${e(loginBg)}') center/cover no-repeat fixed !important; }` : ''}
  </style>
</head>
<body class="login-page">

  <div id="loadingBar" class="login-loading" aria-hidden="true">
    <div class="login-loading-track"><div class="login-loading-bar"></div></div>
    <div class="login-loading-text" id="loadText">Memverifikasi...</div>
  </div>

  <main class="login-card">
    <div style="display:flex;justify-content:flex-end;margin-bottom:6px;" data-theme-mount></div>
    <div class="login-brand">
      <div class="logo-badge" aria-hidden="true">
        ${loginLogo
          ? `<img src="${e(loginLogo)}" alt="${e(brand.brandName)}" style="width:36px;height:36px;object-fit:contain;border-radius:8px;">`
          : `<svg xmlns="http://www.w3.org/2000/svg" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24">
               <path d="M5 12.55a11 11 0 0 1 14.08 0"/>
               <path d="M1.42 9a16 16 0 0 1 21.16 0"/>
               <path d="M8.53 16.11a6 6 0 0 1 6.95 0"/>
               <circle cx="12" cy="20" r="1" fill="currentColor"/>
             </svg>`}
      </div>
      <h1>
        <span style="color:#ff5b36;">${e(brand.dn)}</span><span style="color:#facc15;">${e(brand.ns)}</span>
      </h1>
      <p>Panel Admin, Seller &amp; Teknisi</p>
    </div>

    ${alertHtml}

    <form id="loginForm" action="/simple/do-login" method="post">
      <input type="hidden" name="csrf" value="${e(csrf)}">

      <div class="login-field">
        <label for="mtUsername">Username</label>
        <div class="input-box">
          <span class="input-icon" aria-hidden="true">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>
            </svg>
          </span>
          <input type="text" class="login-input" name="mtUsername" id="mtUsername" required autofocus autocomplete="username" placeholder="Masukkan username">
        </div>
      </div>

      <div class="login-field">
        <label for="mtPassword">Password</label>
        <div class="input-box">
          <span class="input-icon" aria-hidden="true">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>
            </svg>
          </span>
          <input type="password" class="login-input has-eye" name="mtPassword" id="mtPassword" required autocomplete="current-password" placeholder="Masukkan password">
          <button type="button" class="pw-eye" id="togglePassword" aria-label="Tampilkan password" title="Tampilkan / Sembunyikan Password">
            <svg id="eyeIcon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>
            </svg>
          </button>
        </div>
      </div>

      <button type="submit" id="btnSubmit" class="btn-login">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><polyline points="10 17 15 12 10 7"/><line x1="15" y1="12" x2="3" y2="12"/>
        </svg>
        <span id="btnLabel">Masuk ke Panel</span>
      </button>
    </form>

    <div class="login-foot" style="display:flex;flex-direction:column;gap:10px;align-items:center;">
      <a href="/simple/register"
         style="display:inline-flex;align-items:center;justify-content:center;gap:6px;width:100%;padding:10px 14px;border-radius:11px;background:rgba(245,158,11,0.16);border:1px solid rgba(251,191,36,0.42);color:#d97706;font-size:13px;font-weight:700;text-decoration:none;">
        ☕ Daftar layanan DOiTWiFi
      </a>
      <button type="button" class="login-reset-link" onclick="manualReset()">Ganti Akun / Bersihkan Sesi</button>
    </div>
  </main>

  <script>window.LOGIN_CFG = { loginUrl: "/simple/login?reset=1" };</script>
  <script src="/assets/backend/js/login.js" defer></script>
</body>
</html>`;
  res.html(html);
}

async function handleDoLogin(req, res) {
  if (req.method !== 'POST') return res.redirect('/simple/login');

  const ip = req.clientIp || 'local';
  const now = Date.now();
  const entry = loginThrottle.get(ip);
  if (entry && entry.until > now) {
    return res.redirect('/simple/login?error=4');
  }

  const csrf = req.body.csrf || '';
  if (!req.verifyCsrf(csrf, 'login_csrf')) {
    console.log(`[AUTH] fail=csrf ip=${ip}`);
    return res.redirect('/simple/login?error=3');
  }

  const username = String(req.body.mtUsername || req.body.username || '').trim();
  const password = String(req.body.mtPassword || req.body.password || '');
  const user = store.findUserByUsername(username);
  const pwOk = Boolean(user && verifyPassword(password, user.password_hash));

  if (!user || !pwOk) {
    console.log(`[AUTH] fail=cred user=${username} found=${Boolean(user)} pwOk=${pwOk} ip=${ip}`);
    const count = (entry && entry.until <= now ? 0 : (entry?.count || 0)) + 1;
    loginThrottle.set(ip, {
      count,
      until: count >= 5 ? now + 300 * 1000 : 0,
    });
    return res.redirect('/simple/login?error=1');
  }

  if (Number(user.is_active) !== 1) {
    console.log(`[AUTH] fail=inactive user=${user.username} is_active=${user.is_active}`);
    return res.redirect('/simple/login?error=4');
  }

  loginThrottle.delete(ip);
  req.regenerateSession();
  // Persist 30-day HMAC auto-login cookie until explicit logout
  req.setAutoLogin(user);

  const role = String(req.session.role || 'seller').toLowerCase();
  if (role === 'seller') {
    console.log(`[AUTH] ok user=${user.username} role=seller autoLogin=on -> /simple/seller`);
    return res.redirect('/simple/seller');
  }
  if (role === 'teknisi') {
    console.log(`[AUTH] ok user=${user.username} role=teknisi autoLogin=on -> /simple/teknisi`);
    return res.redirect('/simple/teknisi');
  }

  const router = store.resolveActiveRouter(req);
  const online = router && router.host ? await RouterOSAPI.fastCheck(router.host, router.port || 8728, 1500) : false;
  const dest = online ? '/simple/admin' : '/simple/admin/settings';
  console.log(`[AUTH] ok user=${user.username} role=${role} super=${req.session.is_superadmin} autoLogin=on mtOnline=${online} -> ${dest}`);
  return res.redirect(dest);
}

function handleLogout(req, res) {
  console.log(`[AUTH] logout user=${req.session?.username || '-'}`);
  req.destroySession();
  res.redirect('/simple/login?action=logout');
}

function registerAuthRoutes(router) {
  router.all('/', (req, res) => {
    if (req.query.action) {
      return res.redirect(`/Tagihan/index.php?${new URLSearchParams(req.query).toString()}`);
    }
    return res.redirect('/simple/login');
  });
  router.all('/index.php', (req, res) => {
    if (req.query.action) {
      return res.redirect(`/Tagihan/index.php?${new URLSearchParams(req.query).toString()}`);
    }
    return res.redirect('/simple/login');
  });
  router.all('/simple', (req, res) => res.redirect('/simple/login'));
  router.all('/simple/login', renderLoginPage);
  router.all('/simple/do-login', handleDoLogin);
  router.all('/simple/auth', handleDoLogin);
  router.all('/simple/logout', handleLogout);
}

module.exports = {
  registerAuthRoutes,
  isLoggedIn,
  requireAdmin,
  requireSellerOrAdmin,
};
