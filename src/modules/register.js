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

  if (req.session && String(req.session.role || '').toLowerCase() === 'admin' && !req.query.new) {
    return res.redirect('/simple/admin');
  }

  const router = store.resolveActiveRouter(req);
  const brand = splitDnsBrand(router.hotspot_dns || router.name || 'DOiT@WiFi');
  const loginFavicon = store.getSetting('media_favicon', '');
  const savedDraft = (req.session && typeof req.session.reg_draft === 'object' && req.session.reg_draft) || {};

  res.html(`<!DOCTYPE html>
<html lang="id" data-default-theme="dark">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
  <meta name="robots" content="noindex, nofollow">
  <title>Daftar layanan DOiTWiFi — ${e(brand.brandName)}</title>
  ${loginFavicon ? `<link rel="icon" href="${e(loginFavicon)}">` : ''}
  <link rel="stylesheet" href="/assets/backend/css/themes.css">
  <script src="/assets/backend/js/theme.js"></script>
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
      background: var(--th-bg);
      color: var(--th-text);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 18px 14px 32px;
      transition: background .2s, color .2s;
    }
    .reg-card {
      width: 100%;
      max-width: 520px;
      background: var(--th-card);
      border: 1px solid var(--th-border);
      border-radius: 20px;
      box-shadow: var(--th-shadow);
      overflow: hidden;
      position: relative;
    }
    .reg-head {
      padding: 18px 22px 14px;
      text-align: center;
      background: var(--th-head);
      border-bottom: 1px solid var(--th-border);
      position: relative;
    }
    .reg-theme-slot { position: absolute; top: 12px; right: 12px; }
    .reg-badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 12px;
      border-radius: 999px;
      background: rgba(37, 99, 235, 0.14);
      border: 1px solid rgba(59, 130, 246, 0.35);
      color: var(--th-accent);
      font-size: 11.5px;
      font-weight: 800;
      margin-bottom: 8px;
    }
    .reg-head h1 { margin: 0; font-size: 23px; font-weight: 900; letter-spacing: -.3px; }
    .reg-head p { margin: 4px 0 0; font-size: 12px; color: var(--th-muted); }

    .reg-steps {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
      padding: 10px 22px;
      background: var(--th-card2);
      border-bottom: 1px solid var(--th-border);
    }
    .reg-step {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 10px;
      border-radius: 9px;
      font-size: 12px;
      font-weight: 700;
      color: var(--th-muted);
      border: 1px solid transparent;
    }
    .reg-step.active { color: var(--th-text); background: var(--th-card); border-color: var(--th-accent); }
    .reg-step.done   { color: #16a34a; border-color: rgba(22, 163, 74, .45); }
    .reg-step-num {
      width: 21px; height: 21px; border-radius: 50%;
      display: inline-flex; align-items: center; justify-content: center;
      background: var(--th-border); font-size: 11px; font-weight: 800; flex-shrink: 0;
    }
    .reg-step.active .reg-step-num { background: var(--th-accent); color: #fff; }
    .reg-step.done .reg-step-num   { background: #16a34a; color: #fff; }

    .reg-body { padding: 18px 22px 22px; }
    .reg-alert { display: none; padding: 10px 12px; border-radius: 10px; font-size: 12.5px; font-weight: 600; margin-bottom: 12px; }
    .reg-alert.err { display: block; background: rgba(220, 38, 38, .12); border: 1px solid rgba(239, 68, 68, .4); color: #ef4444; }
    .reg-alert.ok  { display: block; background: rgba(22, 163, 74, .12); border: 1px solid rgba(34, 197, 94, .4); color: #16a34a; }

    .reg-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 11px; }
    .reg-fg { display: flex; flex-direction: column; gap: 4px; }
    .reg-fg.full { grid-column: 1 / -1; }
    .reg-fg label { font-size: 11.5px; font-weight: 700; color: var(--th-muted); }
    .reg-input {
      width: 100%; padding: 9.5px 11px; border-radius: 10px;
      border: 1px solid var(--th-border); background: var(--th-card2);
      color: var(--th-text); font-size: 13.5px; outline: none;
    }
    .reg-input:focus { border-color: var(--th-accent); background: var(--th-card); }
    .reg-input::placeholder { color: var(--th-muted); opacity: .75; }

    .reg-sec {
      margin-top: 12px; padding: 11px 12px; border-radius: 11px;
      background: var(--th-card2); border: 1px solid var(--th-border);
    }
    .reg-sec-title { font-size: 12px; font-weight: 800; color: var(--th-accent); margin-bottom: 8px; }
    .reg-hint { font-size: 11px; color: var(--th-muted); margin-top: 5px; line-height: 1.4; }

    .reg-btn {
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      padding: 10.5px 15px; border: 0; border-radius: 10px;
      font-size: 13.5px; font-weight: 800; cursor: pointer; text-decoration: none;
    }
    .reg-btn:disabled { opacity: .6; cursor: not-allowed; }
    .reg-btn-pri {
      width: 100%; margin-top: 14px; color: #fff;
      background: linear-gradient(135deg, var(--th-accent), var(--th-accent2));
    }
    .reg-btn-soft {
      background: var(--th-card2); color: var(--th-text);
      border: 1px solid var(--th-border); font-size: 12px; padding: 8px 11px;
    }

    .qr-panel { display: none; text-align: center; }
    .qr-panel.show { display: block; }
    .qr-amt-box {
      background: rgba(245, 158, 11, .14); border: 1px solid rgba(245, 158, 11, .45);
      border-radius: 12px; padding: 11px 14px; margin: 10px 0 12px;
    }
    .qr-amt-lbl { font-size: 11px; text-transform: uppercase; letter-spacing: .6px; color: #f59e0b; font-weight: 800; }
    .qr-amt-val { font-size: 26px; font-weight: 900; margin: 2px 0; }
    .qr-img-card {
      background: #fff; color: #0f172a; display: inline-block;
      padding: 12px 14px; border-radius: 14px; border: 1px solid #e2e8f0; margin-bottom: 10px;
    }
    .qr-img-card .m-title { font-size: 12px; font-weight: 800; color: #334155; margin-bottom: 6px; }
    .qr-img-card img { width: 220px; height: 220px; display: block; border-radius: 8px; }
    .qr-status-pill {
      display: inline-flex; align-items: center; gap: 6px; padding: 5px 12px;
      border-radius: 999px; font-size: 12px; font-weight: 700;
      background: rgba(245, 158, 11, .15); border: 1px solid rgba(245, 158, 11, .45);
      color: #d97706; margin-bottom: 10px;
    }
    .qr-status-pill.paid { background: rgba(22, 163, 74, .18); border-color: rgba(34, 197, 94, .5); color: #16a34a; }
    .qr-acts { display: flex; flex-wrap: wrap; justify-content: center; gap: 7px; margin-top: 6px; }

    .reg-foot {
      padding: 12px 22px; text-align: center; border-top: 1px solid var(--th-border);
      font-size: 12.5px; color: var(--th-muted);
    }
    .reg-foot a { color: var(--th-accent); font-weight: 700; text-decoration: none; }

    @media (max-width: 540px) {
      .reg-grid { grid-template-columns: 1fr; }
      .reg-body { padding: 14px 16px 18px; }
      .reg-theme-slot { position: static; margin-bottom: 8px; display: flex; justify-content: center; }
    }
  </style>
</head>
<body>

<main class="reg-card">
  <div class="reg-head">
    <div class="reg-theme-slot" data-theme-mount></div>
    <div class="reg-badge">☕ Daftar layanan DOiTWiFi</div>
    <h1>
      <span style="color:#ff5b36;">${e(brand.dn)}</span><span style="color:#facc15;">${e(brand.ns)}</span>
    </h1>
    <p>Daftar akun &amp; router Anda — otomatis aktif dan masuk Pengaturan setelah QRIS lunas.</p>
  </div>

  <div class="reg-steps">
    <div class="reg-step active" id="stInd1"><span class="reg-step-num">1</span><span>Data Akun</span></div>
    <div class="reg-step" id="stInd2"><span class="reg-step-num">2</span><span>Aktivasi QRIS</span></div>
  </div>

  <div class="reg-body">
    <div id="regAlert" class="reg-alert"></div>

    <form id="regForm" autocomplete="off">
      <input type="hidden" name="csrf" value="${e(csrf)}">

      <div class="reg-grid">
        <div class="reg-fg full">
          <label for="fBrand">Nama Brand / Wi-Fi * <small>(pakai @ untuk 2 warna, mis. Josjis@WiFi)</small></label>
          <input type="text" id="fBrand" name="brand" class="reg-input" required placeholder="Contoh: Josjis@WiFi" value="${e(savedDraft.brand || '')}">
        </div>

        <div class="reg-fg">
          <label for="fUser">Username Login *</label>
          <input type="text" id="fUser" name="username" class="reg-input" required minlength="3" maxlength="32" placeholder="Contoh: bejo" value="${e(savedDraft.username || '')}">
        </div>

        <div class="reg-fg">
          <label for="fWa">Nomor WhatsApp *</label>
          <input type="tel" id="fWa" name="wa" class="reg-input" required placeholder="0812xxxxxxxx" value="${e(savedDraft.wa || '')}">
        </div>

        <div class="reg-fg">
          <label for="fPass">Password * <small>(min. 6)</small></label>
          <input type="password" id="fPass" name="password" class="reg-input" required minlength="6" autocomplete="new-password" placeholder="Masukkan password">
        </div>

        <div class="reg-fg">
          <label for="fPass2">Konfirmasi Password *</label>
          <input type="password" id="fPass2" name="password_confirm" class="reg-input" required minlength="6" autocomplete="new-password" placeholder="Ulangi password">
        </div>

        <div class="reg-fg full">
          <label for="fEmail">Email <small>(opsional — notifikasi akun)</small></label>
          <input type="email" id="fEmail" name="email" class="reg-input" placeholder="nama@email.com" value="${e(savedDraft.email || '')}">
        </div>
      </div>

      <div class="reg-sec">
        <div class="reg-sec-title">✈️ Bot Telegram <small style="color:var(--th-muted);font-weight:500;">(otomatis masuk Pengaturan &amp; kirim notifikasi)</small></div>
        <div class="reg-grid">
          <div class="reg-fg">
            <label for="fTgTok">Bot Token <small>(@BotFather)</small></label>
            <input type="text" id="fTgTok" name="tg_token" class="reg-input" placeholder="123456789:AAH..." value="${e(savedDraft.tg_token || '')}">
          </div>
          <div class="reg-fg">
            <label for="fTgCid">Chat ID <small>(@userinfobot)</small></label>
            <input type="text" id="fTgCid" name="tg_chat_id" class="reg-input" placeholder="123456789" value="${e(savedDraft.tg_chat_id || '')}">
          </div>
        </div>
        <div class="reg-hint">Token &amp; Chat ID otomatis tersimpan ke Setting dan langsung mengirim notifikasi saat aktivasi lunas.</div>
      </div>

      <button type="submit" id="btnNextQris" class="reg-btn reg-btn-pri">☕ Lanjut Aktivasi QRIS →</button>
    </form>

    <div id="qrPanel" class="qr-panel">
      <div style="font-size:12.5px;color:var(--th-muted);margin-bottom:6px;">
        Scan QRIS sesuai nominal unik. Setelah lunas, akun otomatis aktif &amp; langsung masuk ke <b>Pengaturan MikroTik</b>.
      </div>
      <div class="qr-amt-box">
        <div class="qr-amt-lbl">Nominal Aktivasi Unik</div>
        <div class="qr-amt-val" id="qrAmountText">Rp -</div>
        <div style="font-size:11px;color:var(--th-muted);">Terverifikasi otomatis secara real-time</div>
      </div>
      <div class="qr-img-card">
        <div class="m-title" id="qrMerchantText">QRIS · ${e(COFFEE_MERCHANT)}</div>
        <img id="qrImgEl" src="" alt="QRIS Aktivasi">
      </div>
      <div><span class="qr-status-pill" id="qrStatusPill">⏳ Menunggu pembayaran QRIS...</span></div>
      <div class="qr-acts">
        <button type="button" class="reg-btn reg-btn-soft" onclick="copyNominal()">📋 Salin</button>
        <button type="button" class="reg-btn reg-btn-soft" onclick="checkPaymentNow(true)">🔍 Cek Bayar</button>
        <button type="button" class="reg-btn reg-btn-soft" onclick="refreshNominal()">🔄 Nominal Baru</button>
        <button type="button" class="reg-btn reg-btn-soft" onclick="backToForm()">← Ubah Data</button>
      </div>
    </div>
  </div>

  <div class="reg-foot">
    Sudah punya akun? <a href="/simple/login">Masuk ke Panel Login →</a>
  </div>
</main>

<script>
const REG_URL  = '/simple/register';
const REG_CSRF = ${JSON.stringify(csrf)};
let currentAmount = 0;
let pollTimer = null;
let isFinalizing = false;

function showAlert(msg, type = 'err') {
  const el = document.getElementById('regAlert');
  el.className = 'reg-alert ' + (type === 'ok' ? 'ok' : 'err');
  el.textContent = msg;
}
function clearAlert() {
  const el = document.getElementById('regAlert');
  el.className = 'reg-alert';
  el.textContent = '';
}
function fmtRp(n) {
  return 'Rp ' + Number(n || 0).toLocaleString('id-ID');
}
function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}
function showStep(step) {
  const form = document.getElementById('regForm');
  const qr   = document.getElementById('qrPanel');
  const s1   = document.getElementById('stInd1');
  const s2   = document.getElementById('stInd2');
  if (step === 2) {
    form.style.display = 'none';
    qr.classList.add('show');
    s1.className = 'reg-step done';
    s2.className = 'reg-step active';
  } else {
    form.style.display = 'block';
    qr.classList.remove('show');
    s1.className = 'reg-step active';
    s2.className = 'reg-step';
    stopPolling();
  }
}
function renderCoffee(data) {
  currentAmount = Number(data.amount || 0);
  document.getElementById('qrAmountText').textContent = fmtRp(currentAmount);
  document.getElementById('qrMerchantText').textContent = 'QRIS · ' + (data.merchant || 'KWHotspot');
  document.getElementById('qrImgEl').src = data.qr_image || '';
  const pill = document.getElementById('qrStatusPill');
  pill.className = 'qr-status-pill';
  pill.textContent = '⏳ Menunggu pembayaran QRIS...';
}
function startPolling() {
  stopPolling();
  pollTimer = setInterval(() => checkPaymentNow(false), 3000);
}
async function checkPaymentNow(manual = false) {
  if (isFinalizing) return;
  const pill = document.getElementById('qrStatusPill');
  if (manual) pill.textContent = '🔍 Memeriksa status pembayaran...';
  try {
    const res = await fetch(REG_URL + '?ajax=coffee_status', { cache: 'no-store' });
    const d   = await res.json();
    if (d.paid) {
      isFinalizing = true;
      stopPolling();
      pill.className = 'qr-status-pill paid';
      pill.textContent = '✅ LUNAS! Mengaktifkan akun...';
      showAlert(d.message || 'Pembayaran berhasil! Mengalihkan ke Pengaturan...', 'ok');
      setTimeout(() => { window.location.href = d.redirect || '/simple/admin/settings?welcome=1'; }, 800);
      return;
    }
    if (d.expired) {
      stopPolling();
      pill.textContent = '⏰ QRIS kedaluwarsa — klik Nominal Baru';
      showAlert(d.message || 'QRIS kedaluwarsa.', 'err');
      return;
    }
    if (manual) pill.textContent = '⏳ Belum terdeteksi masuk. Coba beberapa detik lagi...';
  } catch (_) {
    if (manual) pill.textContent = '⚠️ Gangguan jaringan saat cek status';
  }
}
async function refreshNominal() {
  clearAlert();
  document.getElementById('qrStatusPill').textContent = '🔄 Membuat nominal baru...';
  try {
    const res = await fetch(REG_URL + '?ajax=coffee_refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': REG_CSRF },
      body: JSON.stringify({ csrf: REG_CSRF })
    });
    const d = await res.json();
    if (!res.ok || !d.ok) { showAlert(d.message || 'Gagal membuat nominal baru.'); return; }
    renderCoffee(d);
    startPolling();
  } catch (err) {
    showAlert('Gagal menghubungi server: ' + err.message);
  }
}
function copyNominal() {
  if (!currentAmount) return;
  const txt = String(currentAmount);
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(txt).then(() => showAlert('Nominal ' + fmtRp(currentAmount) + ' disalin!', 'ok'));
  } else {
    const ta = document.createElement('textarea');
    ta.value = txt; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
    showAlert('Nominal ' + fmtRp(currentAmount) + ' disalin!', 'ok');
  }
}
function backToForm() { clearAlert(); showStep(1); }

document.getElementById('regForm').addEventListener('submit', async function (e) {
  e.preventDefault();
  clearAlert();
  const btn = document.getElementById('btnNextQris');
  const payload = Object.fromEntries(new FormData(this).entries());
  if (payload.password !== payload.password_confirm) {
    showAlert('Konfirmasi password tidak cocok.');
    return;
  }
  btn.disabled = true;
  btn.textContent = '⏳ Menyiapkan QRIS...';
  try {
    const res = await fetch(REG_URL + '?ajax=start_payment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': REG_CSRF },
      body: JSON.stringify(payload)
    });
    const d = await res.json();
    if (!res.ok || !d.ok) { showAlert(d.message || 'Pendaftaran gagal diproses.'); return; }
    renderCoffee(d);
    showStep(2);
    startPolling();
  } catch (err) {
    showAlert('Gagal terhubung ke server: ' + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '☕ Lanjut Aktivasi QRIS →';
  }
});
</script>
</body>
</html>`);
}

function registerServiceRoutes(router) {
  router.all('/simple/register', handleRegister);
}

module.exports = { registerServiceRoutes };
