'use strict';

/**
 * Telegram Bot Module (Dual-Mode: Webhook POST /simple/bot/webhook + optional Long-Polling)
 * Ports core commands from simple/app/admin/bot/webhook.php & _handler.php.
 */

const crypto = require('node:crypto');
const store = require('../lib/db');
const { loadTelegramConfig, tgRequest, tgSendMessage } = require('../lib/telegram');
const { searchCustomerQueues, markPaidInRouterQueue } = require('./shop');
const { getOrderSqliteIncomeFallback } = require('./rpc');
const { e, formatNumber, formatBytes, nowDateTime } = require('../lib/utils');

function isAuthorizedChat(chatId, cfg) {
  const cid = String(chatId || '').trim();
  if (!cid) return false;
  if (cfg.chatId && cid === String(cfg.chatId)) return true;
  if (cfg.extraChatIds && cfg.extraChatIds.includes(cid)) return true;
  const user = store.findUserByChatId(cid);
  return Boolean(user && Number(user.is_active) === 1);
}

async function processUpdate(update) {
  const msg = update.message || update.edited_message;
  if (!msg || !msg.text) return;

  const chatId = String(msg.chat?.id || '');
  const text = String(msg.text || '').trim();
  const router = store.resolveActiveRouter();
  const cfg = loadTelegramConfig(router);

  const [rawCmd, ...argParts] = text.split(/\s+/);
  const cmd = rawCmd.toLowerCase().split('@')[0];
  const arg = argParts.join(' ').trim();

  if (cmd === '/id' || cmd === '/myid') {
    await tgSendMessage(`🆔 Chat ID Anda: <code>${e(chatId)}</code>`, { chat_id: chatId }, router);
    return;
  }

  if (!isAuthorizedChat(chatId, cfg)) {
    if (cmd === '/start') {
      await tgSendMessage(
        `👋 Halo! Chat ID Anda <code>${e(chatId)}</code> belum terdaftar sebagai Admin/Seller.`,
        { chat_id: chatId },
        router
      );
    }
    return;
  }

  if (cmd === '/start' || cmd === '/help' || cmd === '/menu') {
    await tgSendMessage(
      `🤖 <b>DOiTWiFi Node.js Bot</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `/status — Status Router &amp; CPU/RAM\n` +
        `/hotspot — Jumlah Hotspot Aktif\n` +
        `/pppoe — Jumlah PPPoE Aktif\n` +
        `/income — Ringkasan Income QRIS\n` +
        `/cek &lt;nama/ip&gt; — Cek Tagihan Pelanggan\n` +
        `/lunas &lt;nama/ip&gt; — Tandai Tagihan Lunas\n` +
        `/orders — 5 Order Pending/Terbaru\n` +
        `/agenda — Ringkasan Tiket PSB/Trouble/Deposit\n` +
        `/id — Lihat Chat ID`,
      { chat_id: chatId },
      router
    );
    return;
  }

  if (cmd === '/status') {
    const api = await store.connectRouter(router, 5000);
    if (!api) {
      await tgSendMessage('⚠️ Router MikroTik sedang offline / gagal terhubung.', { chat_id: chatId }, router);
      return;
    }
    try {
      const [ident, resRows, hs, ppp] = await Promise.all([
        api.comm('/system/identity/print'),
        api.comm('/system/resource/print'),
        api.comm('/ip/hotspot/active/print'),
        api.comm('/ppp/active/print'),
      ]);
      const r = resRows[0] || {};
      await tgSendMessage(
        `🛰️ <b>${e(ident[0]?.name || router.name || 'MikroTik')}</b>\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `⚙️ CPU: <b>${e(r['cpu-load'] || 0)}%</b>\n` +
          `💾 RAM Free: <b>${formatBytes(r['free-memory'])}</b> / ${formatBytes(r['total-memory'])}\n` +
          `⏱️ Uptime: <code>${e(r.uptime || '-')}</code>\n` +
          `📡 Hotspot Aktif: <b>${hs.length}</b>\n` +
          `🔌 PPPoE Aktif: <b>${ppp.length}</b>\n` +
          `🕒 ${nowDateTime()} WIB`,
        { chat_id: chatId },
        router
      );
    } finally {
      api.disconnect();
    }
    return;
  }

  if (cmd === '/hotspot') {
    const api = await store.connectRouter(router, 5000);
    if (!api) return tgSendMessage('⚠️ MikroTik offline.', { chat_id: chatId }, router);
    try {
      const rows = await api.comm('/ip/hotspot/active/print');
      const preview = rows
        .slice(0, 15)
        .map((x, i) => `${i + 1}. <code>${e(x.user)}</code> (${e(x.address)}) · ${e(x.uptime)}`)
        .join('\n');
      await tgSendMessage(
        `📡 <b>Hotspot Aktif (${rows.length})</b>\n${preview || 'Tidak ada user aktif.'}`,
        { chat_id: chatId },
        router
      );
    } finally {
      api.disconnect();
    }
    return;
  }

  if (cmd === '/pppoe') {
    const api = await store.connectRouter(router, 5000);
    if (!api) return tgSendMessage('⚠️ MikroTik offline.', { chat_id: chatId }, router);
    try {
      const rows = await api.comm('/ppp/active/print');
      const preview = rows
        .slice(0, 15)
        .map((x, i) => `${i + 1}. <b>${e(x.name)}</b> (${e(x.address)}) · ${e(x.uptime)}`)
        .join('\n');
      await tgSendMessage(
        `🔌 <b>PPPoE Aktif (${rows.length})</b>\n${preview || 'Tidak ada PPPoE aktif.'}`,
        { chat_id: chatId },
        router
      );
    } finally {
      api.disconnect();
    }
    return;
  }

  if (cmd === '/income') {
    const inc = getOrderSqliteIncomeFallback();
    await tgSendMessage(
      `💰 <b>Income QRIS (order.sqlite)</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `📅 Hari Ini: <b>Rp ${formatNumber(inc.incomeToday)}</b> (${inc.countToday} trx)\n` +
        `🗓️ Bulan Ini: <b>Rp ${formatNumber(inc.incomeMonth)}</b> (${inc.countMonth} trx)`,
      { chat_id: chatId },
      router
    );
    return;
  }

  if (cmd === '/cek') {
    if (!arg) {
      await tgSendMessage('Gunakan: <code>/cek nama_atau_ip</code>', { chat_id: chatId }, router);
      return;
    }
    try {
      const list = await searchCustomerQueues(arg, router);
      if (!list.length) {
        await tgSendMessage(`❌ Pelanggan <code>${e(arg)}</code> tidak ditemukan.`, { chat_id: chatId }, router);
        return;
      }
      const lines = list
        .slice(0, 8)
        .map(
          (c) =>
            `👤 <b>${e(c.name)}</b> (<code>${e(c.target)}</code>)\n` +
            `   Paket: ${e(c.paket)} · Rp ${formatNumber(c.total)} · Status: <b>${e(c.status_label)}</b> · JT: ${e(c.due_date || '-')}`
        )
        .join('\n\n');
      await tgSendMessage(`🔍 <b>Hasil Pencarian (${list.length})</b>\n\n${lines}`, { chat_id: chatId }, router);
    } catch (err) {
      await tgSendMessage(`⚠️ ${e(err.message)}`, { chat_id: chatId }, router);
    }
    return;
  }

  if (cmd === '/lunas') {
    if (!arg) {
      await tgSendMessage('Gunakan: <code>/lunas nama_atau_ip</code>', { chat_id: chatId }, router);
      return;
    }
    try {
      const list = await searchCustomerQueues(arg, router);
      if (list.length !== 1) {
        await tgSendMessage(
          list.length === 0
            ? `❌ Pelanggan <code>${e(arg)}</code> tidak ditemukan.`
            : `⚠️ Ditemukan ${list.length} pelanggan. Masukkan nama/IP lebih spesifik.`,
          { chat_id: chatId },
          router
        );
        return;
      }
      const paid = await markPaidInRouterQueue(list[0].queue_id, { router, method: 'telegram-bot' });
      await tgSendMessage(
        `✅ <b>TAGIHAN DILUNASI</b>\n👤 ${e(paid.name)} (<code>${e(paid.target)}</code>)\n💰 Rp ${formatNumber(paid.amount_rp)}\n📅 Jatuh Tempo Baru: <b>${e(paid.due_date)}</b>`,
        { chat_id: chatId },
        router
      );
    } catch (err) {
      await tgSendMessage(`⚠️ ${e(err.message)}`, { chat_id: chatId }, router);
    }
    return;
  }

  if (cmd === '/orders') {
    store.orderSweepExpired(900);
    const rows = store.orders().prepare('SELECT * FROM orders ORDER BY created_at DESC LIMIT 6').all();
    const lines = rows
      .map((o) => `• <code>${e(o.order_id)}</code> | ${e(o.client_name)} | Rp ${formatNumber(o.total)} | <b>${e(String(o.status).toUpperCase())}</b>`)
      .join('\n');
    await tgSendMessage(`🧾 <b>Order Terbaru</b>\n${lines || 'Belum ada order.'}`, { chat_id: chatId }, router);
    return;
  }

  if (cmd === '/agenda') {
    const c = store.agendaSummaryCounts(Number(router.id || 0));
    await tgSendMessage(
      `📋 <b>Ringkasan Agenda Aktif</b>\n🏠 PSB: <b>${c.psb_open}</b>\n🛠️ Trouble: <b>${c.trouble_open}</b>\n💰 Deposit: <b>${c.deposit_open}</b>\nTotal Terbuka: <b>${c.open_total}</b>`,
      { chat_id: chatId },
      router
    );
  }
}

async function handleBotWebhook(req, res) {
  if (req.method !== 'POST') return res.json({ ok: true, mode: 'webhook' });

  const expected = store.getSetting('telegram_webhook_secret', '').trim();
  const got = String(req.headers['x-telegram-bot-api-secret-token'] || '').trim();
  if (expected) {
    const valid =
      got.length === expected.length &&
      crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected));
    if (!valid) return res.json({ ok: false, error: 'Invalid secret token' }, 403);
  }

  res.json({ ok: true });
  processUpdate(req.body || {}).catch((err) => console.error('[BOT WEBHOOK]', err.message));
}

let pollingActive = false;

function startBotPolling() {
  if (pollingActive) return;
  const envEnabled = String(process.env.ENABLE_BOT || 'true').toLowerCase() !== 'false';
  if (!envEnabled) return;

  pollingActive = true;
  let offset = 0;

  const loop = async () => {
    while (pollingActive) {
      try {
        const mode = store.getSetting('telegram_bot_mode', 'webhook');
        const cfg = loadTelegramConfig();
        if (mode !== 'polling' || !cfg.token) {
          await new Promise((r) => setTimeout(r, 15000));
          continue;
        }
        const res = await tgRequest('getUpdates', { offset, timeout: 20, allowed_updates: ['message'] }, cfg, 28000);
        if (res && res.ok && Array.isArray(res.result)) {
          for (const upd of res.result) {
            offset = Math.max(offset, Number(upd.update_id || 0) + 1);
            await processUpdate(upd);
          }
        } else {
          await new Promise((r) => setTimeout(r, 5000));
        }
      } catch {
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  };
  loop();
}

function stopBotPolling() {
  pollingActive = false;
}

function registerBotRoutes(router) {
  router.all('/simple/bot/webhook', handleBotWebhook);
}

module.exports = { registerBotRoutes, startBotPolling, stopBotPolling };
