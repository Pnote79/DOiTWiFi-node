'use strict';

/**
 * Admin Core Module:
 *  - /simple/admin          (Dashboard Monitoring Pro — exact DOM for admin-home.js)
 *  - /simple/admin/settings (Pengaturan Umum — exact DOM for admin-settings.js)
 *  - /simple/admin/agenda   (Agenda & Deposit + ?ajax=live for panel.js)
 *  - /simple/admin/routers  (Router Switcher & basic Multi-Router view)
 *  - /simple/admin/orders   (QRIS Orders + manual mark_paid / mark_expired)
 *  - /simple/admin/gateway  (QRIS Static & PayHook Webhook settings)
 *  - /simple/admin/qris     (Dynamic QRIS Converter)
 *  - /simple/admin/sellers  (Seller CRUD + Topup)
 *  - /simple/admin/income   (Income Report)
 *  - /simple/admin/billing  (Monthly Billing & Pay)
 *  - /simple/invoice        (Public HMAC-verified Invoice)
 *  - /simple/admin/about    (About & Runtime Stats)
 */

const crypto = require('node:crypto');
const store = require('../lib/db');
const renderLayout = require('../views/layout');
const { requireAdmin } = require('./auth');
const { settlePaid, markPaidInRouterQueue } = require('./shop');
const { parseIncomeRecord, parseMikrotikIncomeScripts, getOrderSqliteIncomeFallback } = require('./rpc');
const { makeDynamicQris } = require('../lib/qris');
const { loadTelegramConfig, ensureWebhookSecret } = require('../lib/telegram');
const { approveDepositTicket, rejectDepositTicket } = require('../lib/deposit');
const {
  e,
  APP_VERSION,
  formatNumber,
  formatBytes,
  formatDateTime,
  nowDate,
  nowMonth,
  nowDateTime,
  hashPassword,
  ip4,
  queueParts,
  cleanQueueName,
  invoiceRpRaw,
  isPaid,
  invoiceStatusLabel,
  paketLabel,
  signInvoicePayload,
  verifyInvoicePayload,
  makeSlug,
} = require('../lib/utils');

// ==================== 1. DASHBOARD (/simple/admin) ====================

function renderAdminHome(req, res) {
  if (!requireAdmin(req, res)) return;
  const router = store.resolveActiveRouter(req);
  const activeRid = Number(router.id || 0);
  const agendaSummary = store.agendaSummaryCounts(activeRid);
  const agendaActiveList = store.agendaListTickets({ status: 'aktif', routerId: activeRid, limit: 10 });
  const agendaCsrf = req.ensureCsrf('agenda_csrf');
  const homeAgendaOk = req.popFlash('agenda_flash_ok') || '';
  const homeAgendaErr = req.popFlash('agenda_flash_err') || '';

  let agendaBodyHtml = '';
  if (homeAgendaOk) {
    agendaBodyHtml += `<div class="alert alert-success py-2 px-3 m-2 mb-0" style="font-size:13px;">✅ ${e(homeAgendaOk)}</div>`;
  }
  if (homeAgendaErr) {
    agendaBodyHtml += `<div class="alert alert-danger py-2 px-3 m-2 mb-0" style="font-size:13px;">⚠️ ${e(homeAgendaErr)}</div>`;
  }
  if (!agendaActiveList.length) {
    agendaBodyHtml += `<div class="text-center muted py-3" style="font-size:13px;">
      Tidak ada antrean PSB, gangguan, atau permintaan deposit seller yang belum selesai.
      <a href="/simple/admin/agenda" class="ml-1 font-weight-bold">+ Tambah Agenda</a>
    </div>`;
  } else {
    const trs = agendaActiveList.map((ag) => {
      const tp = String(ag.type || 'psb');
      const isPsb = tp === 'psb';
      const isDep = tp === 'deposit';
      const st = String(ag.status || 'baru');
      const badge = isDep
        ? '<span class="badge badge-warning" style="color:#1f2937;">💰 DEPOSIT</span>'
        : isPsb
        ? '<span class="badge badge-success">🏠 PSB</span>'
        : '<span class="badge badge-danger">🛠️ TROUBLE</span>';
      const detail = isDep
        ? `<strong class="text-primary">Rp ${formatNumber(ag.package_amount)}</strong> <span class="small muted">(Top Up Saldo)</span>`
        : isPsb && ag.package_name
        ? `<strong class="text-success">${e(ag.package_name)}</strong>${Number(ag.package_amount) > 0 ? ` <span class="small muted">(Rp ${formatNumber(ag.package_amount)})</span>` : ''}`
        : '';
      const acts = isDep
        ? `<form method="post" action="/simple/admin/agenda" class="d-inline" onsubmit="return confirm('ACC Deposit Rp ${formatNumber(ag.package_amount)} untuk ${e(ag.customer_name)}?');">
             <input type="hidden" name="csrf" value="${e(agendaCsrf)}"><input type="hidden" name="action" value="acc_deposit"><input type="hidden" name="return_to" value="home"><input type="hidden" name="id" value="${ag.id}">
             <button type="submit" class="btn btn-success btn-sm py-0 px-2 font-weight-bold">✅ ACC</button>
           </form>
           <form method="post" action="/simple/admin/agenda" class="d-inline" onsubmit="return confirm('Tolak deposit ${e(ag.ticket_no)}?');">
             <input type="hidden" name="csrf" value="${e(agendaCsrf)}"><input type="hidden" name="action" value="reject_deposit"><input type="hidden" name="return_to" value="home"><input type="hidden" name="id" value="${ag.id}">
             <button type="submit" class="btn btn-outline-danger btn-sm py-0 px-2">✖ Tolak</button>
           </form>`
        : `${st === 'baru' ? `<form method="post" action="/simple/admin/agenda" class="d-inline"><input type="hidden" name="csrf" value="${e(agendaCsrf)}"><input type="hidden" name="action" value="set_status"><input type="hidden" name="return_to" value="home"><input type="hidden" name="id" value="${ag.id}"><input type="hidden" name="status" value="proses"><button type="submit" class="btn btn-outline-primary btn-sm py-0 px-2">▶ Proses</button></form> ` : ''}<form method="post" action="/simple/admin/agenda" class="d-inline"><input type="hidden" name="csrf" value="${e(agendaCsrf)}"><input type="hidden" name="action" value="set_status"><input type="hidden" name="return_to" value="home"><input type="hidden" name="id" value="${ag.id}"><input type="hidden" name="status" value="selesai"><button type="submit" class="btn btn-outline-success btn-sm py-0 px-2">✅ Selesai</button></form>`;
      return `<tr>
        <td class="pl-3 text-nowrap">${badge}<div class="small text-monospace muted">${e(ag.ticket_no)}</div></td>
        <td><strong>${e(ag.customer_name)}</strong><div class="small muted">${e(ag.address || ag.phone || (isDep ? 'Seller Web' : '-'))}</div></td>
        <td style="max-width:260px;">${detail}${ag.description ? `<div class="small">${e(String(ag.description).slice(0, 90))}</div>` : ''}</td>
        <td class="small text-nowrap">${e(ag.schedule_date || String(ag.created_at || '').slice(0, 16))}${ag.technician ? `<div class="muted">👷 ${e(ag.technician)}</div>` : ''}</td>
        <td><span class="badge ${st === 'proses' ? 'badge-primary' : 'badge-warning'}">${e(st.toUpperCase())}</span></td>
        <td class="text-right pr-3 text-nowrap">${acts}</td>
      </tr>`;
    }).join('');
    agendaBodyHtml += `<div class="table-responsive"><table class="table table-sm table-hover mb-0" style="font-size:13px;">
      <thead><tr><th class="pl-3">Jenis / Tiket</th><th>Pelanggan / Seller</th><th>Paket / Nominal / Keluhan</th><th>Jadwal</th><th>Status</th><th class="text-right pr-3">Aksi Cepat</th></tr></thead>
      <tbody>${trs}</tbody></table></div>`;
  }

  const content = `
<header class="dash-topbar">
  <div class="dash-topbar-left">
    <h2>Dashboard Monitoring</h2>
  </div>
  <div class="right">
    <span class="status-pill" id="conn-status">
      <span class="status-dot" id="conn-dot"></span>
      <span id="conn-text">Menghubungkan...</span>
    </span>
    <span class="status-pill">🕒 <span id="clock">--:--:--</span></span>
    <button type="button" onclick="refreshAll()" class="btn-dash" id="btn-refresh" title="Muat ulang data">🔄 Refresh</button>
  </div>
</header>

<div class="dash-content">
  <div class="conn-alert" id="conn-alert">
    <span id="conn-alert-msg">Gagal terhubung ke router MikroTik. Periksa konfigurasi router di menu Settings.</span>
    <a href="/simple/admin/settings" class="btn btn-sm btn-danger">⚙️ Buka Settings</a>
  </div>

  <section class="kpi-grid">
    <a href="/simple/admin/hotspot/active" class="kpi kpi-red">
      <div class="icon">📶</div>
      <div class="label">Hotspot Active</div>
      <div class="value" id="h-active">0</div>
      <div class="sub" id="h-total">0 Vouchers</div>
    </a>
    <a href="/simple/admin/pppoe" class="kpi kpi-blue">
      <div class="icon">🌐</div>
      <div class="label">PPPoE Active</div>
      <div class="value" id="p-active">0</div>
      <div class="sub" id="n-up">0 AP Online</div>
    </a>
    <a href="/simple/admin/income" class="kpi kpi-green">
      <div class="icon">💰</div>
      <div class="label">Income Bulan Ini</div>
      <div class="value" id="i-month">Rp 0</div>
      <div class="sub" id="i-today">Hari ini: Rp 0</div>
    </a>
    <div class="kpi kpi-yellow">
      <div class="icon">⏱️</div>
      <div class="label">Uptime Router</div>
      <div class="value" id="kpi-uptime">-</div>
      <div class="sub" id="kpi-identity">MikroTik</div>
    </div>
  </section>

  <section class="panel" style="margin-bottom: 16px;">
    <div class="panel-head" style="flex-wrap:wrap; gap:10px;">
      <span>📋 Agenda PSB, Trouble &amp; Deposit Seller <span class="badge badge-success ml-1" style="font-size:10px;">🟢 LIVE</span></span>
      <div class="d-flex align-items-center flex-wrap" style="gap:8px;">
        <a href="/simple/admin/agenda?type=psb&status=aktif" class="badge badge-success" style="padding:6px 10px;font-size:12px;">
          🏠 PSB Aktif: <span id="home-psb-cnt">${agendaSummary.psb_open}</span>
        </a>
        <a href="/simple/admin/agenda?type=trouble&status=aktif" class="badge badge-danger" style="padding:6px 10px;font-size:12px;">
          🛠️ Trouble Aktif: <span id="home-trb-cnt">${agendaSummary.trouble_open}</span>
        </a>
        <a href="/simple/admin/agenda?type=deposit&status=aktif" class="badge badge-warning" style="padding:6px 10px;font-size:12px;color:#1f2937;">
          💰 Deposit Aktif: <span id="home-dep-cnt">${agendaSummary.deposit_open}</span>
        </a>
        <a href="/simple/admin/agenda" class="btn-dash" style="text-decoration:none;">Kelola Agenda →</a>
      </div>
    </div>
    <div class="panel-body" id="home-agenda-body" style="padding: 0;">${agendaBodyHtml}</div>
  </section>

  <section class="grid-main">
    <div class="panel">
      <div class="panel-head">
        <span>🖥️ Resources</span>
        <span class="badge" id="router-identity" style="background:var(--accent);color:#ffffff;">...</span>
      </div>
      <div class="panel-body">
        <div class="gauges">
          <div class="gauge">
            <div class="gauge-ring" id="cpu-ring" style="background: conic-gradient(var(--red) 0%, var(--border) 0%);">
              <span id="cpu-text">0%</span>
            </div>
            <div class="gl">CPU Load</div>
            <div class="gsub" id="cpu-sub">Beban prosesor</div>
          </div>
          <div class="gauge">
            <div class="gauge-ring" id="mem-ring" style="background: conic-gradient(var(--blue) 0%, var(--border) 0%);">
              <span id="mem-text">0%</span>
            </div>
            <div class="gl">RAM Usage</div>
            <div class="gsub" id="mem-sub">- / - MB</div>
          </div>
        </div>
        <div class="info-grid">
          <div class="info-cell"><div class="k">Uptime</div><div class="v" id="uptime">-</div></div>
          <div class="info-cell"><div class="k">Board</div><div class="v" id="board">-</div></div>
          <div class="info-cell"><div class="k">Version</div><div class="v" id="version">-</div></div>
        </div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-head">
        <span>📈 Traffic Monitor</span>
        <div class="d-flex align-items-center flex-wrap" style="gap:10px;">
          <div class="traffic-legend">
            <span class="rx">RX (Down)</span>
            <span class="tx">TX (Up)</span>
          </div>
          <select id="interfaceSelect" class="iface-selector" onchange="changeInterface()">
            <option value="ether1">ether1</option>
          </select>
        </div>
      </div>
      <div class="panel-body">
        <div class="chart-wrap">
          <canvas id="trafficChart"></canvas>
        </div>
        <div class="traffic-stats">
          <span>RX Saat Ini: <b class="text-danger" id="cur-rx">0 bps</b></span>
          <span>TX Saat Ini: <b class="text-walet-ok" id="cur-tx">0 bps</b></span>
          <span>Rata-rata RX: <b class="text-accent" id="avg-rx">0 bps</b></span>
          <span>Rata-rata TX: <b class="text-walet-ok" id="avg-tx">0 bps</b></span>
          <span>Puncak: <b class="text-accent" id="peak">0 bps</b></span>
        </div>
      </div>
    </div>
  </section>

  <section class="panel" style="flex:1; min-height: 240px;">
    <div class="panel-head">
      <span>📜 Router &amp; Hotspot Logs</span>
      <small id="log-count" class="muted">0 entri</small>
    </div>
    <div class="log-toolbar">
      <input type="text" id="logSearch" placeholder="Cari log user, IP, atau pesan..." oninput="renderLogs()">
      <select id="logFilter" onchange="renderLogs()">
        <option value="all">Semua Log</option>
        <option value="in">Login</option>
        <option value="out">Logout</option>
        <option value="err">Error / Gagal</option>
      </select>
    </div>
    <div class="log-box log-table-wrap">
      <table class="table table-sm table-hover table-log">
        <tbody id="logTableBody">
          <tr><td colspan="3" class="text-center muted py-3">Memuat log...</td></tr>
        </tbody>
      </table>
    </div>
  </section>
</div>`;

  const extraScripts = `
<script src="https://cdn.jsdelivr.net/npm/chart.js@4/dist/chart.umd.min.js"></script>
<script>
window.ADMIN_HOME_CFG = {
  apiUrl: '/simple/rpc/mikrotik',
  sessionsUrl: '/simple/rpc/sessions'
};
</script>
<script src="/assets/backend/js/admin-home.js"></script>
<script>
(function () {
  var AGENDA_URL = '/simple/admin/agenda';
  var lastSig = null;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function rp(n) {
    return 'Rp ' + Math.round(Number(n) || 0).toLocaleString('id-ID');
  }

  window.addEventListener('doit:agenda-live', function (ev) {
    var d = ev && ev.detail;
    if (!d || !d.ok || !d.summary) return;
    var s = d.summary;
    var p = document.getElementById('home-psb-cnt'), t = document.getElementById('home-trb-cnt'), dep = document.getElementById('home-dep-cnt');
    if (p) p.textContent = String(s.psb_open || 0);
    if (t) t.textContent = String(s.trouble_open || 0);
    if (dep) dep.textContent = String(s.deposit_open || 0);

    var items = Array.isArray(d.recent) ? d.recent : [];
    var sig = [d.latest_id, s.psb_open, s.trouble_open, s.deposit_open, items.map(function (x) { return x.id + ':' + x.status; }).join(',')].join('|');
    if (lastSig === null) { lastSig = sig; return; }
    if (sig === lastSig) return;
    lastSig = sig;

    var body = document.getElementById('home-agenda-body');
    if (!body) return;
    if (!items.length) {
      body.innerHTML = '<div class="text-center muted py-3" style="font-size:13px;">Tidak ada antrean PSB, gangguan, atau permintaan deposit seller yang belum selesai. <a href="' + esc(AGENDA_URL) + '" class="ml-1 font-weight-bold">+ Tambah Agenda</a></div>';
      return;
    }
    var csrf = d.csrf || '';
    var rows = items.slice(0, 10).map(function (ag) {
      var tp = String(ag.type || 'psb');
      var isPsb = tp === 'psb', isDep = tp === 'deposit';
      var st = String(ag.status || 'baru');
      var badge = isDep
        ? '<span class="badge badge-warning" style="color:#1f2937;">💰 DEPOSIT</span>'
        : (isPsb ? '<span class="badge badge-success">🏠 PSB</span>' : '<span class="badge badge-danger">🛠️ TROUBLE</span>');
      var detail = '';
      if (isDep) {
        detail += '<strong class="text-primary">' + rp(ag.package_amount) + '</strong> <span class="small muted">(Top Up Saldo)</span>';
      } else if (isPsb && ag.package_name) {
        detail += '<strong class="text-success">' + esc(ag.package_name) + '</strong>' + (Number(ag.package_amount) > 0 ? ' <span class="small muted">(' + rp(ag.package_amount) + ')</span>' : '');
      }
      if (ag.description) detail += '<div class="small">' + esc(String(ag.description).slice(0, 90)) + '</div>';

      var acts = '';
      if (isDep) {
        acts += '<form method="post" action="' + esc(AGENDA_URL) + '" class="d-inline" onsubmit="return confirm(\'ACC Deposit ' + esc(rp(ag.package_amount)) + ' untuk ' + esc(ag.customer_name) + '?\');">'
          + '<input type="hidden" name="csrf" value="' + esc(csrf) + '">'
          + '<input type="hidden" name="action" value="acc_deposit">'
          + '<input type="hidden" name="return_to" value="home">'
          + '<input type="hidden" name="id" value="' + Number(ag.id) + '">'
          + '<button type="submit" class="btn btn-success btn-sm py-0 px-2 font-weight-bold">✅ ACC</button></form> ';
        acts += '<form method="post" action="' + esc(AGENDA_URL) + '" class="d-inline" onsubmit="return confirm(\'Tolak deposit ' + esc(ag.ticket_no) + '?\');">'
          + '<input type="hidden" name="csrf" value="' + esc(csrf) + '">'
          + '<input type="hidden" name="action" value="reject_deposit">'
          + '<input type="hidden" name="return_to" value="home">'
          + '<input type="hidden" name="id" value="' + Number(ag.id) + '">'
          + '<button type="submit" class="btn btn-outline-danger btn-sm py-0 px-2">✖ Tolak</button></form>';
      } else {
        if (st === 'baru') {
          acts += '<form method="post" action="' + esc(AGENDA_URL) + '" class="d-inline">'
            + '<input type="hidden" name="csrf" value="' + esc(csrf) + '">'
            + '<input type="hidden" name="action" value="set_status">'
            + '<input type="hidden" name="return_to" value="home">'
            + '<input type="hidden" name="id" value="' + Number(ag.id) + '">'
            + '<input type="hidden" name="status" value="proses">'
            + '<button type="submit" class="btn btn-outline-primary btn-sm py-0 px-2">▶ Proses</button></form> ';
        }
        acts += '<form method="post" action="' + esc(AGENDA_URL) + '" class="d-inline">'
          + '<input type="hidden" name="csrf" value="' + esc(csrf) + '">'
          + '<input type="hidden" name="action" value="set_status">'
          + '<input type="hidden" name="return_to" value="home">'
          + '<input type="hidden" name="id" value="' + Number(ag.id) + '">'
          + '<input type="hidden" name="status" value="selesai">'
          + '<button type="submit" class="btn btn-outline-success btn-sm py-0 px-2">✅ Selesai</button></form>';
      }
      return '<tr>'
        + '<td class="pl-3 text-nowrap">' + badge + '<div class="small text-monospace muted">' + esc(ag.ticket_no) + '</div></td>'
        + '<td><strong>' + esc(ag.customer_name) + '</strong><div class="small muted">' + esc(ag.address || ag.phone || (isDep ? 'Seller Web' : '-')) + '</div></td>'
        + '<td style="max-width:260px;">' + detail + '</td>'
        + '<td class="small text-nowrap">' + esc(ag.schedule_date || String(ag.created_at || '').slice(0, 16)) + (ag.technician ? '<div class="muted">👷 ' + esc(ag.technician) + '</div>' : '') + '</td>'
        + '<td><span class="badge ' + (st === 'proses' ? 'badge-primary' : 'badge-warning') + '">' + esc(st.toUpperCase()) + '</span></td>'
        + '<td class="text-right pr-3 text-nowrap">' + acts + '</td>'
        + '</tr>';
    }).join('');
    body.innerHTML = '<div class="table-responsive"><table class="table table-sm table-hover mb-0" style="font-size:13px;">'
      + '<thead><tr><th class="pl-3">Jenis / Tiket</th><th>Pelanggan / Seller</th><th>Paket / Nominal / Keluhan</th><th>Jadwal</th><th>Status</th><th class="text-right pr-3">Aksi Cepat</th></tr></thead>'
      + '<tbody>' + rows + '</tbody></table></div>';
  });
})();
</script>`;

  res.html(renderLayout(req, {
    pageTitle: 'Dashboard Monitoring',
    pageCss: ['css/admin-home.css'],
    content,
    extraScripts,
  }));
}

// ==================== 2. SETTINGS (/simple/admin/settings) ====================

function renderAdminSettings(req, res) {
  if (!requireAdmin(req, res)) return;
  const router = store.resolveActiveRouter(req);
  const s = store.getAllSettings();
  const tg = loadTelegramConfig(router);
  const isSuperAdmin = Number(req.session?.is_superadmin || 0) === 1;
  const username = String(req.session?.username || 'admin');
  const deviceId = Number(router.id || 0);
  const slugUse = String(router.slug || '').trim() || `router-${Math.max(1, deviceId)}`;
  const qsSlug = `?r=${encodeURIComponent(slugUse)}`;
  const rootOrigin = String(req.origin || '').replace(/\/+$/, '');
  const portalUrl = `${rootOrigin}/Tagihan/index.php${qsSlug}`;
  const loginUrl = `${rootOrigin}/hotspot/login.php${qsSlug}`;
  const loginDl = `${loginUrl}&dl=1`;
  const bundleDl = `${rootOrigin}/hotspot/bundle.php${qsSlug}`;
  const errorUrl = `${rootOrigin}/error.php${qsSlug}`;
  const errorDl = `${errorUrl}&dl=1`;
  const webhookUrl = String(s.telegram_webhook_url || `${rootOrigin}/simple/bot/webhook`);
  const acsValue = String(router.acs_url || s.acs_url || '');
  const brandTitle = String(router.hotspot_dns || router.name || 'DOiTWiFi').replace(/@/g, '');

  const uRow = store.app().prepare("SELECT username, phone, email FROM users WHERE username = ? AND role = 'admin' LIMIT 1").get(username) || {};
  const waAdminVal = String(router.wa_admin || uRow.phone || '');
  const emailVal = String(router.admin_email || uRow.email || '');
  const isWelcome = Boolean(req.query.welcome);

  const content = `
<div class="main">
  <header class="topbar">
    <div class="topbar-left">
      <h2>⚙️ Pengaturan · ${e(brandTitle)}</h2>
    </div>
    <div class="right">
      <span class="status-pill" id="conn-status">
        <span class="status-dot" id="conn-dot"></span>
        <span id="conn-text">Menghubungkan...</span>
      </span>
      <span class="status-pill">🕒 <span id="clock">--:--:--</span></span>
      <span class="status-pill">👤 ${e(username)}</span>
      <div data-theme-mount></div>
    </div>
  </header>

  <div class="content">
    ${
      isWelcome
        ? `<div class="alert alert-success shadow-sm mb-0" style="border-radius:12px;border-left:4px solid #16a34a;">
             <div class="font-weight-bold mb-1">🎉 Pendaftaran Berhasil — Selamat Datang, ${e(brandTitle)}!</div>
             <div style="font-size:13px;">
               Akun &amp; router Anda sudah aktif. Lengkapi <b>IP MikroTik (Lokal / Publik / VPN)</b> &amp; User/Password API di bawah lalu klik <b>Simpan Konfigurasi</b>.
             </div>
           </div>`
        : ''
    }

    <section class="grid-settings">
      <div>
        <div class="panel mb-3">
          <div class="panel-head"><span>🛰️ Konfigurasi MikroTik</span></div>
          <div class="panel-body">
            <form id="formMikrotik" data-id="${deviceId}">
              <input type="hidden" name="id" value="${deviceId}">

              <div class="form-group">
                <label class="d-flex align-items-center justify-content-between">
                  <span><i class="fas fa-network-wired"></i> IP Address / Host (Lokal / Publik / VPN)</span>
                  <span id="ipScopeBadge" class="badge badge-secondary" style="font-size:10.5px;">-</span>
                </label>
                <input type="text" id="ipmik" name="host" class="form-control"
                       value="${e(router.host || '')}" placeholder="192.168.88.1 / 103.x.x.x / vpn.domain.com">
                <small class="muted">Bisa pakai <b>IP Lokal</b>, <b>IP Publik</b>, maupun <b>Domain/VPN DDNS</b>.</small>
              </div>

              <div class="row">
                <div class="col-md-6">
                  <div class="form-group">
                    <label><i class="fas fa-plug"></i> Port API</label>
                    <input type="number" name="port" class="form-control"
                           value="${Number(router.port || 8728)}" placeholder="8728">
                  </div>
                </div>
                <div class="col-md-6">
                  <div class="form-group">
                    <label><i class="fas fa-user"></i> API Username</label>
                    <input type="text" name="username" class="form-control"
                           value="${e(router.username || '')}" placeholder="admin">
                  </div>
                </div>
              </div>

              <div class="form-group">
                <label><i class="fas fa-lock"></i> API Password</label>
                <div class="input-group">
                  <input type="password" id="passmik" name="password" class="form-control"
                         value="" placeholder="Kosongkan jika tidak diubah" autocomplete="off">
                  <div class="input-group-append">
                    <button type="button" class="input-group-text" onclick="togglePass()"><i class="fas fa-eye"></i></button>
                  </div>
                </div>
              </div>

              <hr>

              <div class="row">
                <div class="col-6">
                  <div class="form-group">
                    <label><i class="fas fa-globe"></i> Brand / DNS Hotspot</label>
                    <input type="text" name="hotspot_dns" class="form-control"
                           value="${e(router.hotspot_dns || '')}" placeholder="DOiT@WiFi">
                  </div>
                </div>
                <div class="col-6">
                  <div class="form-group">
                    <label><i class="fas fa-microchip"></i> MT DNS</label>
                    <input type="text" name="mt_dns" class="form-control"
                           value="${e(router.mt_dns || '')}" placeholder="hotspot.local">
                  </div>
                </div>
              </div>

              <div class="form-group">
                <label><i class="fas fa-link"></i> GenieACS URL</label>
                <input type="text" name="acs_url" class="form-control"
                       value="${e(acsValue)}" placeholder="http://10.10.10.1:7547">
              </div>

              <button type="submit" class="btn btn-green btn-block">
                <i class="fas fa-save"></i> Simpan Konfigurasi
              </button>
            </form>

            <div class="row no-gutters mt-2">
              <div class="col-6 pr-1">
                <button type="button" id="pingBtn" class="btn btn-blue btn-sm btn-block">
                  <i class="fas fa-broadcast-tower"></i> Uji Ping
                </button>
              </div>
              <div class="col-6 pl-1">
                <button type="button" id="testKirimBtn" class="btn btn-yellow btn-sm btn-block">
                  <i class="fas fa-paper-plane"></i> Test API
                </button>
              </div>
            </div>
          </div>
        </div>

        <div class="panel">
          <div class="panel-head">
            <span>🔗 Link Layanan Router (Tagihan, Hotspot &amp; Error)</span>
            ${isSuperAdmin ? '<a href="/simple/admin/routers" class="btn btn-xs btn-outline-primary py-0 px-2" style="font-size:11px;font-weight:700;">🌐 Kelola Multi-Router</a>' : ''}
          </div>
          <div class="panel-body">
            <div class="rt-link-row">
              <code title="${e(portalUrl)}">🧾 ${e(portalUrl)}</code>
              <div class="rt-link-acts">
                <button type="button" class="btn btn-xs btn-blue py-0 px-2" style="font-size:11px;" onclick="copyLinkText(${JSON.stringify(portalUrl).replace(/"/g, '&quot;')},'Link Tagihan disalin!')">Salin</button>
                <a class="btn btn-xs btn-outline-primary py-0 px-2" style="font-size:11px;font-weight:700;" href="${e(portalUrl)}" target="_blank" rel="noopener">↗</a>
              </div>
            </div>
            <div class="rt-link-row">
              <code title="${e(loginUrl)}">📶 ${e(loginUrl)}</code>
              <div class="rt-link-acts">
                <button type="button" class="btn btn-xs btn-green py-0 px-2" style="font-size:11px;" onclick="copyLinkText(${JSON.stringify(loginUrl).replace(/"/g, '&quot;')},'Link Hotspot disalin!')">Salin</button>
                <a class="btn btn-xs btn-outline-success py-0 px-2" style="font-size:11px;font-weight:700;" href="${e(loginDl)}">⬇️ login.html</a>
                <a class="btn btn-xs btn-outline-primary py-0 px-2" style="font-size:11px;font-weight:700;" href="${e(bundleDl)}">📦 ZIP</a>
              </div>
            </div>
            <div class="rt-link-row">
              <code title="${e(errorUrl)}">🛡️ ${e(errorUrl)}</code>
              <div class="rt-link-acts">
                <button type="button" class="btn btn-xs btn-yellow py-0 px-2" style="font-size:11px;" onclick="copyLinkText(${JSON.stringify(errorUrl).replace(/"/g, '&quot;')},'Link Error Proxy disalin!')">Salin</button>
                <a class="btn btn-xs btn-outline-secondary py-0 px-2" style="font-size:11px;font-weight:700;" href="${e(errorDl)}">⬇️ error.html</a>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div>
        <div class="panel mb-3">
          <div class="panel-head"><span>🛡️ Akun &amp; Kontak Admin</span></div>
          <div class="panel-body">
            <form id="formAdmin" method="post">
              <div class="row">
                <div class="col-md-6">
                  <div class="form-group">
                    <label>Username</label>
                    <input type="text" name="adminname" class="form-control" value="${e(uRow.username || username)}">
                  </div>
                </div>
                <div class="col-md-6">
                  <div class="form-group">
                    <label>Password Baru</label>
                    <input type="password" name="adminpass" class="form-control" placeholder="Kosongkan jika tetap" autocomplete="new-password">
                  </div>
                </div>
              </div>
              <button type="submit" class="btn btn-yellow btn-sm btn-block">
                <i class="fas fa-user-edit"></i> Update Login Admin
              </button>
            </form>

            <hr class="my-3">

            <form id="formNotifChannel" method="post">
              <div class="row">
                <div class="col-md-6">
                  <div class="form-group">
                    <label>No. WhatsApp Admin</label>
                    <input type="text" id="notifWa" name="wa_admin" class="form-control" placeholder="0812xxxxxxxx" value="${e(waAdminVal)}">
                  </div>
                </div>
                <div class="col-md-6">
                  <div class="form-group">
                    <label>Email Notifikasi</label>
                    <input type="email" id="notifEmail" name="admin_email" class="form-control" placeholder="nama@email.com" value="${e(emailVal)}">
                  </div>
                </div>
              </div>
              <div class="row no-gutters">
                <div class="col-6 pr-1">
                  <button type="submit" class="btn btn-green btn-sm btn-block"><i class="fas fa-save"></i> Simpan Kontak</button>
                </div>
                <div class="col-6 pl-1">
                  <button type="button" onclick="testEmailNotif()" class="btn btn-blue btn-sm btn-block">📧 Test Email</button>
                </div>
              </div>
            </form>
          </div>
        </div>

        <div class="panel">
          <div class="panel-head">
            <span>✈️ Notifikasi &amp; Bot Telegram</span>
            <span class="badge badge-info" id="botModeBadge">${s.telegram_bot_mode === 'polling' ? 'Long-Polling' : 'Webhook'}</span>
          </div>
          <div class="panel-body">
            <form id="formTelegram" method="post">
              <div class="form-group">
                <label>Bot Token</label>
                <input type="text" id="teletoken" name="teletoken" class="form-control" placeholder="123456:ABC-DEF..." value="${e(tg.token)}">
              </div>
              <div class="form-group">
                <label>Chat ID</label>
                <input type="text" id="telechatid" name="chat_id" class="form-control" placeholder="123456789 / -100..." value="${e(tg.chatId)}">
              </div>
              <div class="row">
                <div class="col-md-8">
                  <div class="form-group">
                    <label>API Base URL (opsional)</label>
                    <input type="text" id="teleapiurl" name="telegram_api_url" class="form-control" placeholder="https://api.telegram.org" value="${e(tg.apiUrl || 'https://api.telegram.org')}">
                  </div>
                </div>
                <div class="col-md-4">
                  <div class="form-group">
                    <label title="0 = tidak dihapus otomatis">Auto-Hapus (mnt)</label>
                    <input type="number" name="telegram_auto_clean_min" class="form-control" min="0" max="1440" value="${e(s.telegram_auto_clean_min ?? '15')}">
                  </div>
                </div>
              </div>
              <div class="row no-gutters">
                <div class="col-4 pr-1">
                  <button type="submit" class="btn btn-green btn-sm btn-block"><i class="fas fa-save"></i> Simpan</button>
                </div>
                <div class="col-4 px-1">
                  <button type="button" onclick="testTelegram()" class="btn btn-yellow btn-sm btn-block"><i class="fas fa-paper-plane"></i> Test</button>
                </div>
                <div class="col-4 pl-1">
                  <button type="button" onclick="sendBotMenu()" class="btn btn-blue btn-sm btn-block">🚀 Menu</button>
                </div>
              </div>
            </form>

            <hr class="my-3">
            <div class="form-group mb-2">
              <label><i class="fas fa-robot"></i> Webhook HTTPS</label>
              <input type="text" id="botWebhookUrl" class="form-control" value="${e(webhookUrl)}">
            </div>
            <div class="row no-gutters">
              <div class="col-4 pr-1"><button type="button" onclick="setBotWebhook()" class="btn btn-blue btn-sm btn-block">🌐 Webhook</button></div>
              <div class="col-4 px-1"><button type="button" onclick="disableBotWebhook()" class="btn btn-yellow btn-sm btn-block">🔄 Polling</button></div>
              <div class="col-4 pl-1"><button type="button" onclick="checkBotStatus()" class="btn btn-green btn-sm btn-block">📡 Status</button></div>
            </div>
          </div>
        </div>
      </div>
    </section>
  </div>

  <div class="footer-bar">
    <button type="button" onclick="goHome()" class="btn btn-red btn-block py-2">
      <i class="fas fa-rocket"></i> Masuk ke Dashboard
    </button>
  </div>
</div>`;

  const extraScripts = `
<script>window.ADMIN_SETTINGS_CFG = { apiMt: '/simple/rpc/mikrotik', apiUrl: '/simple/rpc', homeUrl: '/simple/admin' };</script>
<script src="/assets/backend/js/admin-settings.js"></script>`;

  res.html(renderLayout(req, {
    pageTitle: `${brandTitle} — Pengaturan`,
    pageCss: ['css/admin-settings.css'],
    content,
    extraScripts,
  }));
}

// ==================== 3. AGENDA & DEPOSIT (/simple/admin/agenda) ====================

async function handleAdminAgenda(req, res) {
  if (!requireAdmin(req, res, req.query.ajax === 'live' || req.method === 'POST')) return;
  const router = store.resolveActiveRouter(req);
  const rid = Number(router.id || 0);

  if (req.query.ajax === 'live') {
    const summary = store.agendaSummaryCounts(rid);
    const recent = store.agendaListTickets({ status: 'aktif', routerId: rid, limit: 15 });
    const latestId = recent.reduce((m, r) => Math.max(m, Number(r.id || 0)), 0);
    return res.json({
      ok: true,
      summary,
      latest_id: latestId,
      recent,
      csrf: req.ensureCsrf('agenda_csrf'),
    });
  }

  if (req.method === 'POST') {
    const act = String(req.body.act || req.body.action || '').trim();
    const id = Number(req.body.id || 0);
    const returnToHome = String(req.body.return_to || '') === 'home';
    const db = store.app();

    const finish = (ok, msg, extra = {}) => {
      if (returnToHome) {
        req.session[ok ? 'agenda_flash_ok' : 'agenda_flash_err'] = msg;
        return res.redirect('/simple/admin');
      }
      return res.json(ok ? { ok: true, message: msg, ...extra } : { ok: false, error: msg, ...extra }, ok ? 200 : 400);
    };

    if (act === 'create') {
      const t = store.agendaCreateTicket({
        type: String(req.body.type || 'psb'),
        customer_name: String(req.body.customer_name || '').trim(),
        phone: String(req.body.phone || '').trim(),
        address: String(req.body.address || '').trim(),
        package_name: String(req.body.package_name || '').trim(),
        package_amount: Number(req.body.package_amount || 0),
        description: String(req.body.description || '').trim(),
        source: 'admin',
        router_id: rid,
      });
      return returnToHome ? finish(true, `Tiket ${t.ticket_no} dibuat.`) : res.json({ ok: true, data: t });
    }

    if (act === 'set_status' && id > 0) {
      const st = String(req.body.status || 'selesai');
      db.prepare('UPDATE agenda_tickets SET status=?, updated_at=? WHERE id=?').run(st, nowDateTime(), id);
      return finish(true, `Status tiket diubah menjadi ${st.toUpperCase()}.`);
    }

    if (act === 'acc_deposit' && id > 0) {
      const actor = `Dashboard (${req.session.username || 'admin'})`;
      const result = await approveDepositTicket(id, { actor, router, notifyAdminFallback: true });
      if (!result.ok) return finish(false, result.error || 'Gagal menyetujui deposit.');
      return finish(true, result.message, {
        ticket_no: result.ticket.ticket_no,
        balance_after: result.balance_after,
      });
    }

    if (act === 'reject_deposit' && id > 0) {
      const actor = `Dashboard (${req.session.username || 'admin'})`;
      const result = await rejectDepositTicket(id, { actor, router, notifyAdminFallback: true });
      if (!result.ok) return finish(false, result.error || 'Gagal menolak deposit.');
      return finish(true, result.message, { ticket_no: result.ticket.ticket_no });
    }

    return finish(false, 'Aksi tidak valid');
  }

  const filterStatus = String(req.query.status || 'aktif');
  const filterType = String(req.query.type || '');
  const list = store.agendaListTickets({ status: filterStatus, type: filterType, routerId: rid, limit: 100 });
  const counts = store.agendaSummaryCounts(rid);

  const rowsHtml = list.length
    ? list
        .map((t) => {
          const badge = t.type === 'deposit' ? 'warning' : t.type === 'trouble' ? 'danger' : 'success';
          const stBadge = t.status === 'selesai' ? 'success' : t.status === 'batal' ? 'secondary' : t.status === 'proses' ? 'info' : 'primary';
          const actions =
            t.status === 'baru' || t.status === 'proses'
              ? t.type === 'deposit'
                ? `<button class="btn btn-xs btn-success py-0 px-2" onclick="agAct('acc_deposit',${t.id})">✅ ACC</button>
                   <button class="btn btn-xs btn-danger py-0 px-2" onclick="agAct('reject_deposit',${t.id})">✖ Tolak</button>`
                : `<button class="btn btn-xs btn-info py-0 px-2" onclick="agAct('set_status',${t.id},'proses')">Proses</button>
                   <button class="btn btn-xs btn-success py-0 px-2" onclick="agAct('set_status',${t.id},'selesai')">Selesai</button>`
              : `<span class="text-muted small">-</span>`;
          return `<tr>
            <td><code>${e(t.ticket_no)}</code><br><small class="text-muted">${e(formatDateTime(t.created_at))}</small></td>
            <td><span class="badge badge-${badge}">${e(t.type.toUpperCase())}</span></td>
            <td><strong>${e(t.customer_name)}</strong><br><small>${e(t.phone)}</small></td>
            <td>${e(t.package_name || '-')}${t.package_amount > 0 ? `<br><strong>Rp ${formatNumber(t.package_amount)}</strong>` : ''}</td>
            <td class="small">${e(t.description || t.address || '-')}</td>
            <td><span class="badge badge-${stBadge}">${e(t.status)}</span></td>
            <td class="text-nowrap">${actions}</td>
          </tr>`;
        })
        .join('')
    : '<tr><td colspan="7" class="text-center text-muted py-4">Belum ada tiket pada filter ini.</td></tr>';

  const content = `
<header class="pro-topbar">
  <div><h2>📋 Agenda PSB, Trouble &amp; Deposit</h2><div class="pro-sub">Kelola permintaan pemasangan baru, gangguan lapangan &amp; ACC deposit seller</div></div>
  <div class="pro-actions">
    <div class="btn-group btn-group-sm">
      <a href="/simple/admin/agenda?status=aktif" class="btn btn-${filterStatus === 'aktif' ? 'primary' : 'outline-primary'}">Aktif</a>
      <a href="/simple/admin/agenda?status=selesai" class="btn btn-${filterStatus === 'selesai' ? 'primary' : 'outline-primary'}">Selesai</a>
      <a href="/simple/admin/agenda?status=all" class="btn btn-${filterStatus === 'all' ? 'primary' : 'outline-primary'}">Semua</a>
    </div>
  </div>
</header>
<div class="pro-wrap">
  <div class="pro-kpis">
    <div class="pro-kpi accent-green"><div class="pro-kpi-lbl">PSB Aktif</div><div class="pro-kpi-val">${counts.psb_open}</div><div class="pro-kpi-sub">Pasang baru menunggu</div></div>
    <div class="pro-kpi accent-red"><div class="pro-kpi-lbl">Trouble Aktif</div><div class="pro-kpi-val">${counts.trouble_open}</div><div class="pro-kpi-sub">Laporan gangguan</div></div>
    <div class="pro-kpi accent-amber"><div class="pro-kpi-lbl">Deposit Pending</div><div class="pro-kpi-val">${counts.deposit_open}</div><div class="pro-kpi-sub">Menunggu ACC admin</div></div>
  </div>
  <div class="card">
    <div class="table-responsive">
      <table class="table table-hover">
        <thead><tr><th>Tiket</th><th>Tipe</th><th>Nama / WA</th><th>Paket / Nominal</th><th>Keterangan</th><th>Status</th><th>Aksi</th></tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  </div>
</div>
<script>
function agAct(act, id, status) {
  fetch('/simple/admin/agenda', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ act: act, id: id, status: status || '' })
  }).then(r => r.json()).then(d => {
    if (d.ok) location.reload();
    else Swal.fire('Gagal', d.error || 'Gagal memproses', 'error');
  });
}
</script>`;

  res.html(renderLayout(req, { pageTitle: 'Agenda & Deposit', content }));
}

// ==================== 4. ROUTERS (/simple/admin/routers) ====================

function handleAdminRouters(req, res) {
  if (!requireAdmin(req, res, req.method === 'POST')) return;

  if (req.method === 'POST') {
    const ajax = String(req.body.ajax || req.body.action || '');
    if (ajax === 'switch') {
      if (Number(req.session.is_superadmin || 0) !== 1) {
        return res.json({ ok: false, message: 'Hanya Super Admin yang dapat mengganti router.' }, 403);
      }
      const rid = Number(req.body.router_id || 0);
      const found = store.findRouterById(rid);
      if (!found) return res.json({ ok: false, message: 'Router tidak ditemukan.' }, 404);
      req.session.active_router_id = Number(found.id);
      return res.json({ ok: true, router_id: found.id });
    }
    if (ajax === 'add') {
      const name = String(req.body.name || 'Router Baru').trim();
      const host = String(req.body.host || '').trim();
      const port = Number(req.body.port || 8728);
      const username = String(req.body.username || 'admin').trim();
      const password = String(req.body.password || '');
      const slug = makeSlug(req.body.slug || name);
      store
        .app()
        .prepare('INSERT INTO mikrotik_devices (name, slug, host, port, username, password, is_active) VALUES (?,?,?,?,?,?,1)')
        .run(name, slug, host, port, username, password);
      return res.json({ ok: true });
    }
  }

  const routers = store.listRouters();
  const activeId = Number(store.resolveActiveRouter(req).id || 0);
  const rows = routers
    .map(
      (r) => `<tr>
      <td>${r.id}</td>
      <td><strong>${e(r.name || '-')}</strong>${Number(r.id) === activeId ? ' <span class="badge badge-success">Aktif</span>' : ''}</td>
      <td><code>${e(r.slug || '-')}</code></td>
      <td><code>${e(r.host)}:${Number(r.port || 8728)}</code></td>
      <td>${e(r.hotspot_dns || '-')}</td>
      <td>${e(r.queue_parent || '-')}</td>
    </tr>`
    )
    .join('');

  const content = `
<div class="container-fluid py-3">
  <h4 class="font-weight-bold mb-3">🛰️ Daftar Router MikroTik</h4>
  <div class="card shadow-sm mb-3">
    <div class="table-responsive">
      <table class="table table-sm table-hover mb-0">
        <thead><tr><th>ID</th><th>Nama</th><th>Slug</th><th>Host:Port</th><th>Brand DNS</th><th>Queue Parent</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="6" class="text-center text-muted py-3">Belum ada router.</td></tr>'}</tbody>
      </table>
    </div>
  </div>
  <div class="alert alert-info small">💡 Pengeditan konfigurasi router aktif tersedia di menu <a href="/simple/admin/settings">Pengaturan Umum</a>. Manajemen Multi-Router penuh akan dilengkapi pada Phase 2.</div>
</div>`;

  res.html(renderLayout(req, { pageTitle: 'Router & Admin', content }));
}

// ==================== 5. ORDERS (/simple/admin/orders) ====================

async function handleAdminOrders(req, res) {
  if (!requireAdmin(req, res, req.method === 'POST')) return;
  store.orderSweepExpired(900);

  if (req.method === 'POST') {
    const act = String(req.body.act || req.body.action || '');
    const oid = String(req.body.order_id || '').trim();
    if (!oid) return res.json({ ok: false, error: 'order_id kosong' }, 400);

    if (act === 'mark_paid') {
      const result = await settlePaid(oid, 0, 'admin-manual');
      return res.json(result);
    }
    if (act === 'mark_expired') {
      store.orderUpdate(oid, { status: 'expired', error: 'manual_expired' });
      return res.json({ ok: true });
    }
    return res.json({ ok: false, error: 'Aksi tidak dikenal' }, 400);
  }

  const filter = String(req.query.status || 'all').toLowerCase();
  const db = store.orders();
  let sql = 'SELECT * FROM orders';
  const params = [];
  if (filter !== 'all') {
    sql += ' WHERE LOWER(status) = ?';
    params.push(filter);
  }
  sql += ' ORDER BY created_at DESC LIMIT 120';
  const rows = db.prepare(sql).all(...params);

  const stats = db
    .prepare(
      `SELECT
        COUNT(*) AS total_cnt,
        SUM(CASE WHEN LOWER(status)='paid' THEN 1 ELSE 0 END) AS paid_cnt,
        SUM(CASE WHEN LOWER(status)='pending' THEN 1 ELSE 0 END) AS pending_cnt,
        COALESCE(SUM(CASE WHEN LOWER(status)='paid' THEN (CASE WHEN paid_amount>0 THEN paid_amount ELSE total END) ELSE 0 END), 0) AS paid_sum
       FROM orders`
    )
    .get();

  const trs = rows.length
    ? rows
        .map((o) => {
          const st = String(o.status || '').toLowerCase();
          const badge = st === 'paid' ? 'success' : st === 'pending' ? 'warning' : st === 'processing' ? 'info' : 'secondary';
          const btns =
            st === 'pending'
              ? `<button class="btn btn-xs btn-success py-0 px-2" onclick="ordAct('mark_paid','${e(o.order_id)}')">✅ Set Lunas</button>
                 <button class="btn btn-xs btn-outline-danger py-0 px-2" onclick="ordAct('mark_expired','${e(o.order_id)}')">✖</button>`
              : `<small class="text-muted">${e(o.settle_source || '-')}</small>`;
          return `<tr>
            <td><code>${e(o.order_id)}</code><br><small class="text-muted">${e(formatDateTime(o.created_at))}</small></td>
            <td><span class="badge badge-light border">${e(String(o.kind || '').toUpperCase())}</span></td>
            <td><strong>${e(o.client_name || '-')}</strong><br><small>${e(o.nowa || o.target || '-')}</small></td>
            <td class="font-weight-bold">Rp ${formatNumber(o.total)}</td>
            <td><span class="badge badge-${badge}">${e(st.toUpperCase())}</span></td>
            <td><code>${e(o.voucher || '-')}</code></td>
            <td class="text-nowrap">${btns}</td>
          </tr>`;
        })
        .join('')
    : '<tr><td colspan="7" class="text-center text-muted py-4">Belum ada data order.</td></tr>';

  const content = `
<header class="pro-topbar">
  <div><h2>🧾 Daftar Order QRIS</h2><div class="pro-sub">Pantau transaksi QRIS otomatis (Tagihan, Voucher, Top Up Seller) &amp; settlement manual</div></div>
  <div class="pro-actions">
    <div class="btn-group btn-group-sm">
      <a href="/simple/admin/orders?status=all" class="btn btn-${filter === 'all' ? 'primary' : 'outline-primary'}">Semua</a>
      <a href="/simple/admin/orders?status=pending" class="btn btn-${filter === 'pending' ? 'warning' : 'outline-warning'}">Pending</a>
      <a href="/simple/admin/orders?status=paid" class="btn btn-${filter === 'paid' ? 'success' : 'outline-success'}">Paid</a>
      <a href="/simple/admin/orders?status=expired" class="btn btn-${filter === 'expired' ? 'secondary' : 'outline-secondary'}">Expired</a>
    </div>
  </div>
</header>
<div class="pro-wrap">
  <div class="pro-kpis">
    <div class="pro-kpi accent-blue"><div class="pro-kpi-lbl">Total Order</div><div class="pro-kpi-val">${stats.total_cnt || 0}</div><div class="pro-kpi-sub">Semua status</div></div>
    <div class="pro-kpi accent-green"><div class="pro-kpi-lbl">Order Lunas</div><div class="pro-kpi-val">${stats.paid_cnt || 0}</div><div class="pro-kpi-sub">Total: Rp ${formatNumber(stats.paid_sum || 0)}</div></div>
    <div class="pro-kpi accent-amber"><div class="pro-kpi-lbl">Menunggu Bayar</div><div class="pro-kpi-val">${stats.pending_cnt || 0}</div><div class="pro-kpi-sub">Auto-expire 15 menit</div></div>
  </div>
  <div class="card">
    <div class="table-responsive">
      <table class="table table-hover">
        <thead><tr><th>Order ID</th><th>Jenis</th><th>Pelanggan</th><th>Nominal Unik</th><th>Status</th><th>Voucher / Hasil</th><th>Aksi</th></tr></thead>
        <tbody>${trs}</tbody>
      </table>
    </div>
  </div>
</div>
<script>
function ordAct(act, oid) {
  Swal.fire({ title: 'Konfirmasi', text: (act === 'mark_paid' ? 'Tandai lunas & proses MikroTik untuk ' : 'Batalkan ') + oid + '?', icon: 'question', showCancelButton: true })
  .then(r => {
    if (!r.isConfirmed) return;
    fetch('/simple/admin/orders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ act: act, order_id: oid }) })
      .then(x => x.json()).then(d => {
        if (d.ok) Swal.fire('Berhasil', 'Order diperbarui.', 'success').then(() => location.reload());
        else Swal.fire('Gagal', d.error || 'Gagal memproses order', 'error');
      });
  });
}
</script>`;

  res.html(renderLayout(req, { pageTitle: 'Order Pembayaran', pageCss: ['css/payment-order.css'], content }));
}

// ==================== 6. PAYMENT GATEWAY (/simple/admin/gateway) ====================

function handleAdminGateway(req, res) {
  if (!requireAdmin(req, res, req.method === 'POST')) return;
  const router = store.resolveActiveRouter(req);

  if (req.method === 'POST') {
    const qrisStatic = String(req.body.qris_static_string || '').trim();
    const autoEnabled = req.body.qris_auto_enabled ? '1' : '0';
    const webhookSecret = String(req.body.payhook_webhook_secret || '').trim();
    store.setSetting('qris_static_string', qrisStatic);
    store.setSetting('qris_auto_enabled', autoEnabled);
    store.setSetting('payhook_webhook_secret', webhookSecret);
    if (router && router.id) {
      store.app().prepare('UPDATE mikrotik_devices SET qris_static=? WHERE id=?').run(qrisStatic, router.id);
    }
    if (String(req.headers.accept || '').includes('application/json')) {
      return res.json({ ok: true, message: 'Pengaturan Payment Gateway disimpan.' });
    }
    return res.redirect('/simple/admin/gateway?saved=1');
  }

  const qrisStatic = String(router.qris_static || store.getSetting('qris_static_string', ''));
  const autoEnabled = store.getSetting('qris_auto_enabled', '1') === '1';
  const webhookSecret = store.getSetting('payhook_webhook_secret', '');
  const webhookUrl = `${req.origin}/shop/webhook.php`;

  const content = `
<header class="pro-topbar">
  <div><h2>💳 Payment Gateway (QRIS + PayHook)</h2><div class="pro-sub">Konfigurasi payload QRIS statis merchant &amp; webhook konfirmasi pembayaran otomatis</div></div>
</header>
<div class="pro-wrap">
  ${req.query.saved ? '<div class="alert alert-success py-2 small mb-3" style="border-radius:10px;">✅ Pengaturan Payment Gateway berhasil disimpan.</div>' : ''}
  <div class="card" style="max-width:760px;">
    <div class="card-body">
      <form method="POST" action="/simple/admin/gateway">
        <div class="form-group">
          <div class="custom-control custom-switch">
            <input type="checkbox" class="custom-control-input" id="qrisAuto" name="qris_auto_enabled" value="1" ${autoEnabled ? 'checked' : ''}>
            <label class="custom-control-label font-weight-bold" for="qrisAuto">Aktifkan Pembayaran QRIS Otomatis</label>
          </div>
        </div>
        <div class="form-group">
          <label class="small font-weight-bold">Payload QRIS Statis Merchant (EMVCo)</label>
          <textarea name="qris_static_string" rows="4" class="form-control form-control-sm" placeholder="000201010211...6304XXXX">${e(qrisStatic)}</textarea>
        </div>
        <div class="form-group">
          <label class="small font-weight-bold">PayHook Webhook Secret (Opsional, HMAC-SHA256)</label>
          <input type="text" name="payhook_webhook_secret" class="form-control form-control-sm" value="${e(webhookSecret)}" placeholder="Kosongkan jika tidak pakai HMAC">
        </div>
        <div class="alert alert-light border small">
          <strong>URL Webhook PayHook:</strong> <code>${e(webhookUrl)}</code>
        </div>
        <button type="submit" class="btn btn-primary btn-sm">💾 Simpan Pengaturan</button>
      </form>
    </div>
  </div>
</div>`;

  res.html(renderLayout(req, { pageTitle: 'Payment Gateway', pageCss: ['css/payment-gateway.css'], content }));
}

// ==================== 7. QRIS CONVERTER (/simple/admin/qris) ====================

function handleAdminQris(req, res) {
  if (!requireAdmin(req, res, req.method === 'POST')) return;
  const router = store.resolveActiveRouter(req);
  const defStatic = String(router.qris_static || store.getSetting('qris_static_string', ''));

  if (req.method === 'POST') {
    const raw = String(req.body.qris_static || defStatic).trim();
    const amount = Number(req.body.amount || 0);
    try {
      const dynamic = makeDynamicQris(raw, amount);
      const img = `https://api.qrserver.com/v1/create-qr-code/?size=400x400&margin=10&data=${encodeURIComponent(dynamic)}`;
      return res.json({ ok: true, qr_string: dynamic, qr_image: img, amount });
    } catch (err) {
      return res.json({ ok: false, error: err.message }, 400);
    }
  }

  const content = `
<header class="pro-topbar">
  <div><h2>📷 QRIS Statis → Dinamis Converter</h2><div class="pro-sub">Buat kode QRIS EMVCo dinamis dengan nominal otomatis &amp; CRC16 valid</div></div>
</header>
<div class="pro-wrap">
  <div class="row">
    <div class="col-lg-6 mb-3">
      <div class="card shadow-sm"><div class="card-body">
        <div class="form-group">
          <label class="small font-weight-bold">QRIS Statis</label>
          <textarea id="qrisIn" rows="4" class="form-control form-control-sm">${e(defStatic)}</textarea>
        </div>
        <div class="form-group">
          <label class="small font-weight-bold">Nominal (Rp)</label>
          <input type="number" id="qrisAmt" class="form-control form-control-sm" value="10000" min="1000">
        </div>
        <button class="btn btn-primary btn-sm" onclick="genQris()">⚡ Generate QRIS Dinamis</button>
      </div></div>
    </div>
    <div class="col-lg-6 mb-3">
      <div class="card shadow-sm"><div class="card-body text-center" id="qrisOut">
        <p class="text-muted small mb-0">Hasil QRIS dinamis akan muncul di sini.</p>
      </div></div>
    </div>
  </div>
</div>
<script>
function genQris() {
  fetch('/simple/admin/qris', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ qris_static: document.getElementById('qrisIn').value, amount: document.getElementById('qrisAmt').value })
  }).then(r => r.json()).then(d => {
    if (!d.ok) return Swal.fire('Error', d.error || 'Gagal generate', 'error');
    document.getElementById('qrisOut').innerHTML =
      '<img src="' + d.qr_image + '" class="img-fluid mb-2" style="max-width:240px;border-radius:10px;border:1px solid #e2e8f0;">' +
      '<div class="font-weight-bold mb-2">Rp ' + Number(d.amount).toLocaleString('id-ID') + '</div>' +
      '<textarea class="form-control form-control-sm" rows="3" readonly>' + d.qr_string + '</textarea>';
  });
}
</script>`;

  res.html(renderLayout(req, { pageTitle: 'QRIS Converter', pageCss: ['css/payment-qris.css'], content }));
}

// ==================== 8. SELLERS (/simple/admin/sellers) ====================

function handleAdminSellers(req, res) {
  if (!requireAdmin(req, res, req.method === 'POST')) return;
  const db = store.app();

  if (req.method === 'POST') {
    const act = String(req.body.act || req.body.action || '');
    if (act === 'add') {
      const username = String(req.body.username || '').trim();
      const password = String(req.body.password || '').trim();
      const phone = String(req.body.phone || '').trim();
      const balance = Number(req.body.balance || 0);
      if (!username || password.length < 4) return res.json({ ok: false, error: 'Username & password min 4 karakter wajib diisi.' }, 400);
      try {
        db.prepare(
          "INSERT INTO users (username, password_hash, role, phone, balance, is_active) VALUES (?, ?, 'seller', ?, ?, 1)"
        ).run(username, hashPassword(password), phone, balance);
        return res.json({ ok: true });
      } catch {
        return res.json({ ok: false, error: 'Username sudah terdaftar.' }, 400);
      }
    }
    if (act === 'topup') {
      const id = Number(req.body.id || 0);
      const amt = Number(req.body.amount || 0);
      const msg = String(req.body.message || 'Topup oleh Admin').trim();
      const u = store.findUserById(id);
      if (!u || amt === 0) return res.json({ ok: false, error: 'Data tidak valid' }, 400);
      const newBal = Math.max(0, Number(u.balance || 0) + amt);
      db.prepare('UPDATE users SET balance=? WHERE id=?').run(newBal, u.id);
      db.prepare(
        'INSERT INTO topup_logs (user_id, seller_name, amount, balance_after, message, is_read, created_at) VALUES (?,?,?,?,?,0,?)'
      ).run(u.id, u.username, amt, newBal, msg, nowDateTime());
      return res.json({ ok: true, balance: newBal });
    }
    if (act === 'toggle') {
      const id = Number(req.body.id || 0);
      const u = store.findUserById(id);
      if (!u) return res.json({ ok: false, error: 'Seller tidak ditemukan' }, 404);
      db.prepare('UPDATE users SET is_active=? WHERE id=?').run(Number(u.is_active) === 1 ? 0 : 1, u.id);
      return res.json({ ok: true });
    }
    if (act === 'delete') {
      const id = Number(req.body.id || 0);
      db.prepare("DELETE FROM users WHERE id=? AND role='seller'").run(id);
      return res.json({ ok: true });
    }
    return res.json({ ok: false, error: 'Aksi tidak valid' }, 400);
  }

  const sellers = db.prepare("SELECT * FROM users WHERE role='seller' ORDER BY id DESC").all();
  const rows = sellers.length
    ? sellers
        .map(
          (u) => `<tr>
        <td>${u.id}</td>
        <td><strong>${e(u.username)}</strong></td>
        <td>${e(u.phone || '-')}</td>
        <td class="font-weight-bold text-success">Rp ${formatNumber(u.balance)}</td>
        <td><span class="badge badge-${Number(u.is_active) === 1 ? 'success' : 'secondary'}">${Number(u.is_active) === 1 ? 'Aktif' : 'Nonaktif'}</span></td>
        <td class="text-nowrap">
          <button class="btn btn-xs btn-success py-0 px-2" onclick="topupSeller(${u.id},'${e(u.username)}')">💰 Topup</button>
          <button class="btn btn-xs btn-warning py-0 px-2" onclick="sellerAct('toggle',${u.id})">⏯</button>
          <button class="btn btn-xs btn-danger py-0 px-2" onclick="sellerAct('delete',${u.id})">🗑</button>
        </td>
      </tr>`
        )
        .join('')
    : '<tr><td colspan="6" class="text-center text-muted py-4">Belum ada reseller.</td></tr>';

  const totalBal = sellers.reduce((s, u) => s + Number(u.balance || 0), 0);
  const activeSellers = sellers.filter((u) => Number(u.is_active) === 1).length;
  const content = `
<header class="pro-topbar">
  <div><h2>📋 Manajemen Seller / Reseller</h2><div class="pro-sub">Kelola akun reseller voucher, saldo deposit &amp; status aktif</div></div>
  <div class="pro-actions"><button class="btn btn-primary btn-sm" onclick="addSeller()">➕ Tambah Seller</button></div>
</header>
<div class="pro-wrap">
  <div class="pro-kpis">
    <div class="pro-kpi accent-blue"><div class="pro-kpi-lbl">Total Seller</div><div class="pro-kpi-val">${sellers.length}</div><div class="pro-kpi-sub">${activeSellers} aktif</div></div>
    <div class="pro-kpi accent-green"><div class="pro-kpi-lbl">Total Saldo Seller</div><div class="pro-kpi-val">Rp ${formatNumber(totalBal)}</div><div class="pro-kpi-sub">Akumulasi deposit aktif</div></div>
  </div>
  <div class="card">
    <div class="table-responsive">
      <table class="table table-hover">
        <thead><tr><th>ID</th><th>Username</th><th>HP / WA</th><th>Saldo</th><th>Status</th><th>Aksi</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  </div>
</div>
<script>
function addSeller() {
  Swal.fire({
    title: 'Tambah Seller',
    html: '<input id="sw-u" class="swal2-input" placeholder="Username"><input id="sw-p" type="password" class="swal2-input" placeholder="Password"><input id="sw-hp" class="swal2-input" placeholder="No WA"><input id="sw-b" type="number" class="swal2-input" placeholder="Saldo Awal" value="0">',
    showCancelButton: true,
    preConfirm: () => ({ act: 'add', username: document.getElementById('sw-u').value, password: document.getElementById('sw-p').value, phone: document.getElementById('sw-hp').value, balance: document.getElementById('sw-b').value })
  }).then(r => {
    if (!r.isConfirmed) return;
    fetch('/simple/admin/sellers', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(r.value) })
      .then(x => x.json()).then(d => d.ok ? location.reload() : Swal.fire('Gagal', d.error, 'error'));
  });
}
function topupSeller(id, name) {
  Swal.fire({ title: 'Topup Saldo: ' + name, input: 'number', inputPlaceholder: 'Nominal (mis. 50000)', showCancelButton: true })
    .then(r => {
      if (!r.isConfirmed || !r.value) return;
      fetch('/simple/admin/sellers', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ act: 'topup', id: id, amount: Number(r.value) }) })
        .then(x => x.json()).then(d => d.ok ? location.reload() : Swal.fire('Gagal', d.error, 'error'));
    });
}
function sellerAct(act, id) {
  if (act === 'delete' && !confirm('Hapus seller ini?')) return;
  fetch('/simple/admin/sellers', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ act: act, id: id }) })
    .then(x => x.json()).then(d => d.ok ? location.reload() : Swal.fire('Gagal', d.error, 'error'));
}
</script>`;

  res.html(renderLayout(req, { pageTitle: 'Manajemen Seller', pageCss: ['css/admin-seller.css'], content }));
}

// ==================== 9. INCOME (/simple/admin/income) ====================

const EXPENSE_CATEGORIES = {
  bw: { label: 'Bayar BW / Internet', icon: '🌐', color: '#2563eb' },
  alat: { label: 'Pembelian Alat', icon: '🔧', color: '#d97706' },
  teknisi: { label: 'Bayar Teknisi', icon: '👷', color: '#7c3aed' },
  listrik: { label: 'Listrik & Operasional', icon: '⚡', color: '#0891b2' },
  sewa: { label: 'Sewa / Lokasi', icon: '🏠', color: '#059669' },
  lainnya: { label: 'Lainnya', icon: '📦', color: '#64748b' },
};

async function handleAdminIncome(req, res) {
  if (!requireAdmin(req, res)) return;
  const router = store.resolveActiveRouter(req);
  const activeRouterId = Number(router?.id || req.session?.active_router_id || 0);
  const csrfToken = req.ensureCsrf('csrf_income_expenses');

  const months = [
    'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
    'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember',
  ];
  const shortMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

  const [curYearStr, curMonthStr] = nowMonth().split('-');
  const currentYear = Number(curYearStr) || new Date().getFullYear();
  const currentMonth = Number(curMonthStr) || (new Date().getMonth() + 1);

  const rawBulan = req.query.bulan !== undefined ? String(req.query.bulan).trim() : '';
  const rawTahun = req.query.tahun !== undefined ? String(req.query.tahun).trim() : '';
  // bulan=0 berarti "Semua Bulan (1 Tahun Penuh)"
  let filterMonth = rawBulan === '' ? currentMonth : parseInt(rawBulan, 10);
  if (Number.isNaN(filterMonth) || filterMonth < 0 || filterMonth > 12) filterMonth = currentMonth;

  let filterYear = rawTahun === '' ? currentYear : parseInt(rawTahun, 10);
  if (Number.isNaN(filterYear) || filterYear < 2000 || filterYear > 2100) filterYear = currentYear;

  let activeTab = String(req.query.tab || 'ringkasan').trim().toLowerCase();
  if (!['ringkasan', 'pengeluaran'].includes(activeTab)) activeTab = 'ringkasan';

  // ---- POST CRUD PENGELUARAN ----
  if (req.method === 'POST') {
    let redirMonth = filterMonth;
    let redirYear = filterYear;
    try {
      if (!req.verifyCsrf(String(req.body.csrf || ''), 'csrf_income_expenses')) {
        throw new Error('Token keamanan tidak valid. Muat ulang halaman lalu coba lagi.');
      }
      const action = String(req.body.action || '').trim();
      const rm = parseInt(String(req.body.filter_bulan ?? filterMonth), 10);
      const ry = parseInt(String(req.body.filter_tahun ?? filterYear), 10);
      if (Number.isFinite(rm) && rm >= 0 && rm <= 12) redirMonth = rm;
      if (Number.isFinite(ry) && ry >= 2000 && ry <= 2100) redirYear = ry;

      if (action === 'add_expense') {
        const expDate = String(req.body.exp_date || '').trim();
        const amount = parseInt(String(req.body.amount || '0').replace(/\D+/g, ''), 10) || 0;
        store.expenseCreate({
          router_id: activeRouterId,
          exp_date: expDate,
          category: String(req.body.category || 'lainnya'),
          title: String(req.body.title || ''),
          amount,
          notes: String(req.body.notes || ''),
          created_by: String(req.session?.username || 'admin'),
        });
        if (/^\d{4}-\d{2}-\d{2}$/.test(expDate) && redirMonth !== 0) {
          redirYear = parseInt(expDate.slice(0, 4), 10);
          redirMonth = parseInt(expDate.slice(5, 7), 10);
        }
        req.session.income_flash = {
          type: 'success',
          msg: `Pengeluaran sebesar Rp ${formatNumber(amount)} berhasil ditambahkan dan langsung memotong Pendapatan Bersih.`,
        };
      } else if (action === 'edit_expense') {
        const id = parseInt(String(req.body.id || '0'), 10) || 0;
        const amount = parseInt(String(req.body.amount || '0').replace(/\D+/g, ''), 10) || 0;
        store.expenseUpdate(
          id,
          {
            exp_date: String(req.body.exp_date || '').trim(),
            category: String(req.body.category || 'lainnya'),
            title: String(req.body.title || ''),
            amount,
            notes: String(req.body.notes || ''),
          },
          activeRouterId
        );
        req.session.income_flash = { type: 'success', msg: 'Data pengeluaran berhasil diperbarui.' };
      } else if (action === 'delete_expense') {
        const id = parseInt(String(req.body.id || '0'), 10) || 0;
        store.expenseDelete(id, activeRouterId);
        req.session.income_flash = {
          type: 'success',
          msg: 'Pengeluaran berhasil dihapus. Pendapatan bersih otomatis dihitung ulang.',
        };
      } else {
        throw new Error('Aksi tidak dikenal.');
      }
    } catch (err) {
      req.session.income_flash = { type: 'error', msg: err.message };
    }
    return res.redirect(`/simple/admin/income?bulan=${redirMonth}&tahun=${redirYear}&tab=pengeluaran`);
  }

  const flash = req.popFlash('income_flash');

  const isYearlyMode = filterMonth === 0;
  const prevMonth = isYearlyMode ? 0 : (filterMonth === 1 ? 12 : filterMonth - 1);
  const prevYear = isYearlyMode ? filterYear - 1 : (filterMonth === 1 ? filterYear - 1 : filterYear);
  const nextMonth = isYearlyMode ? 0 : (filterMonth === 12 ? 1 : filterMonth + 1);
  const nextYear = isYearlyMode ? filterYear + 1 : (filterMonth === 12 ? filterYear + 1 : filterYear);

  const records = [];
  let mtError = '';
  const api = await store.connectRouter(router, 10000);
  if (!api) {
    mtError = 'Gagal terhubung ke router MikroTik. Periksa koneksi & konfigurasi router di Settings.';
  } else {
    try {
      const scripts = await api.comm('/system/script/print', { '.proplist': 'name,comment' });
      for (const sc of scripts || []) {
        const rec = parseIncomeRecord(sc);
        if (rec) records.push(rec);
      }
    } catch (err) {
      mtError = `Gagal membaca /system/script MikroTik: ${err.message}`;
    } finally {
      api.disconnect();
    }
  }

  // ---- AMBIL PENGELUARAN ----
  let periodExpenses = [];
  let expenseError = '';
  let expenseYears = [];
  try {
    periodExpenses = isYearlyMode
      ? store.expenseListForYear(filterYear, activeRouterId)
      : store.expenseListForMonth(filterMonth, filterYear, activeRouterId);
    expenseYears = store.expenseAvailableYears();
  } catch (err) {
    expenseError = `Gagal membaca data pengeluaran: ${err.message}`;
  }

  let voucherIncome = 0;
  let voucherSellerMargin = 0;
  let voucherCount = 0;
  let monthlyIncome = 0;
  let monthlyCount = 0;
  const filteredRecords = [];

  const daysInMonth = isYearlyMode ? 12 : new Date(filterYear, filterMonth, 0).getDate();
  const bucketVoucher = new Array(daysInMonth).fill(0);
  const bucketMonthly = new Array(daysInMonth).fill(0);
  const bucketExpense = new Array(daysInMonth).fill(0);
  const yearSet = new Set();
  for (let y = currentYear + 1; y >= currentYear - 5; y--) yearSet.add(y);
  for (const ey of expenseYears) yearSet.add(ey);

  for (const rec of records) {
    const [ryStr, rmStr, rdStr] = String(rec.date || '').split('-');
    const ry = Number(ryStr);
    const rm = Number(rmStr);
    const rd = Number(rdStr);
    if (ry >= 2000 && ry <= 2100) yearSet.add(ry);

    if (ry !== filterYear) continue;
    if (!isYearlyMode && rm !== filterMonth) continue;

    const bucketIdx = isYearlyMode ? rm - 1 : rd - 1;
    if (rec.type === 'Voucher') {
      voucherIncome += rec.amount;
      voucherSellerMargin += Number(rec.seller_margin || 0);
      voucherCount++;
      if (bucketIdx >= 0 && bucketIdx < daysInMonth) bucketVoucher[bucketIdx] += rec.amount;
    } else {
      monthlyIncome += rec.amount;
      monthlyCount++;
      if (bucketIdx >= 0 && bucketIdx < daysInMonth) bucketMonthly[bucketIdx] += rec.amount;
    }
    filteredRecords.push(rec);
  }

  let totalExpense = 0;
  const expByCategory = {};
  for (const k of Object.keys(EXPENSE_CATEGORIES)) expByCategory[k] = 0;
  for (const exp of periodExpenses) {
    const amt = Math.max(0, Number(exp.amount || 0));
    const cat = EXPENSE_CATEGORIES[exp.category] ? exp.category : 'lainnya';
    totalExpense += amt;
    expByCategory[cat] += amt;
    const [eyStr, emStr, edStr] = String(exp.exp_date || '').split('-');
    const bucketIdx = isYearlyMode ? Number(emStr) - 1 : Number(edStr) - 1;
    if (Number(eyStr) === filterYear && (isYearlyMode || Number(emStr) === filterMonth)) {
      if (bucketIdx >= 0 && bucketIdx < daysInMonth) bucketExpense[bucketIdx] += amt;
    }
  }

  filteredRecords.sort((a, b) => {
    const cmp = String(b.date).localeCompare(String(a.date));
    if (cmp !== 0) return cmp;
    return String(b.time || '').localeCompare(String(a.time || ''));
  });

  const totalIncome = voucherIncome + monthlyIncome;
  const netIncome = totalIncome - totalExpense;
  const totalCount = voucherCount + monthlyCount;
  const voucherPct = totalIncome > 0 ? Number(((voucherIncome / totalIncome) * 100).toFixed(1)) : 0;
  const monthlyPct = totalIncome > 0 ? Number(((monthlyIncome / totalIncome) * 100).toFixed(1)) : 0;
  const expensePct = totalIncome > 0 ? Math.min(100, Number(((totalExpense / totalIncome) * 100).toFixed(1))) : (totalExpense > 0 ? 100 : 0);
  const periodLabel = isYearlyMode ? `Tahun ${filterYear} (Semua Bulan)` : `${months[filterMonth - 1]} ${filterYear}`;
  const years = Array.from(yearSet).sort((a, b) => b - a);
  const defaultExpDate =
    !isYearlyMode && filterMonth === currentMonth && filterYear === currentYear
      ? nowDateTime().slice(0, 10)
      : `${filterYear}-${String(isYearlyMode ? currentMonth : filterMonth).padStart(2, '0')}-01`;

  const monthOptions = [
    `<option value="0"${isYearlyMode ? ' selected' : ''}>Semua Bulan (1 Tahun)</option>`,
    ...months.map((mName, idx) => `<option value="${idx + 1}"${filterMonth === idx + 1 ? ' selected' : ''}>${e(mName)}</option>`),
  ].join('');
  const yearOptions = years
    .map((y) => `<option value="${y}"${filterYear === y ? ' selected' : ''}>${y}</option>`)
    .join('');

  const chartLabels = isYearlyMode ? shortMonths : Array.from({ length: daysInMonth }, (_, i) => String(i + 1));
  const chartCfg = JSON.stringify({
    labels: chartLabels,
    voucherData: bucketVoucher,
    monthlyData: bucketMonthly,
    expenseData: bucketExpense,
  });

  const catOptionsHtml = Object.entries(EXPENSE_CATEGORIES)
    .map(([k, m]) => `<option value="${e(k)}">${m.icon} ${e(m.label)}</option>`)
    .join('');

  let tabBodyHtml = '';
  if (activeTab === 'pengeluaran') {
    const catCardsHtml = Object.entries(EXPENSE_CATEGORIES)
      .map(([k, m]) => {
        const sum = expByCategory[k] || 0;
        const pct = totalExpense > 0 ? Number(((sum / totalExpense) * 100).toFixed(1)) : 0;
        return `<div class="exp-cat-card">
          <div class="exp-cat-top">
            <span>${m.icon} ${e(m.label)}</span>
            <span style="color:${e(m.color)};font-weight:800;">${pct}%</span>
          </div>
          <div class="exp-cat-val">Rp ${formatNumber(sum)}</div>
          <div class="exp-cat-bar"><span style="width:${pct}%;background:${e(m.color)};"></span></div>
        </div>`;
      })
      .join('');

    const expFilterBtns = Object.entries(EXPENSE_CATEGORIES)
      .filter(([k]) => (expByCategory[k] || 0) > 0)
      .map(([k, m]) => `<button type="button" class="inc-pill" data-exp-filter="${e(k)}">${m.icon} ${e(k === 'bw' ? 'BW' : k[0].toUpperCase() + k.slice(1))}</button>`)
      .join('');

    const expRowsHtml = periodExpenses.length
      ? periodExpenses
          .map((exp) => {
            const cKey = EXPENSE_CATEGORIES[exp.category] ? exp.category : 'lainnya';
            const cMeta = EXPENSE_CATEGORIES[cKey];
            return `<tr class="exp-row" data-exp-cat="${e(cKey)}">
              <td style="white-space:nowrap;color:var(--inc-muted);">${e(exp.exp_date)}</td>
              <td><span class="badge-type e">${cMeta.icon} ${e(cMeta.label)}</span></td>
              <td>
                <b>${e(exp.title)}</b>
                ${exp.notes ? `<div style="font-size:.74rem;color:var(--inc-muted);margin-top:2px;">${e(exp.notes)}</div>` : ''}
              </td>
              <td style="text-align:right;font-weight:800;white-space:nowrap;color:#ef4444;">−Rp ${formatNumber(exp.amount)}</td>
              <td style="text-align:right;white-space:nowrap;">
                <button type="button" class="inc-btn btn-xs"
                  onclick="openEditExpenseModal(this)"
                  data-id="${Number(exp.id)}"
                  data-date="${e(exp.exp_date)}"
                  data-category="${e(cKey)}"
                  data-title="${e(exp.title)}"
                  data-amount="${Number(exp.amount)}"
                  data-notes="${e(exp.notes || '')}">✏️ Edit</button>
                <form method="post" action="?bulan=${filterMonth}&tahun=${filterYear}&tab=pengeluaran" style="display:inline;" onsubmit="return confirm('Hapus catatan pengeluaran ini?');">
                  <input type="hidden" name="csrf" value="${e(csrfToken)}">
                  <input type="hidden" name="action" value="delete_expense">
                  <input type="hidden" name="filter_bulan" value="${filterMonth}">
                  <input type="hidden" name="filter_tahun" value="${filterYear}">
                  <input type="hidden" name="id" value="${Number(exp.id)}">
                  <button type="submit" class="inc-btn btn-xs danger">🗑️</button>
                </form>
              </td>
            </tr>`;
          })
          .join('')
      : `<tr><td colspan="5" style="text-align:center;color:var(--inc-muted);padding:26px;">Belum ada catatan pengeluaran pada ${e(periodLabel)}.</td></tr>`;

    tabBodyHtml = `
  <section class="inc-card">
    <div class="inc-card-head">
      <h2>➕ Catat Pengeluaran Baru</h2>
      <span>Otomatis memotong Pendapatan Bersih ${e(periodLabel)}</span>
    </div>

    <div class="exp-preset-row">
      <span style="font-size:.76rem;font-weight:700;color:var(--inc-muted);">Cepat pilih:</span>
      <button type="button" class="inc-pill" onclick="fillExpensePreset('bw','Bayar Bandwidth / Internet')">🌐 Bayar BW</button>
      <button type="button" class="inc-pill" onclick="fillExpensePreset('alat','Pembelian Alat Jaringan')">🔧 Beli Alat</button>
      <button type="button" class="inc-pill" onclick="fillExpensePreset('teknisi','Bayar Teknisi')">👷 Bayar Teknisi</button>
      <button type="button" class="inc-pill" onclick="fillExpensePreset('listrik','Bayar Listrik / Operasional')">⚡ Listrik</button>
      <button type="button" class="inc-pill" onclick="fillExpensePreset('sewa','Bayar Sewa Lokasi')">🏠 Sewa</button>
    </div>

    <form method="post" action="?bulan=${filterMonth}&tahun=${filterYear}&tab=pengeluaran" class="exp-form" autocomplete="off">
      <input type="hidden" name="csrf" value="${e(csrfToken)}">
      <input type="hidden" name="action" value="add_expense">
      <input type="hidden" name="filter_bulan" value="${filterMonth}">
      <input type="hidden" name="filter_tahun" value="${filterYear}">

      <div class="exp-form-grid">
        <div>
          <label class="exp-lbl" for="exp_date">Tanggal *</label>
          <input class="exp-ctrl" type="date" id="exp_date" name="exp_date" value="${e(defaultExpDate)}" required>
        </div>
        <div>
          <label class="exp-lbl" for="exp_cat">Kategori *</label>
          <select class="exp-ctrl" id="exp_cat" name="category" required>${catOptionsHtml}</select>
        </div>
        <div class="exp-span-2">
          <label class="exp-lbl" for="exp_title">Keterangan *</label>
          <input class="exp-ctrl" type="text" id="exp_title" name="title" maxlength="200" placeholder="Contoh: Bayar BW Dedicated / Kabel FO 100m / Jasa Teknisi" required>
        </div>
        <div>
          <label class="exp-lbl" for="exp_amount">Nominal (Rp) *</label>
          <input class="exp-ctrl" type="number" id="exp_amount" name="amount" min="1" step="1" placeholder="150000" required>
        </div>
        <div>
          <label class="exp-lbl" for="exp_notes">Catatan (Opsional)</label>
          <input class="exp-ctrl" type="text" id="exp_notes" name="notes" maxlength="500" placeholder="No. nota / nama teknisi / vendor">
        </div>
      </div>

      <div class="exp-form-foot">
        <span style="font-size:.77rem;color:var(--inc-muted);">Data tersimpan aman di SQLite <code>expenses</code>.</span>
        <button type="submit" class="inc-btn primary" style="background:linear-gradient(135deg,#dc2626,#ef4444);border:0;">💾 Simpan Pengeluaran</button>
      </div>
    </form>
  </section>

  <section class="inc-card">
    <div class="inc-card-head">
      <h2>📊 Ringkasan per Kategori — ${e(periodLabel)}</h2>
      <span>Total: <b>Rp ${formatNumber(totalExpense)}</b></span>
    </div>
    <div class="exp-cat-grid">${catCardsHtml}</div>
  </section>

  <section class="inc-card">
    <div class="inc-card-head">
      <h2>🧾 Daftar Pengeluaran (${formatNumber(periodExpenses.length)})</h2>
      <div class="inc-nav-pills">
        <button type="button" class="inc-pill active" data-exp-filter="all">Semua</button>
        ${expFilterBtns}
      </div>
    </div>
    <div class="inc-table-wrap">
      <table class="inc-table">
        <thead>
          <tr>
            <th>Tanggal</th>
            <th>Kategori</th>
            <th>Keterangan</th>
            <th style="text-align:right;">Nominal</th>
            <th style="text-align:right;">Aksi</th>
          </tr>
        </thead>
        <tbody>${expRowsHtml}</tbody>
      </table>
    </div>
  </section>

  <div class="exp-modal" id="editExpenseModal" hidden>
    <div class="exp-modal-backdrop" onclick="closeEditExpenseModal()"></div>
    <div class="exp-modal-box" role="dialog" aria-modal="true" aria-labelledby="editExpTitle">
      <div class="exp-modal-hd">
        <h3 id="editExpTitle">✏️ Edit Pengeluaran</h3>
        <button type="button" class="exp-modal-close" onclick="closeEditExpenseModal()">×</button>
      </div>
      <form method="post" action="?bulan=${filterMonth}&tahun=${filterYear}&tab=pengeluaran" autocomplete="off">
        <input type="hidden" name="csrf" value="${e(csrfToken)}">
        <input type="hidden" name="action" value="edit_expense">
        <input type="hidden" name="filter_bulan" value="${filterMonth}">
        <input type="hidden" name="filter_tahun" value="${filterYear}">
        <input type="hidden" name="id" id="edit_exp_id">

        <div class="exp-form-grid" style="grid-template-columns:1fr 1fr;">
          <div>
            <label class="exp-lbl" for="edit_exp_date">Tanggal *</label>
            <input class="exp-ctrl" type="date" id="edit_exp_date" name="exp_date" required>
          </div>
          <div>
            <label class="exp-lbl" for="edit_exp_cat">Kategori *</label>
            <select class="exp-ctrl" id="edit_exp_cat" name="category" required>${catOptionsHtml}</select>
          </div>
          <div style="grid-column:1 / -1;">
            <label class="exp-lbl" for="edit_exp_title">Keterangan *</label>
            <input class="exp-ctrl" type="text" id="edit_exp_title" name="title" maxlength="200" required>
          </div>
          <div>
            <label class="exp-lbl" for="edit_exp_amount">Nominal (Rp) *</label>
            <input class="exp-ctrl" type="number" id="edit_exp_amount" name="amount" min="1" step="1" required>
          </div>
          <div>
            <label class="exp-lbl" for="edit_exp_notes">Catatan</label>
            <input class="exp-ctrl" type="text" id="edit_exp_notes" name="notes" maxlength="500">
          </div>
        </div>

        <div class="exp-form-foot" style="margin-top:16px;">
          <button type="button" class="inc-btn" onclick="closeEditExpenseModal()">Batal</button>
          <button type="submit" class="inc-btn primary">💾 Simpan Perubahan</button>
        </div>
      </form>
    </div>
  </div>`;
  } else {
    const combined = [
      ...filteredRecords,
      ...periodExpenses.map((exp) => {
        const cKey = EXPENSE_CATEGORIES[exp.category] ? exp.category : 'lainnya';
        const cMeta = EXPENSE_CATEGORIES[cKey];
        return {
          date: String(exp.exp_date || ''),
          time: '',
          amount: Math.max(0, Number(exp.amount || 0)),
          type: 'Pengeluaran',
          label: String(exp.title || 'Pengeluaran'),
          sub_label: `${cMeta.icon} ${cMeta.label}${exp.notes ? ` · ${exp.notes}` : ''}`,
          seller_margin: 0,
        };
      }),
    ];
    combined.sort((a, b) => {
      const cmp = String(b.date).localeCompare(String(a.date));
      if (cmp !== 0) return cmp;
      return String(b.time || '').localeCompare(String(a.time || ''));
    });

    const txRowsHtml = combined.length
      ? combined
          .slice(0, 300)
          .map((rec) => {
            const isExp = rec.type === 'Pengeluaran';
            const isVch = rec.type === 'Voucher';
            const badgeCls = isExp ? 'e' : (isVch ? 'v' : 'b');
            return `<tr class="tx-row" data-type="${e(rec.type)}">
              <td style="white-space:nowrap;color:var(--inc-muted);">${e(rec.date)}${rec.time ? ` <small>${e(rec.time)}</small>` : ''}</td>
              <td><span class="badge-type ${badgeCls}">${e(rec.type)}</span></td>
              <td>
                <b>${e(rec.label)}</b>
                ${rec.sub_label ? `<div style="font-size:.74rem;color:var(--inc-muted);margin-top:2px;">${e(rec.sub_label)}</div>` : ''}
              </td>
              <td style="text-align:right;font-weight:800;white-space:nowrap;${isExp ? 'color:#ef4444;' : ''}">
                ${isExp ? '−' : ''}Rp ${formatNumber(rec.amount)}
                ${rec.seller_margin > 0 ? `<div style="font-size:.71rem;font-weight:600;color:var(--inc-muted);">Jual Rp ${formatNumber(rec.retail_price)} · Seller Rp ${formatNumber(rec.seller_margin)}</div>` : ''}
              </td>
            </tr>`;
          })
          .join('')
      : `<tr><td colspan="4" style="text-align:center;color:var(--inc-muted);padding:24px;">Belum ada data transaksi pada ${e(periodLabel)}.</td></tr>`;

    tabBodyHtml = `
  <section class="inc-card">
    <div class="inc-card-head">
      <h2>📈 ${isYearlyMode ? 'Tren Bulanan' : 'Tren Harian'} — ${e(periodLabel)}</h2>
      <span>Voucher, Bulanan &amp; Pengeluaran</span>
    </div>

    <div class="ratio-bar" aria-label="Proporsi Pendapatan">
      <div class="ratio-v" style="width: ${voucherPct}%;"></div>
      <div class="ratio-b" style="width: ${monthlyPct}%;"></div>
    </div>
    <div class="ratio-legend" style="margin-bottom:16px;">
      <span><i class="dot" style="background:#2563eb;"></i>Voucher: <b>${voucherPct}%</b> (Rp ${formatNumber(voucherIncome)})</span>
      <span><i class="dot" style="background:#7c3aed;"></i>Bulanan: <b>${monthlyPct}%</b> (Rp ${formatNumber(monthlyIncome)})</span>
      <span><i class="dot" style="background:#ef4444;"></i>Pengeluaran: <b>${expensePct}%</b> (Rp ${formatNumber(totalExpense)})</span>
    </div>

    <div class="chart-box">
      <canvas id="incomeDailyChart"></canvas>
    </div>
  </section>

  <section class="inc-card">
    <div class="inc-card-head" style="flex-wrap:wrap;gap:8px;">
      <h2>🧾 Riwayat Transaksi (${formatNumber(combined.length)}${combined.length > 300 ? ', tampil 300 terbaru' : ''})</h2>
      <div class="inc-nav-pills" style="align-items:center;">
        <input type="search" id="txSearch" placeholder="🔍 Cari kode / nama..." style="padding:5px 10px;border-radius:8px;border:1px solid var(--th-border,#cbd5e1);background:var(--th-card,#fff);color:var(--th-text,#0f172a);font-size:12.5px;">
        <button type="button" class="inc-pill active" data-type-filter="all">Semua (${formatNumber(combined.length)})</button>
        <button type="button" class="inc-pill" data-type-filter="Voucher">Voucher (${formatNumber(voucherCount)})</button>
        <button type="button" class="inc-pill" data-type-filter="Bulanan">Bulanan (${formatNumber(monthlyCount)})</button>
        <button type="button" class="inc-pill" data-type-filter="Pengeluaran">Pengeluaran (${formatNumber(periodExpenses.length)})</button>
      </div>
    </div>
    <div class="inc-table-wrap">
      <table class="inc-table">
        <thead>
          <tr>
            <th>Tanggal</th>
            <th>Jenis</th>
            <th>Keterangan</th>
            <th style="text-align:right;">Nominal</th>
          </tr>
        </thead>
        <tbody id="txBody">${txRowsHtml}</tbody>
      </table>
    </div>
  </section>`;
  }

  const content = `
<header class="inc-topbar">
  <h1>${activeTab === 'pengeluaran' ? '💸 Kelola Pengeluaran' : '📊 Laporan Pendapatan'}</h1>
  <div class="inc-nav-pills">
    <a href="?bulan=${filterMonth}&tahun=${filterYear}&tab=ringkasan" class="inc-pill${activeTab === 'ringkasan' ? ' active' : ''}">📊 Ringkasan Income</a>
    <a href="?bulan=${filterMonth}&tahun=${filterYear}&tab=pengeluaran" class="inc-pill exp-btn${activeTab === 'pengeluaran' ? ' active' : ''}">💸 Pengeluaran${periodExpenses.length > 0 ? ` (${periodExpenses.length})` : ''}</a>
    <a href="/simple/admin/billing" class="inc-pill">📋 Tagihan Bulanan</a>
    <a href="/simple/invoice?settings=1" class="inc-pill">🎨 Tema Invoice</a>
  </div>
</header>

<div class="inc-wrap">
  ${flash && flash.msg ? `<div class="inc-alert${flash.type === 'success' ? ' success' : ''}" role="alert">${flash.type === 'success' ? '✅' : '⚠️'} ${e(flash.msg)}</div>` : ''}
  ${mtError ? `<div class="inc-alert" role="alert">⚠️ ${e(mtError)}</div>` : ''}
  ${expenseError ? `<div class="inc-alert" role="alert">⚠️ ${e(expenseError)}</div>` : ''}

  <form method="get" class="inc-filter-bar">
    <input type="hidden" name="tab" value="${e(activeTab)}">
    <div class="inc-month-nav">
      <a class="inc-btn" href="?bulan=${prevMonth}&tahun=${prevYear}&tab=${e(activeTab)}" title="${isYearlyMode ? 'Tahun Sebelumnya' : 'Bulan Sebelumnya'}">◀</a>
      <select id="bulan" name="bulan" class="inc-select" onchange="this.form.submit()">${monthOptions}</select>
      <select id="tahun" name="tahun" class="inc-select" onchange="this.form.submit()">${yearOptions}</select>
      <a class="inc-btn" href="?bulan=${nextMonth}&tahun=${nextYear}&tab=${e(activeTab)}" title="${isYearlyMode ? 'Tahun Berikutnya' : 'Bulan Berikutnya'}">▶</a>
    </div>
    <div class="inc-month-nav">
      <a class="inc-btn${!isYearlyMode && filterMonth === currentMonth && filterYear === currentYear ? ' primary' : ''}" href="?bulan=${currentMonth}&tahun=${currentYear}&tab=${e(activeTab)}">Bulan Ini</a>
      <a class="inc-btn${isYearlyMode ? ' primary' : ''}" href="?bulan=0&tahun=${filterYear}&tab=${e(activeTab)}">📅 1 Tahun (${filterYear})</a>
      <button type="submit" class="inc-btn primary">🔍 Tampilkan</button>
    </div>
  </form>

  <section class="inc-stats">
    <div class="stat-card ${netIncome < 0 ? 'expense' : 'total'}">
      <div class="stat-top"><span>Pendapatan Bersih</span><span>${netIncome < 0 ? '📉' : '💰'}</span></div>
      <div class="stat-val">${netIncome < 0 ? '−' : ''}Rp ${formatNumber(Math.abs(netIncome))}</div>
      <div class="stat-sub">Kotor Rp ${formatNumber(totalIncome)} − Keluar Rp ${formatNumber(totalExpense)}</div>
    </div>

    <div class="stat-card voucher">
      <div class="stat-top"><span>Voucher (Net Admin)</span><span>🎟️</span></div>
      <div class="stat-val">Rp ${formatNumber(voucherIncome)}</div>
      <div class="stat-sub">${formatNumber(voucherCount)} voucher · ${voucherPct}%${voucherSellerMargin > 0 ? ` · Seller Rp ${formatNumber(voucherSellerMargin)}` : ''}</div>
    </div>

    <div class="stat-card bulanan">
      <div class="stat-top"><span>Pendapatan Bulanan</span><span>📅</span></div>
      <div class="stat-val">Rp ${formatNumber(monthlyIncome)}</div>
      <div class="stat-sub">${formatNumber(monthlyCount)} pembayaran · ${monthlyPct}% dari kotor</div>
    </div>

    <a href="?bulan=${filterMonth}&tahun=${filterYear}&tab=pengeluaran" class="stat-card expense" style="text-decoration:none;">
      <div class="stat-top"><span>Pengeluaran</span><span>💸</span></div>
      <div class="stat-val">Rp ${formatNumber(totalExpense)}</div>
      <div class="stat-sub">${formatNumber(periodExpenses.length)} catatan · ${expensePct}% dari kotor</div>
    </a>
  </section>

  ${tabBodyHtml}
</div>`;

  const extraScripts = `
<script src="https://cdn.jsdelivr.net/npm/chart.js@4/dist/chart.umd.min.js"></script>
<script>window.INC_DASH_CFG = ${chartCfg};</script>
<script src="/assets/backend/js/income-dashboard.js"></script>
<script>
(function(){
  var q = document.getElementById('txSearch');
  if (!q) return;
  q.addEventListener('input', function(){
    var term = (q.value || '').trim().toLowerCase();
    var actBtn = document.querySelector('[data-type-filter].active');
    var fType = actBtn ? actBtn.dataset.typeFilter : 'all';
    document.querySelectorAll('.tx-row').forEach(function(tr){
      var matchType = (fType === 'all' || tr.dataset.type === fType);
      var matchText = !term || (tr.textContent || '').toLowerCase().indexOf(term) !== -1;
      tr.hidden = !(matchType && matchText);
    });
  });
})();
</script>`;

  res.html(
    renderLayout(req, {
      pageTitle: activeTab === 'pengeluaran' ? 'Kelola Pengeluaran & Income' : 'Laporan Pendapatan',
      pageCss: ['css/income-dashboard.css'],
      content,
      extraScripts,
    })
  );
}

// ==================== 10. BILLING (/simple/admin/billing) ====================

async function handleAdminBilling(req, res) {
  if (!requireAdmin(req, res, req.method === 'POST')) return;
  const router = store.resolveActiveRouter(req);

  if (req.method === 'POST') {
    const act = String(req.body.act || req.body.action || '');
    const queueId = String(req.body.queue_id || req.body.id || '').trim();
    if (act === 'pay' && queueId) {
      try {
        const result = await markPaidInRouterQueue(queueId, { router, method: 'admin-cash' });
        const secret = store.getSetting('invoice_hmac_secret', 'doitwifi-inv-secret');
        const signed = signInvoicePayload(
          {
            id: `CASH-${nowDate().replace(/-/g, '')}-${crypto.randomInt(100, 999)}`,
            name: result.name,
            total: result.amount_rp,
            voucher: `LUNAS (${result.due_date})`,
            paid_at: nowDateTime(),
            kind: 'invoice',
          },
          secret
        );
        return res.json({
          ok: true,
          data: result,
          invoice_url: `/simple/invoice?d=${encodeURIComponent(signed.d)}&sig=${encodeURIComponent(signed.sig)}`,
        });
      } catch (err) {
        return res.json({ ok: false, error: err.message }, 400);
      }
    }
    return res.json({ ok: false, error: 'Aksi tidak valid' }, 400);
  }

  let queues = [];
  let offline = false;
  const api = await store.connectRouter(router, 5000);
  if (!api) {
    offline = true;
  } else {
    try {
      const parent = String(router.queue_parent || '').trim();
      queues = parent ? await api.comm('/queue/simple/print', { '?parent': parent }) : await api.comm('/queue/simple/print');
      if (!queues.length) queues = await api.comm('/queue/simple/print');
    } finally {
      api.disconnect();
    }
  }

  const secret = store.getSetting('invoice_hmac_secret', 'doitwifi-inv-secret');
  const rows = queues
    .map((q) => {
      const parts = queueParts(q.comment);
      const st = parts[0] || '';
      const due = parts[1] || '-';
      const price = parts[2] || '';
      const wa = parts[3] || '-';
      const rp = invoiceRpRaw(price);
      const paid = isPaid(st);
      const name = cleanQueueName(q.name);
      const target = ip4(q.target) || q.target || '-';
      const signed = signInvoicePayload({ id: q['.id'], name, total: rp, voucher: `Jatuh Tempo: ${due}`, paid_at: nowDateTime(), kind: 'invoice' }, secret);
      const invUrl = `/simple/invoice?d=${encodeURIComponent(signed.d)}&sig=${encodeURIComponent(signed.sig)}`;
      return `<tr>
        <td><strong>${e(name)}</strong><br><small class="text-muted">${e(target)}</small></td>
        <td>${e(paketLabel(price))}<br><small>Rp ${formatNumber(rp)}</small></td>
        <td>${e(due)}</td>
        <td>${e(wa)}</td>
        <td><span class="badge badge-${paid ? 'success' : 'warning'}">${e(invoiceStatusLabel(st))}</span></td>
        <td class="text-nowrap">
          ${!paid ? `<button class="btn btn-xs btn-success py-0 px-2" onclick="bayarQueue('${e(q['.id'])}','${e(name)}')">💵 Bayar</button>` : ''}
          <a href="${invUrl}" target="_blank" class="btn btn-xs btn-outline-info py-0 px-2">🧾 Struk</a>
        </td>
      </tr>`;
    })
    .join('');

  const paidCnt = queues.filter((q) => isPaid(queueParts(q.comment)[0] || '')).length;
  const content = `
<header class="pro-topbar">
  <div><h2>📅 Tagihan Bulanan</h2><div class="pro-sub">Daftar pelanggan Simple Queue, status lunas/belum bayar &amp; penerbitan struk HMAC</div></div>
  <div class="pro-actions">
    <input type="text" id="billSearch" class="form-control form-control-sm pro-search" placeholder="🔍 Cari nama, IP, WA..." oninput="filterBill()">
  </div>
</header>
<div class="pro-wrap">
  ${offline ? '<div class="alert alert-danger py-2 px-3 small mb-3" style="border-radius:10px;">⚠️ Router MikroTik tidak terhubung.</div>' : ''}
  <div class="pro-kpis">
    <div class="pro-kpi accent-blue"><div class="pro-kpi-lbl">Total Pelanggan</div><div class="pro-kpi-val">${queues.length}</div></div>
    <div class="pro-kpi accent-green"><div class="pro-kpi-lbl">Sudah Lunas</div><div class="pro-kpi-val">${paidCnt}</div></div>
    <div class="pro-kpi accent-amber"><div class="pro-kpi-lbl">Belum Lunas</div><div class="pro-kpi-val">${Math.max(0, queues.length - paidCnt)}</div></div>
  </div>
  <div class="card">
    <div class="table-responsive">
      <table class="table table-hover" id="billTable">
        <thead><tr><th>Pelanggan / IP</th><th>Paket / Tagihan</th><th>Jatuh Tempo</th><th>WA</th><th>Status</th><th>Aksi</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="6" class="text-center text-muted py-4">Tidak ada data queue.</td></tr>'}</tbody>
      </table>
    </div>
  </div>
</div>
<script>
function filterBill() {
  var q = document.getElementById('billSearch').value.toLowerCase();
  document.querySelectorAll('#billTable tbody tr').forEach(tr => {
    tr.style.display = tr.textContent.toLowerCase().includes(q) ? '' : 'none';
  });
}
function bayarQueue(id, name) {
  Swal.fire({ title: 'Konfirmasi Bayar', text: 'Tandai LUNAS untuk ' + name + '?', icon: 'question', showCancelButton: true })
    .then(r => {
      if (!r.isConfirmed) return;
      fetch('/simple/admin/billing', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ act: 'pay', queue_id: id }) })
        .then(x => x.json()).then(d => {
          if (d.ok) Swal.fire('Lunas!', 'Tagihan berhasil dilunasi.', 'success').then(() => location.reload());
          else Swal.fire('Gagal', d.error || 'Error', 'error');
        });
    });
}
</script>`;

  res.html(renderLayout(req, { pageTitle: 'Tagihan Bulanan', pageCss: ['css/income-billing.css'], content }));
}

// ==================== 11. PUBLIC HMAC INVOICE (/simple/invoice) ====================

function handlePublicInvoice(req, res) {
  if (req.query.settings === '1') {
    if (!requireAdmin(req, res)) return;
    return res.html(
      renderLayout(req, {
        pageTitle: 'Tema Invoice',
        content: `<div class="container-fluid py-3"><h4>🎨 Tema Invoice &amp; Voucher</h4><div class="alert alert-info">Invoice publik terverifikasi HMAC aktif pada <code>/simple/invoice?d=...&amp;sig=...</code>. Kustomisasi tema lanjutan tersedia pada Phase 2.</div></div>`,
      })
    );
  }

  const secret = store.getSetting('invoice_hmac_secret', 'doitwifi-inv-secret');
  const payload = verifyInvoicePayload(req.query.d, req.query.sig, secret);
  if (!payload) {
    return res.html('<div style="font-family:sans-serif;text-align:center;padding:40px;"><h3>Invoice tidak valid atau tanda tangan kadaluarsa.</h3></div>', 400);
  }

  const router = store.resolveActiveRouter(req);
  const brand = String(router.hotspot_dns || router.name || 'DOiTWiFi').replace(/@/g, '');
  res.html(`<!DOCTYPE html>
<html lang="id"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Struk Pembayaran - ${e(brand)}</title>
<style>
  body{font-family:system-ui,-apple-system,sans-serif;background:#f1f5f9;margin:0;padding:24px;color:#0f172a;}
  .inv{max-width:420px;margin:0 auto;background:#fff;border-radius:16px;padding:24px;box-shadow:0 12px 30px rgba(15,23,42,.12);}
  .hdr{text-align:center;border-bottom:1px dashed #cbd5e1;padding-bottom:14px;margin-bottom:14px;}
  .row{display:flex;justify-content:space-between;padding:6px 0;font-size:14px;}
  .voucher{background:#ecfdf5;border:1px dashed #10b981;color:#065f46;padding:12px;border-radius:10px;text-align:center;font-weight:800;font-size:18px;margin:14px 0;}
  .btn{display:block;width:100%;padding:10px;border:0;border-radius:10px;background:#0ea5e9;color:#fff;font-weight:700;cursor:pointer;}
  @media print{.btn{display:none;}}
</style></head><body>
<div class="inv">
  <div class="hdr">
    <h2 style="margin:0;">${e(brand)}</h2>
    <small style="color:#64748b;">Bukti Pembayaran Sah</small>
  </div>
  <div class="row"><span>No. Referensi</span><strong>${e(payload.id || '-')}</strong></div>
  <div class="row"><span>Nama</span><strong>${e(payload.name || '-')}</strong></div>
  <div class="row"><span>Tanggal</span><strong>${e(payload.paid_at || nowDateTime())}</strong></div>
  <div class="row"><span>Total Dibayar</span><strong style="color:#059669;">Rp ${formatNumber(payload.total || 0)}</strong></div>
  ${payload.voucher ? `<div class="voucher">${e(payload.voucher)}</div>` : ''}
  <button class="btn" onclick="window.print()">🖨️ Cetak / Simpan PDF</button>
</div></body></html>`);
}

// ==================== 12. ABOUT & TRAKTIR COFFEE (via info.kwhotspot.online) ====================

const COFFEE_CENTRAL_URL = process.env.COFFEE_VERIFY_URL || 'https://info.kwhotspot.online/shop/coffee_check.php';

async function handleAdminAbout(req, res) {
  const ajax = String(req.query.ajax || req.body?.ajax || '').trim();
  if (!requireAdmin(req, res, Boolean(ajax))) return;

  if (ajax === 'coffee_create') {
    try {
      const os = require('node:os');
      const router = store.resolveActiveRouter(req);
      const host = req.headers.host || 'localhost';
      const params = new URLSearchParams({
        action: 'create',
        inst_host: host,
        inst_url: `${req.origin}/simple/admin/about`,
        inst_type: `Traktir Coffee (${router.hotspot_dns || router.name || 'DOiTWiFi'})`,
        inst_sw: `Admin @${req.session.username || 'admin'}`,
        inst_os: `${os.platform()} / Node ${process.version}`,
        inst_hostname: os.hostname() || 'doitwifi-node',
        inst_php: `Node ${process.version}`,
        inst_app_ver: `v${APP_VERSION}`,
      });
      const sep = COFFEE_CENTRAL_URL.includes('?') ? '&' : '?';
      const resp = await fetch(`${COFFEE_CENTRAL_URL}${sep}${params.toString()}`, {
        headers: { Accept: 'application/json', 'User-Agent': 'DOiTWiFi-About/2.4-node' },
        signal: AbortSignal.timeout(12000),
      });
      const j = await resp.json();
      if (!j || !j.ok) {
        return res.json({ ok: false, message: (j && j.message) || 'Gagal membuat QRIS di info.kwhotspot.online.' }, 502);
      }
      const qrString = String(j.qr_string || '').trim();
      const qrImage =
        String(j.qr_image || '').trim() ||
        (qrString ? `https://api.qrserver.com/v1/create-qr-code/?size=280x280&margin=8&data=${encodeURIComponent(qrString)}` : '');
      return res.json({
        ok: true,
        token: j.token || '',
        amount: Number(j.amount || 0),
        merchant: j.merchant_name || j.merchant || 'KWHotspot',
        provider: j.provider || 'QRIS',
        qr_string: qrString,
        qr_image: qrImage,
        expires_at: Number(j.expires_at || 0),
      });
    } catch (err) {
      return res.json({ ok: false, message: `Tidak dapat terhubung ke info.kwhotspot.online: ${err.message}` }, 502);
    }
  }

  if (ajax === 'coffee_check') {
    const token = String(req.query.token || req.body?.token || '').trim();
    if (!token) return res.json({ ok: false, paid: false, message: 'Token tidak valid.' }, 400);
    try {
      const sep = COFFEE_CENTRAL_URL.includes('?') ? '&' : '?';
      const resp = await fetch(`${COFFEE_CENTRAL_URL}${sep}action=check&token=${encodeURIComponent(token)}`, {
        headers: { Accept: 'application/json', 'User-Agent': 'DOiTWiFi-About/2.4-node' },
        signal: AbortSignal.timeout(10000),
      });
      const j = await resp.json();
      return res.json({
        ok: Boolean(j && j.ok),
        paid: Boolean(j && (j.paid === true || String(j.status || '').toLowerCase() === 'paid')),
        remaining: typeof j?.remaining === 'number' ? j.remaining : null,
        amount: Number(j?.amount || 0),
        paid_at: j?.paid_at || '',
        message: j?.message || '',
      });
    } catch (err) {
      return res.json({ ok: false, paid: false, message: err.message });
    }
  }

  const mem = process.memoryUsage();
  const danaUrl = 'https://link.dana.id/qr/8u8o9e7';
  const qrDana = `https://quickchart.io/qr?text=${encodeURIComponent(danaUrl)}&size=180&margin=1`;
  const year = new Date().getFullYear();

  const content = `
<div class="container py-4">
  <div class="row justify-content-center">
    <div class="col-md-10 col-lg-9">
      <div class="card about-card">
        <div class="card-body p-4 p-md-5">
          <div class="text-center mb-4">
            <div class="mb-2" style="font-size:48px;">ℹ️</div>
            <h1 class="h2 font-weight-bold mb-1" style="color: #1abc9c;">About DOiTWiFi</h1>
            <p class="text-muted">Management Platform System — v${e(APP_VERSION)} Pro Edition (Node.js ${e(process.version)})</p>
          </div>

          <div class="row">
            <div class="col-lg-7">
              <h5 class="section-title">🚀 Apa itu DOiTWiFi?</h5>
              <p style="font-size: 0.95rem;">
                <strong>DOiTWiFi</strong> (KWHotspot) adalah platform manajemen ISP dan Hotspot mandiri (RT/RW Net) yang dirancang untuk efisiensi operasional MikroTik.
                Edisi <strong>Node.js Alpine</strong> ini ringan dan optimal untuk Container MikroTik RouterOS.
              </p>

              <h5 class="section-title mt-4">🛠️ Teknologi &amp; Fitur</h5>
              <ul class="list-unstyled tech-list" style="font-size: 0.9rem;">
                <li><i class="fas fa-check-circle"></i> <strong>RouterOS API:</strong> Integrasi v6 &amp; v7 real-time.</li>
                <li><i class="fas fa-check-circle"></i> <strong>Monitoring:</strong> Traffic, CPU/RAM &amp; log live.</li>
                <li><i class="fas fa-check-circle"></i> <strong>Billing &amp; QRIS:</strong> Tagihan bulanan, kwitansi &amp; PayHook.</li>
                <li><i class="fas fa-check-circle"></i> <strong>Hotspot &amp; Seller:</strong> Deposit 2 jalur (Telegram + Dashboard ACC).</li>
                <li><i class="fas fa-check-circle"></i> <strong>TR-069 / ACS &amp; NetMap:</strong> Manajemen ONT &amp; peta ODP.</li>
                <li><i class="fas fa-check-circle"></i> <strong>Runtime:</strong> RSS <strong>${formatBytes(mem.rss)}</strong> · Heap ${formatBytes(mem.heapUsed)} · Uptime ${Math.floor(process.uptime())} dtk.</li>
              </ul>
            </div>

            <div class="col-lg-5 text-center mt-4 mt-lg-0">
              <div class="p-3" style="background: rgba(255,255,255,0.03); border-radius: 14px; border: 1px dashed var(--th-border, #30363d);">
                <h6 class="mb-2 text-warning font-weight-bold">☕ Traktir Coffee / Dukung Developer</h6>
                <p class="small text-muted mb-3">QRIS Traktir Coffee diproses otomatis di <code>info.kwhotspot.online</code></p>

                <div id="coffee-qris-box" style="display:none;" class="mb-3">
                  <div class="qr-box mb-2" style="background:#fff;padding:8px;border-radius:12px;display:inline-block;">
                    <img id="coffee-qr-img" src="" alt="QRIS Traktir Coffee" class="img-fluid" style="width:185px;height:185px;">
                  </div>
                  <div id="coffee-amt" class="font-weight-bold" style="font-size:1.2rem;color:#1abc9c;">Rp 0</div>
                  <div id="coffee-status" class="small text-muted mt-1">🔄 Menunggu pembayaran QRIS...</div>
                  <button type="button" class="btn btn-xs btn-outline-secondary mt-2" onclick="startTraktirCoffee()">♻️ Nominal Baru</button>
                </div>

                <div id="coffee-dana-box">
                  <div class="qr-box mb-2">
                    <img src="${qrDana}" alt="QR DANA" class="img-fluid" style="width: 155px; height: 155px; border-radius: 10px;">
                  </div>
                  <p class="mb-0 font-weight-bold">DANA: 081328969125</p>
                  <p class="small text-muted mb-2">A.N: SURATNA</p>
                </div>

                <button type="button" id="btn-traktir-coffee" class="btn btn-sm btn-warning btn-block font-weight-bold mb-2" onclick="startTraktirCoffee()">
                  ☕ Traktir Coffee via QRIS (info.kwhotspot.online)
                </button>
                <a href="${danaUrl}" target="_blank" rel="noopener" class="btn btn-sm btn-outline-primary btn-block">
                  <i class="fas fa-external-link-alt mr-1"></i> Buka Aplikasi DANA
                </a>
              </div>
            </div>
          </div>

          <hr class="my-4">
          <div class="text-center">
            <h5 class="section-title mb-3">👥 Project Collaborators</h5>
            <div class="d-flex flex-wrap justify-content-center">
              <span class="badge badge-info badge-dev p-2 m-1">pnote (Lead Dev)</span>
              <span class="badge badge-secondary badge-dev p-2 m-1">Gemini (Google AI)</span>
              <span class="badge badge-dark badge-dev p-2 m-1">GPT (OpenAI)</span>
            </div>
            <p class="mt-3 small text-muted mb-0">&copy; ${year} <strong>DOiTWiFi</strong> Project · All Rights Reserved.</p>
          </div>
        </div>
      </div>
    </div>
  </div>
</div>
<script>
(function () {
  var coffeeToken = '';
  var coffeeTimer = null;
  window.startTraktirCoffee = function () {
    var btn = document.getElementById('btn-traktir-coffee');
    var st = document.getElementById('coffee-status');
    btn.disabled = true;
    btn.textContent = '⏳ Menghubungi info.kwhotspot.online...';
    clearInterval(coffeeTimer);
    fetch('/simple/admin/about?ajax=coffee_create', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        btn.disabled = false;
        btn.textContent = '☕ Traktir Coffee via QRIS (info.kwhotspot.online)';
        if (!d || !d.ok) {
          Swal.fire('Gagal', (d && d.message) || 'Tidak dapat membuat QRIS Traktir Coffee.', 'error');
          return;
        }
        coffeeToken = d.token;
        document.getElementById('coffee-dana-box').style.display = 'none';
        document.getElementById('coffee-qris-box').style.display = 'block';
        document.getElementById('coffee-qr-img').src = d.qr_image;
        document.getElementById('coffee-amt').textContent = 'Rp ' + Number(d.amount || 0).toLocaleString('id-ID');
        st.textContent = '🔄 Menunggu pembayaran QRIS (' + (d.merchant || 'KWHotspot') + ')...';
        coffeeTimer = setInterval(function () {
          if (!coffeeToken) return;
          fetch('/simple/admin/about?ajax=coffee_check&token=' + encodeURIComponent(coffeeToken), { cache: 'no-store' })
            .then(function (r) { return r.json(); })
            .then(function (c) {
              if (c && c.paid) {
                clearInterval(coffeeTimer);
                st.innerHTML = '<strong style="color:#16a34a;">✅ Terima kasih! Traktir Coffee diterima (' + (c.paid_at || 'Lunas') + ').</strong>';
                Swal.fire('Terima Kasih! ☕', 'Pembayaran Traktir Coffee Anda sudah dikonfirmasi oleh info.kwhotspot.online.', 'success');
              }
            }).catch(function () {});
        }, 4000);
      })
      .catch(function () {
        btn.disabled = false;
        btn.textContent = '☕ Traktir Coffee via QRIS (info.kwhotspot.online)';
        Swal.fire('Gagal', 'Koneksi ke info.kwhotspot.online bermasalah.', 'error');
      });
  };
})();
</script>`;

  res.html(renderLayout(req, { pageTitle: 'About DOiTWiFi', pageCss: ['css/admin-about.css'], content }));
}

function makePhase2Placeholder(title, desc) {
  return (req, res) => {
    if (!requireAdmin(req, res)) return;
    const content = `
<div class="container-fluid py-3">
  <h4 class="font-weight-bold mb-3">${e(title)}</h4>
  <div class="card shadow-sm"><div class="card-body">
    <p class="mb-2">${e(desc)}</p>
    <span class="badge badge-info">Dijadwalkan pada Phase 2 Konversi Node.js</span>
  </div></div>
</div>`;
    res.html(renderLayout(req, { pageTitle: title, content }));
  };
}

function registerAdminCoreRoutes(router) {
  router.all('/simple/admin', renderAdminHome);
  router.all('/simple/admin/settings', renderAdminSettings);
  router.all('/simple/admin/agenda', handleAdminAgenda);
  router.all('/simple/admin/income', handleAdminIncome);
  router.all('/simple/admin/about', handleAdminAbout);
}

module.exports = { registerAdminCoreRoutes };
