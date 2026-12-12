'use strict';

/**
 * Daftar Layanan DOiTWiFi (/simple/register) — Port of simple/register.php
 * Supports QRIS coffee activation via central verify_url, creates router + admin tenant,
 * sends Telegram notification, sets persistent auto-login, and redirects to Settings.
 */

const os = require('node:os');
const crypto = require('node:crypto');
const store = require('../lib/db');
const { tgSendMessage } = require('../lib/telegram');
const {
  e,
  formatNumber,
  nowDateTime,
  splitDnsBrand,
  hashPassword,
  normalizeWa62,
  makeSlug,
} = require('../lib/utils');

const COFFEE_VERIFY_URL = process.env.COFFEE_VERIFY_URL || 'https://info.kwhotspot.online/shop/coffee_check.php';
const COFFEE_MERCHANT = process.env.COFFEE_MERCHANT || 'KWHotspot';

async function fetchJson(url, timeoutMs = 12000) {
  const resp = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'DOiTWiFi-Register/2.4-node' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await resp.text();
  try {
    return { ok: true, code: resp.status, json: JSON.parse(text) };
  } catch {
    return { ok: false, code: resp.status, error: `Respons server pusat HTTP ${resp.status}` };
  }
}

async function createCoffeeOrder(req, draft) {
  const host = req.headers.host || 'localhost';
  const reqUrl = `${req.origin}/simple/register`;
  const clientIp =
    String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '')
      .split(',')[0]
      .trim();
  const brandLabel = `Daftar DOiTWiFi: ${draft.brand || 'WiFi'} (@${draft.username || '-'})`;
  const osLabel = `${os.platform()} / Node ${process.version}`;
  const hostName = os.hostname() || 'doitwifi-node';

  const params = new URLSearchParams({
    action: 'create',
    // Standard coffee_check.php metadata keys (info.kwhotspot.online)
    inst_host: host,
    inst_url: reqUrl,
    inst_type: brandLabel,
    inst_sw: `WA ${draft.wa || '-'}`,
    inst_os: osLabel,
    inst_hostname: hostName,
    inst_client_ip: clientIp,
    inst_php: `Node ${process.version}`,
    inst_app_ver: 'Daftar Layanan (Node.js)',
    // Legacy compatibility keys
    domain: host,
    url: reqUrl,
    srv_type: brandLabel,
    os: osLabel,
    php: `Node ${process.version}`,
    server: `WA ${draft.wa || '-'}`,
    hostname: hostName,
    app_ver: 'Daftar Layanan',
  });
  const sep = COFFEE_VERIFY_URL.includes('?') ? '&' : '?';
  const res = await fetchJson(`${COFFEE_VERIFY_URL}${sep}${params.toString()}`, 12000);
  if (!res.ok || !res.json || !res.json.ok) {
    throw new Error(res.json?.message || res.error || 'Gagal membuat QRIS Traktir Coffee dari info.kwhotspot.online.');
  }
  const j = res.json;
  const token = String(j.token || '').trim();
  const amount = Number(j.amount || 0);
  const qrString = String(j.qr_string || '').trim();
  const qrImage =
    String(j.qr_image || '').trim() ||
    (qrString ? `https://api.qrserver.com/v1/create-qr-code/?size=360x360&margin=10&data=${encodeURIComponent(qrString)}` : '');

  if (!token || amount <= 0 || (!qrString && !qrImage)) {
    throw new Error('Data QRIS dari server info.kwhotspot.online tidak lengkap.');
  }
  return {
    token,
    amount,
    qr_string: qrString,
    qr_image: qrImage,
    merchant: String(j.merchant_name || j.merchant || COFFEE_MERCHANT),
    provider: String(j.provider || 'QRIS'),
    expires_at: Number(j.expires_at || Math.floor(Date.now() / 1000) + 1800),
    paid: false,
  };
}

function finalizeRegistration(req, draft, coffee) {
  const db = store.app();
  const username = String(draft.username || '').trim();
  const brandRaw = String(draft.brand || '').trim();
  const brandPlain = brandRaw.replace(/@/g, '').trim() || username;
  if (!username || !draft.password_hash) throw new Error('Sesi pendaftaran tidak lengkap.');
  if (store.findUserByUsername(username)) throw new Error(`Username "${username}" sudah terdaftar.`);

  let slug = makeSlug(brandPlain);
  if (store.findRouterBySlug(slug)) slug += `-${crypto.randomInt(10, 99)}`;
  const wa62 = normalizeWa62(draft.wa || '');
  const tgToken = String(draft.tg_token || '').replace(/^bot/i, '').trim();
  const tgChatId = String(draft.tg_chat_id || '').trim();
  const email = String(draft.email || '').trim();

  db.exec('BEGIN IMMEDIATE');
  let newRouterId = 0;
  let newUserId = 0;
  try {
    const rInfo = db
      .prepare(
        `INSERT INTO mikrotik_devices
         (name, slug, host, port, username, password, hotspot_dns, mt_dns, acs_url, queue_parent, hotspot_profile, wa_admin, qris_static, notes, tg_bot_token, tg_chat_id, admin_email, is_active)
         VALUES (?, ?, '', 8728, 'admin', '', ?, 'hotspot.local', '', '', '', ?, '', ?, ?, ?, ?, 1)`
      )
      .run(
        brandPlain.slice(0, 80),
        slug,
        (brandRaw || brandPlain).slice(0, 80),
        wa62,
        `Daftar layanan via QRIS Rp ${formatNumber(coffee.amount)} (${nowDateTime()} WIB)`,
        tgToken,
        tgChatId,
        email
      );
    newRouterId = Number(rInfo.lastInsertRowid);

    const uInfo = db
      .prepare(
        `INSERT INTO users
         (username, password_hash, role, phone, email, telegram, chat_id, balance, is_active, router_id, is_superadmin, created_at)
         VALUES (?, ?, 'admin', ?, ?, ?, ?, 0, 1, ?, 0, ?)`
      )
      .run(username, draft.password_hash, draft.wa || '', email, tgChatId, tgChatId, newRouterId, nowDateTime());
    newUserId = Number(uInfo.lastInsertRowid);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }

  const newUser = store.findUserById(newUserId);
  req.regenerateSession();
  req.setAutoLogin(newUser);
  delete req.session.reg_draft;
  delete req.session.reg_coffee;

  const portalUrl = `${req.origin}/Tagihan/index.php?r=${encodeURIComponent(slug)}`;
  tgSendMessage(
    `🆕 <b>PENDAFTAR BARU DOiTWiFi</b>\n` +
      `🏷️ Brand: <b>${e(brandPlain)}</b> (<code>${e(slug)}</code>)\n` +
      `👤 Username: <code>${e(username)}</code>\n` +
      `📱 WA: <code>${e(draft.wa || '-')}</code>\n` +
      `☕ Aktivasi: <b>Rp ${formatNumber(coffee.amount)} (LUNAS)</b>\n` +
      `🔗 Portal: ${e(portalUrl)}`
  ).catch(() => {});

  return { router_id: newRouterId, user_id: newUserId, slug, redirect: '/simple/admin/settings?welcome=1' };
}

async function handleRegister(req, res) {
  const ajax = String(req.query.ajax || req.body.ajax || '').trim();
  const csrf = req.ensureCsrf('reg_csrf');

  if (ajax) {
    try {
      if (ajax === 'start_payment') {
        if (req.method !== 'POST') return res.json({ ok: false, message: 'Method POST diperlukan.' }, 405);
        const sentCsrf = String(req.body.csrf || req.headers['x-csrf-token'] || '');
        if (!req.verifyCsrf(sentCsrf, 'reg_csrf')) {
          return res.json({ ok: false, message: 'Sesi form kedaluwarsa. Muat ulang halaman.' }, 403);
        }

        const brand = String(req.body.brand || '').trim();
        const username = String(req.body.username || '').trim();
        const password = String(req.body.password || '');
        const passConf = String(req.body.password_confirm || '');
        const wa = String(req.body.wa || '').trim();
        const email = String(req.body.email || '').trim();
        const tgToken = String(req.body.tg_token || '').trim();
        const tgChatId = String(req.body.tg_chat_id || '').trim();

        if (!brand || brand.replace(/@/g, '').length < 2) return res.json({ ok: false, message: 'Nama Brand / Wi-Fi minimal 2 karakter.' }, 400);
        if (!/^[A-Za-z0-9_.-]{3,32}$/.test(username)) return res.json({ ok: false, message: 'Username harus 3–32 karakter (huruf, angka, ., _, -).' }, 400);
        if (password.length < 6) return res.json({ ok: false, message: 'Password minimal 6 karakter.' }, 400);
        if (password !== passConf) return res.json({ ok: false, message: 'Konfirmasi password tidak cocok.' }, 400);
        const waDigits = wa.replace(/\D+/g, '');
        if (waDigits.length < 9 || waDigits.length > 15) return res.json({ ok: false, message: 'Nomor WhatsApp tidak valid.' }, 400);
        if (store.findUserByUsername(username)) return res.json({ ok: false, message: `Username "${username}" sudah dipakai.` }, 409);

        const draft = {
          brand,
          username,
          password_hash: hashPassword(password),
          wa,
          email,
          tg_token: tgToken,
          tg_chat_id: tgChatId,
        };
        req.session.reg_draft = draft;
        const coffee = await createCoffeeOrder(req, draft);
        req.session.reg_coffee = coffee;

        return res.json({
          ok: true,
          amount: coffee.amount,
          merchant: coffee.merchant,
          qr_image: coffee.qr_image,
          qr_string: coffee.qr_string,
          expires_at: coffee.expires_at,
        });
      }

      if (ajax === 'coffee_refresh') {
        const draft = req.session.reg_draft;
        if (!draft || !draft.username) return res.json({ ok: false, message: 'Isi formulir pendaftaran terlebih dahulu.' }, 400);
        const coffee = await createCoffeeOrder(req, draft);
        req.session.reg_coffee = coffee;
        return res.json({ ok: true, amount: coffee.amount, merchant: coffee.merchant, qr_image: coffee.qr_image, qr_string: coffee.qr_string, expires_at: coffee.expires_at });
      }

      if (ajax === 'coffee_status') {
        const draft = req.session.reg_draft;
        const coffee = req.session.reg_coffee;
        if (!draft || !coffee || !coffee.token) return res.json({ ok: false, paid: false, message: 'Sesi pembayaran belum dibuat.' }, 400);
        const sep = COFFEE_VERIFY_URL.includes('?') ? '&' : '?';
        const q = new URLSearchParams({
          action: 'check',
          token: coffee.token,
          amount: String(coffee.amount || 0),
        });
        const r = await fetchJson(`${COFFEE_VERIFY_URL}${sep}${q.toString()}`, 10000);
        if (!r.ok || !r.json) return res.json({ ok: false, paid: false, message: r.error || 'Menunggu server info.kwhotspot.online...' });
        const j = r.json;
        const paid = j.paid === true || String(j.status || '').toLowerCase() === 'paid';
        const expired =
          String(j.status || '').toLowerCase() === 'expired' ||
          (typeof j.remaining === 'number' && j.remaining <= 0 && !paid);
        if (paid) {
          const out = finalizeRegistration(req, draft, coffee);
          return res.json({ ok: true, paid: true, ...out });
        }
        return res.json({
          ok: true,
          paid: false,
          expired,
          remaining: typeof j.remaining === 'number' ? j.remaining : Math.max(0, Number(coffee.expires_at || 0) - Math.floor(Date.now() / 1000)),
          status: expired ? 'expired' : (j.status || 'pending'),
          message: expired ? 'QRIS kedaluwarsa. Klik Nominal Baru.' : 'Menunggu pembayaran QRIS...',
        });
      }

      return res.json({ ok: false, message: 'Aksi tidak dikenal.' }, 400);
    } catch (err) {
      return res.json({ ok: false, message: err.message }, 500);
    }
  }

  const router = store.resolveActiveRouter(req);
  const brand = splitDnsBrand(router.hotspot_dns || router.name || 'DOiT@WiFi');
  const loginFavicon = store.getSetting('media_favicon', '');
  const loginLogo = store.getSetting('media_logo', '');
  const loginBg = store.getSetting('media_login_bg', '');

  res.html(`<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Daftar Layanan — ${e(brand.brandName)}</title>
  ${loginFavicon ? `<link rel="icon" href="${e(loginFavicon)}">` : ''}
  <link rel="stylesheet" href="/assets/backend/css/themes.css">
  <link rel="stylesheet" href="/assets/backend/css/panel.css">
  <script src="/assets/backend/js/theme.js"></script>
  <style>
    body.login-page {
      background: var(--th-bg) !important;
      color: var(--th-text) !important;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px 14px;
      margin: 0;
      box-sizing: border-box;
    }
    ${loginBg ? `body.login-page { background: linear-gradient(rgba(15,23,42,.68), rgba(15,23,42,.78)), url('${e(loginBg)}') center/cover no-repeat fixed !important; }` : ''}
    .reg-card {
      width: 100%;
      max-width: 460px;
      background: var(--th-card) !important;
      border: 1px solid var(--th-border) !important;
      color: var(--th-text) !important;
      border-radius: 18px;
      padding: 26px 24px;
      box-shadow: var(--th-shadow) !important;
      box-sizing: border-box;
    }
    .reg-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
    @media (max-width: 520px) { .reg-grid { grid-template-columns: 1fr; gap: 0; } }
    .reg-card .login-field { margin-bottom: 14px; }
    .reg-card label {
      color: var(--th-muted) !important;
      font-size: 12px;
      font-weight: 700;
      display: block;
      margin-bottom: 6px;
    }
    .reg-card .login-input {
      width: 100%;
      box-sizing: border-box;
      padding: 10px 13px !important;
      border-radius: 10px;
      font-size: 13.5px;
      background: var(--th-card2) !important;
      border: 1px solid var(--th-border) !important;
      color: var(--th-text) !important;
      outline: none;
      transition: border-color .15s, box-shadow .15s;
    }
    .reg-card .login-input:focus {
      border-color: var(--th-accent) !important;
      box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.15);
    }
    .reg-card .login-input::placeholder { color: var(--th-muted); opacity: 0.65; }
    .reg-card .btn-login {
      width: 100%;
      padding: 12px 16px;
      border-radius: 11px;
      border: none;
      background: linear-gradient(135deg, #f59e0b, #d97706);
      color: #fff !important;
      font-size: 14px;
      font-weight: 700;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      box-shadow: 0 4px 14px rgba(245, 158, 11, 0.3);
      transition: opacity .15s, transform .1s;
    }
    .reg-card .btn-login:hover { opacity: 0.94; }
    .reg-card .btn-login:active { transform: scale(0.99); }
    .reg-card .btn-login:disabled { opacity: 0.6; cursor: not-allowed; }
    .reg-opt {
      margin: 4px 0 14px;
      border: 1px dashed var(--th-border);
      border-radius: 12px;
      padding: 10px 12px;
      background: var(--th-card2);
    }
    .reg-opt summary {
      cursor: pointer;
      font-size: 12.5px;
      font-weight: 700;
      color: var(--th-muted);
      user-select: none;
      list-style: none;
    }
    .reg-opt[open] summary { margin-bottom: 12px; color: var(--th-text); }
    .reg-card .login-reset-link {
      background: none;
      border: none;
      padding: 6px 10px;
      font-size: 12.5px;
      font-weight: 600;
      cursor: pointer;
      color: var(--th-muted) !important;
    }
    .reg-card .login-reset-link:hover { color: var(--th-text) !important; }
    .qr-stage { text-align: center; padding: 16px; background: var(--th-card2) !important; border: 1px solid var(--th-border) !important; border-radius: 14px; color: var(--th-text) !important; }
    .qr-stage img { max-width: 240px; width: 100%; border-radius: 12px; background: #fff; padding: 8px; }
    .qr-amt { font-size: 24px; font-weight: 900; color: var(--th-accent) !important; margin: 8px 0 4px; }
  </style>
</head>
<body class="login-page">
  <main class="reg-card">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
      <a href="/simple/login" style="font-size:12.5px;font-weight:700;color:var(--th-muted);text-decoration:none;">← Kembali ke Login</a>
      <div data-theme-mount></div>
    </div>

    <div class="login-brand" style="margin-bottom:16px;">
      <div class="logo-badge" aria-hidden="true">
        ${loginLogo ? `<img src="${e(loginLogo)}" style="width:36px;height:36px;object-fit:contain;border-radius:8px;">` : '☕'}
      </div>
      <h1><span style="color:#ff5b36;">${e(brand.dn)}</span><span style="color:#facc15;">${e(brand.ns)}</span></h1>
      <p style="color:var(--th-muted);">Daftar Layanan Multi-Router &amp; Panel ISP Mandiri</p>
    </div>

    <div id="regErr" class="login-err" style="display:none;margin-bottom:12px;"></div>

    <form id="regForm">
      <div class="login-field">
        <label>Nama Brand Wi-Fi (gunakan @ untuk 2 warna, mis. DOiT@WiFi)</label>
        <input class="login-input" name="brand" required placeholder="Contoh: Berkah@WiFi">
      </div>
      <div class="reg-grid">
        <div class="login-field">
          <label>Username Admin</label>
          <input class="login-input" name="username" required placeholder="min. 3 karakter">
        </div>
        <div class="login-field">
          <label>Nomor WhatsApp</label>
          <input class="login-input" name="wa" required placeholder="0812xxxxxxxx">
        </div>
      </div>
      <div class="reg-grid">
        <div class="login-field">
          <label>Password (min. 6 karakter)</label>
          <input type="password" class="login-input" name="password" required placeholder="••••••">
        </div>
        <div class="login-field">
          <label>Konfirmasi Password</label>
          <input type="password" class="login-input" name="password_confirm" required placeholder="••••••">
        </div>
      </div>
      <details class="reg-opt">
        <summary>⚙️ Pengaturan Opsional (Email &amp; Bot Telegram)</summary>
        <div class="login-field">
          <label>Email</label>
          <input type="email" class="login-input" name="email" placeholder="nama@domain.com">
        </div>
        <div class="reg-grid">
          <div class="login-field" style="margin-bottom:0;">
            <label>Token Bot Telegram</label>
            <input class="login-input" name="tg_token" placeholder="123456:ABC...">
          </div>
          <div class="login-field" style="margin-bottom:0;">
            <label>Chat ID Telegram</label>
            <input class="login-input" name="tg_chat_id" placeholder="123456789">
          </div>
        </div>
      </details>
      <button type="submit" id="regSubmit" class="btn-login" style="margin-top:8px;">☕ Lanjut Aktivasi QRIS</button>
    </form>

    <div id="qrStage" class="qr-stage" style="display:none;">
      <div style="font-size:13px;font-weight:800;margin-bottom:4px;">☕ Traktir Coffee — Scan QRIS Aktivasi</div>
      <div style="font-size:11.5px;color:var(--th-muted);margin-bottom:8px;">Diproses otomatis melalui <b>info.kwhotspot.online</b> · <span id="qrMerchant">${e(COFFEE_MERCHANT)}</span></div>
      <img id="qrImg" src="" alt="QRIS Aktivasi">
      <div class="qr-amt" id="qrAmt">Rp 0</div>
      <div style="font-size:12px;color:var(--th-muted);margin-bottom:10px;">Bayar tepat sesuai nominal unik di atas · Status dicek otomatis</div>
      <div id="qrStatus" style="font-size:12.5px;font-weight:700;color:var(--th-accent);margin-bottom:12px;">🔄 Menunggu pembayaran...</div>
      <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">
        <button type="button" class="btn-login" style="width:auto;padding:8px 14px;font-size:12.5px;" onclick="checkNow()">🔄 Cek Status</button>
        <button type="button" class="login-reset-link" onclick="refreshCoffee()">♻️ Nominal Baru</button>
        <button type="button" class="login-reset-link" onclick="location.reload()">Ulangi Form</button>
      </div>
    </div>
  </main>

  <script>
    const REG_CSRF = ${JSON.stringify(csrf)};
    let pollTmr = null;
    function showErr(m) { var el = document.getElementById('regErr'); el.textContent = '⚠️ ' + m; el.style.display = m ? 'flex' : 'none'; }

    document.getElementById('regForm').addEventListener('submit', function(ev) {
      ev.preventDefault();
      showErr('');
      var btn = document.getElementById('regSubmit');
      btn.disabled = true; btn.textContent = 'Membuat QRIS...';
      var fd = new FormData(this);
      var obj = { ajax: 'start_payment', csrf: REG_CSRF };
      fd.forEach((v, k) => obj[k] = v);
      fetch('/simple/register?ajax=start_payment', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) })
        .then(r => r.json()).then(d => {
          btn.disabled = false; btn.textContent = '☕ Lanjut Aktivasi QRIS';
          if (!d.ok) return showErr(d.message || 'Gagal memproses pendaftaran.');
          document.getElementById('regForm').style.display = 'none';
          document.getElementById('qrStage').style.display = 'block';
          document.getElementById('qrImg').src = d.qr_image;
          document.getElementById('qrAmt').textContent = 'Rp ' + Number(d.amount || 0).toLocaleString('id-ID');
          if (d.merchant) document.getElementById('qrMerchant').textContent = d.merchant;
          clearInterval(pollTmr);
          pollTmr = setInterval(checkNow, 4000);
        }).catch(() => { btn.disabled = false; btn.textContent = '☕ Lanjut Aktivasi QRIS'; showErr('Koneksi ke info.kwhotspot.online bermasalah.'); });
    });

    function refreshCoffee() {
      document.getElementById('qrStatus').textContent = '⏳ Membuat nominal QRIS baru...';
      fetch('/simple/register?ajax=coffee_refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ajax: 'coffee_refresh' }) })
        .then(r => r.json()).then(d => {
          if (!d.ok) { document.getElementById('qrStatus').textContent = '⚠️ ' + (d.message || 'Gagal'); return; }
          document.getElementById('qrImg').src = d.qr_image;
          document.getElementById('qrAmt').textContent = 'Rp ' + Number(d.amount || 0).toLocaleString('id-ID');
          if (d.merchant) document.getElementById('qrMerchant').textContent = d.merchant;
          document.getElementById('qrStatus').textContent = '🔄 Menunggu pembayaran...';
          clearInterval(pollTmr);
          pollTmr = setInterval(checkNow, 4000);
        }).catch(() => { document.getElementById('qrStatus').textContent = '⚠️ Gagal terhubung ke info.kwhotspot.online'; });
    }

    function checkNow() {
      fetch('/simple/register?ajax=coffee_status', { cache: 'no-store' })
        .then(r => r.json()).then(d => {
          if (d && d.paid && d.redirect) {
            clearInterval(pollTmr);
            document.getElementById('qrStatus').textContent = '✅ Pembayaran diterima! Mengalihkan ke Pengaturan...';
            location.href = d.redirect;
          } else if (d && d.expired) {
            clearInterval(pollTmr);
            document.getElementById('qrStatus').textContent = '⌛ QRIS kedaluwarsa. Klik Nominal Baru.';
          }
        }).catch(() => {});
    }
  </script>
</body>
</html>`);
}

function registerServiceRoutes(router) {
  router.all('/simple/register', handleRegister);
}

module.exports = { registerServiceRoutes };
