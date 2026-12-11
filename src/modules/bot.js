'use strict';

/**
 * Telegram Bot Module (Dual-Mode: Webhook POST /simple/bot/webhook + optional Long-Polling)
 * Ports core commands from simple/app/admin/bot/webhook.php & _handler.php.
 */

const crypto = require('node:crypto');
const store = require('../lib/db');
const { loadTelegramConfig, tgRequest, tgSendMessage } = require('../lib/telegram');
const {
  isAdminChatId,
  createDepositRequest,
  approveDepositTicket,
  rejectDepositTicket,
} = require('../lib/deposit');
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

async function processCallbackQuery(cb) {
  const cbId = String(cb.id || '');
  const chatId = String(cb.message?.chat?.id || cb.from?.id || '');
  const messageId = Number(cb.message?.message_id || 0);
  const data = String(cb.data || '').trim();
  const actorName = cb.from?.username
    ? `@${cb.from.username}`
    : [cb.from?.first_name, cb.from?.last_name].filter(Boolean).join(' ') || 'Admin Telegram';
  const router = store.resolveActiveRouter();
  const cfg = loadTelegramConfig(router);

  const answer = (text, showAlert = false) =>
    tgRequest('answerCallbackQuery', { callback_query_id: cbId, text: String(text || '').slice(0, 190), show_alert: showAlert }, cfg, 8000);

  const editCurrentMsg = (html) => {
    if (!chatId || !messageId) return Promise.resolve();
    return tgRequest(
      'editMessageText',
      { chat_id: chatId, message_id: messageId, text: html, parse_mode: 'HTML' },
      cfg,
      8000
    );
  };

  if (!isAdminChatId(chatId, cfg)) {
    await answer('Hanya Admin yang dapat memproses permintaan deposit.', true);
    return;
  }

  // 1. Primary ticket-based ACC / Reject: acc_dep_<id> | rej_dep_<id>
  let m = data.match(/^(acc|rej)_dep_(\d+)$/);
  if (m) {
    const kind = m[1];
    const ticketId = Number(m[2]);
    // Ensure current message is tracked so it gets edited cleanly even if sent before restart
    if (messageId) store.agendaSaveTgMessage(ticketId, chatId, messageId);

    if (kind === 'acc') {
      const res = await approveDepositTicket(ticketId, { actor: `Telegram (${actorName})`, router });
      if (res.ok) {
        await answer(`✅ ACC Rp ${formatNumber(res.amount)} untuk ${res.seller.username}!`);
      } else {
        await answer(res.error || 'Gagal memproses ACC.', true);
        if (res.already && res.ticket) {
          const stLbl = res.status === 'selesai' ? '✅ SUDAH DISETUJUI SEBELUMNYA' : '❌ SUDAH DITOLAK SEBELUMNYA';
          await editCurrentMsg(
            `${stLbl}\n🎫 Tiket: <code>${e(res.ticket.ticket_no)}</code>\n👤 Seller: <b>${e(res.ticket.customer_name)}</b>\n💰 Nominal: <b>Rp ${formatNumber(res.ticket.package_amount)}</b>`
          );
        }
      }
      return;
    }

    const res = await rejectDepositTicket(ticketId, { actor: `Telegram (${actorName})`, router });
    if (res.ok) {
      await answer(`❌ Deposit ${res.ticket.ticket_no} ditolak.`);
    } else {
      await answer(res.error || 'Gagal menolak deposit.', true);
      if (res.already && res.ticket) {
        const stLbl = res.status === 'selesai' ? '✅ SUDAH DISETUJUI SEBELUMNYA' : '❌ SUDAH DITOLAK SEBELUMNYA';
        await editCurrentMsg(
          `${stLbl}\n🎫 Tiket: <code>${e(res.ticket.ticket_no)}</code>\n👤 Seller: <b>${e(res.ticket.customer_name)}</b>\n💰 Nominal: <b>Rp ${formatNumber(res.ticket.package_amount)}</b>`
        );
      }
    }
    return;
  }

  // 2. Legacy callback format compatibility: acc_web_<uname>_<amt> / rej_web_<uname> / acc_tp_<chatId>_<amt> / rej_tp_<chatId>
  m = data.match(/^acc_(web|tp)_(.+)_(\d+)$/);
  if (m) {
    const byChat = m[1] === 'tp';
    const ident = m[2];
    const amt = Number(m[3]);
    const seller = byChat ? store.findUserByChatId(ident) : store.findUserByUsername(ident);
    if (!seller) {
      await answer('Seller tidak ditemukan.', true);
      return;
    }
    let ticket = store.agendaFindOpenDeposit(seller.username, amt);
    if (!ticket) {
      ticket = store.agendaCreateTicket({
        type: 'deposit',
        customer_name: seller.username,
        phone: seller.phone || '-',
        address: `Saldo saat ini: Rp ${formatNumber(seller.balance)}`,
        package_name: 'Deposit Saldo Seller',
        package_amount: amt,
        description: 'ACC Deposit via Telegram (Legacy)',
        schedule_date: nowDateTime().slice(0, 10),
        source: 'telegram',
        router_id: Number(router.id || 0),
      });
    }
    if (messageId) store.agendaSaveTgMessage(ticket.id, chatId, messageId);
    const res = await approveDepositTicket(ticket.id, { actor: `Telegram (${actorName})`, router });
    await answer(res.ok ? `✅ ACC Rp ${formatNumber(amt)} untuk ${seller.username}!` : res.error || 'Gagal ACC.', !res.ok);
    return;
  }

  m = data.match(/^rej_(web|tp)_(.+)$/);
  if (m) {
    const byChat = m[1] === 'tp';
    const ident = m[2];
    const seller = byChat ? store.findUserByChatId(ident) : store.findUserByUsername(ident);
    const ticket = seller ? store.agendaFindOpenDeposit(seller.username) : null;
    if (ticket) {
      if (messageId) store.agendaSaveTgMessage(ticket.id, chatId, messageId);
      const res = await rejectDepositTicket(ticket.id, { actor: `Telegram (${actorName})`, router });
      await answer(res.ok ? '❌ Deposit ditolak.' : res.error || 'Gagal menolak.', !res.ok);
    } else {
      await editCurrentMsg(`❌ <b>DEPOSIT DITOLAK</b> oleh ${e(actorName)} (${nowDateTime()} WIB)`);
      await answer('❌ Permintaan deposit ditolak.');
    }
    return;
  }

  await answer('Tombol tidak dikenali.');
}

async function processUpdate(update) {
  if (update && update.callback_query) {
    await processCallbackQuery(update.callback_query);
    return;
  }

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
        `/deposit &lt;nominal&gt; [catatan] — Request Deposit Seller\n` +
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

  if (cmd === '/deposit' || cmd === '/topup') {
    const parts = arg.split(/\s+/).filter(Boolean);
    const amount = Number(String(parts[0] || '0').replace(/\D+/g, '')) || 0;
    const note = parts.slice(1).join(' ').trim();
    if (amount < 10000) {
      await tgSendMessage(
        'Gunakan: <code>/deposit 50000 catatan opsional</code> (minimal Rp 10.000)',
        { chat_id: chatId },
        router
      );
      return;
    }
    const seller = store.findUserByChatId(chatId);
    if (!seller) {
      await tgSendMessage(
        `⚠️ Chat ID <code>${e(chatId)}</code> belum terhubung ke akun Seller. Isi Chat ID Anda di Panel Seller / Admin Sellers terlebih dahulu.`,
        { chat_id: chatId },
        router
      );
      return;
    }
    const out = await createDepositRequest({
      user: seller,
      amount,
      note: note || 'Request deposit via Telegram Bot',
      source: 'telegram',
      router,
    });
    await tgSendMessage(
      `✅ <b>Permintaan Deposit Terkirim</b>\n🎫 Tiket: <code>${e(out.ticket.ticket_no)}</code>\n💰 Nominal: <b>Rp ${formatNumber(amount)}</b>\n📡 Diteruskan ke <b>Telegram Admin</b> &amp; <b>Dashboard Admin</b>.`,
      { chat_id: chatId },
      router
    );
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
        const res = await tgRequest(
          'getUpdates',
          { offset, timeout: 20, allowed_updates: ['message', 'callback_query'] },
          cfg,
          28000
        );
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
