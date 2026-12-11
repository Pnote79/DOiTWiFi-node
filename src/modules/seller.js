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

async function fetchMikrotikSellerVouchers(user, router) {
  const api = await store.connectRouter(router, 5000);
  if (!api) return { ok: false, source: 'offline', error: 'Router MikroTik tidak terhubung.', counts: { all: 0, belum_terpakai: 0, aktif: 0, tidak_aktif: 0 }, vouchers: [] };
  try {
    const [hsUsers, hsActive] = await Promise.all([
      api.comm('/ip/hotspot/user/print'),
      api.comm('/ip/hotspot/active/print'),
    ]);
    const activeMap = new Map(hsActive.map((a) => [String(a.user || ''), a]));
    const unameLow = String(user.username || '').toLowerCase();
    const isAdmin = String(user.role || '').toLowerCase() === 'admin';
    const localLogs = sellerGetRecentVouchers(user.id, 200);
    const localCodes = new Set(localLogs.map((l) => String(l.voucher_code || '')));

    const counts = { all: 0, belum_terpakai: 0, aktif: 0, tidak_aktif: 0 };
    const vouchers = [];

    for (const u of hsUsers) {
      const code = String(u.name || '');
      if (!code || code === 'default-trial') continue;
      const cmt = String(u.comment || '');
      const mine = isAdmin || localCodes.has(code) || cmt.toLowerCase().includes(unameLow);
      if (!mine) continue;

      const act = activeMap.get(code);
      const uptime = String(u.uptime || '0s');
      const dis = u.disabled === 'true';
      let status = 'belum_terpakai';
      if (act) status = 'aktif';
      else if (dis || (uptime !== '0s' && uptime !== '')) status = 'tidak_aktif';

      counts.all++;
      counts[status]++;

      const bytesTotal = Number(u['bytes-in'] || 0) + Number(u['bytes-out'] || 0);
      vouchers.push({
        code,
        voucher_code: code,
        status,
        profile: u.profile || '-',
        profile_name: u.profile || '-',
        seller: user.username,
        uptime: act ? act.uptime || uptime : uptime,
        limit_uptime: u['limit-uptime'] || '-',
        generate_at: cmt.slice(0, 26) || '-',
        exp: u['limit-uptime'] || '-',
        mac: act ? act['mac-address'] || '-' : u['mac-address'] || '-',
        device: act ? act.address || '-' : '-',
        location: act ? act.server || '-' : u.server || 'all',
        quota: bytesTotal > 0 ? formatBytes(bytesTotal) : '0 B',
        comment: cmt,
      });
    }

    return { ok: true, source: 'mikrotik', error: '', counts, vouchers: vouchers.slice(0, 250) };
  } finally {
    api.disconnect();
  }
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
      const qr = gw.createQris(orderId, amount, `Top Up ${user.username}`, 900);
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
      const hv = await createHotspotVoucherInRouter(pkg, {
        router,
        qty,
        comment: buildHotspotComment(pkg.comment_prefix || `slr-${user.username}`, pkg.amount),
      });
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
