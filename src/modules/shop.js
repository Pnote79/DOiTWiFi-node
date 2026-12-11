'use strict';

/**
 * Shop, Tagihan Portal, QRIS Dynamic Checkout, Atomic Settlement, PayHook Webhook,
 * Voucher/Queue MikroTik Provisioning & PPP Auto-Invoice/Redeem.
 *
 * Ports:
 *  - Tagihan/index.php
 *  - shop/api.php
 *  - shop/logic.php
 *  - shop/voucher.php
 *  - shop/settle.php
 *  - shop/webhook.php
 *  - shop/ppp.php
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const store = require('../lib/db');
const { PUBLIC_DIR } = require('../lib/http');
const { makeGateway } = require('../lib/qris');
const { loadMediaConfig } = require('./adminPhase2');
const {
  shopNotifyOrderNew,
  shopNotifyOrderPaid,
  shopNotifyOrderFailed,
  shopTgDeletePendingOrderMessages,
  tgSendMessage,
} = require('../lib/telegram');
const {
  e,
  formatNumber,
  nowDate,
  nowTime,
  nowDateTime,
  nowIsoWib,
  ip4,
  getIpSuffix,
  normalizeWa,
  normalizeWa62,
  queueParts,
  parseQueueComment,
  cleanQueueName,
  invoiceRpRaw,
  isPaid,
  invoiceStatusLabel,
  paketLabel,
  signInvoicePayload,
} = require('../lib/utils');

// ==================== MIKROTIK VOUCHER & QUEUE HELPERS ====================

function generateCode(len = 6, prefix = '') {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = String(prefix || '');
  const need = Math.max(4, Number(len) || 6);
  for (let i = 0; i < need; i++) {
    out += chars[crypto.randomInt(0, chars.length)];
  }
  return out;
}

function hotspotDurationSeconds(validity) {
  const s = String(validity || '').trim().toLowerCase();
  if (!s) return 0;
  let total = 0;
  const rx = /(\d+)\s*([wdhms])/g;
  let m;
  while ((m = rx.exec(s))) {
    const n = Number(m[1]);
    const u = m[2];
    if (u === 'w') total += n * 7 * 86400;
    else if (u === 'd') total += n * 86400;
    else if (u === 'h') total += n * 3600;
    else if (u === 'm') total += n * 60;
    else if (u === 's') total += n;
  }
  return total;
}

function buildHotspotComment(prefix, price, mode = 'vc') {
  const d = nowDate();
  const t = nowTime();
  const pref = String(prefix || mode || 'vc').trim();
  return `${pref}-${d}-${t}-${Number(price) || 0}`;
}

async function createHotspotVoucherInRouter(paket, opts = {}) {
  const router = opts.router || store.resolveActiveRouter();
  const api = await store.connectRouter(router, 6000);
  if (!api) throw new Error('Gagal terhubung ke MikroTik untuk membuat voucher.');

  try {
    const qty = Math.max(1, Number(opts.qty || paket.quantity || 1));
    const len = Math.max(4, Number(paket.length || 6));
    const profile = String(paket.profile || router.hotspot_profile || 'default').trim();
    const limitUptime = String(paket.validity || '').trim();
    const limitBytes = String(paket.limit_bytes || '').trim();
    const comment = opts.comment || buildHotspotComment(paket.comment_prefix || 'vc', paket.amount || 0);
    const server = String(opts.server || 'all').trim();

    const codes = [];
    for (let i = 0; i < qty; i++) {
      let code = '';
      for (let tries = 0; tries < 8; tries++) {
        const candidate = generateCode(len);
        const existing = await api.comm('/ip/hotspot/user/print', { '?name': candidate });
        if (!Array.isArray(existing) || existing.length === 0) {
          code = candidate;
          break;
        }
      }
      if (!code) code = generateCode(len + 2);

      const addParams = {
        name: code,
        password: code,
        profile,
        comment,
      };
      if (server && server !== 'all') addParams.server = server;
      if (limitUptime) addParams['limit-uptime'] = limitUptime;
      if (limitBytes) addParams['limit-bytes-total'] = limitBytes;

      const res = await api.comm('/ip/hotspot/user/add', addParams);
      if (res && res['!trap']) {
        throw new Error(res['!trap'][0]?.message || 'MikroTik menolak pembuatan voucher');
      }
      codes.push(code);
    }

    return {
      codes,
      voucher: codes.join(', '),
      profile,
      validity: limitUptime,
      comment,
    };
  } finally {
    api.disconnect();
  }
}

async function generateMemberVoucher(paket, opts = {}) {
  const router = opts.router || store.resolveActiveRouter();
  const api = await store.connectRouter(router, 6000);
  if (!api) throw new Error('Gagal terhubung ke MikroTik untuk membuat voucher member.');

  try {
    const code = 'M' + generateCode(Math.max(5, Number(paket.length || 6)));
    const price = Number(paket.amount || 0);
    const name = `VCR-${code}`;
    const source = `# Member Voucher ${paket.name || ''} Rp ${price} | ${nowDateTime()}`;
    const res = await api.comm('/system/script/add', {
      name,
      comment: `member|${paket.profile || ''}|${price}|${paket.validity || ''}|unused`,
      source,
    });
    if (res && res['!trap']) {
      throw new Error(res['!trap'][0]?.message || 'Gagal menyimpan voucher member');
    }
    return { code, name };
  } finally {
    api.disconnect();
  }
}

async function addPaymentSystemScript(api, { name, amount }) {
  try {
    const d = nowDate();
    const scriptName = `PPPoE|${String(name || 'client').trim()}|${Number(amount) || 0}|${d}`;
    const comment = `DoITWifi source=paid jam paid own=${d}`;
    await api.comm('/system/script/add', {
      name: scriptName,
      comment,
      source: ':log info "Queue paid";',
    });
  } catch {}
}

async function deleteQueueAddressLists(api, clientIp, queueName = '') {
  const ip = ip4(clientIp);
  let removed = 0;
  try {
    const lists = await api.comm('/ip/firewall/address-list/print', { '.proplist': '.id,list,address,comment' });
    for (const row of lists) {
      const addr = String(row.address || '').trim();
      const cmt = String(row.comment || '').trim();
      const match = (queueName && cmt === queueName) || (ip && (addr === ip || addr === `${ip}/32`));
      if (match && row['.id']) {
        await api.comm('/ip/firewall/address-list/remove', { '.id': row['.id'] });
        removed++;
      }
    }
  } catch {}
  return removed;
}

function nextMonthDueDate() {
  const next = new Date(Date.now() + 30 * 86400 * 1000);
  return nowDate(next);
}

async function markPaidInRouterQueue(queueId, opts = {}) {
  const router = opts.router || store.resolveActiveRouter();
  const api = await store.connectRouter(router, 6000);
  if (!api) throw new Error('Gagal terhubung ke MikroTik.');

  try {
    let rows = [];
    if (queueId) {
      rows = await api.comm('/queue/simple/print', { '?.id': String(queueId) });
    }
    if ((!rows || rows.length === 0) && opts.target) {
      rows = await api.comm('/queue/simple/print', { '?target': `${ip4(opts.target)}/32` });
    }
    if (!rows || rows.length === 0) {
      throw new Error('Data queue pelanggan tidak ditemukan di MikroTik.');
    }

    const q = rows[0];
    const parsed = parseQueueComment(q.comment);
    const fields = queueParts(q.comment);
    while (fields.length < 6) fields.push('');

    const nextDue = nextMonthDueDate();
    const amountRp = Number(opts.amountRp) || (parsed ? parsed.amountRp : 0);
    const field1Str = parsed ? String(parsed.field1) : String(Math.round(amountRp / 1000));
    fields[0] = field1Str;
    fields[1] = field1Str;
    fields[2] = nextDue;
    fields[3] = 'l';
    if (!fields[4]) fields[4] = '0';

    const newComment = fields.join(' | ');
    await api.comm('/queue/simple/set', {
      '.id': q['.id'],
      comment: newComment,
      disabled: 'no',
    });

    const targetIp = ip4(q.target || opts.target) || '';
    const removedIsolir = await deleteQueueAddressLists(api, targetIp, q.name || '');

    await addPaymentSystemScript(api, {
      name: q.name || cleanQueueName(q.name),
      amount: amountRp,
    });

    return {
      queue_id: q['.id'],
      raw_name: q.name || '',
      name: cleanQueueName(q.name),
      target: targetIp || q.target || '',
      due_date_old: parsed ? parsed.date : '',
      due_date: nextDue,
      amount_rp: amountRp,
      wa: fields[5] || '',
      removed_isolir: removedIsolir,
      comment: newComment,
    };
  } finally {
    api.disconnect();
  }
}

// ==================== ATOMIC SETTLEMENT ENGINE ====================

async function settlePaid(orderId, paidAmount = 0, source = 'webhook', routerOverride = null) {
  const existing = store.orderFindById(orderId);
  if (!existing) return { ok: false, error: 'Order tidak ditemukan' };
  if (String(existing.status).toLowerCase() === 'paid') {
    return { ok: true, already_paid: true, order: existing, voucher: existing.voucher };
  }

  const claimed = store.orderClaimForSettlement(orderId);
  if (!claimed) {
    const fresh = store.orderFindById(orderId);
    if (fresh && String(fresh.status).toLowerCase() === 'paid') {
      return { ok: true, already_paid: true, order: fresh, voucher: fresh.voucher };
    }
    return { ok: false, error: 'Order sedang diproses atau sudah kadaluarsa' };
  }

  const router =
    routerOverride ||
    (Number(claimed.router_id) > 0 ? store.findRouterById(claimed.router_id) : null) ||
    store.resolveActiveRouter();

  const amountFinal = Number(paidAmount) > 0 ? Number(paidAmount) : Number(claimed.total);

  try {
    const kind = String(claimed.kind || 'invoice').toLowerCase();
    let voucherResult = '';

    if (kind === 'invoice') {
      const res = await markPaidInRouterQueue(claimed.queue_id, {
        router,
        target: claimed.target,
        amountRp: invoiceRpRaw(claimed.price) || amountFinal,
        dueDate: claimed.due_date,
        method: source,
        note: claimed.order_id,
      });
      voucherResult = `LUNAS (${res.due_date})`;
    } else if (kind === 'buy') {
      const paket = store.getPaketById(claimed.paket_id);
      if (!paket) throw new Error('Paket tidak ditemukan di database.');
      const jenis = String(claimed.jenis || paket.type || 'hotspot').toLowerCase();
      if (jenis === 'member') {
        const mv = await generateMemberVoucher(paket, { router });
        voucherResult = mv.code;
      } else {
        const hv = await createHotspotVoucherInRouter(paket, {
          router,
          comment: buildHotspotComment(paket.comment_prefix || 'qris', paket.amount || amountFinal),
        });
        voucherResult = hv.voucher;
      }
    } else if (kind === 'topup') {
      const userId = Number(claimed.client_id);
      const user = store.findUserById(userId);
      if (!user) throw new Error('Akun seller tidak ditemukan.');
      const creditAmount = Number(claimed.price) || amountFinal;
      const newBal = Number(user.balance || 0) + creditAmount;
      store.app().prepare('UPDATE users SET balance = ? WHERE id = ?').run(newBal, user.id);
      store
        .app()
        .prepare(
          `INSERT INTO topup_logs (user_id, seller_name, amount, balance_after, message, is_read, created_at)
           VALUES (?, ?, ?, ?, ?, 0, ?)`
        )
        .run(user.id, user.username, creditAmount, newBal, `Topup QRIS Otomatis (${claimed.order_id})`, nowDateTime());
      voucherResult = `SALDO +Rp ${formatNumber(creditAmount)}`;
    } else {
      voucherResult = 'OK';
    }

    store.orderUpdate(orderId, {
      status: 'paid',
      paid_amount: amountFinal,
      paid_at: nowDateTime(),
      voucher: voucherResult,
      settle_source: source,
      error: '',
    });

    const updated = store.orderFindById(orderId);
    shopNotifyOrderPaid(updated, voucherResult, amountFinal, source, router).catch(() => {});
    return { ok: true, order: updated, voucher: voucherResult };
  } catch (err) {
    store.orderReleaseClaim(orderId, err.message);
    shopNotifyOrderFailed(claimed, err.message, router).catch(() => {});
    return { ok: false, error: err.message };
  }
}

// ==================== CLIENT PORTAL CONFIG & ACTIONS ====================

function buildClientAppConfig(req, router) {
  const brandDns = String(router.hotspot_dns || router.name || 'DOiT@WiFi').replace(/@/g, '').trim();
  const waAdmin = normalizeWa62(router.wa_admin || store.getSetting('wa_admin', ''));
  const gw = makeGateway(router);
  const slug = router.slug || '';
  const querySuffix = slug ? `&r=${encodeURIComponent(slug)}` : '';

  const media = loadMediaConfig();
  return {
    brand: brandDns || 'DOiTWiFi',
    hotspot_dns: String(router.hotspot_dns || '').replace(/@/g, ''),
    mt_dns: String(router.mt_dns || ''),
    wa_admin: waAdmin,
    qris_enabled: Boolean(gw),
    router_id: Number(router.id || 0),
    router_slug: slug,
    api_url: `/Tagihan/index.php${slug ? `?r=${encodeURIComponent(slug)}` : ''}`,
    query_suffix: querySuffix,
    media,
    now: nowIsoWib(),
  };
}

async function searchCustomerQueues(query, router) {
  const qStr = String(query || '').trim().toLowerCase();
  if (!qStr) return [];
  const api = await store.connectRouter(router, 5000);
  if (!api) throw new Error('Router MikroTik sedang offline / tidak dapat dihubungi.');

  try {
    const parent = String(router.queue_parent || '').trim();
    const filter = parent ? { '?parent': parent } : {};
    let queues = await api.comm('/queue/simple/print', filter);
    if (!Array.isArray(queues) || queues.length === 0) {
      queues = await api.comm('/queue/simple/print');
    }

    const qDigits = normalizeWa(qStr);
    const results = [];
    for (const row of queues) {
      const parsed = parseQueueComment(row.comment);
      if (!parsed) continue;
      const rawName = String(row.name || '');
      const cleanName = cleanQueueName(rawName);
      const targetIp = ip4(row.target) || '';
      const suffix = getIpSuffix(targetIp);
      const statusRaw = parsed.status;
      const dueDate = parsed.date;
      const priceRaw = String(parsed.field2);
      const waRaw = parsed.phone;
      const waNorm = normalizeWa(waRaw);

      const hit =
        rawName.toLowerCase().includes(qStr) ||
        cleanName.toLowerCase().includes(qStr) ||
        targetIp === qStr ||
        (suffix && suffix === qStr.padStart(3, '0')) ||
        (qDigits.length >= 6 && waNorm && waNorm.includes(qDigits));

      if (!hit) continue;

      const rp = parsed.amountRp;
      results.push({
        id: row['.id'] || '',
        queue_id: row['.id'] || '',
        name: cleanName,
        raw_name: rawName,
        target: targetIp,
        ip: targetIp,
        suffix,
        status: statusRaw,
        status_label: invoiceStatusLabel(statusRaw),
        paid: parsed.paid,
        due_date: dueDate,
        price: priceRaw,
        paket: paketLabel(String(parsed.field1)),
        total: rp,
        amount: rp,
        wa: waRaw,
        nowa: waRaw,
      });
      if (results.length >= 25) break;
    }
    return results;
  } finally {
    api.disconnect();
  }
}

async function handleShopAction(req, res) {
  const action = String(req.query.action || req.body.action || '').trim().toLowerCase();
  const router = store.resolveActiveRouter(req);

  // Sweep expired orders quietly on every API hit
  const expired = store.orderSweepExpired(900);
  for (const ex of expired) {
    if (ex.tg_pending_msgs) shopTgDeletePendingOrderMessages(ex, router).catch(() => {});
  }

  if (action === 'config') {
    return res.json({ ok: true, ...buildClientAppConfig(req, router) });
  }

  if (action === 'get_paket') {
    const jenis = String(req.query.jenis || req.body.jenis || 'hotspot').trim().toLowerCase();
    const list = store.getPakets(jenis === 'all' ? null : jenis);
    const items = list.map((p) => ({
      id: p.id,
      type: p.type,
      name: p.name,
      profile: p.profile,
      validity: p.validity,
      amount: Number(p.amount) || 0,
      price: Number(p.amount) || 0,
      margin: Number(p.margin) || 0,
      quantity: Number(p.quantity) || 1,
      limit_bytes: p.limit_bytes || '',
    }));
    return res.json({ ok: true, jenis, data: items, pakets: items });
  }

  if (action === 'search') {
    const q = String(req.query.q || req.query.query || req.body.q || req.body.query || '').trim();
    if (q.length < 2) return res.json({ ok: false, error: 'Masukkan minimal 2 karakter pencarian.' }, 400);
    try {
      const items = await searchCustomerQueues(q, router);
      return res.json({ ok: true, count: items.length, data: items, results: items });
    } catch (err) {
      return res.json({ ok: false, error: err.message }, 503);
    }
  }

  if (action === 'pay') {
    const gw = makeGateway(router);
    if (!gw) return res.json({ ok: false, error: 'Pembayaran QRIS otomatis sedang tidak aktif.' }, 400);

    const queueId = String(req.body.queue_id || req.body.id || req.query.queue_id || '').trim();
    const clientName = String(req.body.name || req.body.client_name || 'Pelanggan').trim();
    const target = ip4(req.body.target || req.body.ip || '') || '';
    const nowa = String(req.body.wa || req.body.nowa || '').trim();
    const priceRaw = String(req.body.price || '').trim();
    const dueDate = String(req.body.due_date || '').trim();
    const baseAmount = Number(req.body.amount || req.body.total) || invoiceRpRaw(priceRaw);

    if (baseAmount < 1000) {
      return res.json({ ok: false, error: 'Nominal tagihan tidak valid.' }, 400);
    }

    const orderId = `KWH-${nowDate().replace(/-/g, '').slice(2)}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    try {
      const qr = gw.createQris(orderId, baseAmount, clientName, 900);
      const order = store.orderCreate({
        order_id: orderId,
        kind: 'invoice',
        queue_id: queueId,
        target,
        client_id: getIpSuffix(target) || queueId,
        client_name: clientName,
        nowa,
        price: priceRaw || String(Math.round(baseAmount / 1000)),
        total: qr.amount,
        due_date: dueDate,
        status: 'pending',
        gateway: gw.name(),
        qr_string: qr.qr_string,
        qr_image: qr.qr_image,
        expires_at: qr.expired_at,
        router_id: Number(router.id || 0),
        router_slug: router.slug || '',
      });

      shopNotifyOrderNew(order, router)
        .then((sent) => {
          if (sent && sent.length > 0) {
            store.orderUpdate(orderId, { tg_pending_msgs: JSON.stringify(sent) });
          }
        })
        .catch(() => {});

      return res.json({
        ok: true,
        order_id: orderId,
        base_amount: baseAmount,
        total: qr.amount,
        amount: qr.amount,
        qr_string: qr.qr_string,
        qr_image: qr.qr_image,
        expires_at: qr.expired_at,
        instructions: qr.instructions,
      });
    } catch (err) {
      return res.json({ ok: false, error: err.message }, 400);
    }
  }

  if (action === 'buy') {
    const gw = makeGateway(router);
    if (!gw) return res.json({ ok: false, error: 'Pembayaran QRIS otomatis sedang tidak aktif.' }, 400);

    const paketId = Number(req.body.paket_id || req.query.paket_id || 0);
    const paket = store.getPaketById(paketId);
    if (!paket) return res.json({ ok: false, error: 'Paket tidak ditemukan.' }, 404);

    const baseAmount = Number(paket.amount || 0);
    if (baseAmount < 1000) return res.json({ ok: false, error: 'Harga paket tidak valid.' }, 400);

    const jenis = String(req.body.jenis || paket.type || 'hotspot').trim().toLowerCase();
    const clientName = String(req.body.name || req.body.client_name || paket.name || 'Pembeli').trim();
    const nowa = String(req.body.wa || req.body.nowa || '').trim();
    const orderId = `BUY-${nowDate().replace(/-/g, '').slice(2)}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

    try {
      const qr = gw.createQris(orderId, baseAmount, clientName, 900);
      const order = store.orderCreate({
        order_id: orderId,
        kind: 'buy',
        client_name: clientName,
        nowa,
        price: String(baseAmount),
        paket_id: String(paket.id),
        jenis,
        total: qr.amount,
        status: 'pending',
        gateway: gw.name(),
        qr_string: qr.qr_string,
        qr_image: qr.qr_image,
        expires_at: qr.expired_at,
        router_id: Number(router.id || 0),
        router_slug: router.slug || '',
      });

      shopNotifyOrderNew(order, router)
        .then((sent) => {
          if (sent && sent.length > 0) {
            store.orderUpdate(orderId, { tg_pending_msgs: JSON.stringify(sent) });
          }
        })
        .catch(() => {});

      return res.json({
        ok: true,
        order_id: orderId,
        paket_name: paket.name,
        jenis,
        base_amount: baseAmount,
        total: qr.amount,
        amount: qr.amount,
        qr_string: qr.qr_string,
        qr_image: qr.qr_image,
        expires_at: qr.expired_at,
        instructions: qr.instructions,
      });
    } catch (err) {
      return res.json({ ok: false, error: err.message }, 400);
    }
  }

  if (action === 'status' || action === 'refresh') {
    const orderId = String(req.query.order_id || req.body.order_id || '').trim();
    if (!orderId) return res.json({ ok: false, error: 'order_id diperlukan.' }, 400);
    const order = store.orderFindById(orderId);
    if (!order) return res.json({ ok: false, error: 'Order tidak ditemukan.' }, 404);

    let invoiceUrl = '';
    if (String(order.status).toLowerCase() === 'paid') {
      const secret = store.getSetting('invoice_hmac_secret', 'doitwifi-inv-secret');
      const signed = signInvoicePayload(
        {
          id: order.order_id,
          name: order.client_name,
          total: Number(order.paid_amount || order.total),
          voucher: order.voucher,
          paid_at: order.paid_at,
          kind: order.kind,
        },
        secret
      );
      invoiceUrl = `/simple/invoice?d=${encodeURIComponent(signed.d)}&sig=${encodeURIComponent(signed.sig)}`;
    }

    return res.json({
      ok: true,
      order_id: order.order_id,
      status: order.status,
      kind: order.kind,
      total: Number(order.total),
      paid_amount: Number(order.paid_amount || 0),
      voucher: order.voucher || '',
      paid_at: order.paid_at || '',
      expires_at: order.expires_at || '',
      invoice_url: invoiceUrl,
      error: order.error || '',
    });
  }

  if (action === 'ticket') {
    const type = String(req.body.type || 'psb').trim().toLowerCase();
    const customerName = String(req.body.name || req.body.customer_name || '').trim();
    const phone = String(req.body.phone || req.body.wa || '').trim();
    const address = String(req.body.address || '').trim();
    const packageName = String(req.body.package_name || req.body.paket || '').trim();
    const description = String(req.body.description || req.body.keluhan || '').trim();

    if (!customerName || !phone) {
      return res.json({ ok: false, error: 'Nama dan nomor WhatsApp wajib diisi.' }, 400);
    }

    const ticket = store.agendaCreateTicket({
      type: ['psb', 'trouble'].includes(type) ? type : 'psb',
      customer_name: customerName,
      phone,
      address,
      package_name: packageName,
      description,
      source: 'portal',
      router_id: Number(router.id || 0),
    });

    tgSendMessage(
      `📋 <b>TIKET BARU (${e(ticket.type.toUpperCase())})</b>\n` +
        `🎫 No: <code>${e(ticket.ticket_no)}</code>\n` +
        `👤 Nama: <b>${e(customerName)}</b>\n` +
        `📱 WA: <code>${e(phone)}</code>\n` +
        (address ? `📍 Alamat: ${e(address)}\n` : '') +
        (packageName ? `📦 Paket: ${e(packageName)}\n` : '') +
        (description ? `📝 Catatan: ${e(description)}` : ''),
      {},
      router
    ).catch(() => {});

    return res.json({ ok: true, ticket_no: ticket.ticket_no, data: ticket });
  }

  return res.json({ ok: false, error: `Action tidak dikenali: ${action}` }, 400);
}

// ==================== TAGIHAN SPA PORTAL ====================

function renderTagihanPortal(req, res) {
  if (req.query.action || req.body.action) {
    return handleShopAction(req, res);
  }
  const router = store.resolveActiveRouter(req);
  const cfg = buildClientAppConfig(req, router);
  const viewPath = path.join(PUBLIC_DIR, 'views', 'index.html');
  let html;
  try {
    html = fs.readFileSync(viewPath, 'utf8');
  } catch {
    return res.html('<h3>Portal Tagihan tidak ditemukan (public/views/index.html)</h3>', 500);
  }

  const inject = `<base href="/">\n<script>window.APP_CONFIG = ${JSON.stringify(cfg)};</script>`;
  if (html.includes('<head>')) {
    html = html.replace('<head>', `<head>\n${inject}`);
  } else {
    html = `${inject}\n${html}`;
  }
  res.html(html);
}

// ==================== PAYHOOK WEBHOOK ====================

async function handlePayhookWebhook(req, res) {
  if (req.method !== 'POST') {
    return res.json({ ok: true, status: 'webhook_ready', engine: 'doitwifi-node' });
  }

  const webhookSecret = store.getSetting('payhook_webhook_secret', '').trim();
  if (webhookSecret) {
    const sigHeader = String(
      req.headers['x-payhook-signature'] ||
        req.headers['x-webhook-signature'] ||
        req.headers['x-signature'] ||
        ''
    ).trim();
    const expected = crypto.createHmac('sha256', webhookSecret).update(req.rawBody || '').digest('hex');
    const cleanSig = sigHeader.replace(/^sha256=/i, '');
    const valid =
      cleanSig.length === expected.length &&
      crypto.timingSafeEqual(Buffer.from(cleanSig), Buffer.from(expected));
    if (!valid && req.headers['x-webhook-secret'] !== webhookSecret) {
      return res.json({ ok: false, error: 'Invalid webhook signature' }, 401);
    }
  }

  const body = req.body || {};
  const textBlob = [
    body.text,
    body.message,
    body.body,
    body.notification,
    body.content,
    body.title,
    req.rawBody,
  ]
    .filter(Boolean)
    .join(' ');

  // Extract amount
  let amount = Number(body.amount || body.nominal || body.total || 0);
  if (!amount || Number.isNaN(amount)) {
    const mAmt = textBlob.match(/(?:Rp\.?|IDR)\s*([0-9][0-9.,]*)/i);
    if (mAmt) {
      amount = parseInt(mAmt[1].replace(/[.,]/g, ''), 10) || 0;
    }
  }

  // Extract explicit order_id if present
  let orderId = String(body.order_id || body.reference || '').trim();
  if (!orderId) {
    const mId = textBlob.match(/\b((?:KWH|BUY|TOP)-[A-Z0-9-]+)\b/i);
    if (mId) orderId = mId[1].toUpperCase();
  }

  let order = orderId ? store.orderFindById(orderId) : null;
  if (!order && amount > 0) {
    order = store.orderFindPendingByAmount(amount);
  }

  if (!order) {
    return res.json({
      ok: true,
      matched: false,
      amount,
      message: 'Tidak ada order pending yang cocok.',
    });
  }

  if (amount > 0 && Math.abs(amount - Number(order.total)) > 0) {
    return res.json({
      ok: false,
      matched: true,
      order_id: order.order_id,
      error: `Nominal tidak cocok (diterima ${amount}, diharapkan ${order.total})`,
    }, 400);
  }

  const result = await settlePaid(order.order_id, amount || Number(order.total), 'payhook');
  return res.json(result, result.ok ? 200 : 500);
}

// ==================== PPP AUTO-INVOICE & VOUCHER REDEEM ====================

async function handlePppEndpoint(req, res) {
  const router = store.resolveActiveRouter(req);
  const clientIp = ip4(req.query.ip || req.body.ip || req.clientIp) || '';

  if (req.method === 'POST' && (req.body.voucher || req.body.code)) {
    const code = String(req.body.voucher || req.body.code || '').trim().toUpperCase();
    const api = await store.connectRouter(router, 5000);
    if (!api) return res.json({ ok: false, error: 'Router tidak dapat dihubungi.' }, 503);
    try {
      const scripts = await api.comm('/system/script/print', { '?name': `VCR-${code}` });
      if (!scripts || scripts.length === 0) {
        return res.json({ ok: false, error: 'Kode voucher member tidak ditemukan.' }, 404);
      }
      const sc = scripts[0];
      const comment = String(sc.comment || '');
      if (comment.includes('|used')) {
        return res.json({ ok: false, error: 'Kode voucher sudah digunakan.' }, 400);
      }

      if (!clientIp) {
        return res.json({ ok: false, error: 'IP pelanggan tidak terdeteksi.' }, 400);
      }

      const paidRes = await markPaidInRouterQueue('', {
        router,
        target: clientIp,
        method: 'voucher-member',
        note: code,
      });

      await api.comm('/system/script/set', {
        '.id': sc['.id'],
        comment: comment.replace('|unused', '|used') + `|by:${clientIp}|${nowDateTime()}`,
      });

      return res.json({ ok: true, message: 'Voucher berhasil diaktifkan!', data: paidRes });
    } catch (err) {
      return res.json({ ok: false, error: err.message }, 400);
    } finally {
      api.disconnect();
    }
  }

  // GET: detect customer queue by IP
  if (!clientIp) {
    return res.json({ ok: false, error: 'IP tidak terdeteksi', ip: '' }, 400);
  }
  try {
    const list = await searchCustomerQueues(clientIp, router);
    return res.json({ ok: true, ip: clientIp, found: list.length > 0, data: list[0] || null });
  } catch (err) {
    return res.json({ ok: false, error: err.message, ip: clientIp }, 503);
  }
}

function registerShopRoutes(router) {
  router.all('/tagihan', renderTagihanPortal);
  router.all('/tagihan/index.php', renderTagihanPortal);
  router.all('/shop/api.php', handleShopAction);
  router.all('/shop/api', handleShopAction);
  router.all('/shop/webhook.php', handlePayhookWebhook);
  router.all('/shop/webhook', handlePayhookWebhook);
  router.all('/shop/ppp.php', handlePppEndpoint);
  router.all('/shop/ppp', handlePppEndpoint);
}

module.exports = {
  registerShopRoutes,
  createHotspotVoucherInRouter,
  generateMemberVoucher,
  markPaidInRouterQueue,
  addPaymentSystemScript,
  deleteQueueAddressLists,
  settlePaid,
  searchCustomerQueues,
  hotspotDurationSeconds,
  buildHotspotComment,
};
