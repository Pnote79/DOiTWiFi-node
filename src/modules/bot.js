'use strict';

/**
 * DOiTWiFi Pro Interactive Telegram Bot Engine (Dual-Mode: Webhook + Built-in Long-Polling)
 *
 * Full parity & upgrade over simple/app/admin/bot/_handler.php:
 * - Account linking via username Web (auto-binds users.chat_id)
 * - Seller Interactive Menu:
 *     🎟 Beli Voucher (pilih paket dari SQLite profiles, potong saldo atomik, buat di MikroTik, Share WA)
 *     💰 Request Saldo (preset nominal / ketik custom -> 2 jalur: Telegram Admin ACC + Dashboard Admin Live)
 *     🧾 Bayar Tagihan (cari pelanggan / daftar belum lunas -> potong saldo atomik, lunas di MikroTik, kwitansi HMAC + Share WA)
 *     📊 Saldo & Riwayat (ringkasan saldo, voucher, topup & bayar tagihan terakhir)
 * - Admin Interactive Menu:
 *     ⏳ ACC Deposit Pending (daftar pending + tombol ACC/Tolak langsung, sinkron 2 arah dgn Dashboard)
 *     🌐 PPPoE | 📍 Static | 🚫 Isolir | 🔥 Hotspot | 📊 Resource
 *     📡 ACS ONT | 🛰 Starlink | 🏠 Voucher Rumahan (MEMBER) | 📋 Agenda & Income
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
const { parseMikrotikIncomeScripts, getOrderSqliteIncomeFallback } = require('./rpc');
const {
  e,
  formatNumber,
  formatBytes,
  nowDate,
  nowDateTime,
  signInvoicePayload,
} = require('../lib/utils');

// Per-chat short-lived conversation state (linking, billing search, custom deposit)
const chatStates = new Map();
// Short-lived cache for billing queue selections (token -> { queue, chatId, expiresAt })
const billCache = new Map();

const botRuntime = {
  pollingLoopRunning: false,
  mode: 'webhook',
  lastPollAt: null,
  lastUpdateAt: null,
  lastError: '',
  commandsRegisteredFor: '',
  wakeResolver: null,
};

function setChatState(chatId, step, data = {}) {
  chatStates.set(String(chatId), { step, data, expiresAt: Date.now() + 5 * 60 * 1000 });
}

function getChatState(chatId) {
  const key = String(chatId);
  const st = chatStates.get(key);
  if (!st) return null;
  if (Date.now() > st.expiresAt) {
    chatStates.delete(key);
    return null;
  }
  return st;
}

function clearChatState(chatId) {
  chatStates.delete(String(chatId));
}

function cacheBillItem(chatId, item) {
  const now = Date.now();
  for (const [k, v] of billCache.entries()) {
    if (now > v.expiresAt) billCache.delete(k);
  }
  const tok = crypto.randomBytes(4).toString('hex');
  billCache.set(tok, { chatId: String(chatId), item, expiresAt: now + 10 * 60 * 1000 });
  return tok;
}

function getCachedBillItem(chatId, tok) {
  const entry = billCache.get(String(tok));
  if (!entry || Date.now() > entry.expiresAt || entry.chatId !== String(chatId)) return null;
  return entry.item;
}

function getBrandInfo(router) {
  const rawBrand = String(router?.hotspot_dns || router?.name || 'DOiTWiFi').trim();
  const brand = rawBrand.replace(/[\s@]+/g, '') || 'DOiTWiFi';
  const mtDns =
    String(router?.mt_dns || 'hotspot.local')
      .trim()
      .replace(/^https?:\/\//i, '')
      .replace(/\/+$/, '') || 'hotspot.local';
  return { brand, mtDns };
}

function getUserByChat(chatId) {
  const u = store.findUserByChatId(String(chatId || '').trim());
  return u && Number(u.is_active) === 1 ? u : null;
}

function isAdminForBot(user, chatId, cfg) {
  if (user && String(user.role || '').toLowerCase() === 'admin') return true;
  return isAdminChatId(chatId, cfg);
}

function getHotspotPackages() {
  return store.getPakets('hotspot').map((r) => {
    const amount = Math.max(0, Number(r.amount || 0));
    const margin = Math.max(0, Number(r.margin || 0));
    // Di tabel profiles: amount = harga jual, margin = harga modal seller (potong saldo).
    // Jika margin > 0 dan <= amount maka potong saldo = margin (buang untungnya 500, 1000, dst).
    const cost = margin > 0 && margin <= amount ? margin : amount;
    const profit = Math.max(0, amount - cost);
    return {
      id: Number(r.id),
      legacy_id: Number(r.legacy_id || 0),
      name: String(r.name || ''),
      profile: String(r.profile || ''),
      validity: String(r.validity || ''),
      amount,
      margin,
      cost,
      profit,
      length: Math.max(4, Math.min(12, Number(r.length || 6) || 6)),
      limit_bytes: String(r.limit_bytes || ''),
      comment_prefix: String(r.comment_prefix || ''),
    };
  });
}

function randomVoucherCode(len = 6, prefix = '') {
  const alpha = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < len; i++) out += alpha[crypto.randomInt(0, alpha.length)];
  const pfx = String(prefix || '').replace(/[^A-Za-z0-9]/g, '');
  return ((pfx.length <= 3 ? pfx : '') + out).toUpperCase();
}

function limitBytesToRouterOs(raw) {
  const s = String(raw || '').trim();
  if (!s || s === '0') return '0';
  const m = s.match(/^(\d+(?:\.\d+)?)\s*([KMG])?B?$/i);
  if (!m) return '0';
  const num = Number(m[1]);
  const unit = String(m[2] || '').toUpperCase();
  if (unit === 'G') return String(Math.round(num * 1073741824));
  if (unit === 'M') return String(Math.round(num * 1048576));
  if (unit === 'K') return String(Math.round(num * 1024));
  if (num > 0 && num <= 500) return String(Math.round(num * 1073741824));
  return String(Math.round(num));
}

function buildMainMenu(chatId, cfg, router) {
  const user = getUserByChat(chatId);
  const { brand } = getBrandInfo(router);
  const admin = isAdminForBot(user, chatId, cfg);

  if (!user && !admin) {
    return {
      text:
        `👋 <b>Selamat Datang di ${e(brand)}!</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `🆔 ID Telegram: <code>${e(chatId)}</code>\n` +
        `📌 Status: <b>Belum Terdaftar</b>\n\n` +
        `Klik tombol di bawah untuk menautkan akun Seller / Admin Web Anda ke Telegram.`,
      kb: [[{ text: '📝 Daftar / Link Akun', callback_data: 'reg_user' }]],
    };
  }

  const role = admin ? 'ADMIN' : String(user?.role || 'SELLER').toUpperCase();
  const uname = user ? user.username : 'Admin';
  const balance = Number(user?.balance || 0);
  const agSummary = store.agendaSummaryCounts(Number(router?.id || 0));

  const text =
    `✨ <b>DASHBOARD ${e(role)} · ${e(brand)}</b> ✨\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `👤 Akun   : <b>${e(uname)}</b>\n` +
    `💳 Saldo  : <b>Rp ${formatNumber(balance)}</b>\n` +
    (admin && agSummary.deposit_open > 0
      ? `🔔 Pending: <b>${agSummary.deposit_open} Request Deposit</b> menunggu ACC\n`
      : '') +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `<i>Pilih layanan cepat di bawah ini:</i>`;

  const kb = [
    [
      { text: '🎟 Beli Voucher', callback_data: 'menu_vch' },
      { text: '💰 Request Saldo', callback_data: 'menu_tp' },
    ],
    [
      { text: '🧾 Bayar Tagihan', callback_data: 'menu_bill' },
      { text: '📊 Saldo & Riwayat', callback_data: 'menu_hist' },
    ],
  ];

  if (admin) {
    const depLbl = agSummary.deposit_open > 0 ? `⏳ ACC Deposit (${agSummary.deposit_open})` : '⏳ ACC Deposit';
    kb.push([
      { text: depLbl, callback_data: 'adm_dep_list' },
      { text: '📋 Agenda & Income', callback_data: 'adm_agenda' },
    ]);
    kb.push([
      { text: '🌐 PPPoE', callback_data: 'pop_pppoe' },
      { text: '📍 Static', callback_data: 'pop_static' },
      { text: '🚫 Isolir', callback_data: 'pop_isolir' },
    ]);
    kb.push([
      { text: '🔥 Hotspot', callback_data: 'pop_hsp' },
      { text: '📊 Resource', callback_data: 'pop_res' },
    ]);
    kb.push([
      { text: '📡 ACS ONT', callback_data: 'acs_all' },
      { text: '🛰 Starlink', callback_data: 'pop_starlink' },
    ]);
    kb.push([
      { text: '🏠 Voucher Rumahan', callback_data: 'menu_member' },
      { text: '🔄 Refresh', callback_data: 'back_main' },
    ]);
  } else {
    kb.push([{ text: '🔄 Refresh Saldo', callback_data: 'back_main' }]);
  }

  return { text, kb };
}

async function editOrSend(chatId, msgId, text, kb, cfg) {
  const payload = {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
  };
  if (kb && kb.length) payload.reply_markup = { inline_keyboard: kb };

  if (msgId) {
    const r = await tgRequest('editMessageText', { ...payload, message_id: msgId }, cfg, 10000);
    if (r && r.ok) return r;
    if (r && /message is not modified/i.test(String(r.description || ''))) return r;
  }
  return tgRequest('sendMessage', payload, cfg, 10000);
}

async function getStarlinkTelemetry() {
  const url = store.getSetting('starlink_url', process.env.STARLINK_URL || 'http://172.17.0.2:8081');
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(4000) });
    const raw = await resp.json();
    const d = raw && raw.dishGetStatus;
    if (!d) return '❌ <b>Data Starlink tidak ditemukan.</b>';
    const down = (Number(d.downlinkThroughputBps || 0) / 1e6).toFixed(1);
    const up = (Number(d.uplinkThroughputBps || 0) / 1e6).toFixed(1);
    const ping = Math.round(Number(d.popPingLatencyMs || 0));
    const snr = d.isSnrAboveNoiseFloor ? '🟢 STABLE' : '🔴 WEAK';
    const sec = Number(d.deviceState?.uptimeS || 0);
    const uptime = `${Math.floor(sec / 3600)}j ${Math.floor((sec % 3600) / 60)}m`;
    return (
      `🛰 <b>STARLINK TELEMETRY</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `📥 Download : <b>${down} Mbps</b>\n` +
      `📤 Upload   : <b>${up} Mbps</b>\n` +
      `⏱ Latency  : <b>${ping} ms</b>\n` +
      `📡 Signal   : <b>${snr}</b>\n` +
      `⏰ Uptime   : <code>${uptime}</code>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `🕒 ${nowDateTime()} WIB`
    );
  } catch {
    return `❌ <b>Starlink Bridge Offline</b>\nPastikan gRPC server aktif di <code>${e(url)}</code>.`;
  }
}

async function getAcsSummary(router) {
  let acsUrl = String(router?.acs_url || store.getSetting('acs_url', '')).trim();
  if (!acsUrl) {
    try {
      const srv = store.app().prepare('SELECT url FROM acs_servers WHERE is_active = 1 ORDER BY id ASC LIMIT 1').get();
      if (srv && srv.url) acsUrl = String(srv.url).trim();
    } catch {}
  }
  if (!acsUrl) return { ok: false, text: '❌ URL ACS belum dikonfigurasi di Settings / Menu ACS.' };
  let endpoint = acsUrl.replace(/\/+$/, '');
  if (!endpoint.endsWith('/devices')) endpoint += '/devices/';
  const proj =
    '_productClass,VirtualParameters.get_active_ip,VirtualParameters.rx_power,InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID,_lastInform';
  try {
    const resp = await fetch(`${endpoint}?projection=${encodeURIComponent(proj)}`, { signal: AbortSignal.timeout(8000) });
    const list = await resp.json();
    if (!Array.isArray(list) || !list.length) return { ok: false, text: '❌ Data perangkat ACS kosong / server ACS offline.' };
    const nowMs = Date.now();
    let msg = `📡 <b>DATA PERANGKAT ACS (${list.length})</b>\n━━━━━━━━━━━━━━━━━━━━\n`;
    for (const d of list.slice(0, 15)) {
      const ssid = d?.InternetGatewayDevice?.LANDevice?.[1]?.WLANConfiguration?.[1]?.SSID?._value || '-';
      const lastMs = d?._lastInform ? Date.parse(d._lastInform) : 0;
      const status = lastMs && nowMs - lastMs < 300000 ? '🟢 Online' : '🔴 Offline';
      const ip = d?.VirtualParameters?.get_active_ip?._value || '-';
      const rx = d?.VirtualParameters?.rx_power?._value || '-';
      msg += `• <code>${e(d._id || '-')}</code> ${status}\n  IP: ${e(ip)} | SSID: ${e(ssid)} | RX: ${e(rx)}\n`;
      if (msg.length > 3500) {
        msg += '<i>...dan perangkat lainnya</i>';
        break;
      }
    }
    return { ok: true, text: msg };
  } catch (err) {
    return { ok: false, text: `❌ Gagal terhubung ke ACS: ${e(err.message)}` };
  }
}

async function renderBillSearchResult(chatId, msgId, query, router, cfg, user) {
  let list = [];
  try {
    list = await searchCustomerQueues(query, router);
  } catch (err) {
    await editOrSend(
      chatId,
      msgId,
      `⚠️ <b>Gagal mencari tagihan:</b> ${e(err.message)}`,
      [[{ text: '🔙 Menu Tagihan', callback_data: 'menu_bill' }, { text: '🏠 Utama', callback_data: 'back_main' }]],
      cfg
    );
    return;
  }

  if (!list.length) {
    await editOrSend(
      chatId,
      msgId,
      `❌ Pelanggan <code>${e(query)}</code> tidak ditemukan.\nKetik ulang nama / IP / No. WA pelanggan, atau klik daftar belum lunas.`,
      [
        [{ text: '📋 Daftar Belum Lunas', callback_data: 'bill_unpaid_0' }],
        [{ text: '🏠 Menu Utama', callback_data: 'back_main' }],
      ],
      cfg
    );
    return;
  }

  const kb = [];
  for (const c of list.slice(0, 10)) {
    const tok = cacheBillItem(chatId, c);
    const icon = c.paid ? '✅' : '⏳';
    kb.push([
      {
        text: `${icon} ${String(c.name || '-').slice(0, 22)} · Rp ${formatNumber(c.total)}`,
        callback_data: `bill_view_${tok}`,
      },
    ]);
  }
  kb.push([
    { text: '🔍 Cari Lagi', callback_data: 'menu_bill' },
    { text: '🏠 Utama', callback_data: 'back_main' },
  ]);

  const bal = Number(user?.balance || 0);
  await editOrSend(
    chatId,
    msgId,
    `🧾 <b>HASIL PENCARIAN TAGIHAN (${list.length})</b>\n` +
      `🔍 Kata kunci: <code>${e(query)}</code>\n` +
      `💳 Saldo Anda: <b>Rp ${formatNumber(bal)}</b>\n\n` +
      `Pilih pelanggan di bawah untuk melihat detail / bayar:`,
    kb,
    cfg
  );
}

async function renderUnpaidBillsPage(chatId, msgId, page, router, cfg, user) {
  let all = [];
  try {
    all = await searchCustomerQueues('', router, { allowEmpty: true });
  } catch (err) {
    await editOrSend(
      chatId,
      msgId,
      `⚠️ Router MikroTik offline / gagal memuat tagihan: ${e(err.message)}`,
      [[{ text: '🏠 Menu Utama', callback_data: 'back_main' }]],
      cfg
    );
    return;
  }
  const unpaid = all.filter((c) => !c.paid && Number(c.total || 0) > 0);
  const perPage = 8;
  const totalPages = Math.max(1, Math.ceil(unpaid.length / perPage));
  const curPage = Math.max(0, Math.min(totalPages - 1, Number(page) || 0));
  const slice = unpaid.slice(curPage * perPage, (curPage + 1) * perPage);

  const kb = slice.map((c) => {
    const tok = cacheBillItem(chatId, c);
    return [
      {
        text: `⏳ ${String(c.name || '-').slice(0, 22)} · Rp ${formatNumber(c.total)}`,
        callback_data: `bill_view_${tok}`,
      },
    ];
  });

  const nav = [];
  if (curPage > 0) nav.push({ text: '⬅️ Prev', callback_data: `bill_unpaid_${curPage - 1}` });
  if (curPage < totalPages - 1) nav.push({ text: 'Next ➡️', callback_data: `bill_unpaid_${curPage + 1}` });
  if (nav.length) kb.push(nav);
  kb.push([
    { text: '🔍 Cari Nama/IP', callback_data: 'menu_bill' },
    { text: '🏠 Utama', callback_data: 'back_main' },
  ]);

  const bal = Number(user?.balance || 0);
  await editOrSend(
    chatId,
    msgId,
    `📋 <b>TAGIHAN BELUM LUNAS (${unpaid.length})</b>\n` +
      `💳 Saldo Anda: <b>Rp ${formatNumber(bal)}</b> · Hal ${curPage + 1}/${totalPages}\n\n` +
      (unpaid.length ? 'Pilih pelanggan untuk bayar tagihan (potong saldo):' : '✅ Semua pelanggan sudah berstatus LUNAS!'),
    kb,
    cfg
  );
}

async function renderAdminPendingDeposits(chatId, msgId, router, cfg) {
  const list = store.agendaListTickets({ status: 'aktif', type: 'deposit', routerId: Number(router?.id || 0), limit: 10 });
  const kb = [];
  let text = `⏳ <b>ANTRIAN REQUEST DEPOSIT (${list.length})</b>\n━━━━━━━━━━━━━━━━━━━━\n`;
  if (!list.length) {
    text += '✅ Tidak ada permintaan deposit yang menunggu ACC.\n';
  } else {
    for (const t of list) {
      text +=
        `• <code>${e(t.ticket_no)}</code> · <b>${e(t.customer_name)}</b>\n` +
        `  💰 <b>Rp ${formatNumber(t.package_amount)}</b> · ${e(String(t.description || '-').slice(0, 50))}\n`;
      kb.push([
        { text: `✅ ACC ${t.customer_name} (${formatNumber(t.package_amount)})`, callback_data: `acc_dep_${t.id}` },
        { text: '❌ Tolak', callback_data: `rej_dep_${t.id}` },
      ]);
    }
  }
  kb.push([
    { text: '🔄 Refresh', callback_data: 'adm_dep_list' },
    { text: '🏠 Menu Utama', callback_data: 'back_main' },
  ]);
  await editOrSend(chatId, msgId, text, kb, cfg);
}

/* ==================== CALLBACK QUERY HANDLER ==================== */

async function processCallbackQuery(cb) {
  const cbId = String(cb.id || '');
  const chatId = String(cb.message?.chat?.id || cb.from?.id || '');
  const msgId = Number(cb.message?.message_id || 0);
  const data = String(cb.data || '').trim();
  const actorName = cb.from?.username
    ? `@${cb.from.username}`
    : [cb.from?.first_name, cb.from?.last_name].filter(Boolean).join(' ') || 'Admin Telegram';

  const router = store.resolveActiveRouter();
  const cfg = loadTelegramConfig(router);
  const user = getUserByChat(chatId);
  const isAdmin = isAdminForBot(user, chatId, cfg);
  const { brand, mtDns } = getBrandInfo(router);

  const answer = (text = '', showAlert = false) =>
    tgRequest(
      'answerCallbackQuery',
      { callback_query_id: cbId, text: String(text || '').slice(0, 195), show_alert: showAlert },
      cfg,
      8000
    );

  // 1. LINK AKUN
  if (data === 'reg_user') {
    setChatState(chatId, 'await_link_username');
    await editOrSend(
      chatId,
      msgId,
      `🔍 <b>Tautkan Akun ${e(brand)}</b>\n\nSilakan ketikkan <b>USERNAME</b> akun Web Seller / Admin Anda lalu kirim:`,
      [[{ text: '🔙 Batal', callback_data: 'back_main' }]],
      cfg
    );
    await answer();
    return;
  }

  // 2. KEMBALI KE MENU UTAMA
  if (data === 'back_main') {
    clearChatState(chatId);
    const { text, kb } = buildMainMenu(chatId, cfg, router);
    await editOrSend(chatId, msgId, text, kb, cfg);
    await answer();
    return;
  }

  // 3. ACC / TOLAK DEPOSIT (ADMIN) — acc_dep_<id> | rej_dep_<id>
  let m = data.match(/^(acc|rej)_dep_(\d+)$/);
  if (m) {
    if (!isAdmin) {
      await answer('Hanya Admin yang dapat memproses deposit.', true);
      return;
    }
    const kind = m[1];
    const ticketId = Number(m[2]);
    if (msgId) store.agendaSaveTgMessage(ticketId, chatId, msgId);

    if (kind === 'acc') {
      const res = await approveDepositTicket(ticketId, { actor: `Telegram (${actorName})`, router });
      if (res.ok) {
        await answer(`✅ ACC Rp ${formatNumber(res.amount)} untuk ${res.seller.username}!`);
      } else {
        await answer(res.error || 'Gagal memproses ACC.', true);
        if (res.already && res.ticket) {
          const stLbl = res.status === 'selesai' ? '✅ SUDAH DISETUJUI SEBELUMNYA' : '❌ SUDAH DITOLAK SEBELUMNYA';
          await editOrSend(
            chatId,
            msgId,
            `${stLbl}\n🎫 Tiket: <code>${e(res.ticket.ticket_no)}</code>\n👤 Seller: <b>${e(res.ticket.customer_name)}</b>\n💰 Nominal: <b>Rp ${formatNumber(res.ticket.package_amount)}</b>`,
            [[{ text: '🏠 Menu Utama', callback_data: 'back_main' }]],
            cfg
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
        await editOrSend(
          chatId,
          msgId,
          `${stLbl}\n🎫 Tiket: <code>${e(res.ticket.ticket_no)}</code>\n👤 Seller: <b>${e(res.ticket.customer_name)}</b>\n💰 Nominal: <b>Rp ${formatNumber(res.ticket.package_amount)}</b>`,
          [[{ text: '🏠 Menu Utama', callback_data: 'back_main' }]],
          cfg
        );
      }
    }
    return;
  }

  // 3b. LEGACY ACC / TOLAK DEPOSIT (acc_web_*, acc_tp_*, rej_web_*, rej_tp_*)
  m = data.match(/^acc_(web|tp)_(.+)_(\d+)$/);
  if (m) {
    if (!isAdmin) { await answer('Hanya Admin yang dapat memproses deposit.', true); return; }
    const seller = m[1] === 'tp' ? store.findUserByChatId(m[2]) : store.findUserByUsername(m[2]);
    const amt = Number(m[3]);
    if (!seller) { await answer('Seller tidak ditemukan.', true); return; }
    let ticket = store.agendaFindOpenDeposit(seller.username, amt);
    if (!ticket) {
      ticket = store.agendaCreateTicket({
        type: 'deposit',
        customer_name: seller.username,
        phone: seller.phone || '-',
        address: `Saldo saat ini: Rp ${formatNumber(seller.balance)}`,
        package_name: 'Deposit Saldo Seller',
        package_amount: amt,
        description: 'ACC Deposit via Telegram',
        schedule_date: nowDate(),
        source: 'telegram',
        router_id: Number(router.id || 0),
      });
    }
    if (msgId) store.agendaSaveTgMessage(ticket.id, chatId, msgId);
    const res = await approveDepositTicket(ticket.id, { actor: `Telegram (${actorName})`, router });
    await answer(res.ok ? `✅ ACC Rp ${formatNumber(amt)} untuk ${seller.username}!` : res.error || 'Gagal ACC.', !res.ok);
    return;
  }

  m = data.match(/^rej_(web|tp)_(.+)$/);
  if (m) {
    if (!isAdmin) { await answer('Hanya Admin yang dapat memproses deposit.', true); return; }
    const seller = m[1] === 'tp' ? store.findUserByChatId(m[2]) : store.findUserByUsername(m[2]);
    const ticket = seller ? store.agendaFindOpenDeposit(seller.username) : null;
    if (ticket) {
      if (msgId) store.agendaSaveTgMessage(ticket.id, chatId, msgId);
      const res = await rejectDepositTicket(ticket.id, { actor: `Telegram (${actorName})`, router });
      await answer(res.ok ? '❌ Deposit ditolak.' : res.error || 'Gagal menolak.', !res.ok);
    } else {
      await editOrSend(chatId, msgId, `❌ <b>DEPOSIT DITOLAK</b> oleh ${e(actorName)} (${nowDateTime()} WIB)`, [], cfg);
      await answer('❌ Permintaan deposit ditolak.');
    }
    return;
  }

  // 4. SELLER: MENU BELI VOUCHER
  if (data === 'menu_vch') {
    if (!user) { await answer('❌ Akun belum tertaut. Kirim /start terlebih dahulu.', true); return; }
    const pkgs = getHotspotPackages();
    if (!pkgs.length) {
      await answer('❌ Belum ada paket voucher di database.', true);
      return;
    }
    const kb = [];
    for (let i = 0; i < pkgs.length; i += 2) {
      const row = [];
      for (const p of pkgs.slice(i, i + 2)) {
        row.push({ text: `🎟 ${p.name}`, callback_data: `vch_ask_${p.id}` });
      }
      kb.push(row);
    }
    kb.push([{ text: '🔙 Menu Utama', callback_data: 'back_main' }]);
    await editOrSend(
      chatId,
      msgId,
      `🎟 <b>PILIH PAKET VOUCHER HOTSPOT</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `👤 Akun  : <b>${e(user.username)}</b>\n` +
        `💳 Saldo : <b>Rp ${formatNumber(user.balance)}</b>\n\n` +
        `<i>Harga pada tombol adalah harga modal (potong saldo).</i>`,
      kb,
      cfg
    );
    await answer();
    return;
  }

  // 4b. KONFIRMASI VOUCHER
  if (data.startsWith('vch_ask_')) {
    if (!user) { await answer('❌ Akun belum tertaut.', true); return; }
    const pkgId = Number(data.slice(8));
    const sel = getHotspotPackages().find((p) => p.id === pkgId || p.legacy_id === pkgId);
    if (!sel) { await answer('❌ Paket tidak ditemukan.', true); return; }
    const curBal = Number(user.balance || 0);
    const enough = isAdmin || curBal >= sel.cost;
    const kb = enough
      ? [
          [{ text: `✅ Buat Voucher (-Rp ${formatNumber(sel.cost)})`, callback_data: `vchbuat_${sel.id}` }],
          [{ text: '🔙 Pilih Paket Lain', callback_data: 'menu_vch' }, { text: '🏠 Utama', callback_data: 'back_main' }],
        ]
      : [
          [{ text: '💰 Request Saldo Sekarang', callback_data: 'menu_tp' }],
          [{ text: '🔙 Kembali', callback_data: 'menu_vch' }],
        ];
    await editOrSend(
      chatId,
      msgId,
      `🎫 <b>KONFIRMASI BUAT VOUCHER</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `📦 Paket       : <b>${e(sel.name)}</b>\n` +
        `⏳ Masa Aktif  : ${e(sel.validity || '-')}\n` +
        `💵 Harga Jual  : Rp ${formatNumber(sel.amount)}\n` +
        `💳 Potong Saldo: <b>Rp ${formatNumber(sel.cost)}</b>\n` +
        `🏦 Saldo Anda  : <b>Rp ${formatNumber(curBal)}</b>\n` +
        (enough ? '\nKlik tombol di bawah untuk langsung generate di MikroTik:' : '\n⚠️ <b>Saldo tidak mencukupi!</b> Silakan Request Saldo dulu.'),
      kb,
      cfg
    );
    await answer();
    return;
  }

  // 4c. EKSEKUSI BUAT VOUCHER (POTONG SALDO ATOMIK + MIKROTIK + LOG)
  if (data.startsWith('vchbuat_')) {
    if (!user) { await answer('❌ Akun tidak terdaftar.', true); return; }
    const pkgId = Number(data.slice(8));
    const sel = getHotspotPackages().find((p) => p.id === pkgId || p.legacy_id === pkgId);
    if (!sel) { await answer('❌ Paket voucher tidak ditemukan.', true); return; }

    const freshUser = store.findUserById(user.id) || user;
    const curBal = Number(freshUser.balance || 0);
    if (!isAdmin && curBal < sel.cost) {
      await answer(`❌ Saldo kurang! Saldo: Rp ${formatNumber(curBal)}, Modal: Rp ${formatNumber(sel.cost)}`, true);
      return;
    }

    const api = await store.connectRouter(router, 6000);
    if (!api) {
      await answer('❌ Router MikroTik sedang offline / gagal terhubung.', true);
      return;
    }

    const vc = randomVoucherCode(sel.length, sel.comment_prefix);
    const limitByte = limitBytesToRouterOs(sel.limit_bytes);
    const payload = {
      name: vc,
      password: vc,
      profile: sel.profile,
      comment: `vc-bot|${freshUser.username}|${sel.amount}|${nowDateTime().slice(0, 16)}`,
    };
    if (limitByte !== '0') payload['limit-bytes-total'] = limitByte;

    try {
      await api.comm('/ip/hotspot/user/add', payload);
    } catch (err) {
      api.disconnect();
      await answer(`❌ MikroTik error: ${err.message}`, true);
      return;
    }
    api.disconnect();

    const db = store.app();
    let balAfter = curBal;
    if (!isAdmin && sel.cost > 0) {
      const upd = db
        .prepare('UPDATE users SET balance = balance - ? WHERE id = ? AND balance >= ?')
        .run(sel.cost, freshUser.id, sel.cost);
      if (!upd || Number(upd.changes) < 1) {
        await answer('❌ Saldo tidak cukup saat proses potong saldo.', true);
        return;
      }
      balAfter = Math.max(0, curBal - sel.cost);
    }

    try {
      db.prepare(
        `INSERT INTO seller_voucher_logs
         (user_id, seller_name, profile_id, profile_name, profile_code, voucher_code, sell_price, cost_price, profit, balance_before, balance_after, limit_bytes, validity, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(
        freshUser.id,
        freshUser.username,
        sel.id,
        sel.name,
        sel.profile,
        vc,
        sel.amount,
        sel.cost,
        Math.max(0, sel.amount - sel.cost),
        curBal,
        balAfter,
        Number(limitByte) || 0,
        sel.validity,
        nowDateTime()
      );
    } catch {}

    const waText = `*${brand}*\nKode Voucher: ${vc}\nPaket: ${sel.name}\nHarga: Rp ${formatNumber(sel.amount)}\nLogin: http://${mtDns}`;
    const dataLbl = sel.limit_bytes ? `${sel.limit_bytes}${/^\d+$/.test(sel.limit_bytes) ? ' GB' : ''}` : 'Unlimited';

    await tgRequest(
      'sendMessage',
      {
        chat_id: chatId,
        parse_mode: 'HTML',
        text:
          `🎫 <b>VOUCHER ${e(brand)} BERHASIL DIBUAT</b>\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `🔑 Kode  : <code>${e(vc)}</code>\n` +
          `📦 Paket : <b>${e(sel.name)}</b>\n` +
          `📊 Kuota : <b>${e(dataLbl)}</b>\n` +
          `💰 Harga : <b>Rp ${formatNumber(sel.amount)}</b>\n` +
          `🌐 Login : <code>http://${e(mtDns)}</code>\n` +
          `💳 Sisa Saldo: <b>Rp ${formatNumber(balAfter)}</b>\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `<i>Tap kode di atas untuk menyalin.</i>`,
        reply_markup: {
          inline_keyboard: [
            [{ text: '📤 Share ke WhatsApp', url: `https://wa.me/?text=${encodeURIComponent(waText)}` }],
            [
              { text: '🎟 Buat Lagi', callback_data: 'menu_vch' },
              { text: '🏠 Menu Utama', callback_data: 'back_main' },
            ],
          ],
        },
      },
      cfg,
      10000
    );
    await answer('✅ Voucher berhasil dibuat!');
    return;
  }

  // 5. SELLER: MENU REQUEST SALDO (2 JALUR: TELEGRAM + DASHBOARD ADMIN)
  if (data === 'menu_tp') {
    if (!user) { await answer('❌ Akun belum tertaut.', true); return; }
    const kb = [
      [
        { text: '💵 Rp 20.000', callback_data: 'req_20000' },
        { text: '💵 Rp 50.000', callback_data: 'req_50000' },
      ],
      [
        { text: '💵 Rp 100.000', callback_data: 'req_100000' },
        { text: '💵 Rp 200.000', callback_data: 'req_200000' },
      ],
      [
        { text: '💵 Rp 300.000', callback_data: 'req_300000' },
        { text: '💵 Rp 500.000', callback_data: 'req_500000' },
      ],
      [
        { text: '✏️ Nominal Lain', callback_data: 'req_custom' },
        { text: '🔙 Menu Utama', callback_data: 'back_main' },
      ],
    ];
    await editOrSend(
      chatId,
      msgId,
      `💰 <b>REQUEST TOP UP SALDO SELLER</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `👤 Akun  : <b>${e(user.username)}</b>\n` +
        `💳 Saldo : <b>Rp ${formatNumber(user.balance)}</b>\n\n` +
        `Pilih nominal deposit (akan langsung dikirim ke <b>Telegram Admin</b> &amp; <b>Dashboard Admin</b>):`,
      kb,
      cfg
    );
    await answer();
    return;
  }

  if (data === 'req_custom') {
    if (!user) { await answer('❌ Akun belum tertaut.', true); return; }
    setChatState(chatId, 'await_deposit_custom');
    await editOrSend(
      chatId,
      msgId,
      `✏️ <b>Nominal Deposit Custom</b>\n\nKetik nominal (min. 10000) dan catatan opsional.\nContoh: <code>75000 transfer BCA</code>`,
      [[{ text: '🔙 Kembali', callback_data: 'menu_tp' }]],
      cfg
    );
    await answer();
    return;
  }

  if (data.startsWith('req_')) {
    if (!user) { await answer('❌ Akun belum tertaut.', true); return; }
    const nom = Number(data.slice(4)) || 0;
    if (nom < 10000) { await answer('❌ Nominal minimal Rp 10.000.', true); return; }
    const out = await createDepositRequest({
      user,
      amount: nom,
      note: 'Permintaan deposit via Menu Telegram Bot',
      source: 'telegram',
      router,
    });
    await editOrSend(
      chatId,
      msgId,
      `✅ <b>REQUEST DEPOSIT TERKIRIM!</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `🎫 Tiket   : <code>${e(out.ticket.ticket_no)}</code>\n` +
        `💰 Nominal : <b>Rp ${formatNumber(nom)}</b>\n` +
        `📡 Jalur   : Telegram Admin &amp; Dashboard Admin\n\n` +
        `<i>Mohon tunggu Admin ACC. Anda akan otomatis menerima notifikasi saat saldo masuk.</i>`,
      [[{ text: '🏠 Menu Utama', callback_data: 'back_main' }]],
      cfg
    );
    await answer(`✅ Request Rp ${formatNumber(nom)} terkirim!`);
    return;
  }

  // 6. SELLER / ADMIN: MENU BAYAR TAGIHAN (POTONG SALDO)
  if (data === 'menu_bill') {
    if (!user) { await answer('❌ Akun belum tertaut.', true); return; }
    setChatState(chatId, 'await_bill_query');
    await editOrSend(
      chatId,
      msgId,
      `🧾 <b>BAYAR TAGIHAN PELANGGAN (POTONG SALDO)</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `💳 Saldo Anda: <b>Rp ${formatNumber(user.balance)}</b>\n\n` +
        `Ketik <b>Nama Pelanggan, ID, No. WA, atau IP</b> lalu kirim pesan ini untuk mencari tagihan.\n` +
        `Atau klik tombol <b>📋 Daftar Belum Lunas</b> di bawah:`,
      [
        [{ text: '📋 Daftar Belum Lunas', callback_data: 'bill_unpaid_0' }],
        [{ text: '🔙 Menu Utama', callback_data: 'back_main' }],
      ],
      cfg
    );
    await answer();
    return;
  }

  if (data.startsWith('bill_unpaid_')) {
    if (!user) { await answer('❌ Akun belum tertaut.', true); return; }
    clearChatState(chatId);
    const page = Number(data.slice(12)) || 0;
    await answer('⏳ Memuat daftar tagihan...');
    await renderUnpaidBillsPage(chatId, msgId, page, router, cfg, user);
    return;
  }

  if (data.startsWith('bill_view_')) {
    if (!user) { await answer('❌ Akun belum tertaut.', true); return; }
    const tok = data.slice(10);
    const c = getCachedBillItem(chatId, tok);
    if (!c) {
      await answer('⏳ Sesi pencarian kedaluwarsa, silakan cari ulang.', true);
      return;
    }
    const freshUser = store.findUserById(user.id) || user;
    const bal = Number(freshUser.balance || 0);
    const amountRp = Number(c.total || 0);
    const canPay = !c.paid && amountRp > 0 && (isAdmin || bal >= amountRp);

    const kb = [];
    if (canPay) {
      kb.push([
        {
          text: isAdmin
            ? `✅ Lunasi Tagihan (Rp ${formatNumber(amountRp)})`
            : `💳 Bayar & Potong Saldo (-Rp ${formatNumber(amountRp)})`,
          callback_data: `bill_pay_${tok}`,
        },
      ]);
    } else if (!c.paid && !isAdmin && bal < amountRp) {
      kb.push([{ text: '💰 Saldo Kurang · Request Saldo', callback_data: 'menu_tp' }]);
    }
    kb.push([
      { text: '📋 Daftar Belum Lunas', callback_data: 'bill_unpaid_0' },
      { text: '🏠 Utama', callback_data: 'back_main' },
    ]);

    await editOrSend(
      chatId,
      msgId,
      `🧾 <b>DETAIL TAGIHAN PELANGGAN</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `👤 Nama    : <b>${e(c.name)}</b>\n` +
        `🌐 IP      : <code>${e(c.target || '-')}</code>\n` +
        `📦 Paket   : <b>${e(c.paket || '-')}</b>\n` +
        `💰 Tagihan : <b>Rp ${formatNumber(amountRp)}</b>\n` +
        `📅 J.Tempo : ${e(c.due_date || '-')}\n` +
        `📌 Status  : <b>${c.paid ? '✅ LUNAS' : '⏳ BELUM LUNAS'}</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `💳 Saldo Anda: <b>Rp ${formatNumber(bal)}</b>` +
        (!c.paid && !isAdmin && bal < amountRp ? '\n⚠️ <i>Saldo tidak cukup untuk membayar tagihan ini.</i>' : ''),
      kb,
      cfg
    );
    await answer();
    return;
  }

  if (data.startsWith('bill_pay_')) {
    if (!user) { await answer('❌ Akun belum tertaut.', true); return; }
    const tok = data.slice(9);
    const c = getCachedBillItem(chatId, tok);
    if (!c) {
      await answer('⏳ Sesi tagihan kedaluwarsa, silakan cari ulang.', true);
      return;
    }
    if (c.paid) {
      await answer('✅ Pelanggan ini sudah LUNAS.', true);
      return;
    }
    const freshUser = store.findUserById(user.id) || user;
    const balBefore = Number(freshUser.balance || 0);
    const amountRp = Number(c.total || 0);
    if (!isAdmin && balBefore < amountRp) {
      await answer(`❌ Saldo tidak cukup! Butuh Rp ${formatNumber(amountRp)}, saldo Rp ${formatNumber(balBefore)}.`, true);
      return;
    }

    const db = store.app();
    let deducted = false;
    let balAfter = balBefore;
    if (!isAdmin && amountRp > 0) {
      const upd = db
        .prepare('UPDATE users SET balance = balance - ? WHERE id = ? AND balance >= ?')
        .run(amountRp, freshUser.id, amountRp);
      if (!upd || Number(upd.changes) < 1) {
        await answer('❌ Saldo tidak mencukupi.', true);
        return;
      }
      deducted = true;
      balAfter = Math.max(0, balBefore - amountRp);
    }

    let paid;
    try {
      paid = await markPaidInRouterQueue(c.queue_id, {
        router,
        amountRp,
        method: `tg-seller-${freshUser.username}`,
      });
    } catch (err) {
      // Refund seller balance if MikroTik failed!
      if (deducted) {
        db.prepare('UPDATE users SET balance = balance + ? WHERE id = ?').run(amountRp, freshUser.id);
      }
      await answer(`❌ Gagal lunasi di MikroTik: ${err.message}`, true);
      return;
    }

    billCache.delete(tok);
    const receiptNo = `TGB-${nowDate().replace(/-/g, '')}-${crypto.randomInt(100, 999)}`;
    const secret = store.getSetting('invoice_hmac_secret', 'doitwifi-inv-secret');
    const signed = signInvoicePayload(
      { id: receiptNo, name: paid.name, total: paid.amount_rp, voucher: `LUNAS (${paid.due_date})`, paid_at: nowDateTime(), kind: 'invoice' },
      secret
    );
    const invPath = `/simple/invoice?d=${encodeURIComponent(signed.d)}&sig=${encodeURIComponent(signed.sig)}`;

    try {
      db.prepare(
        `INSERT INTO seller_billing_logs
         (user_id, seller_name, queue_id, customer_name, customer_ip, customer_wa, amount_rp, voucher, due_date, invoice_url, router_id, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(
        freshUser.id,
        freshUser.username,
        c.queue_id,
        paid.name,
        paid.target || '',
        paid.wa || '',
        paid.amount_rp,
        receiptNo,
        paid.due_date || '',
        invPath,
        Number(router.id || 0),
        nowDateTime()
      );
    } catch {}

    const waReceipt =
      `*STRUK PEMBAYARAN ${brand}*\n` +
      `No: ${receiptNo}\n` +
      `Pelanggan: ${paid.name}\n` +
      `Total: Rp ${formatNumber(paid.amount_rp)} (LUNAS)\n` +
      `Jatuh Tempo Baru: ${paid.due_date || '-'}\n` +
      `Loket: ${freshUser.username}\n` +
      `Terima kasih!`;

    await editOrSend(
      chatId,
      msgId,
      `✅ <b>TAGIHAN BERHASIL DILUNASI!</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `🧾 No. Struk : <code>${e(receiptNo)}</code>\n` +
        `👤 Pelanggan : <b>${e(paid.name)}</b>\n` +
        `🌐 IP        : <code>${e(paid.target || '-')}</code>\n` +
        `💰 Nominal   : <b>Rp ${formatNumber(paid.amount_rp)}</b>\n` +
        `📅 J.Tempo   : <b>${e(paid.due_date || '-')}</b>\n` +
        `💳 Sisa Saldo: <b>Rp ${formatNumber(balAfter)}</b>\n` +
        `🕒 Waktu     : <code>${nowDateTime()} WIB</code>`,
      [
        [{ text: '📤 Share Struk ke WhatsApp', url: `https://wa.me/?text=${encodeURIComponent(waReceipt)}` }],
        [
          { text: '🧾 Bayar Tagihan Lain', callback_data: 'menu_bill' },
          { text: '🏠 Menu Utama', callback_data: 'back_main' },
        ],
      ],
      cfg
    );
    await answer('✅ Pembayaran tagihan lunas!');

    // Notify Admin Telegram if paid by a Seller
    if (!isAdmin && cfg.chatId && String(cfg.chatId) !== String(chatId)) {
      tgSendMessage(
        `🧾 <b>PEMBAYARAN TAGIHAN VIA BOT SELLER</b>\n` +
          `👤 Seller: <b>${e(freshUser.username)}</b>\n` +
          `🏠 Pelanggan: <b>${e(paid.name)}</b>\n` +
          `💰 Nominal: <b>Rp ${formatNumber(paid.amount_rp)}</b> (Potong Saldo)\n` +
          `📅 JT Baru: <b>${e(paid.due_date || '-')}</b>`,
        {},
        router
      ).catch(() => {});
    }
    return;
  }

  // 7. SALDO & RIWAYAT (SELLER / ADMIN)
  if (data === 'menu_hist') {
    if (!user) { await answer('❌ Akun belum tertaut.', true); return; }
    const db = store.app();
    const fresh = store.findUserById(user.id) || user;
    const vchs = db
      .prepare('SELECT voucher_code, profile_name, cost_price, created_at FROM seller_voucher_logs WHERE user_id = ? ORDER BY id DESC LIMIT 5')
      .all(fresh.id);
    const tops = db
      .prepare('SELECT amount, balance_after, message, created_at FROM topup_logs WHERE user_id = ? ORDER BY id DESC LIMIT 4')
      .all(fresh.id);
    const bills = db
      .prepare('SELECT customer_name, amount_rp, created_at FROM seller_billing_logs WHERE user_id = ? ORDER BY id DESC LIMIT 4')
      .all(fresh.id);

    let txt =
      `📊 <b>SALDO &amp; RIWAYAT TRANSAKSI</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `👤 Akun  : <b>${e(fresh.username)}</b>\n` +
      `💳 Saldo : <b>Rp ${formatNumber(fresh.balance)}</b>\n\n`;

    txt += `<b>🎟 5 Voucher Terakhir:</b>\n`;
    txt += vchs.length
      ? vchs.map((v) => `• <code>${e(v.voucher_code)}</code> · ${e(v.profile_name)} (Rp ${formatNumber(v.cost_price)})`).join('\n') + '\n\n'
      : '<i>Belum ada transaksi voucher.</i>\n\n';

    txt += `<b>🧾 Bayar Tagihan Terakhir:</b>\n`;
    txt += bills.length
      ? bills.map((b) => `• <b>${e(b.customer_name)}</b> · Rp ${formatNumber(b.amount_rp)}`).join('\n') + '\n\n'
      : '<i>Belum ada pembayaran tagihan.</i>\n\n';

    txt += `<b>💰 Topup Saldo Terakhir:</b>\n`;
    txt += tops.length
      ? tops.map((t) => `• +Rp ${formatNumber(t.amount)} → Saldo Rp ${formatNumber(t.balance_after)}`).join('\n')
      : '<i>Belum ada riwayat topup.</i>';

    await editOrSend(
      chatId,
      msgId,
      txt,
      [
        [{ text: '🔄 Refresh', callback_data: 'menu_hist' }, { text: '🏠 Menu Utama', callback_data: 'back_main' }],
      ],
      cfg
    );
    await answer();
    return;
  }

  // 8. ADMIN: DAFTAR DEPOSIT PENDING
  if (data === 'adm_dep_list' && isAdmin) {
    await renderAdminPendingDeposits(chatId, msgId, router, cfg);
    await answer();
    return;
  }

  // 9. ADMIN: AGENDA & INCOME (LIVE MIKROTIK /system/script + FALLBACK QRIS)
  if (data === 'adm_agenda' && isAdmin) {
    const c = store.agendaSummaryCounts(Number(router.id || 0));
    let mtInc = null;
    const api = await store.connectRouter(router, 6000);
    if (api) {
      try {
        const scripts = await api.comm('/system/script/print', { '.proplist': 'name,comment' });
        mtInc = parseMikrotikIncomeScripts(scripts);
      } catch {} finally {
        api.disconnect();
      }
    }
    const inc = mtInc || getOrderSqliteIncomeFallback();
    await editOrSend(
      chatId,
      msgId,
      `📋 <b>AGENDA &amp; INCOME RINGKAS</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `🏠 PSB Aktif     : <b>${c.psb_open}</b>\n` +
        `🛠️ Trouble Aktif : <b>${c.trouble_open}</b>\n` +
        `💰 Deposit Aktif : <b>${c.deposit_open}</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `📅 Hari Ini  : <b>Rp ${formatNumber(inc.incomeToday)}</b> (${inc.countToday} trx)\n` +
        `🗓️ Bulan Ini : <b>Rp ${formatNumber(inc.incomeMonth)}</b> (${inc.countMonth} trx)\n` +
        (mtInc
          ? `  • 🎟 Voucher: Rp ${formatNumber(mtInc.voucherMonth)}\n` +
            `  • 📅 Bulanan: Rp ${formatNumber(mtInc.monthlyMonth)}\n`
          : '') +
        `🕒 ${nowDateTime()} WIB`,
      [
        [
          { text: `⏳ ACC Deposit (${c.deposit_open})`, callback_data: 'adm_dep_list' },
          { text: '🔄 Refresh', callback_data: 'adm_agenda' },
        ],
        [{ text: '🏠 Menu Utama', callback_data: 'back_main' }],
      ],
      cfg
    );
    await answer();
    return;
  }

  // 10. ADMIN: STARLINK
  if (data === 'pop_starlink' && isAdmin) {
    const text = await getStarlinkTelemetry();
    await editOrSend(
      chatId,
      msgId,
      text,
      [[{ text: '🔄 Refresh', callback_data: 'pop_starlink' }, { text: '🏠 Utama', callback_data: 'back_main' }]],
      cfg
    );
    await answer();
    return;
  }

  // 11. ADMIN: ACS ONT
  if (data === 'acs_all' && isAdmin) {
    await answer('⏳ Memuat data ACS...');
    const acs = await getAcsSummary(router);
    await editOrSend(
      chatId,
      msgId,
      acs.text,
      [[{ text: '🔄 Refresh', callback_data: 'acs_all' }, { text: '🏠 Utama', callback_data: 'back_main' }]],
      cfg
    );
    return;
  }

  // 12. ADMIN: MONITORING MIKROTIK (PPPoE, Static, Isolir, Hotspot, Resource)
  if (data.startsWith('pop_') && isAdmin) {
    const api = await store.connectRouter(router, 5000);
    if (!api) {
      await answer('❌ Router MikroTik offline / gagal terhubung.', true);
      return;
    }
    let text = 'Nihil.';
    try {
      if (data === 'pop_pppoe') {
        const [all, active] = await Promise.all([api.comm('/ppp/secret/print'), api.comm('/ppp/active/print')]);
        const actSet = new Set(active.map((a) => String(a.name || '')));
        const offList = all.filter((s) => s.name && !actSet.has(String(s.name)));
        text =
          `🌐 <b>STATUS PPPoE</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
          `🟢 Online : <b>${active.length}</b>\n` +
          `🔴 Offline: <b>${offList.length}</b>\n` +
          (offList.length
            ? `\n<b>Daftar Offline (maks 12):</b>\n` + offList.slice(0, 12).map((s) => `• <code>${e(s.name)}</code>`).join('\n')
            : '\n✅ Semua pelanggan PPPoE online!');
      } else if (data === 'pop_static') {
        const nw = await api.comm('/tool/netwatch/print');
        const up = nw.filter((n) => String(n.status || '').toLowerCase() === 'up');
        const down = nw.filter((n) => String(n.status || '').toLowerCase() !== 'up');
        text =
          `📍 <b>STATUS STATIC / NETWATCH</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
          `🟢 UP   : <b>${up.length}</b>\n` +
          `🔴 DOWN : <b>${down.length}</b>\n` +
          (down.length
            ? `\n<b>Perangkat DOWN:</b>\n` + down.slice(0, 12).map((n) => `• ${e(n.comment || n.host || '-')}`).join('\n')
            : '\n✅ Semua AP / Static UP!');
      } else if (data === 'pop_isolir') {
        const isoListName = store.getSetting('isolation_list', 'isolir');
        const [sc, fw] = await Promise.all([
          api.comm('/ppp/secret/print'),
          api.comm('/ip/firewall/address-list/print', { '?list': isoListName }).catch(() => []),
        ]);
        const iso = [];
        for (const s of sc) {
          const cm = String(s.comment || '');
          if (cm.includes('!') || /isolir/i.test(String(s.profile || ''))) {
            iso.push(`• <code>${e(s.name)}</code> (PPP)`);
          }
        }
        for (const f of fw) {
          iso.push(`• ${e(f.comment || f.address || '-')} (FW)`);
        }
        text =
          `🚫 <b>DAFTAR TERISOLIR (${iso.length})</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
          (iso.length ? iso.slice(0, 15).join('\n') : '✅ Tidak ada pelanggan terisolir.');
      } else if (data === 'pop_hsp') {
        const active = await api.comm('/ip/hotspot/active/print');
        text =
          `🔥 <b>HOTSPOT AKTIF (${active.length} User)</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
          (active.length
            ? active
                .slice(0, 15)
                .map((x, i) => `${i + 1}. <code>${e(x.user)}</code> (${e(x.address)}) · ${e(x.uptime)}`)
                .join('\n')
            : 'Tidak ada user hotspot aktif.');
      } else if (data === 'pop_res') {
        const [ident, resRows, hs, ppp] = await Promise.all([
          api.comm('/system/identity/print'),
          api.comm('/system/resource/print'),
          api.comm('/ip/hotspot/active/print'),
          api.comm('/ppp/active/print'),
        ]);
        const r = resRows[0] || {};
        text =
          `📊 <b>RESOURCE · ${e(ident[0]?.name || router.name || 'MikroTik')}</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
          `⚙️ CPU     : <b>${e(r['cpu-load'] || 0)}%</b>\n` +
          `💾 RAM Free: <b>${formatBytes(r['free-memory'])}</b> / ${formatBytes(r['total-memory'])}\n` +
          `⏱️ Uptime  : <code>${e(r.uptime || '-')}</code>\n` +
          `🖥️ Board   : ${e(r['board-name'] || '-')}\n` +
          `📦 RouterOS: ${e(r.version || '-')}\n` +
          `🔥 Hotspot : <b>${hs.length}</b> · 🌐 PPPoE: <b>${ppp.length}</b>\n` +
          `🕒 ${nowDateTime()} WIB`;
      }
    } finally {
      api.disconnect();
    }
    await editOrSend(
      chatId,
      msgId,
      text,
      [[{ text: '🔄 Refresh', callback_data: data }, { text: '🏠 Menu Utama', callback_data: 'back_main' }]],
      cfg
    );
    await answer();
    return;
  }

  // 13. ADMIN: VOUCHER RUMAHAN (PROFILE MEMBER)
  if (data === 'menu_member' && isAdmin) {
    const api = await store.connectRouter(router, 5000);
    if (!api) { await answer('❌ MikroTik offline.', true); return; }
    try {
      const profiles = await api.comm('/ip/hotspot/user/profile/print');
      const memProf = profiles.find((p) => String(p.name || '').trim().toLowerCase() === 'member');
      if (!memProf) {
        api.disconnect();
        await answer('❌ Profile "MEMBER" tidak ditemukan di MikroTik.', true);
        return;
      }
      const vc = randomVoucherCode(6);
      await api.comm('/ip/hotspot/user/add', {
        name: vc,
        password: vc,
        profile: memProf.name,
        comment: `mb-bot|${user?.username || 'admin'}|${nowDateTime().slice(0, 16)}`,
      });
      api.disconnect();
      const waText = `*${brand}*\nKode Member: ${vc}\nPaket: Member\nLogin: http://${mtDns}`;
      await tgRequest(
        'sendMessage',
        {
          chat_id: chatId,
          parse_mode: 'HTML',
          text:
            `🏠 <b>VOUCHER RUMAHAN / MEMBER</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `🔑 Kode  : <code>${e(vc)}</code>\n` +
            `📦 Paket : <b>Member</b>\n` +
            `🌐 Login : <code>http://${e(mtDns)}</code>\n` +
            `<i>Dapat digunakan di seluruh jaringan ${e(brand)}.</i>`,
          reply_markup: {
            inline_keyboard: [
              [{ text: '📤 Share WhatsApp', url: `https://wa.me/?text=${encodeURIComponent(waText)}` }],
              [{ text: '🏠 Menu Utama', callback_data: 'back_main' }],
            ],
          },
        },
        cfg,
        10000
      );
      await answer('✅ Voucher Member berhasil dibuat!');
    } catch (err) {
      api.disconnect();
      await answer(`❌ Gagal buat voucher: ${err.message}`, true);
    }
    return;
  }

  await answer('Menu diperbarui.');
}

/* ==================== MESSAGE HANDLER ==================== */

async function processUpdate(update) {
  botRuntime.lastUpdateAt = nowDateTime();

  if (update && update.callback_query) {
    await processCallbackQuery(update.callback_query);
    return;
  }

  const msg = update.message || update.edited_message;
  if (!msg || !msg.text) return;

  const chatId = String(msg.chat?.id || '');
  const text = String(msg.text || '').trim();
  const fromUser = String(msg.from?.username || msg.from?.first_name || '');
  const router = store.resolveActiveRouter();
  const cfg = loadTelegramConfig(router);
  const user = getUserByChat(chatId);
  const isAdmin = isAdminForBot(user, chatId, cfg);

  const [rawCmd, ...argParts] = text.split(/\s+/);
  const cmd = rawCmd.toLowerCase().split('@')[0];
  const arg = argParts.join(' ').trim();

  if (cmd === '/id' || cmd === '/myid') {
    await tgSendMessage(`🆔 Chat ID Anda: <code>${e(chatId)}</code>`, { chat_id: chatId }, router);
    return;
  }

  if (cmd === '/start' || cmd === '/menu' || cmd === '/help') {
    clearChatState(chatId);
    const { text: menuText, kb } = buildMainMenu(chatId, cfg, router);
    await tgRequest(
      'sendMessage',
      { chat_id: chatId, text: menuText, parse_mode: 'HTML', reply_markup: { inline_keyboard: kb } },
      cfg,
      10000
    );
    return;
  }

  // Handle interactive conversation state (text replies)
  const st = getChatState(chatId);
  if (!text.startsWith('/')) {
    // 1. Account linking (when not linked yet OR in await_link_username state)
    if (!user && (!isAdmin || st?.step === 'await_link_username')) {
      const found = store.findUserByUsername(text);
      if (!found || Number(found.is_active) !== 1) {
        await tgSendMessage(
          `❌ Akun <b>${e(text)}</b> tidak ditemukan / nonaktif di database Web.`,
          { chat_id: chatId },
          router
        );
        return;
      }
      if (String(found.chat_id || '').trim() && String(found.chat_id).trim() !== chatId) {
        await tgSendMessage(
          `⚠️ Akun <b>${e(found.username)}</b> sudah tertaut dengan Telegram lain.`,
          { chat_id: chatId },
          router
        );
        return;
      }
      const tgHandle = fromUser ? `@${fromUser.replace(/^@+/, '')}` : '';
      store.app().prepare('UPDATE users SET chat_id = ?, telegram = ? WHERE id = ?').run(chatId, tgHandle, found.id);
      clearChatState(chatId);
      await tgSendMessage(`✅ <b>Link Akun Berhasil!</b> Selamat datang <b>${e(found.username)}</b>.`, { chat_id: chatId }, router);
      const { text: menuText, kb } = buildMainMenu(chatId, cfg, router);
      await tgRequest(
        'sendMessage',
        { chat_id: chatId, text: menuText, parse_mode: 'HTML', reply_markup: { inline_keyboard: kb } },
        cfg,
        10000
      );
      return;
    }

    // 2. Waiting for billing customer search keyword
    if (st && st.step === 'await_bill_query' && user) {
      clearChatState(chatId);
      await renderBillSearchResult(chatId, 0, text, router, cfg, user);
      return;
    }

    // 3. Waiting for custom deposit amount
    if (st && st.step === 'await_deposit_custom' && user) {
      const parts = text.split(/\s+/).filter(Boolean);
      const amount = Number(String(parts[0] || '0').replace(/\D+/g, '')) || 0;
      const note = parts.slice(1).join(' ').trim();
      if (amount < 10000) {
        await tgSendMessage('⚠️ Nominal minimal Rp 10.000. Contoh: <code>75000 transfer BCA</code>', { chat_id: chatId }, router);
        return;
      }
      clearChatState(chatId);
      const out = await createDepositRequest({
        user,
        amount,
        note: note || 'Request deposit custom via Telegram Bot',
        source: 'telegram',
        router,
      });
      await tgRequest(
        'sendMessage',
        {
          chat_id: chatId,
          parse_mode: 'HTML',
          text:
            `✅ <b>REQUEST DEPOSIT TERKIRIM!</b>\n` +
            `🎫 Tiket: <code>${e(out.ticket.ticket_no)}</code>\n` +
            `💰 Nominal: <b>Rp ${formatNumber(amount)}</b>\n` +
            `📡 Diteruskan ke <b>Telegram Admin</b> &amp; <b>Dashboard Admin</b>.`,
          reply_markup: { inline_keyboard: [[{ text: '🏠 Menu Utama', callback_data: 'back_main' }]] },
        },
        cfg,
        10000
      );
      return;
    }
    return;
  }

  // Slash commands shortcuts (for linked Seller or Admin)
  if (!user && !isAdmin) {
    await tgSendMessage(
      `👋 Chat ID Anda <code>${e(chatId)}</code> belum tertaut. Kirim /start untuk menautkan akun.`,
      { chat_id: chatId },
      router
    );
    return;
  }

  if (cmd === '/voucher' || cmd === '/vch') {
    const { kb, text: menuTxt } = buildMainMenu(chatId, cfg, router);
    if (!user) {
      await tgRequest('sendMessage', { chat_id: chatId, text: menuTxt, parse_mode: 'HTML', reply_markup: { inline_keyboard: kb } }, cfg);
      return;
    }
    const pkgs = getHotspotPackages();
    const vkb = [];
    for (let i = 0; i < pkgs.length; i += 2) {
      vkb.push(pkgs.slice(i, i + 2).map((p) => ({ text: `🎟 ${p.name}`, callback_data: `vch_ask_${p.id}` })));
    }
    vkb.push([{ text: '🏠 Menu Utama', callback_data: 'back_main' }]);
    await tgRequest(
      'sendMessage',
      {
        chat_id: chatId,
        parse_mode: 'HTML',
        text: `🎟 <b>PILIH PAKET VOUCHER</b>\n💳 Saldo: <b>Rp ${formatNumber(user.balance)}</b>`,
        reply_markup: { inline_keyboard: vkb },
      },
      cfg
    );
    return;
  }

  if (cmd === '/saldo') {
    if (!user) return;
    await tgRequest(
      'sendMessage',
      {
        chat_id: chatId,
        parse_mode: 'HTML',
        text: `💳 <b>Saldo ${e(user.username)}:</b> Rp <b>${formatNumber(user.balance)}</b>`,
        reply_markup: {
          inline_keyboard: [[{ text: '💰 Request Saldo', callback_data: 'menu_tp' }, { text: '🏠 Menu', callback_data: 'back_main' }]],
        },
      },
      cfg
    );
    return;
  }

  if (cmd === '/deposit' || cmd === '/topup') {
    if (!user) return;
    const parts = arg.split(/\s+/).filter(Boolean);
    const amount = Number(String(parts[0] || '0').replace(/\D+/g, '')) || 0;
    const note = parts.slice(1).join(' ').trim();
    if (amount < 10000) {
      await tgRequest(
        'sendMessage',
        {
          chat_id: chatId,
          parse_mode: 'HTML',
          text: '💰 <b>Request Saldo</b>\nPilih nominal atau ketik: <code>/deposit 50000 catatan</code>',
          reply_markup: {
            inline_keyboard: [
              [{ text: '💵 Rp 50.000', callback_data: 'req_50000' }, { text: '💵 Rp 100.000', callback_data: 'req_100000' }],
              [{ text: '💵 Rp 200.000', callback_data: 'req_200000' }, { text: '💵 Rp 500.000', callback_data: 'req_500000' }],
            ],
          },
        },
        cfg
      );
      return;
    }
    const out = await createDepositRequest({ user, amount, note: note || 'Request deposit via Telegram Bot', source: 'telegram', router });
    await tgSendMessage(
      `✅ <b>Request Deposit Terkirim</b>\n🎫 Tiket: <code>${e(out.ticket.ticket_no)}</code>\n💰 Nominal: <b>Rp ${formatNumber(amount)}</b>\n📡 Diteruskan ke Telegram Admin &amp; Dashboard Admin.`,
      { chat_id: chatId },
      router
    );
    return;
  }

  if (cmd === '/tagihan' || cmd === '/bayar' || cmd === '/cek') {
    if (!arg) {
      setChatState(chatId, 'await_bill_query');
      await tgRequest(
        'sendMessage',
        {
          chat_id: chatId,
          parse_mode: 'HTML',
          text: '🧾 Ketik <b>Nama / IP / WA</b> pelanggan untuk cek &amp; bayar tagihan, atau klik daftar di bawah:',
          reply_markup: { inline_keyboard: [[{ text: '📋 Daftar Belum Lunas', callback_data: 'bill_unpaid_0' }]] },
        },
        cfg
      );
      return;
    }
    await renderBillSearchResult(chatId, 0, arg, router, cfg, user);
    return;
  }

  // Admin-only slash shortcuts
  if (!isAdmin) return;

  if (cmd === '/acc' || cmd === '/pending') {
    await renderAdminPendingDeposits(chatId, 0, router, cfg);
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
          list.length === 0 ? `❌ Pelanggan <code>${e(arg)}</code> tidak ditemukan.` : `⚠️ Ditemukan ${list.length} pelanggan. Masukkan nama/IP lebih spesifik.`,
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

  if (cmd === '/status' || cmd === '/agenda' || cmd === '/income') {
    const { text: menuText, kb } = buildMainMenu(chatId, cfg, router);
    await tgRequest('sendMessage', { chat_id: chatId, text: menuText, parse_mode: 'HTML', reply_markup: { inline_keyboard: kb } }, cfg);
  }
}

/* ==================== WEBHOOK & BUILT-IN LONG-POLLING ==================== */

async function ensureBotCommands(cfg) {
  if (!cfg.token || botRuntime.commandsRegisteredFor === cfg.token) return;
  botRuntime.commandsRegisteredFor = cfg.token;
  tgRequest(
    'setMyCommands',
    {
      commands: [
        { command: 'menu', description: 'Buka Dashboard Menu Utama' },
        { command: 'voucher', description: 'Beli Voucher Hotspot (Potong Saldo)' },
        { command: 'tagihan', description: 'Cek & Bayar Tagihan Pelanggan' },
        { command: 'deposit', description: 'Request Top Up Saldo Seller' },
        { command: 'saldo', description: 'Cek Saldo Akun' },
        { command: 'acc', description: 'Admin: Lihat & ACC Deposit Pending' },
        { command: 'id', description: 'Lihat Chat ID Telegram Anda' },
      ],
    },
    cfg,
    8000
  ).catch(() => {});
}

async function handleBotWebhook(req, res) {
  if (req.method !== 'POST') return res.json({ ok: true, mode: 'webhook', status: getBotRuntimeStatus() });

  const expected = store.getSetting('telegram_webhook_secret', '').trim();
  const got = String(req.headers['x-telegram-bot-api-secret-token'] || '').trim();
  if (expected) {
    const valid =
      got.length === expected.length &&
      crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected));
    if (!valid) return res.json({ ok: false, error: 'Invalid secret token' }, 403);
  }

  res.json({ ok: true });
  processUpdate(req.body || {}).catch((err) => {
    botRuntime.lastError = err.message;
    console.error('[BOT WEBHOOK]', err.message);
  });
}

let pollingActive = false;

function sleepInterruptible(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      if (botRuntime.wakeResolver === wake) botRuntime.wakeResolver = null;
      resolve();
    }, ms);
    const wake = () => {
      clearTimeout(t);
      botRuntime.wakeResolver = null;
      resolve();
    };
    botRuntime.wakeResolver = wake;
  });
}

function kickBotPolling() {
  if (typeof botRuntime.wakeResolver === 'function') {
    botRuntime.wakeResolver();
  }
}

function getBotRuntimeStatus() {
  const mode = store.getSetting('telegram_bot_mode', 'webhook');
  const cfg = loadTelegramConfig();
  return {
    mode,
    has_token: Boolean(cfg.token),
    has_chat_id: Boolean(cfg.chatId),
    polling_loop: pollingActive,
    polling_active: pollingActive && mode === 'polling' && Boolean(cfg.token),
    last_poll_at: botRuntime.lastPollAt,
    last_update_at: botRuntime.lastUpdateAt,
    last_error: botRuntime.lastError,
  };
}

function startBotPolling() {
  if (pollingActive) return;
  const envEnabled = String(process.env.ENABLE_BOT || 'true').toLowerCase() !== 'false';
  if (!envEnabled) return;

  pollingActive = true;
  botRuntime.pollingLoopRunning = true;
  let offset = 0;

  const loop = async () => {
    while (pollingActive) {
      try {
        const mode = store.getSetting('telegram_bot_mode', 'webhook');
        botRuntime.mode = mode;
        const cfg = loadTelegramConfig();
        if (mode !== 'polling' || !cfg.token) {
          await sleepInterruptible(10000);
          continue;
        }
        ensureBotCommands(cfg);
        botRuntime.lastPollAt = nowDateTime();
        const res = await tgRequest(
          'getUpdates',
          { offset, timeout: 20, allowed_updates: ['message', 'callback_query'] },
          cfg,
          28000
        );
        if (res && res.ok && Array.isArray(res.result)) {
          botRuntime.lastError = '';
          for (const upd of res.result) {
            offset = Math.max(offset, Number(upd.update_id || 0) + 1);
            await processUpdate(upd).catch((err) => {
              botRuntime.lastError = err.message;
              console.error('[BOT UPDATE]', err.message);
            });
          }
        } else {
          botRuntime.lastError = String(res?.description || 'getUpdates failed');
          // If Telegram says webhook is active (409), wait a bit before retry
          await sleepInterruptible(5000);
        }
      } catch (err) {
        botRuntime.lastError = err.message;
        await sleepInterruptible(5000);
      }
    }
    botRuntime.pollingLoopRunning = false;
  };
  loop();
}

function stopBotPolling() {
  pollingActive = false;
  kickBotPolling();
}

async function sendMenuToAdmin(router = null, targetChatId = null) {
  const activeRouter = router || store.resolveActiveRouter();
  const cfg = loadTelegramConfig(activeRouter);
  const cid = String(targetChatId || cfg.chatId || '').trim();
  if (!cfg.token || !cid) return { ok: false, msg: 'Bot Token / Chat ID belum diisi.' };
  ensureBotCommands(cfg);
  const { text, kb } = buildMainMenu(cid, cfg, activeRouter);
  const r = await tgRequest(
    'sendMessage',
    { chat_id: cid, text, parse_mode: 'HTML', reply_markup: { inline_keyboard: kb } },
    cfg,
    10000
  );
  return {
    ok: Boolean(r && r.ok),
    msg: r && r.ok ? 'Menu interaktif Bot Telegram berhasil dikirim!' : r?.description || 'Gagal mengirim menu bot.',
  };
}

function registerBotRoutes(router) {
  router.all('/simple/bot/webhook', handleBotWebhook);
}

module.exports = {
  registerBotRoutes,
  startBotPolling,
  stopBotPolling,
  kickBotPolling,
  getBotRuntimeStatus,
  sendMenuToAdmin,
};
