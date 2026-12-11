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
const { parseMikrotikIncomeScripts, getOrderSqliteIncomeFallback } = require('./rpc');
const { makeDynamicQris } = require('../lib/qris');
const { loadTelegramConfig, ensureWebhookSecret } = require('../lib/telegram');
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
  window.addEventListener('doit:agenda-live', function (ev) {
    var d = ev && ev.detail;
    if (!d || !d.ok || !d.summary) return;
    var s = d.summary;
    var p = document.getElementById('home-psb-cnt'), t = document.getElementById('home-trb-cnt'), dep = document.getElementById('home-dep-cnt');
    if (p) p.textContent = String(s.psb_open || 0);
    if (t) t.textContent = String(s.trouble_open || 0);
    if (dep) dep.textContent = String(s.deposit_open || 0);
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
  const webhookUrl = `${req.origin}/simple/bot/webhook`;
  const payhookUrl = `${req.origin}/shop/webhook.php`;
  const tagihanUrl = `${req.origin}/Tagihan/index.php${router.slug ? `?r=${encodeURIComponent(router.slug)}` : ''}`;

  const content = `
<header class="pro-topbar">
  <div><h2>⚙️ Pengaturan Umum</h2><div class="pro-sub">Konfigurasi MikroTik RouterOS API, Telegram Bot, Webhook &amp; Akun Admin</div></div>
  <div class="pro-actions">
    <span class="badge px-3 py-2" style="background:var(--th-card2);color:var(--th-text);border:1px solid var(--th-border);"><span id="conn-dot" class="conn-dot"></span> <span id="conn-text">Siap</span></span>
    <span id="clock" class="badge px-3 py-2" style="background:var(--th-card2);color:var(--th-text);border:1px solid var(--th-border);">--:--:-- WIB</span>
  </div>
</header>
<div class="pro-wrap">

  <div class="row">
    <div class="col-lg-6 mb-3">
      <div class="card shadow-sm h-100">
        <div class="card-header d-flex justify-content-between align-items-center">
          <strong>🛰️ Koneksi MikroTik RouterOS API</strong>
          <span id="ipScopeBadge" class="badge badge-info">API</span>
        </div>
        <div class="card-body">
          <form id="formMikrotik" data-id="${Number(router.id || 0)}">
            <input type="hidden" name="id" value="${Number(router.id || 0)}">
            <div class="form-row">
              <div class="form-group col-md-8">
                <label class="small">IP / Host MikroTik</label>
                <input type="text" class="form-control form-control-sm" id="ipmik" name="host" value="${e(router.host || '')}" placeholder="192.168.45.252">
              </div>
              <div class="form-group col-md-4">
                <label class="small">Port API</label>
                <input type="number" class="form-control form-control-sm" name="port" value="${Number(router.port || 8728)}">
              </div>
            </div>
            <div class="form-row">
              <div class="form-group col-md-6">
                <label class="small">Username API</label>
                <input type="text" class="form-control form-control-sm" name="username" value="${e(router.username || '')}">
              </div>
              <div class="form-group col-md-6">
                <label class="small">Password API (kosongkan jika tetap)</label>
                <div class="input-group input-group-sm">
                  <input type="password" class="form-control" id="passmik" name="password" placeholder="••••••••">
                  <div class="input-group-append"><button type="button" class="btn btn-outline-secondary" onclick="togglePass()">👁️</button></div>
                </div>
              </div>
            </div>
            <div class="form-row">
              <div class="form-group col-md-6">
                <label class="small">Brand / Hotspot DNS (mis. DOiT@WiFi)</label>
                <input type="text" class="form-control form-control-sm" name="hotspot_dns" value="${e(router.hotspot_dns || '')}">
              </div>
              <div class="form-group col-md-6">
                <label class="small">DNS Login Hotspot (mt_dns)</label>
                <input type="text" class="form-control form-control-sm" name="mt_dns" value="${e(router.mt_dns || '')}" placeholder="hotspot.local">
              </div>
            </div>
            <div class="form-row">
              <div class="form-group col-md-6">
                <label class="small">Parent Simple Queue</label>
                <input type="text" class="form-control form-control-sm" name="queue_parent" value="${e(router.queue_parent || '3.PPPOE-STATIC')}">
              </div>
              <div class="form-group col-md-6">
                <label class="small">Default Hotspot Profile</label>
                <input type="text" class="form-control form-control-sm" name="hotspot_profile" value="${e(router.hotspot_profile || '')}">
              </div>
            </div>
            <div class="form-row">
              <div class="form-group col-md-6">
                <label class="small">WA Admin (628xxx)</label>
                <input type="text" class="form-control form-control-sm" name="wa_admin" value="${e(router.wa_admin || '')}">
              </div>
              <div class="form-group col-md-6">
                <label class="small">ACS URL (GenieACS)</label>
                <input type="text" class="form-control form-control-sm" name="acs_url" value="${e(router.acs_url || '')}" placeholder="http://192.168.x.x:3000">
              </div>
            </div>
            <div class="d-flex flex-wrap" style="gap:6px;">
              <button type="submit" class="btn btn-primary btn-sm">💾 Simpan MikroTik</button>
              <button type="button" id="pingBtn" class="btn btn-outline-info btn-sm">📶 Ping</button>
              <button type="button" id="testKirimBtn" class="btn btn-outline-success btn-sm">🧪 Test API</button>
            </div>
          </form>
        </div>
      </div>
    </div>

    <div class="col-lg-6 mb-3">
      <div class="card shadow-sm mb-3">
        <div class="card-header d-flex justify-content-between align-items-center">
          <strong>🤖 Telegram Bot &amp; Notifikasi</strong>
          <span id="botModeBadge" class="badge badge-primary">${e(s.telegram_bot_mode === 'polling' ? 'Long-Polling' : 'Webhook')}</span>
        </div>
        <div class="card-body">
          <form id="formTelegram">
            <div class="form-group">
              <label class="small">Bot Token (@BotFather)</label>
              <input type="text" class="form-control form-control-sm" id="teletoken" name="teletoken" value="${e(tg.token)}">
            </div>
            <div class="form-row">
              <div class="form-group col-md-6">
                <label class="small">Admin Chat ID</label>
                <input type="text" class="form-control form-control-sm" id="telechatid" name="chat_id" value="${e(tg.chatId)}">
              </div>
              <div class="form-group col-md-6">
                <label class="small">Telegram API URL</label>
                <input type="text" class="form-control form-control-sm" id="teleapiurl" name="telegram_api_url" value="${e(tg.apiUrl)}">
              </div>
            </div>
            <div class="form-group">
              <label class="small">Webhook URL (HTTPS untuk mode Webhook)</label>
              <input type="text" class="form-control form-control-sm" id="botWebhookUrl" name="webhook_url" value="${e(webhookUrl)}">
            </div>
            <div class="d-flex flex-wrap" style="gap:6px;">
              <button type="submit" class="btn btn-primary btn-sm">💾 Simpan</button>
              <button type="button" class="btn btn-outline-success btn-sm" onclick="testTelegram()">📨 Test</button>
              <button type="button" class="btn btn-outline-info btn-sm" onclick="setBotWebhook()">🔗 Set Webhook</button>
              <button type="button" class="btn btn-outline-warning btn-sm" onclick="disableBotWebhook()">🔄 Mode Polling</button>
              <button type="button" class="btn btn-outline-secondary btn-sm" onclick="checkBotStatus()">ℹ️ Status</button>
            </div>
          </form>
        </div>
      </div>

      <div class="card shadow-sm mb-3">
        <div class="card-header"><strong>🔐 Ubah Akun Admin</strong></div>
        <div class="card-body">
          <form id="formAdmin" class="form-row align-items-end">
            <div class="form-group col-md-5 mb-2">
              <label class="small">Username</label>
              <input type="text" class="form-control form-control-sm" name="adminuser" value="${e(req.session.username || 'admin')}">
            </div>
            <div class="form-group col-md-5 mb-2">
              <label class="small">Password Baru</label>
              <input type="password" class="form-control form-control-sm" name="adminpass" placeholder="Min. 4 karakter">
            </div>
            <div class="form-group col-md-2 mb-2">
              <button type="submit" class="btn btn-warning btn-sm btn-block">Simpan</button>
            </div>
          </form>
        </div>
      </div>

      <div class="card shadow-sm">
        <div class="card-header"><strong>🔗 Link Layanan Router (Tagihan, Hotspot &amp; Error)</strong></div>
        <div class="card-body small">
          <div class="mb-2">🧾 Portal Tagihan: <code>${e(tagihanUrl)}</code> <button class="btn btn-xs btn-outline-primary py-0 px-1" onclick="copyLinkText(${JSON.stringify(tagihanUrl)},'URL disalin!')">Salin</button> <a class="btn btn-xs btn-outline-secondary py-0 px-1" href="${e(tagihanUrl)}" target="_blank">↗</a></div>
          <div class="mb-2">📶 Hotspot login.html: <code>${e(`${req.origin}/hotspot/login.php${router.slug ? '?r=' + encodeURIComponent(router.slug) : ''}`)}</code> <a class="btn btn-xs btn-success py-0 px-2" href="/hotspot/login.php${router.slug ? '?r=' + encodeURIComponent(router.slug) + '&dl=1' : '?dl=1'}">⬇️ login.html</a> <a class="btn btn-xs btn-outline-success py-0 px-1" href="/hotspot/login.php${router.slug ? '?r=' + encodeURIComponent(router.slug) : ''}" target="_blank">👁️</a></div>
          <div class="mb-2">🛡️ Web Proxy error.html: <code>${e(`${req.origin}/error.php${router.slug ? '?r=' + encodeURIComponent(router.slug) : ''}`)}</code> <a class="btn btn-xs btn-warning py-0 px-2" href="/error.php${router.slug ? '?r=' + encodeURIComponent(router.slug) + '&dl=1' : '?dl=1'}">⬇️ error.html</a> <a class="btn btn-xs btn-outline-dark py-0 px-1" href="/error.php${router.slug ? '?r=' + encodeURIComponent(router.slug) : ''}" target="_blank">👁️</a></div>
          <div class="mb-2">💳 PayHook Webhook: <code>${e(payhookUrl)}</code> <button class="btn btn-xs btn-outline-secondary py-0 px-1" onclick="copyLinkText(${JSON.stringify(payhookUrl)},'URL disalin!')">Salin</button></div>
          <div>🤖 Telegram Webhook Secret: <code>${e(ensureWebhookSecret().slice(0, 12))}...</code></div>
        </div>
      </div>
    </div>
  </div>
</div>`;

  const extraScripts = `
<script>window.ADMIN_SETTINGS_CFG = { apiMt: '/simple/rpc/mikrotik' };</script>
<script src="/assets/backend/js/admin-settings.js"></script>`;

  res.html(renderLayout(req, {
    pageTitle: 'Pengaturan Umum',
    pageCss: ['css/admin-settings.css'],
    content,
    extraScripts,
  }));
}

// ==================== 3. AGENDA & DEPOSIT (/simple/admin/agenda) ====================

function handleAdminAgenda(req, res) {
  if (!requireAdmin(req, res, req.query.ajax === 'live' || req.method === 'POST')) return;
  const router = store.resolveActiveRouter(req);
  const rid = Number(router.id || 0);

  if (req.query.ajax === 'live') {
    const summary = store.agendaSummaryCounts(rid);
    const recent = store.agendaListTickets({ status: 'aktif', routerId: rid, limit: 15 });
    const latestId = recent.reduce((m, r) => Math.max(m, Number(r.id || 0)), 0);
    return res.json({ ok: true, summary, latest_id: latestId, recent });
  }

  if (req.method === 'POST') {
    const act = String(req.body.act || req.body.action || '').trim();
    const id = Number(req.body.id || 0);
    const returnToHome = String(req.body.return_to || '') === 'home';
    const db = store.app();

    const finish = (ok, msg) => {
      if (returnToHome) {
        req.session[ok ? 'agenda_flash_ok' : 'agenda_flash_err'] = msg;
        return res.redirect('/simple/admin');
      }
      return res.json(ok ? { ok: true, message: msg } : { ok: false, error: msg }, ok ? 200 : 400);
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
      const t = db.prepare('SELECT * FROM agenda_tickets WHERE id=?').get(id);
      if (!t || t.status === 'selesai') return finish(false, 'Tiket tidak valid atau sudah selesai.');
      const seller = store.findUserByUsername(t.customer_name);
      const amt = Number(t.package_amount || 0);
      if (seller && amt > 0) {
        const newBal = Number(seller.balance || 0) + amt;
        db.prepare('UPDATE users SET balance=? WHERE id=?').run(newBal, seller.id);
        db.prepare(
          'INSERT INTO topup_logs (user_id, seller_name, amount, balance_after, message, is_read, created_at) VALUES (?,?,?,?,?,0,?)'
        ).run(seller.id, seller.username, amt, newBal, `Deposit Manual ACC (${t.ticket_no})`, nowDateTime());
      }
      db.prepare("UPDATE agenda_tickets SET status='selesai', updated_at=? WHERE id=?").run(nowDateTime(), id);
      return finish(true, 'Deposit disetujui & saldo seller ditambahkan.');
    }

    if (act === 'reject_deposit' && id > 0) {
      db.prepare("UPDATE agenda_tickets SET status='batal', updated_at=? WHERE id=?").run(nowDateTime(), id);
      return finish(true, 'Permintaan deposit ditolak.');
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

async function handleAdminIncome(req, res) {
  if (!requireAdmin(req, res)) return;
  const router = store.resolveActiveRouter(req);
  let mtInc = { incomeToday: 0, incomeMonth: 0, countToday: 0, countMonth: 0 };
  const api = await store.connectRouter(router, 4000);
  if (api) {
    try {
      const scripts = await api.comm('/system/script/print');
      mtInc = parseMikrotikIncomeScripts(scripts);
    } finally {
      api.disconnect();
    }
  }
  const ordInc = getOrderSqliteIncomeFallback();
  const paidOrders = store
    .orders()
    .prepare("SELECT * FROM orders WHERE LOWER(status)='paid' ORDER BY paid_at DESC LIMIT 80")
    .all();

  const trs = paidOrders.length
    ? paidOrders
        .map(
          (o) => `<tr>
        <td>${e(formatDateTime(o.paid_at || o.created_at))}</td>
        <td><code>${e(o.order_id)}</code></td>
        <td>${e(String(o.kind || '').toUpperCase())}</td>
        <td>${e(o.client_name || '-')}</td>
        <td class="font-weight-bold text-success">Rp ${formatNumber(o.paid_amount || o.total)}</td>
        <td><code>${e(o.voucher || '-')}</code></td>
      </tr>`
        )
        .join('')
    : '<tr><td colspan="6" class="text-center text-muted py-4">Belum ada transaksi lunas di order.sqlite.</td></tr>';

  const content = `
<header class="pro-topbar">
  <div><h2>🎟️ Laporan Pendapatan (${e(nowMonth())})</h2><div class="pro-sub">Ringkasan pemasukan dari QRIS otomatis &amp; pencatatan script MikroTik</div></div>
</header>
<div class="pro-wrap">
  <div class="pro-kpis">
    <div class="pro-kpi accent-green"><div class="pro-kpi-lbl">QRIS Hari Ini</div><div class="pro-kpi-val">Rp ${formatNumber(ordInc.incomeToday)}</div><div class="pro-kpi-sub">${ordInc.countToday} transaksi</div></div>
    <div class="pro-kpi accent-blue"><div class="pro-kpi-lbl">QRIS Bulan Ini</div><div class="pro-kpi-val">Rp ${formatNumber(ordInc.incomeMonth)}</div><div class="pro-kpi-sub">${ordInc.countMonth} transaksi</div></div>
    <div class="pro-kpi accent-violet"><div class="pro-kpi-lbl">MikroTik Hari Ini</div><div class="pro-kpi-val">Rp ${formatNumber(mtInc.incomeToday)}</div><div class="pro-kpi-sub">${mtInc.countToday} log script</div></div>
    <div class="pro-kpi accent-amber"><div class="pro-kpi-lbl">MikroTik Bulan Ini</div><div class="pro-kpi-val">Rp ${formatNumber(mtInc.incomeMonth)}</div><div class="pro-kpi-sub">${mtInc.countMonth} log script</div></div>
  </div>
  <div class="card">
    <div class="card-header">Transaksi Lunas Terbaru</div>
    <div class="table-responsive">
      <table class="table table-hover">
        <thead><tr><th>Waktu Lunas</th><th>Order ID</th><th>Jenis</th><th>Pelanggan</th><th>Nominal</th><th>Voucher/Info</th></tr></thead>
        <tbody>${trs}</tbody>
      </table>
    </div>
  </div>
</div>`;

  res.html(renderLayout(req, { pageTitle: 'Laporan Income', pageCss: ['css/income-report.css'], content }));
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

// ==================== 12. ABOUT & PHASE-2 PLACEHOLDERS ====================

function handleAdminAbout(req, res) {
  if (!requireAdmin(req, res)) return;
  const mem = process.memoryUsage();
  const content = `
<header class="pro-topbar">
  <div><h2>🚀 Tentang DOiTWiFi Node.js</h2><div class="pro-sub">Informasi versi container, penggunaan memori &amp; daftar fitur aktif</div></div>
</header>
<div class="pro-wrap">
  <div class="card" style="max-width:720px;"><div class="card-body">
    <table class="table table-sm mb-0">
      <tr><th>Versi</th><td><code>v${APP_VERSION}</code></td></tr>
      <tr><th>Runtime</th><td>Node.js <code>${e(process.version)}</code> (Built-in SQLite3, Zero-Bloat)</td></tr>
      <tr><th>Memori RSS</th><td><strong>${formatBytes(mem.rss)}</strong> (Heap: ${formatBytes(mem.heapUsed)})</td></tr>
      <tr><th>Uptime Proses</th><td>${Math.floor(process.uptime())} detik</td></tr>
      <tr><th>Phase 1 (Aktif)</th><td>Auth, Dashboard, Settings, Tagihan/Shop QRIS, PayHook Webhook, PPP Redeem, Hotspot, PPPoE, Static/AP, ACS, Income, Billing, HMAC Invoice, Orders, Sellers, Agenda/Deposit, Telegram Bot</td></tr>
      <tr><th>Phase 2 (Aktif)</th><td>Teknisi Dashboard &amp; API, NetMap/ODP Leaflet + Live MikroTik Status, Media &amp; Banner Editor, Multi-Router &amp; Admin Tenant CRUD, Backup &amp; Restore SQLite</td></tr>
    </table>
  </div></div>
</div>`;
  res.html(renderLayout(req, { pageTitle: 'Tentang Sistem', content }));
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
