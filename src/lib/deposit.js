'use strict';

/**
 * Dual-Channel Seller Deposit Service (Telegram Bot + Admin Dashboard)
 *
 * - Seller deposit requests (from Web Panel OR Telegram Bot) are ALWAYS recorded in
 *   `agenda_tickets` (for Admin Dashboard Live Notifications + Home Widget + Agenda Page)
 *   AND sent to ALL configured Admin Telegram chats with inline `✅ ACC` / `❌ Tolak` buttons.
 * - ACC / Reject can be performed from EITHER channel (Admin Dashboard OR Telegram Bot).
 * - Atomic SQLite transaction guarantees zero double-ACC race conditions.
 * - Cross-channel sync automatically edits/clears Admin Telegram inline buttons AND
 *   notifies the Seller on Telegram when approved or rejected.
 */

const store = require('./db');
const { loadTelegramConfig, tgRequest, tgSendMessage } = require('./telegram');
const { e, formatNumber, nowDate, nowDateTime } = require('./utils');

function getAdminChatIds(cfg) {
  return [cfg.chatId, ...(cfg.extraChatIds || [])]
    .map((x) => String(x || '').trim())
    .filter((v, i, a) => v && a.indexOf(v) === i);
}

function isAdminChatId(chatId, cfg) {
  const cid = String(chatId || '').trim();
  if (!cid) return false;
  if (getAdminChatIds(cfg).includes(cid)) return true;
  const u = store.findUserByChatId(cid);
  return Boolean(u && u.role === 'admin' && Number(u.is_active) === 1);
}

async function createDepositRequest({ user, amount, note = '', source = 'seller_web', router = null }) {
  const activeRouter = router || store.resolveActiveRouter();
  const cleanAmount = Number(amount) || 0;
  const cleanNote = String(note || '').trim();
  const sourceLabel = source === 'telegram' ? 'Telegram Bot' : 'Panel Seller Web';

  const ticket = store.agendaCreateTicket({
    type: 'deposit',
    customer_name: user.username,
    phone: user.phone || '-',
    address: `Saldo saat ini: Rp ${formatNumber(user.balance)}`,
    package_name: 'Deposit Saldo Seller',
    package_amount: cleanAmount,
    description: cleanNote || `Permintaan deposit saldo via ${sourceLabel}`,
    schedule_date: nowDate(),
    source,
    router_id: Number(activeRouter.id || 0),
  });

  const cfg = loadTelegramConfig(activeRouter);
  const targets = cfg.token ? getAdminChatIds(cfg) : [];
  let tgSent = false;
  let tgNote = '';
  let sentCount = 0;

  if (!cfg.token || !targets.length) {
    tgNote = 'Bot Token / Chat ID Admin Telegram belum dikonfigurasi.';
  } else {
    const text =
      `📥 <b>PERMINTAAN DEPOSIT SELLER</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `🎫 Tiket   : <code>${e(ticket.ticket_no)}</code>\n` +
      `👤 Seller  : <b>${e(user.username)}</b>\n` +
      `📱 HP/WA   : <code>${e(user.phone || '-')}</code>\n` +
      `💳 Saldo   : Rp ${formatNumber(user.balance)}\n` +
      `💰 Nominal : <b>Rp ${formatNumber(cleanAmount)}</b>\n` +
      `📝 Catatan : <i>${e(cleanNote || '-')}</i>\n` +
      `📡 Jalur   : ${e(sourceLabel)}\n` +
      `🕒 Waktu   : <code>${nowDateTime()} WIB</code>\n\n` +
      `<i>ACC / Tolak bisa dilakukan langsung di sini atau melalui Notifikasi Dashboard Admin.</i>`;

    const replyMarkup = {
      inline_keyboard: [
        [
          { text: `✅ ACC Rp ${formatNumber(cleanAmount)}`, callback_data: `acc_dep_${ticket.id}` },
          { text: '❌ Tolak', callback_data: `rej_dep_${ticket.id}` },
        ],
      ],
    };

    const errs = [];
    for (const cid of targets) {
      const r = await tgSendMessage(text, { chat_id: cid, reply_markup: replyMarkup }, activeRouter);
      if (r.ok) {
        tgSent = true;
        sentCount += 1;
        if (r.result && r.result.message_id) {
          store.agendaSaveTgMessage(ticket.id, cid, r.result.message_id);
        }
      } else {
        errs.push(r.msg || 'gagal');
      }
    }
    if (!tgSent && errs.length) {
      tgNote = errs[0];
    }
  }

  return {
    ticket,
    tg_sent: tgSent,
    tg_note: tgNote,
    sent_count: sentCount,
  };
}

async function syncTelegramAfterDecision(ticket, decision, { actor, balanceAfter = null, seller = null, router = null, notifyAdminFallback = false }) {
  const activeRouter = router || store.findRouterById(ticket.router_id) || store.resolveActiveRouter();
  const cfg = loadTelegramConfig(activeRouter);
  if (!cfg.token) return;

  const isAcc = decision === 'acc';
  const statusHeader = isAcc ? '✅ <b>DEPOSIT SELLER DISETUJUI</b>' : '❌ <b>DEPOSIT SELLER DITOLAK</b>';
  const finalAdminText =
    `${statusHeader}\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `🎫 Tiket   : <code>${e(ticket.ticket_no)}</code>\n` +
    `👤 Seller  : <b>${e(ticket.customer_name)}</b>\n` +
    `💰 Nominal : <b>Rp ${formatNumber(ticket.package_amount)}</b>\n` +
    (isAcc && balanceAfter !== null ? `💳 Saldo Akhir : <b>Rp ${formatNumber(balanceAfter)}</b>\n` : '') +
    `👤 Diproses : <b>${e(actor)}</b>\n` +
    `🕒 Waktu    : <code>${nowDateTime()} WIB</code>`;

  // 1. Edit all admin Telegram messages that carried the inline keyboard (removes buttons & syncs status)
  const savedMsgs = store.agendaGetTgMessages(ticket.id);
  let editedAny = false;
  for (const m of savedMsgs) {
    const r = await tgRequest(
      'editMessageText',
      {
        chat_id: m.chat_id,
        message_id: m.message_id,
        text: finalAdminText,
        parse_mode: 'HTML',
      },
      cfg,
      8000
    );
    if (r && r.ok) editedAny = true;
  }
  store.agendaClearTgMessages(ticket.id);

  // If approved/rejected from Dashboard and no original Telegram message was edited, notify admin Telegram for audit trail
  if (!editedAny && notifyAdminFallback && cfg.enabled) {
    for (const cid of getAdminChatIds(cfg)) {
      await tgSendMessage(finalAdminText, { chat_id: cid }, activeRouter).catch(() => {});
    }
  }

  // 2. Notify Seller on Telegram if seller has chat_id
  const sellerChatId = String((seller && seller.chat_id) || '').trim();
  if (sellerChatId) {
    const sellerText = isAcc
      ? `✅ <b>DEPOSIT ANDA DISETUJUI!</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `🎫 Tiket : <code>${e(ticket.ticket_no)}</code>\n` +
        `💰 Tambah Saldo : <b>+Rp ${formatNumber(ticket.package_amount)}</b>\n` +
        `💳 Saldo Sekarang : <b>Rp ${formatNumber(balanceAfter ?? (seller ? seller.balance : 0))}</b>\n` +
        `👤 Oleh : ${e(actor)}\n` +
        `🕒 ${nowDateTime()} WIB`
      : `❌ <b>PERMINTAAN DEPOSIT DITOLAK</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `🎫 Tiket : <code>${e(ticket.ticket_no)}</code>\n` +
        `💰 Nominal : <b>Rp ${formatNumber(ticket.package_amount)}</b>\n` +
        `👤 Oleh : ${e(actor)}\n` +
        `Silakan hubungi Admin untuk informasi lebih lanjut.`;
    await tgSendMessage(sellerText, { chat_id: sellerChatId }, activeRouter).catch(() => {});
  }

  if (isAcc && seller && seller.phone) {
    try {
      require('./waGateway')
        .waNotifyEvent(
          'deposit_paid',
          {
            nama: seller.username || ticket.customer_name || 'Seller',
            nominal: formatNumber(ticket.package_amount),
            saldo: formatNumber(balanceAfter ?? seller.balance ?? 0),
          },
          seller.phone,
          activeRouter
        )
        .catch(() => {});
    } catch {}
  }
}

async function approveDepositTicket(ticketId, { actor = 'Admin Dashboard', router = null, notifyAdminFallback = false } = {}) {
  const res = store.agendaApproveDepositAtomic(ticketId, actor);
  if (!res.ok) return res;

  await syncTelegramAfterDecision(res.ticket, 'acc', {
    actor,
    balanceAfter: res.balance_after,
    seller: res.seller,
    router,
    notifyAdminFallback,
  }).catch(() => {});

  return {
    ...res,
    message: `Deposit ${res.ticket.ticket_no} Rp ${formatNumber(res.amount)} untuk ${res.seller.username} di-ACC. Saldo akhir: Rp ${formatNumber(res.balance_after)}.`,
  };
}

async function rejectDepositTicket(ticketId, { actor = 'Admin Dashboard', router = null, notifyAdminFallback = false } = {}) {
  const res = store.agendaRejectDepositAtomic(ticketId, actor);
  if (!res.ok) return res;

  await syncTelegramAfterDecision(res.ticket, 'rej', {
    actor,
    seller: res.seller,
    router,
    notifyAdminFallback,
  }).catch(() => {});

  return {
    ...res,
    message: `Permintaan deposit ${res.ticket.ticket_no} (${res.ticket.customer_name}) ditolak.`,
  };
}

module.exports = {
  getAdminChatIds,
  isAdminChatId,
  createDepositRequest,
  approveDepositTicket,
  rejectDepositTicket,
};
