'use strict';

/**
 * Traktir Coffee — Server Pusat (info.kwhotspot.online)
 * Port 1:1 dari shop/coffee_check.php:
 *   GET/POST /shop/coffee_check.php?action=ping|create|check
 *   Library: recordIncomingPayment() dipanggil dari PayHook webhook saat mutasi tidak cocok dengan order.
 *
 * Tabel coffee_activations & coffee_payments disimpan di storage/order.sqlite.
 * QRIS statis dibaca dari app_settings.qris_static_string pada server ini.
 */

const crypto = require('node:crypto');
const store = require('../lib/db');
const { makeDynamicQris } = require('../lib/qris');
const { loadTelegramConfig, tgRequest } = require('../lib/telegram');
const { e, formatNumber, nowDateTime } = require('../lib/utils');

const CERT_SECRET = 'DOiTWiFi-COFFEE-CERT-v2|info.kwhotspot.online';
let tablesReady = false;

function odb() {
  return store.orders();
}

function ensureTables() {
  if (tablesReady) return odb();
  const db = odb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS coffee_activations (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      token           TEXT NOT NULL UNIQUE,
      merchant_name   TEXT NOT NULL DEFAULT '',
      amount          INTEGER NOT NULL,
      qr_string       TEXT NOT NULL DEFAULT '',
      status          TEXT NOT NULL DEFAULT 'pending',
      source_ip       TEXT NOT NULL DEFAULT '',
      payer_info      TEXT NOT NULL DEFAULT '',
      meta_json       TEXT NOT NULL DEFAULT '{}',
      tg_pending_msgs TEXT NOT NULL DEFAULT '',
      tg_notified     INTEGER NOT NULL DEFAULT 0,
      expires_at      INTEGER NOT NULL DEFAULT 0,
      created_at      DATETIME NOT NULL,
      paid_at         DATETIME DEFAULT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_coffee_act_status_amt ON coffee_activations(status, amount, expires_at);
    CREATE TABLE IF NOT EXISTS coffee_payments (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      amount      INTEGER NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      raw_payload TEXT NOT NULL DEFAULT '',
      matched     INTEGER NOT NULL DEFAULT 0,
      received_ts INTEGER NOT NULL DEFAULT 0,
      created_at  DATETIME NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_coffee_pay_amt_ts ON coffee_payments(amount, received_ts DESC);
  `);
  tablesReady = true;
  return db;
}

function randInt(min, max) {
  return crypto.randomInt(min, max + 1);
}

function extractMerchantName(qris, fallback = 'KWHotspot') {
  let i = 0;
  const len = qris.length;
  while (i + 4 <= len) {
    const tag = qris.slice(i, i + 2);
    const valLen = qris.slice(i + 2, i + 4);
    if (!/^\d{2}$/.test(valLen)) break;
    const n = Number(valLen);
    const val = qris.slice(i + 4, i + 4 + n);
    if (tag === '59') return val.trim() || fallback;
    i += 4 + n;
  }
  return fallback;
}

function detectProvider(qris) {
  const up = qris.toUpperCase();
  const map = [
    [['GO-JEK', 'GOPAY'], 'GoPay'], [['DANA'], 'DANA'], [['OVO'], 'OVO'], [['SHOPEE'], 'ShopeePay'],
    [['LINKAJA'], 'LinkAja'], [['BRI'], 'BRI'], [['BCA'], 'BCA'], [['MANDIRI'], 'Mandiri'],
  ];
  for (const [keys, name] of map) if (keys.some((k) => up.includes(k))) return name;
  return 'QRIS';
}

function loadQrisConfig() {
  let qrisStatic = store.getSetting('qris_static_string', '').trim();
  let merchant = (store.getSetting('merchant_name', '') || store.getSetting('brand_name', '') || 'KWHotspot')
    .replace(/@/g, '')
    .trim() || 'KWHotspot';
  let provider = 'QRIS';
  if (qrisStatic) {
    merchant = extractMerchantName(qrisStatic, merchant);
    provider = detectProvider(qrisStatic);
  }
  const minAmt = Math.max(1000, Number(store.getSetting('coffee_min_amount', '20000')) || 20000);
  const maxAmt = Math.max(minAmt, Number(store.getSetting('coffee_max_amount', '50000')) || 50000);
  const ttl = Math.max(300, Number(store.getSetting('coffee_ttl_seconds', '1800')) || 1800);
  return { qris_static: qrisStatic, merchant_name: merchant, provider, min_amount: minAmt, max_amount: maxAmt, ttl_seconds: ttl };
}

function signCertificate(token, amount, paidAt) {
  return crypto.createHmac('sha256', CERT_SECRET).update(`${token}|${amount}|${paidAt}`).digest('hex');
}

function publicIp(req) {
  const cands = [
    req.headers['cf-connecting-ip'],
    String(req.headers['x-forwarded-for'] || '').split(',')[0].trim(),
    req.headers['x-real-ip'],
    req.clientIp,
  ];
  for (const c of cands) {
    const ip = String(c || '').trim().replace(/^::ffff:/, '');
    if (ip) return ip;
  }
  return '';
}

function isPrivateIp(ip) {
  return (
    !ip ||
    /^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|::1|fc|fd|fe80)/i.test(ip)
  );
}

async function lookupGeo(req, ip) {
  const out = { location: '', isp: '', country: '' };
  const cfCountry = String(req.headers['cf-ipcountry'] || '').trim();
  const cfCity = String(req.headers['cf-ipcity'] || '').trim();
  const cfRegion = String(req.headers['cf-region'] || '').trim();
  if (cfCity || cfRegion || cfCountry) {
    out.location = [cfCity, cfRegion, cfCountry].filter(Boolean).join(', ');
    out.country = cfCountry;
  }
  if (isPrivateIp(ip)) {
    if (!out.location) out.location = 'Jaringan Lokal / Private IP';
    return out;
  }
  try {
    const r = await fetch(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,country,regionName,city,isp,org`, {
      headers: { Accept: 'application/json', 'User-Agent': 'DOiTWiFi-Geo/1.0' },
      signal: AbortSignal.timeout(2500),
    });
    const g = await r.json();
    if (g && g.status === 'success') {
      const parts = [g.city, g.regionName, g.country].map((s) => String(s || '').trim()).filter(Boolean);
      if (parts.length) out.location = parts.join(', ');
      const isp = String(g.isp || '').trim();
      const org = String(g.org || '').trim();
      out.isp = org && isp && org.toLowerCase() !== isp.toLowerCase() ? `${isp} (${org})` : isp || org;
      out.country = String(g.country || cfCountry || '').trim();
    }
  } catch {}
  if (!out.location) out.location = 'Tidak terdeteksi';
  return out;
}

async function tgSendAll(html) {
  const cfg = loadTelegramConfig();
  if (!cfg.token) return [];
  const targets = [cfg.chatId, ...cfg.extraChatIds].filter((v, i, a) => v && a.indexOf(v) === i);
  const sent = [];
  for (const chatId of targets) {
    // keep:true → jangan ikut auto-clean 15 menit; pending dihapus manual saat lunas
    const res = await tgRequest(
      'sendMessage',
      { chat_id: chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true },
      cfg,
      10000,
      { keep: true }
    );
    if (res && res.ok && res.result?.message_id) {
      sent.push({ chat_id: String(res.result.chat?.id || chatId), message_id: Number(res.result.message_id) });
    }
  }
  return sent;
}

async function tgDeleteMessages(json) {
  const cfg = loadTelegramConfig();
  if (!cfg.token || !json) return;
  let items;
  try { items = JSON.parse(json); } catch { return; }
  if (!Array.isArray(items)) return;
  for (const it of items) {
    if (it && it.chat_id && it.message_id) {
      await tgRequest('deleteMessage', { chat_id: it.chat_id, message_id: it.message_id }, cfg, 6000, { keep: true });
    }
  }
}

function metaLines(meta, sourceIp = '') {
  const pubIp = String(meta.public_ip || sourceIp || '').trim();
  const srvIp = String(meta.inst_srv_ip || '').trim();
  const cliIp = String(meta.inst_client_ip || '').trim();
  const domain = String(meta.inst_url || meta.inst_host || '').trim();
  const srvType = String(meta.inst_type || '').trim();
  const srvSw = String(meta.inst_sw || '').trim();
  const srvOs = String(meta.inst_os || '').trim();
  const hostNm = String(meta.inst_hostname || '').trim();
  const phpVer = String(meta.inst_php || '').trim();
  const appVer = String(meta.inst_app_ver || '').trim();
  const loc = String(meta.location || '').trim();
  const isp = String(meta.isp || '').trim();

  const lines = ['🖥️ <b>INFO SERVER PENGINSTALL</b>'];
  if (domain) lines.push(`🌐 Domain/URL: <code>${e(domain)}</code>`);
  if (srvType || phpVer) lines.push(`🏷️ Jenis Server: <b>${e((srvType + (phpVer ? ` · ${phpVer}` : '')).trim())}</b>`);
  if (srvSw) lines.push(`⚙️ Web Server: <code>${e(srvSw)}</code>`);
  if (hostNm || srvOs) lines.push(`🖧 Host / OS: <code>${e((hostNm + (srvOs ? ` (${srvOs})` : '')).trim())}</code>`);
  let ipLine = pubIp || '-';
  if (srvIp && srvIp !== pubIp) ipLine += ` | Lokal: ${srvIp}`;
  if (cliIp && cliIp !== pubIp && cliIp !== srvIp) ipLine += ` | Admin: ${cliIp}`;
  lines.push(`📡 Alamat IP: <code>${e(ipLine)}</code>`);
  if (loc) lines.push(`📍 Lokasi: <b>${e(loc)}</b>`);
  if (isp) lines.push(`🏢 ISP / Org: ${e(isp)}`);
  if (appVer) lines.push(`📦 Versi App: <code>${e(appVer)}</code>`);
  return lines.join('\n');
}

async function notifyPaidRow(row, amount, paidAt, description = '') {
  if (Number(row.tg_notified || 0) === 1) return;
  const db = ensureTables();
  // Klaim atomik agar tidak terkirim ganda
  const claim = db.prepare('UPDATE coffee_activations SET tg_notified = 1 WHERE id = ? AND tg_notified = 0').run(row.id);
  if (!claim || Number(claim.changes) < 1) return;

  let meta = {};
  try { meta = JSON.parse(row.meta_json || '{}') || {}; } catch {}
  if (String(row.tg_pending_msgs || '').trim()) await tgDeleteMessages(row.tg_pending_msgs);

  const msg =
    `✅☕ <b>PEMBAYARAN TRAKTIR COFFEE LUNAS!</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `💰 Nominal : <b>Rp ${formatNumber(amount)}</b>\n` +
    `🏦 QRIS    : <b>${e(meta.provider || 'QRIS')}</b> · ${e(row.merchant_name || 'KWHotspot')}\n` +
    `🔑 Token   : <code>${e(row.token)}</code>\n` +
    (description ? `📝 Mutasi  : ${e(String(description).slice(0, 140))}\n` : '') +
    `🕒 Lunas   : <code>${e(paidAt)} WIB</code>\n` +
    `────────────────────\n` +
    metaLines(meta, row.source_ip);
  const sent = await tgSendAll(msg);
  if (!sent.length) {
    try { db.prepare('UPDATE coffee_activations SET tg_notified = 0 WHERE id = ?').run(row.id); } catch {}
  } else {
    try { db.prepare("UPDATE coffee_activations SET tg_pending_msgs = '' WHERE id = ?").run(row.id); } catch {}
  }
}

function expireOld(db, now) {
  db.prepare("UPDATE coffee_activations SET status='expired' WHERE status='pending' AND expires_at > 0 AND expires_at < ?").run(now);
}

/** Dipanggil dari PayHook webhook saat mutasi tidak cocok dengan order biasa. */
async function recordIncomingPayment(amount, description = '', rawPayload = '') {
  const db = ensureTables();
  const now = Math.floor(Date.now() / 1000);
  const nowWib = nowDateTime();
  expireOld(db, now);

  const row = db
    .prepare("SELECT * FROM coffee_activations WHERE status='pending' AND amount=? AND (expires_at=0 OR expires_at>=?) ORDER BY id DESC LIMIT 1")
    .get(amount, now);

  let matched = false;
  let token = '';
  if (row) {
    const upd = db
      .prepare("UPDATE coffee_activations SET status='paid', paid_at=?, payer_info=? WHERE id=? AND status='pending'")
      .run(nowWib, String(description).slice(0, 240), row.id);
    if (upd && Number(upd.changes) > 0) {
      matched = true;
      token = row.token;
    }
  }
  if (matched || (amount >= 10000 && amount <= 100000)) {
    db.prepare('INSERT INTO coffee_payments (amount, description, raw_payload, matched, received_ts, created_at) VALUES (?,?,?,?,?,?)').run(
      amount,
      String(description).slice(0, 240),
      String(rawPayload).slice(0, 1500),
      matched ? 1 : 0,
      now,
      nowWib
    );
  }
  if (matched && row) await notifyPaidRow(row, amount, nowWib, description);
  return { matched, token, amount, paid_at: nowWib };
}

function qrImageUrl(qr) {
  return `https://api.qrserver.com/v1/create-qr-code/?size=500x500&margin=10&data=${encodeURIComponent(qr)}`;
}

async function handleCoffeeCheck(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  const input = { ...(req.query || {}), ...(req.body || {}) };
  const action = String(input.action || 'check').trim().toLowerCase();
  const now = Math.floor(Date.now() / 1000);

  try {
    if (action === 'ping') {
      const cfg = loadQrisConfig();
      return res.json({
        ok: true,
        qris_ready: cfg.qris_static !== '',
        provider: cfg.provider,
        merchant_name: cfg.merchant_name,
        server_time: `${nowDateTime()} WIB`,
      });
    }

    const db = ensureTables();
    expireOld(db, now);

    if (action === 'create' || action === 'init') {
      const cfg = loadQrisConfig();
      if (!cfg.qris_static) {
        return res.json({ ok: false, message: 'QRIS statis di database server pusat belum dikonfigurasi.' }, 503);
      }

      const used = new Set();
      for (const r of db.prepare("SELECT amount FROM coffee_activations WHERE status='pending'").all()) used.add(Number(r.amount));
      try {
        for (const r of db.prepare("SELECT total FROM orders WHERE status='pending'").all()) used.add(Number(r.total));
      } catch {}

      let amount = 0;
      for (let t = 0; t < 40; t++) {
        let cand = randInt(cfg.min_amount, cfg.max_amount);
        if (cand % 1000 === 0) cand = Math.min(cfg.max_amount, cand + randInt(17, 489));
        if (!used.has(cand)) { amount = cand; break; }
      }
      if (amount <= 0) amount = randInt(cfg.min_amount, cfg.max_amount);

      const qrString = makeDynamicQris(cfg.qris_static, amount);
      const stamp = nowDateTime().replace(/\D/g, '');
      const token = `COF-${stamp}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
      const expiresAt = now + cfg.ttl_seconds;
      const srcIp = publicIp(req);
      const geo = await lookupGeo(req, srcIp);
      const cut = (k, n) => String(input[k] || '').trim().slice(0, n);
      const meta = {
        provider: cfg.provider,
        public_ip: srcIp,
        location: geo.location,
        isp: geo.isp,
        country: geo.country,
        inst_host: cut('inst_host', 120),
        inst_url: cut('inst_url', 180),
        inst_type: cut('inst_type', 80),
        inst_sw: cut('inst_sw', 90),
        inst_os: cut('inst_os', 80),
        inst_hostname: cut('inst_hostname', 80),
        inst_srv_ip: cut('inst_srv_ip', 64),
        inst_client_ip: cut('inst_client_ip', 64),
        inst_php: cut('inst_php', 32),
        inst_app_ver: cut('inst_app_ver', 32),
      };
      const nowWib = nowDateTime();

      db.prepare(
        `INSERT INTO coffee_activations (token, merchant_name, amount, qr_string, status, source_ip, meta_json, expires_at, created_at)
         VALUES (?,?,?,?, 'pending', ?,?,?,?)`
      ).run(token, cfg.merchant_name, amount, qrString, srcIp.slice(0, 64), JSON.stringify(meta), expiresAt, nowWib);

      const expHm = new Date(expiresAt * 1000 + 7 * 3600 * 1000).toISOString().slice(11, 16);
      const ordMsg =
        `☕ <b>ORDER BARU TRAKTIR COFFEE (INSTALLER)</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `💰 Nominal : <b>Rp ${formatNumber(amount)}</b>\n` +
        `🏦 QRIS    : <b>${e(cfg.provider)}</b> · ${e(cfg.merchant_name)}\n` +
        `🔑 Token   : <code>${e(token)}</code>\n` +
        `⏳ Status  : <i>Menunggu pembayaran (s/d ${expHm} WIB)</i>\n` +
        `🕒 Waktu   : <code>${nowWib} WIB</code>\n` +
        `────────────────────\n` +
        metaLines(meta, srcIp);
      tgSendAll(ordMsg)
        .then((sent) => {
          if (sent.length) db.prepare('UPDATE coffee_activations SET tg_pending_msgs=? WHERE token=?').run(JSON.stringify(sent), token);
        })
        .catch(() => {});

      return res.json({
        ok: true,
        token,
        merchant_name: cfg.merchant_name,
        provider: cfg.provider,
        amount,
        qr_string: qrString,
        qr_image: qrImageUrl(qrString),
        expires_at: expiresAt,
        ttl_seconds: cfg.ttl_seconds,
        paid: false,
      });
    }

    // ---------- CEK STATUS ----------
    const token = String(input.token || '').trim();
    const amountQ = Number(input.amount || 0) || 0;
    const since = Number(input.since || 0) || 0;

    if (token) {
      const row = db.prepare('SELECT * FROM coffee_activations WHERE token=? LIMIT 1').get(token);
      if (!row) return res.json({ ok: false, paid: false, message: 'Sesi aktivasi tidak ditemukan.' }, 404);

      if (row.status === 'paid') {
        const paidAt = row.paid_at || nowDateTime();
        notifyPaidRow(row, Number(row.amount), paidAt, row.payer_info || '').catch(() => {});
        return res.json({ ok: true, paid: true, token, amount: Number(row.amount), paid_at: paidAt, cert: signCertificate(token, Number(row.amount), paidAt) });
      }

      const createdTs = Math.floor(Date.parse(String(row.created_at).replace(' ', 'T') + '+07:00') / 1000) || now - 1800;
      const pay = db
        .prepare('SELECT id, description, created_at FROM coffee_payments WHERE amount=? AND received_ts>=? ORDER BY id DESC LIMIT 1')
        .get(Number(row.amount), createdTs - 60);
      if (pay) {
        const paidAt = pay.created_at || nowDateTime();
        db.prepare("UPDATE coffee_activations SET status='paid', paid_at=? WHERE id=?").run(paidAt, row.id);
        notifyPaidRow(row, Number(row.amount), paidAt, pay.description || '').catch(() => {});
        return res.json({ ok: true, paid: true, token, amount: Number(row.amount), paid_at: paidAt, cert: signCertificate(token, Number(row.amount), paidAt) });
      }
      return res.json({ ok: true, paid: false, token, amount: Number(row.amount), remaining: Math.max(0, Number(row.expires_at) - now) });
    }

    if (amountQ > 0) {
      const minTs = since > 0 ? since - 60 : now - 3600;
      const pay = db
        .prepare('SELECT id, created_at FROM coffee_payments WHERE amount=? AND received_ts>=? ORDER BY id DESC LIMIT 1')
        .get(amountQ, minTs);
      if (pay) {
        const paidAt = pay.created_at || nowDateTime();
        return res.json({ ok: true, paid: true, amount: amountQ, paid_at: paidAt, cert: signCertificate(`AMT-${amountQ}`, amountQ, paidAt) });
      }
      return res.json({ ok: true, paid: false, amount: amountQ });
    }

    return res.json({ ok: false, paid: false, message: 'Parameter token atau amount wajib diisi.' }, 400);
  } catch (err) {
    console.error('[coffee_check]', err.message);
    return res.json({ ok: false, paid: false, message: `Gagal memproses aktivasi: ${err.message}` }, 500);
  }
}

function registerCoffeeRoutes(router) {
  router.all('/shop/coffee_check.php', handleCoffeeCheck);
  router.all('/shop/coffee_check', handleCoffeeCheck);
}

module.exports = { registerCoffeeRoutes, recordIncomingPayment, signCertificate };
