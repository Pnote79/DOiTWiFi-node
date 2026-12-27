'use strict';

/**
 * Internal Admin JSON RPC APIs:
 *  - /simple/rpc/sessions & /simple/api/sessions  (exact contract for admin-home.js)
 *  - /simple/rpc/mikrotik & /simple/api/mikrotik  (exact contract for admin-settings.js)
 */

const store = require('../lib/db');
const RouterOSAPI = require('../lib/routeros');
const { requireAdmin } = require('./auth');
const { loadTelegramConfig, ensureWebhookSecret, tgRequest, tgSendMessage } = require('../lib/telegram');
const {
  formatBytes,
  nowDate,
  nowMonth,
  nowDateTime,
  normalizeIncomeDate,
  isValidHost,
  hashPassword,
} = require('../lib/utils');

function parseIncomeRecord(sc) {
  const name = String(sc?.name || '').trim();
  const comment = String(sc?.comment || '').trim();
  const commentLow = comment.toLowerCase();
  if (!name && !comment) return null;

  let date = null;
  let time = '';
  let amount = 0;
  let type = null;
  let label = '';
  let subLabel = '';
  let retailPrice = 0;
  let sellerMargin = 0;

  // 1. Voucher (Mikhmon):
  //    comment=mikhmon
  //    name=2025-10-01-|-14:20:39-|-B8892MN1-|-6000-|-10.10.19.246-|-5C:D0:6E:24:B0:11-|-6d-|-1-MINGGU-|-
  if (name.includes('-|-') || commentLow.includes('mikhmon')) {
    const parts = name.split('-|-');
    if (parts.length < 4) return null;
    date = normalizeIncomeDate(parts[0]);
    time = String(parts[1] || '').trim();
    const priceDigits = String(parts[3] || '').replace(/\D+/g, '');
    amount = priceDigits ? parseInt(priceDigits, 10) : 0;
    type = 'Voucher';
    const code = String(parts[2] || '').trim();
    const profile = String(parts[7] || '').trim();
    const validity = String(parts[6] || '').trim();
    const ip = String(parts[4] || '').trim();
    label = code || 'Voucher';

    const metaNotes = [];
    if (profile) metaNotes.push(profile);
    if (validity) metaNotes.push(validity);
    if (ip) metaNotes.push(ip);
    if (parts[8] && String(parts[8]).trim() !== '') {
      const mp = String(parts[8]).split('|').map((s) => s.trim());
      const seller = mp[1] || '';
      const retailRaw = String(mp[2] || '').replace(/\D+/g, '');
      if (seller) metaNotes.push(`Seller: ${seller}`);
      if (retailRaw) {
        retailPrice = parseInt(retailRaw, 10) || 0;
        if (retailPrice > amount) sellerMargin = retailPrice - amount;
      }
    }
    subLabel = metaNotes.join(' · ');
  }
  // 2. Bulanan (DOiTWiFi):
  //    comment=doitwifi
  //    name=PPPoE|3.ANDI-BTR|100000|2026-11-08
  else if (commentLow.includes('doitwifi') || /^(pppoe|static|bulanan)\|/i.test(name)) {
    const parts = name.split('|');
    if (parts.length >= 4) {
      const cat = String(parts[0] || 'Bulanan').trim();
      const cust = String(parts[1] || 'Member').trim();
      const priceDigits = String(parts[2] || '').replace(/\D+/g, '');
      amount = priceDigits ? parseInt(priceDigits, 10) : 0;
      date = normalizeIncomeDate(parts[parts.length - 1]);
      type = 'Bulanan';
      label = cust || 'Member';
      subLabel = cat || 'Bulanan';
    }
    if ((!date || amount <= 0) && comment.includes('|')) {
      const cp = comment.split('|').map((s) => s.trim());
      date = normalizeIncomeDate(cp[0]);
      amount = Number(String(cp[2] || '').replace(/\D+/g, '')) || 0;
      type = 'Bulanan';
      label = cp[1] || name || 'Member';
      subLabel = 'Bulanan';
    }
  }
  // 3. Fallback pay-YYYY-MM-DD-...
  else if (name.startsWith('pay-') && comment.includes('|')) {
    const cp = comment.split('|').map((s) => s.trim());
    date = normalizeIncomeDate(cp[0]);
    amount = Number(String(cp[2] || '').replace(/\D+/g, '')) || 0;
    type = 'Bulanan';
    label = cp[1] || name;
    subLabel = 'Bulanan';
  } else {
    return null;
  }

  if (!date || amount <= 0) return null;
  return {
    date,
    time,
    amount,
    retail_price: retailPrice,
    seller_margin: sellerMargin,
    type,
    label,
    sub_label: subLabel,
  };
}

function parseMikrotikIncomeScripts(scripts) {
  const today = nowDate();
  const month = nowMonth();
  let incomeToday = 0;
  let incomeMonth = 0;
  let voucherToday = 0;
  let voucherMonth = 0;
  let monthlyToday = 0;
  let monthlyMonth = 0;
  let countToday = 0;
  let countMonth = 0;

  for (const sc of scripts || []) {
    const rec = parseIncomeRecord(sc);
    if (!rec) continue;
    if (rec.date === today) {
      incomeToday += rec.amount;
      countToday++;
      if (rec.type === 'Voucher') voucherToday += rec.amount;
      else monthlyToday += rec.amount;
    }
    if (rec.date.startsWith(month)) {
      incomeMonth += rec.amount;
      countMonth++;
      if (rec.type === 'Voucher') voucherMonth += rec.amount;
      else monthlyMonth += rec.amount;
    }
  }

  return {
    incomeToday,
    incomeMonth,
    voucherToday,
    voucherMonth,
    monthlyToday,
    monthlyMonth,
    countToday,
    countMonth,
  };
}

function getOrderSqliteIncomeFallback() {
  const today = nowDate();
  const month = nowMonth();
  const db = store.orders();
  const rToday = db
    .prepare("SELECT COALESCE(SUM(CASE WHEN paid_amount>0 THEN paid_amount ELSE total END),0) AS s, COUNT(*) AS c FROM orders WHERE LOWER(status)='paid' AND paid_at LIKE ?")
    .get(`${today}%`);
  const rMonth = db
    .prepare("SELECT COALESCE(SUM(CASE WHEN paid_amount>0 THEN paid_amount ELSE total END),0) AS s, COUNT(*) AS c FROM orders WHERE LOWER(status)='paid' AND paid_at LIKE ?")
    .get(`${month}%`);
  return {
    incomeToday: Number(rToday?.s || 0),
    incomeMonth: Number(rMonth?.s || 0),
    countToday: Number(rToday?.c || 0),
    countMonth: Number(rMonth?.c || 0),
  };
}

async function handleSessionsRpc(req, res) {
  if (!requireAdmin(req, res, true)) return;

  const type = String(req.query.type || req.body.type || 'all').trim().toLowerCase();
  const router = store.resolveActiveRouter(req);
  const api = await store.connectRouter(router, 5000);

  if (!api) {
    if (type === 'ifaces' || type === 'logs') return res.json([], 503);
    return res.json({ error: 'Router MikroTik tidak terhubung.' }, 503);
  }

  try {
    if (type === 'ifaces') {
      const rows = await api.comm('/interface/print');
      const list = rows
        .filter((x) => x.disabled !== 'true')
        .map((x) => ({
          name: x.name || '',
          type: x.type || '',
          running: x.running === 'true',
          disabled: x.disabled === 'true',
        }));
      return res.json(list);
    }

    if (type === 'traffic') {
      const iface = String(req.query.iface || req.body.iface || 'ether1').trim();
      const rows = await api.comm('/interface/monitor-traffic', {
        interface: iface,
        once: '',
      });
      const r = rows[0] || {};
      return res.json({
        rx: Number(r['rx-bits-per-second'] || 0),
        tx: Number(r['tx-bits-per-second'] || 0),
        iface,
      });
    }

    if (type === 'logs') {
      const rows = await api.comm('/log/print');
      const tail = rows.slice(-60).reverse().map((l) => ({
        time: l.time || '-',
        topics: l.topics || '',
        message: l.message || '',
      }));
      return res.json(tail);
    }

    if (type === 'resource') {
      const resRows = await api.comm('/system/resource/print');
      const identRows = await api.comm('/system/identity/print');
      const rbRows = await api.comm('/system/routerboard/print');
      const r = resRows[0] || {};
      return res.json({
        cpu_load: Number(r['cpu-load'] || 0),
        ram_total: Number(r['total-memory'] || 0),
        ram_free: Number(r['free-memory'] || 0),
        identity: identRows[0]?.name || router.name || 'MikroTik',
        uptime: r.uptime || '-',
        board: rbRows[0]?.['board-name'] || r['board-name'] || '-',
        version: r.version || '-',
      });
    }

    if (type === 'quick') {
      const hsActive = await api.comm('/ip/hotspot/active/print', { '.proplist': '.id' });
      const hsUsers = await api.comm('/ip/hotspot/user/print', { '.proplist': '.id' });
      const pppActive = await api.comm('/ppp/active/print', { '.proplist': '.id' });
      const netwatch = await api.comm('/tool/netwatch/print', { '.proplist': 'status' });
      const scripts = await api.comm('/system/script/print', { '.proplist': 'name,comment' });
      const nwUp = netwatch.filter((n) => String(n.status || '').toLowerCase() === 'up').length;
      const mtInc = parseMikrotikIncomeScripts(scripts);
      const ordInc = getOrderSqliteIncomeFallback();
      const sumDaily = mtInc.incomeMonth > 0 || mtInc.incomeToday > 0 ? mtInc.incomeToday : ordInc.incomeToday;
      const sumMonth = mtInc.incomeMonth > 0 || mtInc.incomeToday > 0 ? mtInc.incomeMonth : ordInc.incomeMonth;

      return res.json({
        userActive: hsActive.length,
        userCount: hsUsers.length,
        ppoeActive: pppActive.length,
        netwatchUp: nwUp,
        sumDaily,
        sumMonth,
      });
    }

    if (type === 'hotspot') {
      const rows = await api.comm('/ip/hotspot/active/print');
      return res.json(rows);
    }

    if (type === 'pppoe') {
      const rows = await api.comm('/ppp/active/print');
      return res.json(rows);
    }

    // default 'all'
    const [hsActive, pppActive, resRows, identRows] = await Promise.all([
      api.comm('/ip/hotspot/active/print'),
      api.comm('/ppp/active/print'),
      api.comm('/system/resource/print'),
      api.comm('/system/identity/print'),
    ]);
    const r = resRows[0] || {};
    const ordInc = getOrderSqliteIncomeFallback();
    return res.json({
      ok: true,
      identity: identRows[0]?.name || router.name || 'MikroTik',
      userActive: hsActive.length,
      ppoeActive: pppActive.length,
      cpu_load: Number(r['cpu-load'] || 0),
      ram_free: Number(r['free-memory'] || 0),
      ram_total: Number(r['total-memory'] || 0),
      ram_label: `${formatBytes(r['free-memory'])} / ${formatBytes(r['total-memory'])}`,
      uptime: r.uptime || '-',
      sumDaily: ordInc.incomeToday,
      sumMonth: ordInc.incomeMonth,
    });
  } finally {
    api.disconnect();
  }
}

async function handleMikrotikRpc(req, res) {
  if (!requireAdmin(req, res, true)) return;

  const action = String(req.body.action || req.query.action || '').trim().toLowerCase();
  const router = store.resolveActiveRouter(req);

  if (action === 'ping') {
    const host = String(req.body.host || router.host || '').trim();
    const port = Number(req.body.port || router.port || 8728);
    const user = String(req.body.username || req.body.user || router.username || '').trim();
    const pass =
      req.body.password !== undefined && req.body.password !== ''
        ? String(req.body.password)
        : String(router.password || '');

    if (!isValidHost(host)) return res.json({ ok: false, status: 'error', msg: 'Host/IP tidak valid.', message: 'Host/IP tidak valid.' }, 400);

    const api = new RouterOSAPI({ port, timeout: 4000 });
    const ok = await api.connect(host, user, pass, port);
    if (!ok) {
      const m = api.errorStr || 'Gagal terhubung ke MikroTik.';
      return res.json({ ok: false, status: 'error', online: false, msg: m, message: m });
    }
    try {
      const ident = await api.comm('/system/identity/print');
      const resInfo = await api.comm('/system/resource/print');
      const m = `Terhubung ke ${ident[0]?.name || host} (${resInfo[0]?.version || 'RouterOS'})`;
      return res.json({
        ok: true,
        status: 'ok',
        online: true,
        identity: ident[0]?.name || 'MikroTik',
        version: resInfo[0]?.version || '-',
        board: resInfo[0]?.['board-name'] || '-',
        msg: m,
        message: m,
      });
    } finally {
      api.disconnect();
    }
  }

  if (action === 'save') {
    const host = String(req.body.host || req.body.ipmik || '').trim();
    const port = Number(req.body.port || 8728);
    const username = String(req.body.username || req.body.usermik || '').trim();
    const password = String(req.body.password || req.body.passmik || '');
    const hotspotDns = String(req.body.hotspot_dns || req.body.dns || '').trim();
    const mtDns = String(req.body.mt_dns || '').trim();
    const acsUrl = String(req.body.acs_url || '').trim();
    const queueParent = req.body.queue_parent !== undefined ? String(req.body.queue_parent).trim() : String(router.queue_parent || '3.PPPOE-STATIC');
    const hotspotProfile = req.body.hotspot_profile !== undefined ? String(req.body.hotspot_profile).trim() : String(router.hotspot_profile || '');
    const waAdmin = req.body.wa_admin !== undefined ? String(req.body.wa_admin).trim() : String(router.wa_admin || '');
    const name = String(req.body.name || router.name || hotspotDns || 'Router Utama').trim();

    if (host && !isValidHost(host)) {
      return res.json({ ok: false, status: 'error', msg: 'Format Host/IP MikroTik tidak valid.' }, 400);
    }

    const db = store.app();
    let savedId = router && router.id ? Number(router.id) : 0;
    if (savedId > 0) {
      const finalPass = password !== '' ? password : router.password;
      db.prepare(
        `UPDATE mikrotik_devices
         SET name=?, host=?, port=?, username=?, password=?, hotspot_dns=?, mt_dns=?, acs_url=?, queue_parent=?, hotspot_profile=?, wa_admin=?
         WHERE id=?`
      ).run(name, host, port, username, finalPass, hotspotDns, mtDns, acsUrl, queueParent, hotspotProfile, waAdmin, savedId);
    } else {
      const info = db.prepare(
        `INSERT INTO mikrotik_devices (name, host, port, username, password, hotspot_dns, mt_dns, acs_url, queue_parent, hotspot_profile, wa_admin, is_active)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
      ).run(name, host, port, username, password, hotspotDns, mtDns, acsUrl, queueParent, hotspotProfile, waAdmin);
      savedId = Number(info.lastInsertRowid);
    }
    return res.json({ ok: true, id: savedId, status: 'ok', msg: 'Pengaturan MikroTik berhasil disimpan.', message: 'Pengaturan MikroTik berhasil disimpan.' });
  }

  if (action === 'save_telegram') {
    const token = String(req.body.teletoken || req.body.telegram_token || req.body.tg_bot_token || '').trim();
    const chatId = String(req.body.chat_id || req.body.telegram_chat_id || req.body.tg_chat_id || '').trim();
    const apiUrl = String(req.body.telegram_api_url || 'https://api.telegram.org').trim();
    const extra = String(req.body.telegram_extra_chat_ids || '').trim();
    const enabled = String(req.body.telegram_enabled || '1').trim();

    store.setSetting('telegram_token', token);
    store.setSetting('telegram_chat_id', chatId);
    store.setSetting('telegram_api_url', apiUrl);
    store.setSetting('telegram_extra_chat_ids', extra);
    store.setSetting('telegram_enabled', enabled);
    if (req.body.telegram_bot_mode) {
      store.setSetting('telegram_bot_mode', String(req.body.telegram_bot_mode).trim());
    }
    if (req.body.telegram_auto_clean_min !== undefined) {
      const m = Math.max(0, Math.min(1440, Number(req.body.telegram_auto_clean_min) || 0));
      store.setSetting('telegram_auto_clean_min', String(m));
    }

    if (router && router.id) {
      store.app().prepare('UPDATE mikrotik_devices SET tg_bot_token=?, tg_chat_id=? WHERE id=?').run(token, chatId, router.id);
    }
    try { require('./bot').kickBotPolling(); } catch {}
    return res.json({ ok: true, status: 'ok', msg: 'Konfigurasi Telegram berhasil disimpan.', message: 'Konfigurasi Telegram berhasil disimpan.' });
  }

  if (action === 'save_notif_channel') {
    const channel = String(req.body.notif_channel || 'telegram').trim();
    store.setSetting('notif_channel', channel);
    if (req.body.wa_admin !== undefined && router && router.id) {
      store.app().prepare('UPDATE mikrotik_devices SET wa_admin=? WHERE id=?').run(String(req.body.wa_admin).trim(), router.id);
    }
    if (req.body.admin_email !== undefined && router && router.id) {
      store.app().prepare('UPDATE mikrotik_devices SET admin_email=? WHERE id=?').run(String(req.body.admin_email).trim(), router.id);
    }
    if (req.body.wa_bot_url !== undefined) store.setSetting('wa_bot_url', String(req.body.wa_bot_url).trim());
    if (req.body.wa_bot_token !== undefined) store.setSetting('wa_bot_token', String(req.body.wa_bot_token).trim());
    return res.json({ ok: true, status: 'ok', msg: 'Channel notifikasi diperbarui.', message: 'Channel notifikasi diperbarui.' });
  }

  if (action === 'test_telegram') {
    const tmpRouter = {
      ...router,
      tg_bot_token: String(req.body.teletoken || '').trim() || router.tg_bot_token,
      tg_chat_id: String(req.body.chat_id || '').trim() || router.tg_chat_id,
    };
    const r = await tgSendMessage(
      `✅ <b>Tes Notifikasi DOiTWiFi Node.js</b>\n🕒 ${nowDateTime()} WIB\n🚀 Koneksi Bot Telegram normal.`,
      {},
      tmpRouter
    );
    return res.json({ ok: r.ok, status: r.ok ? 'ok' : 'error', msg: r.msg, message: r.msg });
  }

  if (action === 'bot_set_webhook') {
    const cfg = loadTelegramConfig(router);
    if (req.body.teletoken) cfg.token = String(req.body.teletoken).trim();
    if (req.body.telegram_api_url) cfg.apiUrl = String(req.body.telegram_api_url).trim().replace(/\/+$/, '');
    if (!cfg.token) return res.json({ ok: false, msg: 'Bot Token Telegram belum diisi.' }, 400);
    const customUrl = String(req.body.webhook_url || '').trim();
    const url = customUrl || `${req.origin}/simple/bot/webhook`;
    const secret = ensureWebhookSecret();
    const r = await tgRequest(
      'setWebhook',
      { url, secret_token: secret, drop_pending_updates: true, allowed_updates: ['message', 'callback_query'] },
      cfg
    );
    if (r.ok) store.setSetting('telegram_bot_mode', 'webhook');
    const msg = r.ok ? `Webhook diset ke ${url}` : r.description || 'Gagal setWebhook';
    return res.json({ ok: Boolean(r.ok), status: r.ok ? 'ok' : 'error', url, msg, message: msg });
  }

  if (action === 'bot_delete_webhook') {
    const cfg = loadTelegramConfig(router);
    if (req.body.teletoken) cfg.token = String(req.body.teletoken).trim();
    const r = await tgRequest('deleteWebhook', { drop_pending_updates: true }, cfg);
    if (r.ok) {
      store.setSetting('telegram_bot_mode', 'polling');
      try { require('./bot').kickBotPolling(); } catch {}
    }
    const msg = r.ok ? 'Webhook dihapus & Mode Long-Polling langsung aktif!' : r.description || 'Gagal deleteWebhook';
    return res.json({ ok: Boolean(r.ok), status: r.ok ? 'ok' : 'error', msg, message: msg });
  }

  if (action === 'bot_send_menu') {
    const tmpRouter = {
      ...router,
      tg_bot_token: String(req.body.teletoken || '').trim() || router.tg_bot_token,
      tg_chat_id: String(req.body.chat_id || '').trim() || router.tg_chat_id,
    };
    const r = await require('./bot').sendMenuToAdmin(tmpRouter, req.body.chat_id || null);
    return res.json({ ok: r.ok, status: r.ok ? 'ok' : 'error', msg: r.msg, message: r.msg });
  }

  if (action === 'bot_webhook_info') {
    const cfg = loadTelegramConfig(router);
    if (req.body.teletoken) cfg.token = String(req.body.teletoken).trim();
    const [me, wh] = await Promise.all([tgRequest('getMe', {}, cfg), tgRequest('getWebhookInfo', {}, cfg)]);
    const whUrl = wh?.result?.url || '';
    const rt = require('./bot').getBotRuntimeStatus();
    const mode = whUrl ? 'webhook' : 'polling';
    return res.json({
      ok: Boolean(wh.ok),
      mode,
      mode_label: whUrl ? 'Webhook (Aktif)' : (rt.polling_active ? 'Long-Polling (Aktif ✅)' : 'Long-Polling (Nonaktif — klik Polling)'),
      bot: me?.result?.username ? `@${me.result.username}` : '-',
      url: whUrl,
      pending: wh?.result?.pending_update_count || 0,
      last_error: wh?.result?.last_error_message || rt.last_error || '',
      runtime: rt,
      info: wh.result || null,
      msg: wh.description || '',
    });
  }

  if (action === 'test_email') {
    const email = String(req.body.admin_email || router.admin_email || '').trim();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.json({ ok: false, status: 'error', msg: 'Alamat email tidak valid.' }, 400);
    }
    return res.json({
      ok: true,
      status: 'ok',
      msg: `Alamat email ${email} tervalidasi & tersimpan. (Mode Node.js ringan menggunakan notifikasi utama Telegram/WA).`,
      message: `Alamat email ${email} tervalidasi & tersimpan.`,
    });
  }

  if (action === 'update_admin') {
    const newUsername = String(req.body.adminname || req.body.adminuser || req.body.username || '').trim();
    const newPassword = String(req.body.adminpass || req.body.password || '');
    const uid = Number(req.session.user_id || 0);
    if (!uid) return res.json({ ok: false, msg: 'Sesi admin tidak valid.' }, 400);
    if (newUsername) {
      store.app().prepare('UPDATE users SET username = ? WHERE id = ?').run(newUsername, uid);
      req.session.username = newUsername;
    }
    if (newPassword.length >= 4) {
      store.app().prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(newPassword), uid);
    }
    return res.json({ ok: true, status: 'ok', msg: 'Akun admin berhasil diperbarui.', message: 'Akun admin berhasil diperbarui.' });
  }

  if (action === 'test_kirim' || action === 'konek_home') {
    const targetRouter = req.body.id ? store.findRouterById(req.body.id) || router : router;
    const api = await store.connectRouter(targetRouter, 5000);
    if (!api) return res.json({ ok: false, msg: 'Gagal terhubung ke RouterOS API.' });
    try {
      const [ident, resInfo] = await Promise.all([
        api.comm('/system/identity/print'),
        api.comm('/system/resource/print'),
      ]);
      return res.json({
        ok: true,
        data: {
          identity: ident[0]?.name || targetRouter.name || 'MikroTik',
          board: resInfo[0]?.['board-name'] || '-',
          version: resInfo[0]?.version || '-',
          uptime: resInfo[0]?.uptime || '-',
          cpu_load: resInfo[0]?.['cpu-load'] || '0',
        },
        msg: 'API MikroTik terhubung.',
      });
    } finally {
      api.disconnect();
    }
  }

  return res.json({ ok: false, msg: `Action tidak dikenali: ${action}` }, 400);
}

function splitPair(val) {
  const s = String(val || '').trim();
  if (!s) return [0, 0];
  if (!s.includes('/')) return [parseInt(s.replace(/\D+/g, ''), 10) || 0, 0];
  const [a, b] = s.split('/');
  return [parseInt(String(a).replace(/\D+/g, ''), 10) || 0, parseInt(String(b).replace(/\D+/g, ''), 10) || 0];
}

function fmtRateUnit(raw) {
  const bits = parseInt(String(raw || '0'), 10) || 0;
  if (bits <= 0) return '0';
  if (bits % 1000000 === 0) return `${bits / 1000000}M`;
  if (bits % 1000 === 0) return `${bits / 1000}k`;
  return String(bits);
}

function fmtMaxLimitPair(raw) {
  const s = String(raw || '').trim();
  if (!s || s === '0/0') return '';
  if (!s.includes('/')) return fmtRateUnit(s);
  const [u, d] = s.split('/');
  const uf = fmtRateUnit(u);
  const df = fmtRateUnit(d);
  return uf === '0' && df === '0' ? '' : `${uf}/${df}`;
}

async function handleQueueTrafficRpc(req, res) {
  if (!requireAdmin(req, res, { json: true })) return;
  const queueId = String(req.query.id || '').trim();
  const queueName = String(req.query.name || '').trim();
  if (!queueId && !queueName) {
    return res.json({ ok: false, msg: 'Parameter id atau name queue wajib diisi.' }, 400);
  }
  const router = store.resolveActiveRouter(req);
  const api = await store.connectRouter(router, 4000);
  if (!api) {
    return res.json({ ok: false, msg: 'Gagal terhubung ke router MikroTik.' });
  }
  try {
    const proplist = '.id,name,parent,target,max-limit,limit-at,burst-limit,burst-threshold,burst-time,priority,bytes,packets,rate,packet-rate,queued-bytes,queued-packets,total-bytes,total-packets,total-rate,dropped,disabled,invalid,comment';
    let rows = [];
    if (queueId) {
      rows = await api.comm('/queue/simple/print', { '.proplist': proplist, '?.id': queueId });
    } else {
      rows = await api.comm('/queue/simple/print', { '.proplist': proplist, '?name': queueName });
    }
    if ((!Array.isArray(rows) || !rows.length) && queueId && queueName) {
      rows = await api.comm('/queue/simple/print', { '.proplist': proplist, '?name': queueName });
    }
    const row = Array.isArray(rows) && rows[0] ? rows[0] : null;
    if (!row) return res.json({ ok: false, msg: 'Simple Queue tidak ditemukan di MikroTik.' });

    const [rateUp, rateDown] = splitPair(row.rate);
    const [bytesUp, bytesDown] = splitPair(row.bytes);
    const [pktUp, pktDown] = splitPair(row.packets);
    const [pktRateUp, pktRateDown] = splitPair(row['packet-rate']);
    const [dropUp, dropDown] = splitPair(row.dropped);
    const [maxUp, maxDown] = splitPair(row['max-limit']);

    return res.json({
      ok: true,
      ts: Math.floor(Date.now() / 1000),
      queue: {
        id: String(row['.id'] || ''),
        name: String(row.name || ''),
        parent: String(row.parent || ''),
        target: String(row.target || ''),
        comment: String(row.comment || ''),
        priority: String(row.priority || ''),
        max_limit_raw: String(row['max-limit'] || '0/0'),
        max_limit_fmt: fmtMaxLimitPair(row['max-limit']) || 'Unlimited',
        limit_at_fmt: fmtMaxLimitPair(row['limit-at']) || '-',
        burst_limit_fmt: fmtMaxLimitPair(row['burst-limit']) || '-',
        max_up: maxUp,
        max_down: maxDown,
        rate_up: rateUp,
        rate_down: rateDown,
        bytes_up: bytesUp,
        bytes_down: bytesDown,
        bytes_total: bytesUp + bytesDown,
        packets_up: pktUp,
        packets_down: pktDown,
        pkt_rate_up: pktRateUp,
        pkt_rate_down: pktRateDown,
        dropped_up: dropUp,
        dropped_down: dropDown,
        disabled: String(row.disabled || 'false').toLowerCase() === 'true',
        invalid: String(row.invalid || 'false').toLowerCase() === 'true',
      },
    });
  } catch (e) {
    return res.json({ ok: false, msg: `Error: ${e.message}` });
  } finally {
    api.disconnect();
  }
}

function ensureDeviceCredsTable() {
  store.app().exec(`
    CREATE TABLE IF NOT EXISTS device_creds (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      dev_key     TEXT NOT NULL UNIQUE,
      dev_type    TEXT NOT NULL DEFAULT 'pppoe',
      dev_name    TEXT NOT NULL DEFAULT '',
      router_name TEXT NOT NULL DEFAULT '',
      router_user TEXT NOT NULL DEFAULT 'admin',
      router_pass TEXT NOT NULL DEFAULT 'admin',
      ssid        TEXT NOT NULL DEFAULT '',
      wifi_pass   TEXT NOT NULL DEFAULT '',
      updated_at  DATETIME DEFAULT (datetime('now', '+7 hours'))
    )
  `);
}

async function handleDeviceDetailRpc(req, res) {
  if (!requireAdmin(req, res, { json: true })) return;
  ensureDeviceCredsTable();
  const body = req.body || {};
  const action = String(body.action || req.query.action || 'get').trim();
  const rawType = String(body.type || req.query.type || 'pppoe').toLowerCase().trim();
  const type = rawType === 'static' ? 'static' : 'pppoe';
  const name = String(body.name || req.query.name || '').trim();
  let ip = String(body.ip || req.query.ip || '').trim();

  if (!name && !ip) {
    return res.json({ ok: false, msg: 'Nama perangkat atau IP wajib diisi.' }, 400);
  }
  const devKey = `${type}:${(name || ip).toLowerCase()}`;
  const db = store.app();

  if (action === 'save_creds' && req.method === 'POST') {
    const rUser = String(body.router_user || 'admin').trim() || 'admin';
    const rPass = String(body.router_pass || 'admin').trim() || 'admin';
    const rName = String(body.router_name || '').trim();
    const ssid = String(body.ssid || '').trim();
    const wPass = String(body.wifi_pass || '').trim();
    db.prepare(`
      INSERT INTO device_creds (dev_key, dev_type, dev_name, router_name, router_user, router_pass, ssid, wifi_pass, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now', '+7 hours'))
      ON CONFLICT(dev_key) DO UPDATE SET
        router_name = excluded.router_name,
        router_user = excluded.router_user,
        router_pass = excluded.router_pass,
        ssid        = excluded.ssid,
        wifi_pass   = excluded.wifi_pass,
        updated_at  = datetime('now', '+7 hours')
    `).run(devKey, type, name, rName, rUser, rPass, ssid, wPass);
    return res.json({
      ok: true,
      msg: 'Data kredensial & WiFi berhasil disimpan ke database.',
      router_name: rName,
      router_user: rUser,
      router_pass: rPass,
      ssid,
      wifi_pass: wPass,
    });
  }

  let credRow = null;
  try {
    credRow = db.prepare('SELECT * FROM device_creds WHERE dev_key = ? LIMIT 1').get(devKey) || null;
  } catch { credRow = null; }

  const routerUser = credRow?.router_user || 'admin';
  const routerPass = credRow?.router_pass || 'admin';
  let routerName = credRow?.router_name || '';
  const savedSsid = credRow?.ssid || '';
  const savedWPass = credRow?.wifi_pass || '';
  const credSource = credRow ? 'database' : 'default';

  let pppoeUser = type === 'pppoe' ? name : '';
  let pppoePass = '';
  let profile = '';
  let comment = '';

  if (type === 'pppoe' && name) {
    const router = store.resolveActiveRouter(req);
    const api = await store.connectRouter(router, 4000);
    if (api) {
      try {
        const secrets = await api.comm('/ppp/secret/print', {
          '?name': name,
          '.proplist': 'name,password,profile,remote-address,comment,disabled',
        });
        if (Array.isArray(secrets) && secrets[0]) {
          const s = secrets[0];
          pppoeUser = String(s.name || name);
          pppoePass = String(s.password || '');
          profile = String(s.profile || '');
          comment = String(s.comment || '');
          if (!ip || ip === '-') ip = String(s['remote-address'] || '');
        }
      } catch {} finally { api.disconnect(); }
    }
  }

  return res.json({
    ok: true,
    type,
    name,
    ip,
    pppoe_user: pppoeUser,
    pppoe_pass: pppoePass,
    profile,
    comment,
    router_name: routerName || name || 'Router Client',
    router_user: routerUser,
    router_pass: routerPass,
    cred_source: credSource,
    is_ont: false,
    acs_ok: false,
    acs_msg: 'Data lokal/MikroTik dimuat. SSID & kredensial router dapat disimpan ke database.',
    ont: {
      model: '',
      serial: '',
      vendor: '',
      rx_power: '',
      tx_power: '',
      temp: '',
      ssid: savedSsid,
      wifi_pass: savedWPass,
      uptime: '',
    },
  });
}

function ensureSellerChatTable() {
  store.app().exec(`
    CREATE TABLE IF NOT EXISTS seller_chats (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id   INTEGER NOT NULL DEFAULT 1,
      seller_id   INTEGER NOT NULL DEFAULT 0,
      sender_id   INTEGER NOT NULL DEFAULT 0,
      sender_role TEXT NOT NULL DEFAULT 'admin',
      sender_name TEXT NOT NULL DEFAULT 'Admin',
      target_role TEXT NOT NULL DEFAULT '',
      message     TEXT NOT NULL DEFAULT '',
      is_read     INTEGER NOT NULL DEFAULT 0,
      created_at  DATETIME DEFAULT (datetime('now', '+7 hours'))
    )
  `);
}

async function handleSellerChatRpc(req, res) {
  if (!requireAdmin(req, res, { json: true })) return;
  ensureSellerChatTable();
  const db = store.app();
  const router = store.resolveActiveRouter(req);
  const routerId = Number(router?.id || req.session?.active_router_id || 1) || 1;
  const adminId = Number(req.session?.user_id || 0) || 0;
  const adminName = String(req.session?.username || 'Admin');
  const body = req.body || {};
  const action = String(req.query.action || body.action || 'inbox').trim();

  try {
    if (req.method === 'GET') {
      if (action === 'inbox') {
        const sellers = db.prepare(`SELECT id, username, name FROM users WHERE role = 'seller' ORDER BY username ASC`).all();
        const threads = sellers.map((s) => {
          const last = db.prepare(`SELECT message, sender_role, created_at FROM seller_chats WHERE router_id = ? AND seller_id = ? ORDER BY id DESC LIMIT 1`).get(routerId, s.id) || null;
          const unread = db.prepare(`SELECT COUNT(*) AS c FROM seller_chats WHERE router_id = ? AND seller_id = ? AND sender_role != 'admin' AND is_read = 0`).get(routerId, s.id)?.c || 0;
          return {
            seller_id: s.id,
            username: s.username,
            name: s.name || s.username,
            last_message: last?.message || '',
            last_role: last?.sender_role || '',
            last_at: last?.created_at || '',
            unread_count: Number(unread),
          };
        });
        const broadcasts = db.prepare(`SELECT id, sender_name, target_role, message, created_at FROM seller_chats WHERE router_id = ? AND seller_id = 0 ORDER BY id DESC LIMIT 20`).all(routerId);
        return res.json({ ok: true, threads, broadcasts });
      }
      if (action === 'thread') {
        const sellerId = parseInt(String(req.query.seller_id || '0'), 10) || 0;
        if (sellerId <= 0) return res.json({ ok: false, message: 'Seller tidak valid.' }, 400);
        db.prepare(`UPDATE seller_chats SET is_read = 1 WHERE router_id = ? AND seller_id = ? AND sender_role != 'admin'`).run(routerId, sellerId);
        const messages = db.prepare(`SELECT * FROM seller_chats WHERE router_id = ? AND seller_id = ? ORDER BY id ASC LIMIT 100`).all(routerId, sellerId);
        return res.json({ ok: true, messages });
      }
      return res.json({ ok: false, message: 'Aksi GET tidak dikenal.' }, 400);
    }

    if (req.method === 'POST') {
      if (action === 'reply') {
        const sellerId = parseInt(String(body.seller_id || '0'), 10) || 0;
        const message = String(body.message || '').trim();
        if (sellerId <= 0 || !message) return res.json({ ok: false, message: 'Pilih seller dan isi pesan terlebih dahulu.' }, 400);
        const info = db.prepare(`INSERT INTO seller_chats (router_id, seller_id, sender_id, sender_role, sender_name, message, is_read) VALUES (?, ?, ?, 'admin', ?, ?, 1)`).run(routerId, sellerId, adminId, adminName, message);
        const messages = db.prepare(`SELECT * FROM seller_chats WHERE router_id = ? AND seller_id = ? ORDER BY id ASC LIMIT 100`).all(routerId, sellerId);
        return res.json({ ok: true, id: info.lastInsertRowid, messages });
      }
      if (action === 'broadcast') {
        const targetRole = String(body.target_role || 'seller').trim();
        const message = String(body.message || '').trim();
        if (!message) return res.json({ ok: false, message: 'Isi pesan broadcast tidak boleh kosong.' }, 400);
        const info = db.prepare(`INSERT INTO seller_chats (router_id, seller_id, sender_id, sender_role, sender_name, target_role, message, is_read) VALUES (?, 0, ?, 'admin', ?, ?, ?, 1)`).run(routerId, adminId, adminName, targetRole, message);
        const broadcasts = db.prepare(`SELECT id, sender_name, target_role, message, created_at FROM seller_chats WHERE router_id = ? AND seller_id = 0 ORDER BY id DESC LIMIT 20`).all(routerId);
        return res.json({ ok: true, id: info.lastInsertRowid, message: 'Broadcast berhasil dikirim!', broadcasts });
      }
    }
    return res.json({ ok: false, message: 'Method / aksi tidak didukung.' }, 405);
  } catch (e) {
    return res.json({ ok: false, message: e.message }, 500);
  }
}

function registerRpcRoutes(router) {
  router.all('/simple/rpc/sessions', handleSessionsRpc);
  router.all('/simple/api/sessions', handleSessionsRpc);
  router.all('/simple/rpc/mikrotik', handleMikrotikRpc);
  router.all('/simple/api/mikrotik', handleMikrotikRpc);
  router.all('/simple/rpc/queue-traffic', handleQueueTrafficRpc);
  router.all('/simple/rpc/device-detail', handleDeviceDetailRpc);
  router.all('/simple/rpc/seller-chat', handleSellerChatRpc);
}

module.exports = {
  registerRpcRoutes,
  parseIncomeRecord,
  parseMikrotikIncomeScripts,
  getOrderSqliteIncomeFallback,
};
