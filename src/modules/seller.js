'use strict';

/**
 * Seller Portal & API — 100% Pro Parity with simple/app/seller/dashboard.php + generate.php
 * Uses public/assets/backend/css/seller-dashboard.css & js/seller-dashboard.js directly.
 *
 * Routes:
 *  - GET  /simple/seller      (Pro Seller Dashboard: Hero Balance, Gradient Voucher Cards, 7-Day Chart, Mobile Bottom Bar, Modals)
 *  - ALL  /simple/seller/api  (state, mt_vouchers, bill_search, bill_pay, topup_qris, topup_qris_status, deposit, mark_read, update_profile, generate)
 */

const crypto = require('node:crypto');
const store = require('../lib/db');
const { requireSellerOrAdmin } = require('./auth');
const { loadMediaConfig } = require('./adminPhase2');
const {
  createHotspotVoucherInRouter,
  markPaidInRouterQueue,
  searchCustomerQueues,
  buildHotspotComment,
} = require('./shop');
const { makeGateway } = require('../lib/qris');
const { shopNotifyOrderNew, shopTgDeletePendingOrderMessages, tgSendMessage } = require('../lib/telegram');
const { createDepositRequest } = require('../lib/deposit');
const {
  e,
  safeJson,
  formatNumber,
  formatBytes,
  nowDate,
  nowMonth,
  nowDateTime,
  splitDnsBrand,
  hashPassword,
  normalizeWa62,
  parseQueueComment,
  signInvoicePayload,
} = require('../lib/utils');

function sellerGetPackages() {
  return store.getPakets('hotspot').map((r) => {
    const amount = Math.max(0, Number(r.amount || 0));
    const margin = Math.max(0, Number(r.margin || 0));
    const cost = margin > 0 ? margin : amount;
    const profit = Math.max(0, amount - cost);
    let len = Number(r.length || 6);
    if (len < 4 || len > 12) len = 6;
    return {
      id: Number(r.id),
      name: String(r.name || r.profile || '-'),
      profile: String(r.profile || r.name || 'default'),
      validity: String(r.validity || ''),
      amount,
      cost,
      profit,
      limit_bytes: Math.max(0, Number(r.limit_bytes || 0)),
      length: len,
      comment_prefix: String(r.comment_prefix || '').trim(),
    };
  });
}

function sellerGetStats(userId) {
  const db = store.app();
  const today = nowDate();
  const month = nowMonth();
  let t = {}, m = {}, byDate = {};

  try {
    t = db
      .prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(sell_price),0) AS omset, COALESCE(SUM(cost_price),0) AS modal, COALESCE(SUM(profit),0) AS profit FROM seller_voucher_logs WHERE user_id=? AND substr(created_at,1,10)=?')
      .get(userId, today) || {};
    m = db
      .prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(sell_price),0) AS omset, COALESCE(SUM(cost_price),0) AS modal, COALESCE(SUM(profit),0) AS profit FROM seller_voucher_logs WHERE user_id=? AND substr(created_at,1,7)=?')
      .get(userId, month) || {};

    const startDate = new Date(Date.now() - 6 * 86400 * 1000);
    const startKey = nowDate(startDate);
    const rows = db
      .prepare('SELECT substr(created_at,1,10) AS dt, COALESCE(SUM(sell_price),0) AS omset, COALESCE(SUM(profit),0) AS profit FROM seller_voucher_logs WHERE user_id=? AND substr(created_at,1,10)>=? GROUP BY dt')
      .all(userId, startKey);
    for (const r of rows) byDate[r.dt] = r;
  } catch {}

  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
  const chartLabels = [], chartOmset = [], chartProfit = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400 * 1000);
    const k = nowDate(d);
    const [, mm, dd] = k.split('-');
    chartLabels.push(`${Number(dd)} ${months[Number(mm) - 1] || mm}`);
    chartOmset.push(Number(byDate[k]?.omset || 0));
    chartProfit.push(Number(byDate[k]?.profit || 0));
  }

  return {
    today_count: Number(t.cnt || 0),
    today_omset: Number(t.omset || 0),
    today_modal: Number(t.modal || 0),
    today_profit: Number(t.profit || 0),
    month_count: Number(m.cnt || 0),
    month_omset: Number(m.omset || 0),
    month_modal: Number(m.modal || 0),
    month_profit: Number(m.profit || 0),
    chart_labels: chartLabels,
    chart_omset: chartOmset,
    chart_profit: chartProfit,
  };
}

function sellerGetRecentVouchers(userId, limit = 40) {
  try {
    return store
      .app()
      .prepare(
        `SELECT id, profile_name, profile_code, voucher_code, sell_price, cost_price,
                profit, balance_before, balance_after, limit_bytes, validity, created_at
         FROM seller_voucher_logs WHERE user_id=? ORDER BY id DESC LIMIT ?`
      )
      .all(userId, limit);
  } catch {
    return [];
  }
}

function sellerGetTopupLogs(userId, limit = 20) {
  try {
    return store
      .app()
      .prepare('SELECT id, amount, balance_after, message, is_read, created_at FROM topup_logs WHERE user_id=? ORDER BY id DESC LIMIT ?')
      .all(userId, limit);
  } catch {
    return [];
  }
}

function sellerGetRecentBillings(userId, limit = 30) {
  const secret = store.getSetting('invoice_hmac_secret', 'doitwifi-inv-secret');
  try {
    const rows = store
      .app()
      .prepare('SELECT * FROM seller_billing_logs WHERE user_id=? ORDER BY id DESC LIMIT ?')
      .all(userId, limit);
    return rows.map((r) => {
      const receiptNo = r.receipt_no || `SLR-${r.id}`;
      const amt = Number(r.amount || r.amount_rp || 0);
      const dueNew = r.due_date_new || r.due_date || '-';
      let invUrl = r.invoice_url || '';
      if (!invUrl) {
        const s = signInvoicePayload({ id: receiptNo, name: r.customer_name || '-', total: amt, voucher: `LUNAS (${dueNew})`, paid_at: r.created_at || nowDateTime(), kind: 'invoice' }, secret);
        invUrl = `/simple/invoice?d=${encodeURIComponent(s.d)}&sig=${encodeURIComponent(s.sig)}`;
      }
      return {
        id: Number(r.id),
        receipt_no: receiptNo,
        customer_name: r.customer_name || '-',
        display_name: r.customer_name || '-',
        customer_id: r.customer_id || '',
        target_ip: r.target_ip || r.customer_ip || '',
        phone: r.phone || r.customer_wa || '',
        amount: amt,
        due_date_old: r.due_date_old || '',
        due_date_new: dueNew,
        created_at: r.created_at || '',
        invoice_url: invUrl,
        wa_digits: normalizeWa62(r.phone || r.customer_wa || ''),
      };
    });
  } catch {
    return [];
  }
}

function fmtNumId(num, decimals = 0) {
  const fixed = (Number(num) || 0).toFixed(decimals);
  const [intPart, decPart] = fixed.split('.');
  const withDots = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return decimals > 0 ? `${withDots},${decPart}` : withDots;
}

function sellerFmtBytes(bytes) {
  const b = Math.max(0, Number(bytes) || 0);
  if (b >= 1073741824) return `${fmtNumId(b / 1073741824, 2)} GB`;
  if (b >= 1048576) return `${fmtNumId(b / 1048576, 1)} MB`;
  if (b >= 1024) return `${fmtNumId(b / 1024, 0)} KB`;
  return `${Math.trunc(b)} B`;
}

function ipToInt(ip) {
  const parts = String(ip || '').trim().split('.');
  if (parts.length !== 4) return null;
  let res = 0;
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    res = ((res << 8) | n) >>> 0;
  }
  return res;
}

function sellerIpInCidr(ip, cidr) {
  const s = String(cidr || '');
  const idx = s.indexOf('/');
  if (idx < 0) return false;
  const net = s.slice(0, idx).trim();
  const bits = Number(s.slice(idx + 1).trim());
  const ipInt = ipToInt(ip);
  const netInt = ipToInt(net);
  if (ipInt === null || netInt === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : ((0xffffffff << (32 - bits)) >>> 0);
  return ((ipInt & mask) >>> 0) === ((netInt & mask) >>> 0);
}

function sellerNormalizeSortDate(raw) {
  const s = String(raw || '').trim();
  if (!s || s === '-') return '0000-00-00 00:00:00';
  if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/.test(s)) return s;
  if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}$/.test(s)) return `${s}:00`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s} 00:00:00`;
  const ts = Date.parse(s);
  if (!Number.isNaN(ts)) {
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
  return '0000-00-00 00:00:00';
}

function isValidMac(mac) {
  return Boolean(mac && mac !== '00:00:00:00:00:00');
}

function parseSellerCommentMeta(cmt) {
  const s = String(cmt || '').trim();
  if (!s) return null;
  if (s.includes('|')) {
    const parts = s.split('|').map((p) => p.trim());
    const seller = String(parts[1] || '').trim();
    const sellPrice = Number(String(parts[2] || '0').replace(/\D+/g, '')) || 0;
    const genDate = String(parts[3] || '').trim();
    return { prefix: String(parts[0] || '').trim(), seller, sellPrice, genDate };
  }
  // Legacy Node format fallback: slr-<seller>-YYYY-MM-DD-HH:MM:SS-price
  const leg = s.match(/^slr-([^-]+)-(\d{4}-\d{2}-\d{2})-(\d{2}:\d{2}:\d{2})-(\d+)$/i);
  if (leg) {
    return {
      prefix: 'slr',
      seller: leg[1].trim(),
      sellPrice: Number(leg[4]) || 0,
      genDate: `${leg[2]} ${leg[3].slice(0, 5)}`,
    };
  }
  return null;
}

/**
 * Ambil riwayat voucher live & expired dari MikroTik untuk seller aktif (100% parity PHP):
 *  1. /ip/hotspot/user        -> Belum Terpakai / Aktif / Kuota / MAC / Exp comment
 *  2. /system/script (mikhmon)-> Sudah pernah login (Aktif/Online jika masih di user, Expired/Tidak Aktif jika hanya di script)
 *  3. /ip/hotspot/active      -> Status Online, Uptime sesi aktif, IP aktif, Server aktif, trafik aktif
 *  4. /ip/hotspot/host        -> Lokasi (Hotspot Server) berdasarkan MAC / IP / to-address
 *  5. /ip/dhcp-server/lease   -> Perangkat (host-name / comment) & MAC
 *  6. /ip/arp                 -> Fallback Perangkat (comment / ARP · interface) & MAC
 *  7. /ip/address + /ip/hotspot -> Login Pertama (pemetaan subnet CIDR first_ip -> Hotspot Server)
 */
async function fetchMikrotikSellerVouchers(user, router) {
  const emptyCounts = { all: 0, belum_terpakai: 0, aktif: 0, tidak_aktif: 0 };
  if (!router || !router.host || !router.username) {
    return { ok: false, source: 'mikrotik', error: 'Konfigurasi MikroTik belum lengkap.', counts: emptyCounts, vouchers: [] };
  }

  // Peta profil DB untuk fallback harga jual, modal, limit_bytes, validity, dan label
  const profileDb = new Map();
  for (const pkg of sellerGetPackages()) {
    const pKey = String(pkg.profile || '').trim().toLowerCase();
    if (pKey) profileDb.set(pKey, pkg);
  }

  // Fallback peta log lokal milik seller ini
  const localByCode = new Map();
  for (const l of sellerGetRecentVouchers(user.id, 500)) {
    const c = String(l.voucher_code || '').trim();
    if (c && !localByCode.has(c)) localByCode.set(c, l);
  }

  const api = await store.connectRouter(router, 12000);
  if (!api) {
    return {
      ok: false,
      source: 'mikrotik',
      error: `Gagal terhubung ke MikroTik (${router.host}:${router.port || 8728}).`,
      counts: emptyCounts,
      vouchers: [],
    };
  }

  const safeList = async (cmd, proplist) => {
    try {
      const r = await api.comm(cmd, proplist ? { '.proplist': proplist } : {});
      return Array.isArray(r) ? r : [];
    } catch {
      return [];
    }
  };

  let rawUsers = [];
  let rawScripts = [];
  let rawActive = [];
  let rawHosts = [];
  let rawLeases = [];
  let rawArp = [];
  let rawAddrs = [];
  let rawHsSrv = [];

  try {
    rawUsers = await safeList(
      '/ip/hotspot/user/print',
      '.id,name,profile,mac-address,uptime,bytes-in,bytes-out,limit-uptime,limit-bytes-total,disabled,comment'
    );
    rawScripts = await safeList('/system/script/print', 'name,comment');
    rawActive = await safeList('/ip/hotspot/active/print', 'user,address,mac-address,uptime,server,bytes-in,bytes-out');
    rawHosts = await safeList('/ip/hotspot/host/print', 'mac-address,address,to-address,server');
    rawLeases = await safeList('/ip/dhcp-server/lease/print', 'mac-address,active-mac-address,host-name,address,active-address,comment');
    rawArp = await safeList('/ip/arp/print', 'address,mac-address,interface,comment');
    rawAddrs = await safeList('/ip/address/print', 'address,network,interface,disabled');
    rawHsSrv = await safeList('/ip/hotspot/print', 'name,interface,disabled');
  } finally {
    api.disconnect();
  }

  // 1. Index Hotspot User
  const usersByCode = new Map();
  for (const u of rawUsers) {
    const nm = String(u.name || '').trim();
    if (nm) usersByCode.set(nm, u);
  }

  // 2. Index Hotspot Active
  const activeByUser = new Map();
  for (const a of rawActive) {
    const un = String(a.user || '').trim();
    if (un) activeByUser.set(un, a);
  }

  // 3. Index Hotspot Host (Lokasi Server + fallback MAC by IP)
  const hostByMac = new Map();
  const hostByIp = new Map();
  const macByIp = new Map();
  for (const h of rawHosts) {
    const srv = String(h.server || '').trim();
    const m = String(h['mac-address'] || '').trim().toUpperCase();
    if (srv && isValidMac(m)) hostByMac.set(m, srv);
    for (const ipK of ['address', 'to-address']) {
      const ipV = String(h[ipK] || '').trim();
      if (!ipV) continue;
      if (srv) hostByIp.set(ipV, srv);
      if (isValidMac(m) && !macByIp.has(ipV)) macByIp.set(ipV, m);
    }
  }

  // 4. Index Perangkat dari DHCP Lease & ARP
  const deviceByMac = new Map();
  const deviceByIp = new Map();
  for (const l of rawLeases) {
    let label = String(l['host-name'] || '').trim();
    if (!label) label = String(l.comment || '').trim();
    const leaseMacs = [];
    for (const mk of ['mac-address', 'active-mac-address']) {
      const m = String(l[mk] || '').trim().toUpperCase();
      if (isValidMac(m)) leaseMacs.push(m);
    }
    const leaseIps = [];
    for (const ipK of ['address', 'active-address']) {
      const ipV = String(l[ipK] || '').trim();
      if (ipV) leaseIps.push(ipV);
    }
    if (leaseMacs.length > 0) {
      for (const ipV of leaseIps) {
        if (!macByIp.has(ipV)) macByIp.set(ipV, leaseMacs[0]);
      }
    }
    if (!label) continue;
    for (const m of leaseMacs) {
      if (!deviceByMac.has(m)) deviceByMac.set(m, label);
    }
    for (const ipV of leaseIps) {
      if (!deviceByIp.has(ipV)) deviceByIp.set(ipV, label);
    }
  }
  for (const arp of rawArp) {
    const cmt = String(arp.comment || '').trim();
    const ifc = String(arp.interface || '').trim();
    const lbl = cmt || (ifc ? `ARP · ${ifc}` : '');
    const m = String(arp['mac-address'] || '').trim().toUpperCase();
    const ipV = String(arp.address || '').trim();
    if (ipV && isValidMac(m) && !macByIp.has(ipV)) macByIp.set(ipV, m);
    if (!lbl) continue;
    if (isValidMac(m) && !deviceByMac.has(m)) deviceByMac.set(m, lbl);
    if (ipV && !deviceByIp.has(ipV)) deviceByIp.set(ipV, lbl);
  }

  // 5. Index IP Subnet -> Interface -> Hotspot Server (untuk Login Pertama)
  const hsByInterface = new Map();
  for (const hs of rawHsSrv) {
    const ifc = String(hs.interface || '').trim();
    const sn = String(hs.name || '').trim();
    if (ifc && sn && !hsByInterface.has(ifc)) hsByInterface.set(ifc, sn);
  }

  const ipSubnets = [];
  for (const ad of rawAddrs) {
    if (String(ad.disabled || 'false') === 'true') continue;
    const cidr = String(ad.address || '').trim();
    const ifc = String(ad.interface || '').trim();
    if (!cidr || !cidr.includes('/') || !ifc) continue;
    const prefix = Number(cidr.split('/')[1]) || 0;
    ipSubnets.push({
      cidr,
      prefix,
      iface: ifc,
      server: hsByInterface.get(ifc) || ifc,
    });
  }
  ipSubnets.sort((a, b) => b.prefix - a.prefix);

  const resolveServerByIp = (ip) => {
    const s = String(ip || '').trim();
    if (!s) return '';
    for (const sub of ipSubnets) {
      if (sellerIpInCidr(s, sub.cidr)) return sub.server;
    }
    return '';
  };

  const calcQuota = (u, act, pkg) => {
    if (u) {
      const uUsed = (Number(u['bytes-in']) || 0) + (Number(u['bytes-out']) || 0);
      const aUsed = act ? (Number(act['bytes-in']) || 0) + (Number(act['bytes-out']) || 0) : 0;
      const used = uUsed > 0 ? uUsed : aUsed;
      const limit = Number(u['limit-bytes-total']) || 0;
      if (limit > 0) return `${sellerFmtBytes(used)} / ${sellerFmtBytes(limit)}`;
      if (used > 0) return `${sellerFmtBytes(used)} / Unlimited`;
      if (pkg && Number(pkg.limit_bytes || 0) > 0) {
        return `0 B / ${fmtNumId(pkg.limit_bytes, 2)} GB`;
      }
      return 'Unlimited';
    }
    if (pkg && Number(pkg.limit_bytes || 0) > 0) {
      return `${Number(pkg.limit_bytes)} GB`;
    }
    return '-';
  };

  const sellerTarget = String(user.username || '').trim().toLowerCase();
  const itemsByCode = new Map();

  // -------------------------------------------------------------------------
  // SUMBER 2: /system/script (comment=mikhmon — voucher yang sudah pernah login & expired)
  // Format: 2025-10-06-|-17:00:54-|-1D5C-|-1500-|-10.10.8.242-|-B4:9D:02:E2:62:61-|-1d-|-1-HARI-|-vc-apk|root|2000|2025-10-06
  // -------------------------------------------------------------------------
  for (const scr of rawScripts) {
    const sname = String(scr.name || '').trim();
    const scrCmtLow = String(scr.comment || '').trim().toLowerCase();
    if (!sname.includes('-|-')) continue;
    const parts = sname.split('-|-');
    if (parts.length < 9 && !scrCmtLow.includes('mikhmon')) continue;

    const loginDate = String(parts[0] || '').trim();
    const loginTime = String(parts[1] || '').trim();
    const code = String(parts[2] || '').trim();
    const costPrice = Number(String(parts[3] || '0').replace(/\D+/g, '')) || 0;
    const firstIp = String(parts[4] || '').trim();
    const scriptMac = String(parts[5] || '').trim().toUpperCase();
    const validity = String(parts[6] || '').trim();
    const profile = String(parts[7] || '').trim();
    const origCmt = String(parts[8] || '').trim();

    if (!code) continue;

    const meta = parseSellerCommentMeta(origCmt);
    const localLog = localByCode.get(code) || null;
    let cSeller = meta ? meta.seller : '';
    let cSellPrice = meta ? meta.sellPrice : 0;
    let cGenDate = meta ? meta.genDate : '';

    if (cSeller) {
      if (cSeller.toLowerCase() !== sellerTarget) continue;
    } else if (localLog) {
      cSeller = String(user.username || '');
      cSellPrice = Number(localLog.sell_price || 0);
      cGenDate = String(localLog.created_at || '');
    } else {
      continue;
    }

    const uRaw = usersByCode.get(code) || null;
    const uRawCmt = String(uRaw?.comment || '').trim();
    const uRawPre = uRawCmt.slice(0, 2).toLowerCase();
    // Jika user di /ip/hotspot/user masih ber-comment vc-/up- (kode sama dibuat ulang & belum dipakai),
    // maka entri script lama ini dianggap Tidak Aktif agar tidak menimpa voucher baru yang Belum Terpakai.
    const uIsUnusedReissue = Boolean(uRaw && uRawCmt.includes('|') && (uRawPre === 'vc' || uRawPre === 'up'));
    const u = uIsUnusedReissue ? null : uRaw;
    const act = u ? activeByUser.get(code) || null : null;
    const profUse = (u && String(u.profile || '').trim()) || profile || 'default';
    const pkg = profileDb.get(profUse.toLowerCase()) || null;

    const sellPrice = cSellPrice > 0 ? cSellPrice : Number(pkg?.amount || 0);
    const costUse = costPrice > 0 ? costPrice : Number(pkg?.cost ?? sellPrice);
    const profit = Math.max(0, sellPrice - costUse);

    let status, statusGroup, statusLabel, expDate, uptime;
    if (u) {
      const uCmt = String(u.comment || '').trim();
      const isDis = String(u.disabled || 'false') === 'true';
      if (act) {
        status = 'online';
        statusGroup = 'aktif';
        statusLabel = 'Online';
      } else if (isDis) {
        status = 'tidak_aktif';
        statusGroup = 'tidak_aktif';
        statusLabel = 'Nonaktif';
      } else {
        status = 'aktif';
        statusGroup = 'aktif';
        statusLabel = 'Aktif';
      }
      expDate = uCmt || 'Sesuai Profil';
      uptime = String(act?.uptime || u.uptime || '0s').trim() || '0s';
    } else {
      status = 'tidak_aktif';
      statusGroup = 'tidak_aktif';
      statusLabel = 'Tidak Aktif';
      expDate = 'Expired / Terhapus';
      uptime = '-';
    }

    const curIp = String(act?.address || firstIp || '').trim();

    // MAC Address: prioritas /ip/hotspot/user -> active -> script -> host/lease/arp by IP
    const userMac = String(u?.['mac-address'] || '').trim().toUpperCase();
    const actMac = String(act?.['mac-address'] || '').trim().toUpperCase();
    const ipFallbackMac = (curIp && macByIp.get(curIp)) || (firstIp && macByIp.get(firstIp)) || '';
    const mac = isValidMac(userMac)
      ? userMac
      : isValidMac(actMac)
        ? actMac
        : isValidMac(scriptMac)
          ? scriptMac
          : isValidMac(ipFallbackMac)
            ? ipFallbackMac
            : '-';

    const firstServer = resolveServerByIp(firstIp);
    const firstLogin = `${loginDate} ${loginTime}`.trim();
    const login1Text = firstServer && firstIp
      ? `${firstServer} (${firstIp})`
      : firstIp || '-';

    // Perangkat (DHCP lease / ARP)
    let device = '-';
    if (mac !== '-' && deviceByMac.has(mac)) device = deviceByMac.get(mac);
    else if (curIp && deviceByIp.has(curIp)) device = deviceByIp.get(curIp);
    else if (firstIp && deviceByIp.has(firstIp)) device = deviceByIp.get(firstIp);

    // Lokasi (/ip/hotspot/host server -> active server)
    let lokasi = '-';
    if (mac !== '-' && hostByMac.has(mac)) lokasi = hostByMac.get(mac);
    else if (curIp && hostByIp.has(curIp)) lokasi = hostByIp.get(curIp);
    else if (firstIp && hostByIp.has(firstIp)) lokasi = hostByIp.get(firstIp);
    else if (act && String(act.server || '').trim()) lokasi = String(act.server).trim();

    const sortKey = sellerNormalizeSortDate(firstLogin || cGenDate);

    // Jika kode sama muncul lebih dari sekali di script, simpan yang paling baru
    const prev = itemsByCode.get(code);
    if (prev && prev.sort_key >= sortKey) continue;

    itemsByCode.set(code, {
      voucher_code: code,
      profile_code: profUse,
      profile_name: String(pkg?.name || profUse),
      seller_name: cSeller,
      status,
      status_group: statusGroup,
      status_label: statusLabel,
      sell_price: sellPrice,
      cost_price: costUse,
      profit,
      limit_bytes: Number(pkg?.limit_bytes || 0),
      validity: validity || String(pkg?.validity || ''),
      uptime,
      generate_date: cGenDate || '-',
      exp_date: expDate,
      first_login: login1Text,
      first_login_at: firstLogin || '-',
      first_ip: firstIp || '-',
      ip_address: curIp || '-',
      mac_address: mac,
      device,
      quota: calcQuota(u, act, pkg),
      location: lokasi,
      created_at: firstLogin || cGenDate || '-',
      source: u ? 'script+user' : 'script',
      sort_key: sortKey,
    });
  }

  // -------------------------------------------------------------------------
  // SUMBER 1: /ip/hotspot/user dengan comment vc-...|seller|harga|tgl (Belum Terpakai)
  // -------------------------------------------------------------------------
  for (const [code, u] of usersByCode.entries()) {
    if (code === 'default-trial') continue;
    const prev = itemsByCode.get(code);
    if (prev && prev.source !== 'script') continue;

    const cmt = String(u.comment || '').trim();
    const meta = parseSellerCommentMeta(cmt);
    const localLog = localByCode.get(code) || null;
    let cSeller = meta ? meta.seller : '';
    let cSellPrice = meta ? meta.sellPrice : 0;
    let cGenDate = meta ? meta.genDate : '';

    if (cSeller) {
      if (cSeller.toLowerCase() !== sellerTarget) continue;
    } else if (localLog) {
      cSeller = String(user.username || '');
      cSellPrice = Number(localLog.sell_price || 0);
      cGenDate = String(localLog.created_at || '');
    } else {
      continue;
    }

    const profUse = String(u.profile || 'default').trim() || 'default';
    const pkg = profileDb.get(profUse.toLowerCase()) || null;
    const act = activeByUser.get(code) || null;

    const sellPrice = cSellPrice > 0 ? cSellPrice : Number(pkg?.amount || 0);
    const costUse = Number(pkg?.cost ?? sellPrice);
    const profit = Math.max(0, sellPrice - costUse);

    const isDis = String(u.disabled || 'false') === 'true';
    const uUptime = String(u.uptime || '0s').trim();
    let status, statusGroup, statusLabel;
    if (act) {
      status = 'online';
      statusGroup = 'aktif';
      statusLabel = 'Online';
    } else if (isDis) {
      status = 'tidak_aktif';
      statusGroup = 'tidak_aktif';
      statusLabel = 'Nonaktif';
    } else if (!meta && uUptime && uUptime !== '0s') {
      // Sudah dipakai (comment sudah diubah oleh Mikhmon jadi tanggal exp, tanpa entri script yg cocok)
      status = 'aktif';
      statusGroup = 'aktif';
      statusLabel = 'Aktif';
    } else {
      status = 'belum_terpakai';
      statusGroup = 'belum_terpakai';
      statusLabel = 'Belum Terpakai';
    }

    const curIp = String(act?.address || '').trim();
    const userMac = String(u['mac-address'] || '').trim().toUpperCase();
    const actMac = String(act?.['mac-address'] || '').trim().toUpperCase();
    const ipFallbackMac = (curIp && macByIp.get(curIp)) || '';
    const mac = isValidMac(userMac)
      ? userMac
      : isValidMac(actMac)
        ? actMac
        : isValidMac(ipFallbackMac)
          ? ipFallbackMac
          : '-';

    let device = '-';
    if (mac !== '-' && deviceByMac.has(mac)) device = deviceByMac.get(mac);
    else if (curIp && deviceByIp.has(curIp)) device = deviceByIp.get(curIp);

    let lokasi = '-';
    if (mac !== '-' && hostByMac.has(mac)) lokasi = hostByMac.get(mac);
    else if (curIp && hostByIp.has(curIp)) lokasi = hostByIp.get(curIp);
    else if (act && String(act.server || '').trim()) lokasi = String(act.server).trim();

    itemsByCode.set(code, {
      voucher_code: code,
      profile_code: profUse,
      profile_name: String(pkg?.name || profUse),
      seller_name: cSeller,
      status,
      status_group: statusGroup,
      status_label: statusLabel,
      sell_price: sellPrice,
      cost_price: costUse,
      profit,
      limit_bytes: Number(pkg?.limit_bytes || 0),
      validity: String(pkg?.validity || ''),
      uptime: String(act?.uptime || u.uptime || '0s').trim() || '0s',
      generate_date: cGenDate || '-',
      exp_date: !meta && cmt ? cmt : 'Belum Aktif',
      first_login: '-',
      first_login_at: '-',
      first_ip: '-',
      ip_address: curIp || '-',
      mac_address: mac,
      device,
      quota: calcQuota(u, act, pkg),
      location: lokasi,
      created_at: cGenDate || '-',
      source: 'user',
      sort_key: sellerNormalizeSortDate(cGenDate),
    });
  }

  const list = Array.from(itemsByCode.values());
  list.sort((a, b) => (b.sort_key > a.sort_key ? 1 : b.sort_key < a.sort_key ? -1 : 0));

  const counts = {
    all: list.length,
    belum_terpakai: 0,
    aktif: 0,
    tidak_aktif: 0,
  };
  for (const row of list) {
    if (Object.prototype.hasOwnProperty.call(counts, row.status_group)) {
      counts[row.status_group]++;
    }
    delete row.sort_key;
  }

  return {
    ok: true,
    source: 'mikrotik',
    error: null,
    counts,
    vouchers: list,
  };
}

// ==================== PRO SELLER DASHBOARD PAGE ====================

function renderSellerDashboard(req, res) {
  if (!requireSellerOrAdmin(req, res)) return;
  const user = store.findUserById(req.session.user_id);
  if (!user) return res.redirect('/simple/logout');

  const router = store.resolveActiveRouter(req);
  const brand = splitDnsBrand(router.hotspot_dns || router.name || 'DOiT@WiFi');
  const role = String(req.session.role || 'seller').toLowerCase();
  const username = String(user.username || 'seller');
  const balance = Number(user.balance || 0);
  const phone = String(user.phone || '');
  const dnsName = String(router.mt_dns || 'hotspot.local').replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const csrf = req.ensureCsrf('seller_panel_csrf');
  const media = loadMediaConfig();

  const packages = sellerGetPackages();
  const stats = sellerGetStats(user.id);
  const vouchers = sellerGetRecentVouchers(user.id, 40);
  const topups = sellerGetTopupLogs(user.id, 20);
  const billings = sellerGetRecentBillings(user.id, 30);
  const unread = topups.filter((r) => Number(r.is_read ?? 1) === 0).length;

  let initialTab = String(req.query.tab || 'generate');
  if (!['generate', 'billing', 'vouchers', 'stats', 'profile'].includes(initialTab)) initialTab = 'generate';

  const bootPayload = {
    csrf,
    username,
    role,
    phone,
    balance,
    brand: brand.brandName,
    brand_dn: brand.dn,
    brand_ns: brand.ns,
    dns: dnsName,
    voucher_tpl: { header: brand.brandName, footer: `Login: http://${dnsName}` },
    api_url: '/simple/seller/api',
    logout_url: '/simple/logout',
    sw_url: '/sw-notif.js',
    app_icon: media.favicon || media.logo || '',
    packages,
    stats,
    vouchers,
    topups,
    billings,
    unread,
    initialTab,
  };

  res.html(`<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
  <meta name="theme-color" content="#0f172a">
  <title>Seller Dashboard — ${e(brand.brandName)}</title>
  ${media.favicon ? `<link rel="icon" href="${e(media.favicon)}">` : ''}
  <link rel="stylesheet" href="/assets/backend/css/themes.css">
  <link rel="stylesheet" href="/assets/backend/css/seller-dashboard.css">
  <script src="/assets/backend/js/theme.js"></script>
</head>
<body>

<div id="toast" class="toast" role="alert"></div>

<header class="seller-topbar">
  <div class="topbar-inner">
    <div class="brand">
      <div class="brand-logo">
        ${media.logo ? `<img src="${e(media.logo)}" alt="${e(brand.brandName)}" style="width:100%;height:100%;object-fit:contain;border-radius:10px;">` : '🏪'}
      </div>
      <div>
        <div class="brand-name"><span class="kw">${e(brand.dn)}</span>${e(brand.ns)} Seller</div>
        <div class="brand-sub">Generate Voucher Langsung · Saldo Real-Time</div>
      </div>
    </div>
    <div class="top-actions">
      ${role === 'admin' ? '<a class="icon-btn" href="/simple/admin" title="Kembali ke Admin">⚙️ Admin</a>' : ''}
      <button type="button" class="icon-btn" id="btn-notif" onclick="openNotifModal()" title="Notifikasi Top Up">
        🔔 <span class="notif-badge" id="notif-badge" style="${unread > 0 ? '' : 'display:none;'}">${unread}</span>
      </button>
      <div data-theme-mount></div>
    </div>
  </div>
</header>

<main class="wrap">
  <section class="balance-hero">
    <div class="bal-top">
      <div>
        <div class="bal-label">Saldo Seller Tersedia</div>
        <div class="bal-amount" id="balance-display">Rp ${formatNumber(balance)}</div>
      </div>
      <span class="bal-user-pill">👤 ${e(username)}</span>
    </div>
    <div class="bal-actions">
      <button type="button" class="bal-btn white" onclick="openTopUpModal()">⚡ Top Up QRIS</button>
      <button type="button" class="bal-btn glass" onclick="openDepositModal()">📥 Request Deposit</button>
      <button type="button" class="bal-btn glass" onclick="syncState(true)">🔄 Refresh</button>
    </div>
  </section>

  <div class="notif-perm-bar" id="notif-perm-bar" hidden>
    <div class="notif-perm-txt">
      <strong>🔔 Notifikasi Windows &amp; Android</strong>
      <span>Aktifkan agar saldo masuk &amp; notifikasi baru langsung tampil di layar perangkat Anda.</span>
    </div>
    <div class="notif-perm-act">
      <button type="button" class="btn-notif-enable" onclick="enableDeviceNotifications()">Aktifkan</button>
      <button type="button" class="btn-notif-dismiss" onclick="dismissNotifBanner()" aria-label="Tutup">&times;</button>
    </div>
  </div>

  <nav class="nav-tabs-bar" role="tablist">
    <button type="button" class="tab-btn" data-tab="generate"><span class="t-ico">⚡</span><span class="t-full"> Generate Voucher</span><span class="t-short">Generate</span></button>
    <button type="button" class="tab-btn" data-tab="billing"><span class="t-ico">🧾</span><span class="t-full"> Cek Tagihan</span><span class="t-short">Tagihan</span></button>
    <button type="button" class="tab-btn" data-tab="vouchers"><span class="t-ico">🎟️</span><span class="t-full"> Riwayat Voucher</span><span class="t-short">Voucher</span></button>
    <button type="button" class="tab-btn" data-tab="stats"><span class="t-ico">📊</span><span class="t-full"> Statistik &amp; Top Up</span><span class="t-short">Statistik</span></button>
    <button type="button" class="tab-btn" data-tab="profile"><span class="t-ico">👤</span><span class="t-full"> Akun Seller</span><span class="t-short">Akun</span></button>
  </nav>

  <section class="panel-section" id="sec-generate">
    <div class="card">
      <div class="card-head" style="margin-bottom:12px;">
        <div>
          <h2>🎟️ Pilih Paket Hotspot</h2>
          <p>Ketuk kartu voucher untuk langsung generate dengan saldo Anda.</p>
        </div>
      </div>
      <div class="pkg-grid" id="pkg-grid"></div>
    </div>

    <section class="kpi-compact-grid">
      <div class="kpi-box">
        <span class="kpi-lbl">Voucher Hari Ini</span>
        <span class="kpi-val blue" id="kpi-today-count">${stats.today_count} pcs</span>
        <span class="kpi-sub" id="kpi-today-omset">Omset: Rp ${formatNumber(stats.today_omset)}</span>
      </div>
      <div class="kpi-box">
        <span class="kpi-lbl">Profit Hari Ini</span>
        <span class="kpi-val green" id="kpi-today-profit">Rp ${formatNumber(stats.today_profit)}</span>
        <span class="kpi-sub">Keuntungan bersih</span>
      </div>
      <div class="kpi-box">
        <span class="kpi-lbl">Omset Bulan Ini</span>
        <span class="kpi-val" id="kpi-month-omset">Rp ${formatNumber(stats.month_omset)}</span>
        <span class="kpi-sub" id="kpi-month-count">${stats.month_count} voucher terjual</span>
      </div>
      <div class="kpi-box">
        <span class="kpi-lbl">Profit Bulan Ini</span>
        <span class="kpi-val violet" id="kpi-month-profit">Rp ${formatNumber(stats.month_profit)}</span>
        <span class="kpi-sub">Akumulasi bulan ini</span>
      </div>
    </section>

    <div class="card" style="margin-top:12px;">
      <div class="card-head">
        <div>
          <h2>Voucher Terbaru (5)</h2>
          <p>Live MikroTik · Ketuk baris untuk detail &amp; WA</p>
        </div>
        <button type="button" class="btn-secondary" onclick="switchTab('vouchers')">Lihat Semua →</button>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>Kode</th><th>Status</th><th>Profil</th><th>Harga</th><th>Waktu</th><th>Aksi</th></tr></thead>
          <tbody id="recent-tbody"></tbody>
        </table>
      </div>
    </div>
  </section>

  <section class="panel-section" id="sec-billing">
    <div class="card">
      <div class="card-head">
        <div>
          <h2>🧾 Cek &amp; Bayar Tagihan Bulanan</h2>
          <p>Cari pelanggan berdasarkan ID (mis. 015), Nama, No. WA, atau IP lalu bayar potong saldo.</p>
        </div>
      </div>
      <form id="bill-search-form" class="bill-search-row">
        <input type="text" id="bill-query" placeholder="🔍 Ketik ID (015), Nama Pelanggan, No. WA, atau IP..." autocomplete="off" required>
        <button type="submit" class="btn-bill-search" id="btn-bill-search">🔍 Cek Tagihan</button>
      </form>
      <div id="bill-results" class="bill-results">
        <div class="bill-empty">Masukkan ID, nama, No. WA, atau IP pelanggan untuk mengecek tagihan bulanan.</div>
      </div>
    </div>

    <div class="card" style="margin-top:12px;">
      <div class="card-head">
        <div>
          <h2>📜 Riwayat Pembayaran Tagihan</h2>
          <p>Pembayaran tagihan bulanan via potong saldo · Ketuk Kwitansi untuk cetak / kirim WA</p>
        </div>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>No. Kwitansi</th><th>Pelanggan</th><th>Nominal</th><th>Tempo Baru</th><th>Waktu</th><th>Aksi</th></tr></thead>
          <tbody id="bill-history-tbody"></tbody>
        </table>
      </div>
    </div>
  </section>

  <section class="panel-section" id="sec-vouchers">
    <div class="card">
      <div class="card-head">
        <div>
          <h2>Riwayat Voucher (${e(username)})</h2>
          <p id="vc-source-note">Live MikroTik · Ketuk baris untuk detail lengkap</p>
        </div>
        <button type="button" class="btn-secondary" id="btn-sync-mt" onclick="loadMikrotikVouchers(true)">🔄 Sinkron</button>
      </div>
      <div class="vc-filter-bar" id="vc-filter-bar">
        <button type="button" class="vc-filter-pill active" data-vst="all">Semua (<span id="cnt-all">0</span>)</button>
        <button type="button" class="vc-filter-pill" data-vst="belum_terpakai">🟡 Belum (<span id="cnt-belum">0</span>)</button>
        <button type="button" class="vc-filter-pill" data-vst="aktif">🟢 Aktif (<span id="cnt-aktif">0</span>)</button>
        <button type="button" class="vc-filter-pill" data-vst="tidak_aktif">🔴 Nonaktif (<span id="cnt-nonaktif">0</span>)</button>
      </div>
      <div class="search-bar">
        <input type="text" id="voucher-search" placeholder="🔍 Cari kode, profil, MAC, perangkat, lokasi..." oninput="renderVoucherTables()">
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>Kode</th><th>Status</th><th>Profil</th><th>Generate</th><th>Exp / Login</th><th>Perangkat / Lokasi</th><th>Kuota</th><th>Aksi</th></tr></thead>
          <tbody id="all-vouchers-tbody"></tbody>
        </table>
      </div>
      <div class="list-more-bar" id="all-vouchers-more" hidden></div>
    </div>
  </section>

  <section class="panel-section" id="sec-stats">
    <div class="stats-grid">
      <div class="card">
        <div class="card-head"><div><h2>Grafik 7 Hari Terakhir</h2><p>Omset vs Profit Seller</p></div></div>
        <div class="chart-wrap"><canvas id="sellerChart"></canvas></div>
      </div>
      <div class="card">
        <div class="card-head"><div><h2>Riwayat Top Up (5 Terbaru)</h2><p>Penambahan saldo dari Admin</p></div></div>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>Nominal</th><th>Saldo Akhir</th><th>Ket.</th><th>Waktu</th></tr></thead>
            <tbody id="topup-tbody"></tbody>
          </table>
        </div>
        <div class="list-more-bar" id="topup-more" hidden></div>
      </div>
    </div>
  </section>

  <section class="panel-section" id="sec-profile">
    <div class="card" style="max-width:540px;margin:0 auto;">
      <div class="card-head"><div><h2>Pengaturan Akun Seller</h2><p>Perbarui nomor WhatsApp atau kata sandi akun Anda</p></div></div>
      <form id="profile-form">
        <div class="field"><label>Username Seller</label><input type="text" value="${e(username)}" readonly></div>
        <div class="field"><label for="prof-phone">Nomor WhatsApp</label><input type="tel" id="prof-phone" name="phone" value="${e(phone)}" placeholder="0812xxxxxxxx"></div>
        <div class="field"><label for="prof-pass">Password Baru (opsional)</label><input type="password" id="prof-pass" name="password" placeholder="Kosongkan jika tidak diubah (min. 6 karakter)"></div>
        <button type="submit" class="btn-primary-big" id="btn-save-profile">💾 Simpan Perubahan</button>
      </form>
      <hr style="border:0;border-top:1px solid var(--line);margin:20px 0;">
      <button type="button" class="btn-secondary" style="width:100%;border-color:var(--red);color:var(--red);" onclick="doLogout()">🚪 Logout dari Akun Seller</button>
    </div>
  </section>

  <div class="seller-footer">
    <span>${e(brand.brandName)}</span><span>·</span><span>Login: http://${e(dnsName)}</span>
  </div>
</main>

<nav class="bottom-bar" aria-label="Navigasi Seller Mobile">
  <button type="button" class="b-tab" data-tab="generate"><span class="b-ico">⚡</span><span>Generate</span></button>
  <button type="button" class="b-tab" data-tab="billing"><span class="b-ico">🧾</span><span>Tagihan</span></button>
  <button type="button" class="b-tab" data-tab="vouchers"><span class="b-ico">🎟️</span><span>Voucher</span></button>
  <button type="button" class="b-tab" data-tab="stats"><span class="b-ico">📊</span><span>Statistik</span></button>
  <button type="button" class="b-tab" data-tab="profile"><span class="b-ico">👤</span><span>Akun</span></button>
</nav>

<div class="modal-overlay" id="generate-modal" role="dialog" aria-modal="true">
  <div class="modal-box">
    <button type="button" class="modal-close" onclick="closeModal('generate-modal')" aria-label="Tutup">&times;</button>
    <h2 style="margin:0 36px 4px 0;font-size:19px;font-weight:800;">Generate dengan Saldo</h2>
    <p id="sel-pkg-sub" style="margin:0 0 12px;font-size:12.5px;color:var(--muted);">Pilih paket voucher</p>
    <div class="qty-row">
      <div><div style="font-size:12.5px;font-weight:700;color:var(--ink-2);">Jumlah Voucher</div><div style="font-size:11px;color:var(--muted);">Maks. 20 pcs / cetak</div></div>
      <div class="stepper">
        <button type="button" id="qty-dec" aria-label="Kurangi">−</button>
        <input type="number" id="qty-input" value="1" min="1" max="20">
        <button type="button" id="qty-inc" aria-label="Tambah">+</button>
      </div>
    </div>
    <div class="qty-presets" style="margin-bottom:14px;">
      <button type="button" class="qty-chip active" data-qty="1">1 pcs</button>
      <button type="button" class="qty-chip" data-qty="2">2 pcs</button>
      <button type="button" class="qty-chip" data-qty="5">5 pcs</button>
      <button type="button" class="qty-chip" data-qty="10">10 pcs</button>
    </div>
    <div class="calc-box">
      <div class="calc-row"><span>Paket Dipilih</span><strong id="calc-pkg">-</strong></div>
      <div class="calc-row"><span>Harga Jual ke Pembeli</span><strong id="calc-sell">Rp 0</strong></div>
      <div class="calc-row profit"><span>Estimasi Profit Seller</span><strong id="calc-profit">+Rp 0</strong></div>
      <div class="calc-row total"><span>Potong Saldo Seller</span><strong id="calc-cost">Rp 0</strong></div>
      <div class="calc-row" id="calc-rem-row"><span>Sisa Saldo Setelah Cetak</span><strong id="calc-remaining">Rp 0</strong></div>
    </div>
    <button type="button" class="btn-primary-big" id="btn-generate" disabled>⚡ Generate Voucher Sekarang</button>
    <div class="saldo-warn" id="saldo-warn">⚠️ Saldo tidak mencukupi. Silakan Top Up saldo terlebih dahulu atau kurangi jumlah voucher.</div>
  </div>
</div>

<div class="modal-overlay" id="result-modal" role="dialog" aria-modal="true">
  <div class="modal-box">
    <button type="button" class="modal-close no-print" onclick="closeModal('result-modal')">&times;</button>
    <div class="no-print">
      <h2 style="margin:0 34px 6px 0;font-size:20px;">🎉 Voucher Berhasil Dibuat!</h2>
      <p id="res-summary" style="margin:0;font-size:13px;color:var(--muted);"></p>
    </div>
    <div class="ticket-list" id="res-tickets"></div>
    <div class="no-print" style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;">
      <button type="button" class="btn-secondary" onclick="copyAllGenerated()">📋 Salin Semua</button>
      <button type="button" class="btn-secondary" onclick="printVoucherResult()">🖨️ Cetak Biasa</button>
      <button type="button" class="btn-secondary" onclick="printVoucherThermal()">🧾 Thermal 58mm</button>
      <button type="button" class="btn-primary-big" style="grid-column:1 / -1;margin-top:2px;" onclick="closeModal('result-modal')">Selesai</button>
    </div>
  </div>
</div>

<div class="modal-overlay" id="topup-modal" role="dialog" aria-modal="true">
  <div class="modal-box">
    <button type="button" class="modal-close" onclick="closeTopUpModal()">&times;</button>
    <h2 style="margin:0 34px 6px 0;font-size:19px;">⚡ Top Up Saldo Seller</h2>
    <p style="margin:0 0 12px;font-size:12.5px;color:var(--muted);">Pilih <b>QRIS Otomatis</b> agar saldo masuk instan, atau transfer manual via WhatsApp.</p>
    <div class="tu-mode-tabs" role="tablist">
      <button type="button" class="tu-mode-btn active" data-tu-mode="qris" onclick="switchTopUpMode('qris')">⚡ QRIS Otomatis</button>
      <button type="button" class="tu-mode-btn" data-tu-mode="manual" onclick="switchTopUpMode('manual')">🏦 Transfer Manual</button>
    </div>
    <div id="tu-pane-qris">
      <div id="tu-qris-form">
        <div class="tu-chip-grid">
          <button type="button" class="tu-chip" data-amt="20000" onclick="pickTopUpAmount(20000)">Rp 20rb</button>
          <button type="button" class="tu-chip active" data-amt="50000" onclick="pickTopUpAmount(50000)">Rp 50rb</button>
          <button type="button" class="tu-chip" data-amt="100000" onclick="pickTopUpAmount(100000)">Rp 100rb</button>
          <button type="button" class="tu-chip" data-amt="200000" onclick="pickTopUpAmount(200000)">Rp 200rb</button>
          <button type="button" class="tu-chip" data-amt="500000" onclick="pickTopUpAmount(500000)">Rp 500rb</button>
        </div>
        <div class="field" style="margin-top:12px;">
          <label for="tu-qris-amount">Nominal Top Up (min. Rp 10.000)</label>
          <input type="number" id="tu-qris-amount" value="50000" min="10000" max="10000000" step="1000" inputmode="numeric">
        </div>
        <div class="saldo-warn" id="tu-qris-err" style="margin:0 0 12px;"></div>
        <button type="button" class="btn-primary-big" id="btn-create-qris" onclick="createTopUpQris()">⚡ Buat QRIS Pembayaran</button>
      </div>
      <div id="tu-qris-stage" hidden>
        <div class="tu-qris-box">
          <div class="tu-qris-head"><span id="tu-qris-merchant" style="font-weight:800;">QRIS</span><span class="tu-timer-pill" id="tu-qris-timer">⏳ 15:00</span></div>
          <div class="tu-qris-img-wrap"><img id="tu-qris-img" src="" alt="QRIS Top Up Saldo"></div>
          <div class="tu-qris-amount-box">
            <div class="tu-amt-lbl">Bayar Tepat (Termasuk Kode Unik)</div>
            <div class="tu-amt-val" id="tu-qris-total">Rp 0</div>
            <button type="button" class="btn-copy" style="margin-top:6px;" onclick="copyTopUpUniqueAmount()">📋 Salin Nominal Unik</button>
          </div>
          <div class="tu-qris-meta">
            <div><span>Saldo Masuk</span><strong id="tu-qris-base">Rp 0</strong></div>
            <div><span>Order ID</span><strong id="tu-qris-oid" style="font-family:var(--font-mono);font-size:11.5px;">-</strong></div>
          </div>
          <div class="tu-status-pill" id="tu-qris-status">🔄 Menunggu pembayaran otomatis...</div>
          <div class="tu-qris-actions">
            <button type="button" class="btn-secondary" id="btn-check-qris" onclick="checkTopUpQrisStatus(true)">🔄 Cek Status</button>
            <a class="btn-copy" id="btn-dl-qris" href="#" download="qris-topup.png" target="_blank" rel="noopener">⬇️ Simpan QRIS</a>
            <button type="button" class="btn-copy" onclick="resetTopUpQris()">← Ganti Nominal</button>
          </div>
        </div>
      </div>
      <div id="tu-qris-done" hidden>
        <div class="tu-qris-done">
          <div style="font-size:40px;line-height:1;">✅</div>
          <h3>Top Up QRIS Berhasil!</h3>
          <p id="tu-qris-done-msg">Saldo otomatis ditambahkan ke akun Anda.</p>
          <button type="button" class="btn-primary-big" onclick="closeTopUpModal()">Selesai</button>
        </div>
      </div>
    </div>
    <div id="tu-pane-manual" hidden>
      <div class="field"><label for="tu-amount">Nominal Top Up</label>
        <select id="tu-amount"><option value="20000">Rp 20.000</option><option value="50000" selected>Rp 50.000</option><option value="100000">Rp 100.000</option><option value="200000">Rp 200.000</option><option value="500000">Rp 500.000</option></select>
      </div>
      <div class="field"><label for="tu-method">Rekening Tujuan</label>
        <select id="tu-method"><option value="DANA">DANA</option><option value="BRI">BRI</option><option value="GoPay">GoPay</option></select>
      </div>
      <button type="button" class="btn-primary-big" onclick="sendTopUpWA()">💬 Konfirmasi Transfer via WhatsApp</button>
    </div>
  </div>
</div>

<div class="modal-overlay" id="deposit-modal" role="dialog" aria-modal="true">
  <div class="modal-box">
    <button type="button" class="modal-close" onclick="closeModal('deposit-modal')">&times;</button>
    <h2 style="margin:0 34px 6px 0;font-size:19px;">📥 Request Deposit ke Admin</h2>
    <p style="margin:0 0 14px;font-size:13px;color:var(--muted);">Permintaan deposit otomatis tercatat di Dashboard Admin &amp; terkirim ke bot Telegram Admin.</p>
    <form id="deposit-form">
      <div class="field"><label for="dep-amount">Nominal Deposit</label>
        <select id="dep-amount" required><option value="50000">Rp 50.000</option><option value="100000">Rp 100.000</option><option value="150000">Rp 150.000</option><option value="200000">Rp 200.000</option><option value="300000">Rp 300.000</option></select>
      </div>
      <div class="field"><label for="dep-msg">Catatan (opsional)</label><textarea id="dep-msg" rows="2" placeholder="Contoh: Sudah transfer via DANA"></textarea></div>
      <div class="saldo-warn" id="dep-error" style="margin:0 0 12px;"></div>
      <button type="submit" class="btn-primary-big" id="btn-send-dep">📤 Kirim Permintaan Deposit</button>
      <button type="button" class="btn-secondary" id="btn-dep-wa" style="width:100%;margin-top:8px;display:none;" onclick="sendDepositWA()">💬 Kirim Permintaan via WhatsApp Admin</button>
    </form>
  </div>
</div>

<div class="modal-overlay" id="notif-modal" role="dialog" aria-modal="true">
  <div class="modal-box">
    <button type="button" class="modal-close" onclick="closeModal('notif-modal')">&times;</button>
    <h2 style="margin:0 34px 6px 0;font-size:19px;">🔔 Notifikasi Saldo Masuk</h2>
    <div class="notif-ctrl-bar" id="notif-ctrl-bar">
      <span id="notif-perm-status">Notif Windows/Android: mengecek...</span>
      <div style="display:flex;gap:6px;">
        <button type="button" class="btn-copy" id="btn-notif-action" onclick="enableDeviceNotifications()">🔔 Aktifkan</button>
        <button type="button" class="btn-copy" id="btn-notif-test" onclick="testDeviceNotification()" hidden>🧪 Tes Notif</button>
      </div>
    </div>
    <div id="notif-list" style="margin-top:12px;display:grid;gap:10px;"></div>
  </div>
</div>

<div class="modal-overlay" id="voucher-detail-modal" role="dialog" aria-modal="true">
  <div class="modal-box vd-modal-box">
    <button type="button" class="modal-close" onclick="closeModal('voucher-detail-modal')" aria-label="Tutup">&times;</button>
    <div class="vd-title-row"><span class="vd-icon">🎟️</span><h2 id="vd-code" class="vd-code">-</h2></div>
    <div class="vd-top-bar"><span id="vd-status-badge" class="vc-status-badge">-</span><button type="button" class="vd-copy-pill" id="vd-btn-copy-code">📋 Salin Kode</button></div>
    <div class="vd-grid">
      <div class="vd-item"><span class="vd-lbl">PROFIL</span><span class="vd-val" id="vd-profile">-</span></div>
      <div class="vd-item"><span class="vd-lbl">SELLER</span><span class="vd-val" id="vd-seller">-</span></div>
      <div class="vd-item"><span class="vd-lbl">UPTIME</span><span class="vd-val mono" id="vd-uptime">-</span></div>
      <div class="vd-item"><span class="vd-lbl">GENERATE</span><span class="vd-val" id="vd-generate">-</span></div>
      <div class="vd-item"><span class="vd-lbl">MASA AKTIF / EXP</span><span class="vd-val" id="vd-exp">-</span></div>
      <div class="vd-item"><span class="vd-lbl">LOGIN PERTAMA</span><span class="vd-val" id="vd-first-login">-</span><span class="vd-sub" id="vd-first-login-at"></span></div>
      <div class="vd-item"><span class="vd-lbl">MAC ADDRESS</span><span class="vd-val mono" id="vd-mac">-</span></div>
      <div class="vd-item"><span class="vd-lbl">PERANGKAT</span><span class="vd-val" id="vd-device">-</span></div>
      <div class="vd-item"><span class="vd-lbl">KUOTA / TRAFIK</span><span class="vd-val" id="vd-quota">-</span></div>
      <div class="vd-item"><span class="vd-lbl">LOKASI (SERVER)</span><span class="vd-val" id="vd-location">-</span></div>
    </div>
    <div class="vd-actions">
      <button type="button" class="btn-secondary vd-btn" id="vd-btn-copy-detail">📋 Salin Detail</button>
      <button type="button" class="btn-secondary vd-btn" id="vd-btn-thermal">🧾 Thermal 58mm</button>
      <a href="#" target="_blank" rel="noopener noreferrer" class="btn-wa vd-btn vd-btn-wa" id="vd-btn-wa">💬 Kirim via WhatsApp</a>
    </div>
  </div>
</div>

<div class="modal-overlay" id="receipt-modal" role="dialog" aria-modal="true">
  <div class="modal-box rc-sheet-modal">
    <div class="rc-sheet-topbar no-print">
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
        <strong id="rc-modal-title" style="font-size:15px;">🧾 Kwitansi Pembayaran</strong>
        <span class="inv-bal-pill" id="rc-bal-row" style="display:none;">💳 Sisa Saldo: <strong id="rc-balance-after">-</strong></span>
      </div>
      <button type="button" class="modal-close" style="position:static;" onclick="closeModal('receipt-modal')" aria-label="Tutup">&times;</button>
    </div>
    <iframe id="rc-frame" class="rc-iframe" title="Kwitansi / Invoice"></iframe>
  </div>
</div>

<div id="thermal-print-area" class="thermal-print-area" aria-hidden="true"></div>

<script src="https://cdn.jsdelivr.net/npm/chart.js@4/dist/chart.umd.min.js"></script>
<script>window.SELLER_BOOT = ${safeJson(bootPayload)};</script>
<script src="/assets/backend/js/seller-dashboard.js"></script>
</body>
</html>`);
}

// ==================== PRO SELLER JSON API (/simple/seller/api) ====================

async function handleSellerApi(req, res) {
  if (!requireSellerOrAdmin(req, res, true)) return;
  const user = store.findUserById(req.session.user_id);
  if (!user) return res.json({ ok: false, message: 'User tidak ditemukan' }, 401);

  const router = store.resolveActiveRouter(req);
  const brand = splitDnsBrand(router.hotspot_dns || router.name || 'DOiT@WiFi');
  const dnsName = String(router.mt_dns || 'hotspot.local').replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const action = String(req.query.action || req.body.action || (req.method === 'GET' ? 'state' : 'generate')).trim().toLowerCase();
  const isAdmin = String(req.session.role || '').toLowerCase() === 'admin';
  const db = store.app();

  if (action === 'state') {
    const topups = sellerGetTopupLogs(user.id, 15);
    return res.json({
      ok: true,
      balance: Number(user.balance || 0),
      username: user.username,
      phone: user.phone || '',
      stats: sellerGetStats(user.id),
      vouchers: sellerGetRecentVouchers(user.id, 40),
      topups,
      billings: sellerGetRecentBillings(user.id, 30),
      unread: topups.filter((r) => Number(r.is_read ?? 1) === 0).length,
      brand: brand.brandName,
      dns: dnsName,
      voucher_tpl: { header: brand.brandName, footer: `Login: http://${dnsName}` },
    });
  }

  if (action === 'mt_vouchers') {
    const mt = await fetchMikrotikSellerVouchers(user, router);
    return res.json({ ok: mt.ok, source: mt.source, message: mt.error, seller: user.username, counts: mt.counts, vouchers: mt.vouchers }, mt.ok ? 200 : 502);
  }

  if (action === 'bill_search') {
    const q = String(req.query.q || req.body.q || '').trim();
    if (!q) return res.json({ ok: false, message: 'Masukkan ID, nama, No. WA, atau IP.' }, 400);
    try {
      const list = await searchCustomerQueues(q, router);
      const secret = store.getSetting('invoice_hmac_secret', 'doitwifi-inv-secret');
      const items = list.map((c) => {
        const s = signInvoicePayload({ id: c.queue_id, name: c.name, total: c.total, voucher: c.paid ? `LUNAS (${c.due_date})` : `TAGIHAN (${c.due_date})`, paid_at: nowDateTime(), kind: 'invoice' }, secret);
        const invUrl = `/simple/invoice?d=${encodeURIComponent(s.d)}&sig=${encodeURIComponent(s.sig)}`;
        return {
          queue_id: c.queue_id,
          queue_name: c.raw_name,
          display_name: c.name,
          customer_id: c.suffix,
          host: c.target,
          target: c.target,
          phone: c.wa,
          price_rp: c.total,
          amount_rp: c.total,
          due_date: c.due_date,
          status: c.status,
          status_label: c.paid ? 'LUNAS' : 'BELUM BAYAR',
          paid: c.paid,
          invoice_url: invUrl,
          wa_digits: normalizeWa62(c.wa),
          wa_msg: `Halo ${c.name}, tagihan internet Rp ${formatNumber(c.total)} (${c.status_label}).`,
        };
      });
      return res.json({ ok: true, query: q, count: items.length, items, data: items, balance: Number(user.balance || 0) });
    } catch (err) {
      return res.json({ ok: false, message: err.message }, 502);
    }
  }

  if (action === 'topup_qris_status') {
    const orderId = String(req.query.order_id || req.body.order_id || '').trim();
    const order = store.orderFindById(orderId);
    if (!order) return res.json({ ok: false, message: 'Order top up tidak ditemukan.' }, 404);
    store.orderSweepExpired(900);
    const fresh = store.orderFindById(orderId) || order;
    const status = String(fresh.status || 'pending').toLowerCase();
    const expMs = Date.parse(fresh.expires_at || '');
    const remainSec = Number.isNaN(expMs) ? 0 : Math.max(0, Math.floor((expMs - Date.now()) / 1000));
    const resp = {
      ok: true,
      order_id: orderId,
      status,
      base_amount: Number(String(fresh.price || '0').replace(/\D+/g, '')) || 0,
      total: Number(fresh.total || 0),
      paid_amount: Number(fresh.paid_amount || 0),
      paid_at: fresh.paid_at || '',
      expires_at: fresh.expires_at || '',
      remain_seconds: remainSec,
    };
    if (status === 'paid') {
      const freshUser = store.findUserById(user.id);
      const topups = sellerGetTopupLogs(user.id, 15);
      resp.balance = Number(freshUser?.balance || 0);
      resp.stats = sellerGetStats(user.id);
      resp.topups = topups;
      resp.unread = topups.filter((r) => Number(r.is_read ?? 1) === 0).length;
    }
    return res.json(resp);
  }

  // POST-only actions
  const csrf = String(req.body.csrf || req.headers['x-csrf-token'] || '');
  if (req.session.seller_panel_csrf && !req.verifyCsrf(csrf, 'seller_panel_csrf')) {
    return res.json({ ok: false, message: 'Token keamanan kedaluwarsa. Muat ulang halaman.' }, 403);
  }

  if (action === 'mark_read') {
    try { db.prepare('UPDATE topup_logs SET is_read=1 WHERE user_id=? AND is_read=0').run(user.id); } catch {}
    return res.json({ ok: true });
  }

  if (action === 'update_profile') {
    const phone = String(req.body.phone || user.phone || '').trim();
    const pass = String(req.body.password || '');
    if (pass && pass.length < 6) return res.json({ ok: false, message: 'Password baru minimal 6 karakter.' }, 400);
    db.prepare('UPDATE users SET phone=? WHERE id=?').run(phone, user.id);
    if (pass) db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hashPassword(pass), user.id);
    return res.json({ ok: true, message: 'Profil seller berhasil diperbarui.', phone });
  }

  if (action === 'topup_qris') {
    const gw = makeGateway(router);
    if (!gw) return res.json({ ok: false, message: 'Gateway QRIS belum aktif atau QRIS statis belum dikonfigurasi.' }, 503);
    const amount = Number(String(req.body.amount || '0').replace(/\D+/g, '')) || 0;
    if (amount < 10000) return res.json({ ok: false, message: 'Minimal Top Up QRIS adalah Rp 10.000.' }, 400);

    // Expire previous pending topups for this seller
    const olds = store.orders().prepare("SELECT order_id, tg_pending_msgs FROM orders WHERE kind='topup' AND client_id=? AND LOWER(status)='pending'").all(String(user.id));
    for (const o of olds) {
      store.orderUpdate(o.order_id, { status: 'expired' });
      if (o.tg_pending_msgs) shopTgDeletePendingOrderMessages(o, router).catch(() => {});
    }

    const orderId = `TOP-${nowDate().replace(/-/g, '').slice(2)}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    try {
      const qr = gw.createQris(orderId, amount, `Top Up ${user.username}`, 900, 'topup');
      const order = store.orderCreate({
        order_id: orderId, kind: 'topup', jenis: 'seller_topup',
        client_id: String(user.id), client_name: user.username, nowa: user.phone || '',
        price: String(amount), total: qr.amount, status: 'pending', gateway: gw.name(),
        qr_string: qr.qr_string, qr_image: qr.qr_image, expires_at: qr.expired_at,
        router_id: Number(router.id || 0), router_slug: router.slug || '',
      });
      shopNotifyOrderNew(order, router).catch(() => {});
      return res.json({
        ok: true, order_id: orderId, base_amount: amount, total: qr.amount,
        merchant: qr.merchant || brand.brandName, qr_image: qr.qr_image, qr_string: qr.qr_string,
        expires_at: qr.expired_at, ttl_seconds: 900, instructions: qr.instructions,
      });
    } catch (err) {
      return res.json({ ok: false, message: err.message }, 500);
    }
  }

  if (action === 'deposit') {
    const amount = Number(String(req.body.amount || '0').replace(/\D+/g, '')) || 0;
    const note = String(req.body.message || req.body.note || '').trim();
    if (amount < 10000) return res.json({ ok: false, message: 'Minimal permintaan deposit adalah Rp 10.000.' }, 400);
    try {
      const out = await createDepositRequest({
        user,
        amount,
        note,
        source: 'seller_web',
        router,
      });
      const msg = out.tg_sent
        ? `Permintaan deposit Rp ${formatNumber(amount)} (${out.ticket.ticket_no}) terkirim ke Telegram Admin & Notifikasi Dashboard Admin.`
        : `Permintaan deposit Rp ${formatNumber(amount)} (${out.ticket.ticket_no}) tercatat di Dashboard Admin.${out.tg_note ? ` (Telegram: ${out.tg_note})` : ''}`;
      return res.json({
        ok: true,
        ticket_no: out.ticket.ticket_no,
        ticket_id: out.ticket.id,
        tg_sent: out.tg_sent,
        tg_note: out.tg_note,
        message: msg,
      });
    } catch (err) {
      return res.json({ ok: false, message: `Gagal mencatat permintaan deposit: ${err.message}` }, 500);
    }
  }

  if (action === 'bill_pay') {
    const queueId = String(req.body.queue_id || '').trim();
    if (!queueId) return res.json({ ok: false, message: 'queue_id diperlukan.' }, 400);
    try {
      const api = await store.connectRouter(router, 5000);
      if (!api) return res.json({ ok: false, message: 'Router MikroTik offline.' }, 503);
      let qRow = null;
      try { qRow = (await api.comm('/queue/simple/print', { '?.id': queueId }))[0] || null; } finally { api.disconnect(); }
      if (!qRow) return res.json({ ok: false, message: 'Pelanggan tidak ditemukan.' }, 404);

      const parsed = parseQueueComment(qRow.comment);
      if (!parsed) return res.json({ ok: false, message: 'Format komentar queue pelanggan tidak sesuai.' }, 400);
      if (parsed.paid) return res.json({ ok: false, message: 'Pelanggan ini sudah berstatus LUNAS.' }, 400);
      const rp = parsed.amountRp;
      const balBefore = Number(user.balance || 0);
      if (!isAdmin && balBefore < rp) return res.json({ ok: false, message: `Saldo tidak cukup (Rp ${formatNumber(rp)}).` }, 400);

      const paid = await markPaidInRouterQueue(queueId, { router, amountRp: rp, method: `seller-${user.username}` });
      const balAfter = isAdmin ? balBefore : Math.max(0, balBefore - rp);
      if (!isAdmin && rp > 0) db.prepare('UPDATE users SET balance=? WHERE id=?').run(balAfter, user.id);

      const receiptNo = `SLR-${nowDate().replace(/-/g, '')}-${crypto.randomInt(100, 999)}`;
      const secret = store.getSetting('invoice_hmac_secret', 'doitwifi-inv-secret');
      const signed = signInvoicePayload({ id: receiptNo, name: paid.name, total: paid.amount_rp, voucher: `LUNAS (${paid.due_date})`, paid_at: nowDateTime(), kind: 'invoice' }, secret);
      const invUrl = `/simple/invoice?d=${encodeURIComponent(signed.d)}&sig=${encodeURIComponent(signed.sig)}`;
      try {
        db.prepare(
          'INSERT INTO seller_billing_logs (receipt_no, user_id, seller_name, queue_id, customer_name, target_ip, phone, amount, due_date_new, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)'
        ).run(receiptNo, user.id, user.username, queueId, paid.name, paid.target, paid.wa, paid.amount_rp, paid.due_date, nowDateTime());
      } catch {}

      return res.json({
        ok: true,
        message: `Tagihan ${paid.name} (Rp ${formatNumber(paid.amount_rp)}) berhasil dibayar!`,
        balance_before: balBefore,
        balance_after: balAfter,
        receipt: {
          receipt_no: receiptNo, queue_id: queueId, customer_name: paid.name, display_name: paid.name,
          target_ip: paid.target, phone: paid.wa, amount: paid.amount_rp, paid: true,
          due_date_new: paid.due_date, seller_name: user.username, brand: brand.brandName,
          mt_dns: dnsName, created_at: nowDateTime(), balance_before: balBefore, balance_after: balAfter,
          invoice_url: invUrl, wa_digits: normalizeWa62(paid.wa),
          wa_msg: `*KWITANSI LUNAS - ${brand.brandName}*\nNo: ${receiptNo}\nPelanggan: ${paid.name}\nNominal: Rp ${formatNumber(paid.amount_rp)}\nTempo Baru: ${paid.due_date}`,
        },
        billings: sellerGetRecentBillings(user.id, 30),
      });
    } catch (err) {
      return res.json({ ok: false, message: err.message }, 500);
    }
  }

  if (action === 'generate') {
    const profileId = Number(req.body.profile_id || req.body.paket_id || 0);
    const qty = Math.min(20, Math.max(1, Number(req.body.quantity || req.body.qty || 1)));
    const pkg = sellerGetPackages().find((p) => p.id === profileId);
    if (!pkg) return res.json({ ok: false, message: 'Paket voucher tidak ditemukan.' }, 404);

    const totalCost = pkg.cost * qty;
    const balBefore = Number(user.balance || 0);
    if (!isAdmin && balBefore < totalCost) {
      return res.json({ ok: false, message: `Saldo tidak cukup. Dibutuhkan Rp ${formatNumber(totalCost)}.`, balance: balBefore }, 400);
    }

    try {
      const limitBytesTotal =
        pkg.limit_bytes > 0 && pkg.limit_bytes < 1048576
          ? String(Math.round(pkg.limit_bytes * 1073741824))
          : pkg.limit_bytes > 0
            ? String(pkg.limit_bytes)
            : '';
      const hv = await createHotspotVoucherInRouter(
        { ...pkg, limit_bytes: limitBytesTotal },
        {
          router,
          qty,
          comment: `vc-sel|${user.username}|${pkg.amount}|${nowDateTime().slice(0, 16)}`,
        }
      );
      let curBal = balBefore;
      const nowStr = nowDateTime();
      const ins = db.prepare(
        `INSERT INTO seller_voucher_logs
         (user_id, seller_name, profile_id, profile_name, profile_code, voucher_code, sell_price, cost_price, profit, balance_before, balance_after, limit_bytes, validity, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      );
      for (const vc of hv.codes) {
        const before = curBal;
        const after = isAdmin ? curBal : Math.max(0, curBal - pkg.cost);
        curBal = after;
        ins.run(user.id, user.username, pkg.id, pkg.name, pkg.profile, vc, pkg.amount, pkg.cost, pkg.profit, before, after, pkg.limit_bytes, pkg.validity, nowStr);
      }
      if (!isAdmin && totalCost > 0) db.prepare('UPDATE users SET balance=? WHERE id=?').run(curBal, user.id);

      return res.json({
        ok: true,
        message: `${hv.codes.length} voucher ${pkg.name} berhasil dibuat!`,
        codes: hv.codes,
        count: hv.codes.length,
        package: pkg,
        total_sell: pkg.amount * hv.codes.length,
        total_cost: pkg.cost * hv.codes.length,
        total_profit: pkg.profit * hv.codes.length,
        balance_before: balBefore,
        balance_after: curBal,
        brand: brand.brandName,
        dns: dnsName,
        created_at: nowStr,
        stats: sellerGetStats(user.id),
        vouchers: sellerGetRecentVouchers(user.id, 40),
      });
    } catch (err) {
      return res.json({ ok: false, message: err.message }, 500);
    }
  }

  return res.json({ ok: false, message: `Action tidak dikenali: ${action}` }, 400);
}

function registerSellerRoutes(router) {
  router.all('/simple/seller', renderSellerDashboard);
  router.all('/simple/seller/api', handleSellerApi);
}

module.exports = { registerSellerRoutes };
