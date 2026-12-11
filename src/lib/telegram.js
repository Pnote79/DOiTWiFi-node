'use strict';

/**
 * Telegram Notification & Bot Request Helper for DOiTWiFi-node.
 */

const crypto = require('node:crypto');
const store = require('./db');
const { e, formatNumber, nowDateTime } = require('./utils');

function loadTelegramConfig(router = null) {
  const r = router || store.resolveActiveRouter();
  const s = store.getAllSettings();
  const token =
    String(r.tg_bot_token || '').trim() ||
    String(s.telegram_token || s.telegram_bot_token || s.tg_bot_token || '').trim();
  const chatId =
    String(r.tg_chat_id || '').trim() ||
    String(s.telegram_chat_id || s.tg_admin_chat || s.chat_id || '').trim();
  const apiUrl = String(s.telegram_api_url || 'https://api.telegram.org').replace(/\/+$/, '');
  const extraChatIds = String(s.telegram_extra_chat_ids || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  const webhookSecret = String(s.telegram_webhook_secret || '');
  const enabled = Boolean(token && chatId && s.telegram_enabled !== 'off' && s.telegram_enabled !== '0');

  return { token, chatId, apiUrl, extraChatIds, webhookSecret, enabled };
}

function ensureWebhookSecret() {
  let sec = store.getSetting('telegram_webhook_secret', '').trim();
  if (!sec) {
    sec = crypto.randomBytes(24).toString('hex');
    store.setSetting('telegram_webhook_secret', sec);
  }
  return sec;
}

function ensureTgCleanTable() {
  try {
    store.app().exec(`
      CREATE TABLE IF NOT EXISTS tg_sent_messages (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id      TEXT NOT NULL,
        message_id   INTEGER NOT NULL,
        delete_at_ts INTEGER NOT NULL,
        created_at   DATETIME NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tg_sent_del ON tg_sent_messages(delete_at_ts);
    `);
  } catch {}
}

function getAutoCleanMinutes() {
  const raw = store.getSetting('telegram_auto_clean_min', '15');
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.min(1440, Math.floor(n)) : 15;
}

function trackSentMessage(chatId, messageId, customSeconds = null) {
  if (!chatId || !messageId) return;
  const mins = getAutoCleanMinutes();
  const ttlSec = customSeconds !== null ? Number(customSeconds) : mins * 60;
  if (!ttlSec || ttlSec <= 0) return;
  try {
    ensureTgCleanTable();
    const deleteAt = Math.floor(Date.now() / 1000) + ttlSec;
    store
      .app()
      .prepare('INSERT INTO tg_sent_messages (chat_id, message_id, delete_at_ts, created_at) VALUES (?, ?, ?, ?)')
      .run(String(chatId), Number(messageId), deleteAt, nowDateTime());
  } catch {}
}

async function sweepExpiredTelegramMessages() {
  ensureTgCleanTable();
  const cfg = loadTelegramConfig();
  if (!cfg.token) return { swept: 0 };
  const nowSec = Math.floor(Date.now() / 1000);
  const due = store
    .app()
    .prepare('SELECT id, chat_id, message_id FROM tg_sent_messages WHERE delete_at_ts <= ? ORDER BY delete_at_ts ASC LIMIT 30')
    .all(nowSec);
  if (!due.length) return { swept: 0 };

  let swept = 0;
  const delStmt = store.app().prepare('DELETE FROM tg_sent_messages WHERE id = ?');
  for (const row of due) {
    try {
      await tgRequest('deleteMessage', { chat_id: row.chat_id, message_id: row.message_id }, cfg, 6000, { keep: true });
      swept++;
    } catch {}
    try { delStmt.run(row.id); } catch {}
  }
  return { swept };
}

let tgCleanTimer = null;

function startTelegramAutoClean() {
  if (tgCleanTimer) return;
  ensureTgCleanTable();
  setTimeout(() => { sweepExpiredTelegramMessages().catch(() => {}); }, 10000).unref();
  tgCleanTimer = setInterval(() => {
    sweepExpiredTelegramMessages().catch(() => {});
  }, 60 * 1000);
  tgCleanTimer.unref();
}

function stopTelegramAutoClean() {
  if (tgCleanTimer) {
    clearInterval(tgCleanTimer);
    tgCleanTimer = null;
  }
}

async function tgRequest(method, params, cfg = null, timeoutMs = 15000, opts = {}) {
  const c = cfg || loadTelegramConfig();
  if (!c.token) return { ok: false, description: 'Bot Token belum diisi.' };
  const url = `${c.apiUrl || 'https://api.telegram.org'}/bot${c.token}/${method}`;
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params || {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = await resp.json();
    if (
      json &&
      json.ok &&
      !opts.keep &&
      (method === 'sendMessage' || method === 'sendPhoto' || method === 'sendDocument') &&
      json.result &&
      json.result.message_id
    ) {
      const cid = json.result.chat?.id || params?.chat_id;
      trackSentMessage(cid, json.result.message_id, opts.autoDeleteSec ?? null);
    }
    return json;
  } catch (err) {
    return { ok: false, description: err.message };
  }
}

async function tgSendMessage(text, opts = {}, router = null) {
  const cfg = loadTelegramConfig(router);
  if (!cfg.token) return { ok: false, msg: 'Bot Token Telegram belum diisi.' };
  const targetChat = opts.chat_id || cfg.chatId;
  if (!targetChat) return { ok: false, msg: 'Chat ID Telegram belum diisi.' };

  const payload = {
    chat_id: targetChat,
    text,
    parse_mode: opts.parse_mode || 'HTML',
  };
  if (opts.reply_markup) payload.reply_markup = opts.reply_markup;

  const res = await tgRequest('sendMessage', payload, cfg, 15000, {
    keep: Boolean(opts.keep),
    autoDeleteSec: opts.autoDeleteSec ?? null,
  });
  return {
    ok: Boolean(res && res.ok),
    msg: res && res.ok ? 'Pesan Telegram terkirim.' : res?.description || 'Gagal mengirim pesan Telegram.',
    result: res?.result || null,
  };
}

async function shopNotifyOrderNew(order, router = null) {
  const cfg = loadTelegramConfig(router);
  if (!cfg.enabled) return [];
  const targets = [cfg.chatId, ...cfg.extraChatIds].filter((v, i, a) => v && a.indexOf(v) === i);
  const kind = String(order.kind || 'invoice').toUpperCase();
  const text =
    `🧾 <b>ORDER BARU (${e(kind)})</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `🆔 Order: <code>${e(order.order_id)}</code>\n` +
    `👤 Nama: <b>${e(order.client_name || '-')}</b>\n` +
    `📱 WA: <code>${e(order.nowa || '-')}</code>\n` +
    `💰 Total Unik: <b>Rp ${formatNumber(order.total)}</b>\n` +
    `⏳ Status: <b>PENDING</b>\n` +
    `🕒 ${nowDateTime()} WIB`;

  const sent = [];
  for (const cid of targets) {
    const r = await tgSendMessage(text, { chat_id: cid }, router);
    if (r.ok && r.result?.message_id) {
      sent.push({ chat_id: cid, message_id: r.result.message_id });
    }
  }
  return sent;
}

async function shopTgDeletePendingOrderMessages(order, router = null) {
  if (!order || !order.tg_pending_msgs) return;
  const cfg = loadTelegramConfig(router);
  if (!cfg.token) return;
  try {
    const list = JSON.parse(String(order.tg_pending_msgs));
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (item.chat_id && item.message_id) {
        await tgRequest('deleteMessage', { chat_id: item.chat_id, message_id: item.message_id }, cfg, 5000);
      }
    }
  } catch {}
}

async function shopNotifyOrderPaid(order, voucher, paidAmount, source, router = null) {
  await shopTgDeletePendingOrderMessages(order, router);
  const cfg = loadTelegramConfig(router);
  if (!cfg.enabled) return;
  const targets = [cfg.chatId, ...cfg.extraChatIds].filter((v, i, a) => v && a.indexOf(v) === i);
  const text =
    `✅ <b>PEMBAYARAN LUNAS</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `🆔 Order: <code>${e(order.order_id)}</code>\n` +
    `👤 Nama: <b>${e(order.client_name || '-')}</b>\n` +
    `💰 Dibayar: <b>Rp ${formatNumber(paidAmount || order.total)}</b>\n` +
    (voucher ? `🎫 Voucher/Hasil: <code>${e(voucher)}</code>\n` : '') +
    `⚡ Sumber: <code>${e(source)}</code>\n` +
    `🕒 ${nowDateTime()} WIB`;

  for (const cid of targets) {
    await tgSendMessage(text, { chat_id: cid }, router);
  }
}

async function shopNotifyOrderFailed(order, errMsg, router = null) {
  const cfg = loadTelegramConfig(router);
  if (!cfg.enabled) return;
  const text =
    `⚠️ <b>SETTLEMENT GAGAL</b>\n` +
    `🆔 Order: <code>${e(order.order_id)}</code>\n` +
    `👤 Nama: <b>${e(order.client_name || '-')}</b>\n` +
    `❌ Error: <code>${e(String(errMsg).slice(0, 200))}</code>`;
  await tgSendMessage(text, {}, router);
}

module.exports = {
  loadTelegramConfig,
  ensureWebhookSecret,
  tgRequest,
  tgSendMessage,
  shopNotifyOrderNew,
  shopTgDeletePendingOrderMessages,
  shopNotifyOrderPaid,
  shopNotifyOrderFailed,
  startTelegramAutoClean,
  stopTelegramAutoClean,
  sweepExpiredTelegramMessages,
  getAutoCleanMinutes,
};
