'use strict';

/**
 * WA Gateway Engine for DOiTWiFi-node
 * Supports multi-provider WhatsApp Gateways:
 *  - Fonnte (api.fonnte.com/send)
 *  - Wablas (api/send-message)
 *  - WAHA (Self-hosted WhatsApp HTTP API /api/sendText)
 *  - Evolution API (/message/sendText/:instance)
 *  - Custom / Baileys REST (JSON POST { target, phone, message, text })
 *
 * Manages:
 *  - storage/app.sqlite tables: wa_logs, wa_templates, wa_autoreplies
 *  - Template rendering, event notifications, incoming webhook auto-reply
 */

const crypto = require('node:crypto');
const store = require('./db');
const { nowDateTime } = require('./utils');

let _tablesReady = false;

const DEFAULT_TEMPLATES = [
  {
    code: 'order_paid',
    title: 'Pembelian Voucher Lunas',
    body: '*PEMBAYARAN BERHASIL - {brand}*\nOrder ID: {order_id}\nPaket: {paket}\nNominal: Rp {nominal}\nKode Voucher: *{voucher}*\n\nTerima kasih telah menggunakan layanan kami.',
  },
  {
    code: 'billing_paid',
    title: 'Kwitansi Tagihan Bulanan',
    body: '*KWITANSI LUNAS - {brand}*\nPelanggan: {nama}\nNominal: Rp {nominal}\nTempo Baru: {tempo}\n{invoice_url}\n\nTerima kasih atas pembayarannya.',
  },
  {
    code: 'billing_reminder',
    title: 'Pengingat Tagihan Bulanan',
    body: '*PENGINGAT TAGIHAN - {brand}*\nHalo {nama}, tagihan internet Anda sebesar *Rp {nominal}* jatuh tempo pada *{tempo}*.\nSilakan lakukan pembayaran agar layanan tetap aktif. Terima kasih.',
  },
  {
    code: 'deposit_paid',
    title: 'Topup Saldo Seller',
    body: '*DEPOSIT BERHASIL - {brand}*\nSeller: {nama}\nNominal: Rp {nominal}\nSaldo Sekarang: Rp {saldo}',
  },
  {
    code: 'agenda_new',
    title: 'Tiket Agenda / PSB Baru',
    body: '*TIKET BARU ({tiket}) - {brand}*\nNama: {nama}\nWA: {wa}\nAlamat: {alamat}\nPaket: {paket}\nKet: {ket}',
  },
];

function ensureWaTables() {
  if (_tablesReady) return;
  const db = store.app();
  db.exec(`
    CREATE TABLE IF NOT EXISTS wa_logs (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id     INTEGER NOT NULL DEFAULT 0,
      target        TEXT NOT NULL DEFAULT '',
      message       TEXT NOT NULL DEFAULT '',
      provider      TEXT NOT NULL DEFAULT 'custom',
      status        TEXT NOT NULL DEFAULT 'pending',
      response_text TEXT NOT NULL DEFAULT '',
      ref_type      TEXT NOT NULL DEFAULT '',
      ref_id        TEXT NOT NULL DEFAULT '',
      created_at    DATETIME NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_wa_logs_created ON wa_logs(created_at);

    CREATE TABLE IF NOT EXISTS wa_templates (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id  INTEGER NOT NULL DEFAULT 0,
      code       TEXT NOT NULL UNIQUE,
      title      TEXT NOT NULL DEFAULT '',
      body       TEXT NOT NULL DEFAULT '',
      is_active  INTEGER NOT NULL DEFAULT 1,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS wa_autoreplies (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id  INTEGER NOT NULL DEFAULT 0,
      keyword    TEXT NOT NULL,
      match_type TEXT NOT NULL DEFAULT 'contains',
      reply_text TEXT NOT NULL DEFAULT '',
      is_active  INTEGER NOT NULL DEFAULT 1,
      hit_count  INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  const ins = db.prepare(
    'INSERT OR IGNORE INTO wa_templates (router_id, code, title, body, is_active, updated_at) VALUES (0, ?, ?, ?, 1, ?)'
  );
  const now = nowDateTime();
  for (const tpl of DEFAULT_TEMPLATES) {
    ins.run(tpl.code, tpl.title, tpl.body, now);
  }
  _tablesReady = true;
}

function normalizeWa62(raw) {
  let d = String(raw || '').replace(/\D+/g, '');
  if (!d) return '';
  if (d.startsWith('0')) d = '62' + d.slice(1);
  else if (!d.startsWith('62') && d.length >= 8 && d.length <= 13) d = '62' + d;
  return d;
}

function ensureWaWebhookSecret() {
  let sec = store.getSetting('wa_webhook_secret', '').trim();
  if (!sec) {
    sec = crypto.randomBytes(20).toString('hex');
    store.setSetting('wa_webhook_secret', sec);
  }
  return sec;
}

function loadWaConfig(router = null) {
  const r = router || store.resolveActiveRouter();
  const s = store.getAllSettings();
  const provider = String(s.wa_provider || 'custom').trim().toLowerCase();
  const url =
    String(r?.wa_bot_url || '').trim() ||
    String(s.wa_bot_url || '').trim() ||
    (provider === 'fonnte' ? 'https://api.fonnte.com/send' : '');
  const token =
    String(r?.wa_bot_token || '').trim() ||
    String(s.wa_bot_token || '').trim();
  const session = String(s.wa_session || 'default').trim();
  const adminWa = normalizeWa62(r?.wa_admin || s.wa_admin || '');
  const enabled = s.wa_enabled === '1' && Boolean(url || provider === 'fonnte');
  return {
    enabled,
    provider,
    url: url.replace(/\/+$/, ''),
    token,
    session,
    adminWa,
    routerId: Number(r?.id || 0),
    notifyOrder: s.wa_notify_order !== '0',
    notifyBilling: s.wa_notify_billing !== '0',
    notifyAgenda: s.wa_notify_agenda !== '0',
    notifyDeposit: s.wa_notify_deposit !== '0',
  };
}

function renderTemplate(body, vars = {}) {
  let out = String(body || '');
  for (const [k, v] of Object.entries(vars)) {
    out = out.split(`{${k}}`).join(String(v ?? ''));
  }
  return out;
}

function recordWaLog(routerId, target, message, provider, status, responseText, refType = '', refId = '') {
  try {
    ensureWaTables();
    const db = store.app();
    db.prepare(
      'INSERT INTO wa_logs (router_id, target, message, provider, status, response_text, ref_type, ref_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      Number(routerId || 0),
      String(target || ''),
      String(message || ''),
      String(provider || 'custom'),
      String(status || 'failed'),
      String(responseText || '').slice(0, 500),
      String(refType || ''),
      String(refId || ''),
      nowDateTime()
    );
    // Keep logs compact (max 1000 rows)
    const cnt = Number(db.prepare('SELECT COUNT(*) AS c FROM wa_logs').get()?.c || 0);
    if (cnt > 1200) {
      db.exec('DELETE FROM wa_logs WHERE id IN (SELECT id FROM wa_logs ORDER BY id ASC LIMIT 300)');
    }
  } catch {}
}

async function waSendMessage(target, message, opts = {}) {
  ensureWaTables();
  const cfg = opts.cfg || loadWaConfig(opts.router || null);
  const phone = normalizeWa62(target);
  const text = String(message || '').trim();

  if (!phone || phone.length < 9) {
    return { ok: false, msg: 'Nomor WA tujuan tidak valid.' };
  }
  if (!text) {
    return { ok: false, msg: 'Isi pesan WA kosong.' };
  }
  if (!opts.force && !cfg.enabled) {
    return { ok: false, msg: 'WA Gateway belum diaktifkan.' };
  }
  if (!cfg.url) {
    return { ok: false, msg: 'URL endpoint WA Gateway belum diisi.' };
  }

  let endpoint = cfg.url;
  const headers = { 'Content-Type': 'application/json' };
  let bodyPayload;

  if (cfg.provider === 'fonnte') {
    endpoint = cfg.url || 'https://api.fonnte.com/send';
    if (cfg.token) headers.Authorization = cfg.token;
    bodyPayload = JSON.stringify({ target: phone, message: text, countryCode: '62' });
  } else if (cfg.provider === 'wablas') {
    if (!endpoint.includes('/api/')) endpoint = `${endpoint}/api/send-message`;
    if (cfg.token) headers.Authorization = cfg.token;
    bodyPayload = JSON.stringify({ phone, message: text });
  } else if (cfg.provider === 'waha') {
    if (!endpoint.includes('/api/sendText')) endpoint = `${endpoint}/api/sendText`;
    if (cfg.token) headers['X-Api-Key'] = cfg.token;
    bodyPayload = JSON.stringify({
      session: cfg.session || 'default',
      chatId: `${phone}@c.us`,
      text,
    });
  } else if (cfg.provider === 'evolution') {
    if (!endpoint.includes('/message/sendText')) {
      endpoint = `${endpoint}/message/sendText/${encodeURIComponent(cfg.session || 'default')}`;
    }
    if (cfg.token) headers.apikey = cfg.token;
    bodyPayload = JSON.stringify({ number: phone, text });
  } else {
    // Generic / Custom / Baileys REST
    if (cfg.token) {
      headers.Authorization = cfg.token.startsWith('Bearer ') ? cfg.token : `Bearer ${cfg.token}`;
      headers['X-API-Key'] = cfg.token;
    }
    bodyPayload = JSON.stringify({
      target: phone,
      phone,
      number: phone,
      message: text,
      text,
      session: cfg.session || 'default',
    });
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs || 15000);
  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: bodyPayload,
      signal: ac.signal,
    });
    const raw = await resp.text();
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch {}
    const ok = resp.ok && (parsed ? parsed.status !== false && parsed.ok !== false : true);
    recordWaLog(
      cfg.routerId,
      phone,
      text,
      cfg.provider,
      ok ? 'sent' : 'failed',
      raw || `HTTP ${resp.status}`,
      opts.refType || '',
      opts.refId || ''
    );
    return {
      ok,
      status: resp.status,
      msg: ok ? 'Pesan WA berhasil dikirim.' : `Gagal kirim WA (HTTP ${resp.status}): ${raw.slice(0, 140)}`,
      data: parsed || raw,
    };
  } catch (err) {
    const errMsg = err?.name === 'AbortError' ? 'Timeout menghubungi WA Gateway' : err.message;
    recordWaLog(cfg.routerId, phone, text, cfg.provider, 'failed', errMsg, opts.refType || '', opts.refId || '');
    return { ok: false, msg: errMsg };
  } finally {
    clearTimeout(timer);
  }
}

async function waNotifyEvent(eventCode, vars = {}, targetPhone = '', router = null) {
  ensureWaTables();
  const cfg = loadWaConfig(router);
  if (!cfg.enabled) return { ok: false, skipped: true };

  if (eventCode === 'order_paid' && !cfg.notifyOrder) return { ok: false, skipped: true };
  if ((eventCode === 'billing_paid' || eventCode === 'billing_reminder') && !cfg.notifyBilling) return { ok: false, skipped: true };
  if (eventCode === 'agenda_new' && !cfg.notifyAgenda) return { ok: false, skipped: true };
  if (eventCode === 'deposit_paid' && !cfg.notifyDeposit) return { ok: false, skipped: true };

  const tpl = store.app().prepare('SELECT * FROM wa_templates WHERE code = ? AND is_active = 1 LIMIT 1').get(eventCode);
  if (!tpl) return { ok: false, skipped: true };

  const phone = normalizeWa62(targetPhone || cfg.adminWa);
  if (!phone) return { ok: false, skipped: true };

  const r = router || store.resolveActiveRouter();
  const brand = String(r?.hotspot_dns || r?.name || 'DOiTWiFi').replace(/@/g, '');
  const msg = renderTemplate(tpl.body, { brand, ...vars });
  return waSendMessage(phone, msg, { cfg, router: r, refType: eventCode, refId: String(vars.order_id || vars.tiket || '') });
}

async function handleIncomingWebhook(payload = {}, router = null) {
  ensureWaTables();
  const sender = normalizeWa62(
    payload.sender || payload.from || payload.phone || payload.participant || payload.data?.from || ''
  );
  const text = String(
    payload.message || payload.text || payload.body || payload.pesan || payload.data?.body || ''
  ).trim();
  if (!sender || !text) return { ok: false, matched: false, msg: 'Payload tidak lengkap.' };

  const low = text.toLowerCase();
  const rules = store.app().prepare('SELECT * FROM wa_autoreplies WHERE is_active = 1 ORDER BY id ASC').all();
  let matchedRule = null;

  for (const r of rules) {
    const kw = String(r.keyword || '').trim().toLowerCase();
    if (!kw) continue;
    if (r.match_type === 'exact' && low === kw) { matchedRule = r; break; }
    if (r.match_type === 'prefix' && low.startsWith(kw)) { matchedRule = r; break; }
    if (r.match_type === 'contains' && low.includes(kw)) { matchedRule = r; break; }
  }

  if (!matchedRule) return { ok: true, matched: false };

  try {
    store.app().prepare('UPDATE wa_autoreplies SET hit_count = hit_count + 1 WHERE id = ?').run(matchedRule.id);
  } catch {}

  const rtr = router || store.resolveActiveRouter();
  const brand = String(rtr?.hotspot_dns || rtr?.name || 'DOiTWiFi').replace(/@/g, '');
  const replyMsg = renderTemplate(matchedRule.reply_text, { brand, sender, waktu: nowDateTime() });
  const sendRes = await waSendMessage(sender, replyMsg, { router: rtr, refType: 'autoreply', refId: String(matchedRule.id) });
  return { ok: true, matched: true, rule: matchedRule.keyword, sendRes };
}

function getWaStatus() {
  ensureWaTables();
  const cfg = loadWaConfig();
  const db = store.app();
  const sentToday = Number(
    db.prepare("SELECT COUNT(*) AS c FROM wa_logs WHERE status = 'sent' AND date(created_at) = date('now', '+7 hours')").get()?.c || 0
  );
  const failedToday = Number(
    db.prepare("SELECT COUNT(*) AS c FROM wa_logs WHERE status = 'failed' AND date(created_at) = date('now', '+7 hours')").get()?.c || 0
  );
  return {
    enabled: cfg.enabled,
    provider: cfg.provider,
    hasUrl: Boolean(cfg.url),
    sentToday,
    failedToday,
  };
}

module.exports = {
  ensureWaTables,
  ensureWaWebhookSecret,
  normalizeWa62,
  loadWaConfig,
  renderTemplate,
  waSendMessage,
  waNotifyEvent,
  handleIncomingWebhook,
  getWaStatus,
};
