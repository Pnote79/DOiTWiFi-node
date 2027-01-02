'use strict';

/**
 * Exact Node.js port of simple/partials/layout.php
 * Reuses 100% of assets/backend/css/panel.css, themes.css, js/panel.js, js/theme.js.
 */

const store = require('../lib/db');
const { e, splitDnsBrand, APP_VERSION } = require('../lib/utils');

const DEFAULT_FAVICON =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%230f172a'/%3E%3Cpath d='M18 28a20 20 0 0 1 28 0M24 36a12 12 0 0 1 16 0' stroke='%2338bdf8' stroke-width='4.5' stroke-linecap='round' fill='none'/%3E%3Ccircle cx='32' cy='45' r='4' fill='%2322c55e'/%3E%3C/svg%3E";

module.exports = function renderLayout(req, {
  pageTitle = 'Panel',
  pageCss = [],
  extraHead = '',
  bodyClass = '',
  content = '',
  extraScripts = '',
}) {
  const router = store.resolveActiveRouter(req);
  const brand = splitDnsBrand(router.hotspot_dns || router.name || 'DOiT@WiFi');
  const username = String(req.session?.username || 'ADMIN').toUpperCase();
  const isSuperAdmin = Number(req.session?.is_superadmin || 0) === 1;
  const activeRid = Number(router.id || 0);
  const allRouters = isSuperAdmin ? store.listRouters() : [];
  const sidebarRouterCsrf = isSuperAdmin ? req.ensureCsrf('sidebar_router_csrf') : '';
  const agendaOpen = store.agendaSummaryCounts(activeRid).open_total || 0;
  const faviconUrl = store.getSetting('media_favicon', '') || DEFAULT_FAVICON;
  const brandLogoUrl = store.getSetting('media_logo', '');

  const cssList = Array.isArray(pageCss) ? pageCss : pageCss ? [pageCss] : [];
  const cssTags = cssList
    .map((c) => `<link rel="stylesheet" href="/assets/backend/${e(String(c).replace(/^\/+/, ''))}">`)
    .join('\n    ');

  let routerSwitcher = '';
  if (isSuperAdmin && allRouters.length > 1) {
    const opts = allRouters
      .map((sr) => {
        const lbl = String(sr.hotspot_dns || sr.name || `Router #${sr.id}`).replace(/@/g, '');
        return `<option value="${sr.id}" ${Number(sr.id) === activeRid ? 'selected' : ''}>🛰️ ${e(lbl)}</option>`;
      })
      .join('');
    routerSwitcher = `<div class="mt-2 px-1">
      <select id="sidebar-router-switcher" class="form-control form-control-sm"
              style="background:#1e293b;color:#f8fafc;border:1px solid rgba(148,163,184,.35);font-size:11.5px;font-weight:700;border-radius:8px;height:30px;">
        ${opts}
      </select>
    </div>`;
  } else if (activeRid > 0) {
    routerSwitcher = `<div class="mt-1">
      <span class="badge badge-dark" style="font-size:10px;border:1px solid rgba(148,163,184,.25);">🛰️ ${e(router.name || brand.brandName)}</span>
    </div>`;
  }

  return `<!DOCTYPE html>
<html lang="id">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${e(brand.brandName)} - ${e(pageTitle)}</title>
    <link rel="icon" href="${e(faviconUrl)}">
    <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/bootstrap@4.6.2/dist/css/bootstrap.min.css">
    <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/5.15.4/css/all.min.css">
    <link rel="stylesheet" href="/assets/backend/css/panel.css">
    <link rel="stylesheet" href="/assets/backend/css/pro-ui.css">
    ${cssTags}
    <link rel="stylesheet" href="/assets/backend/css/themes.css">
    <script src="/assets/backend/js/theme.js"></script>
    ${extraHead ? `<style>${extraHead}</style>` : ''}
</head>
<body class="${e(bodyClass)}">

<button id="sidebarToggle" title="Menu">☰</button>

<div id="sidebar-wrapper">
    <div class="sidebar-header">
        <div class="text-center p-4">
            ${brandLogoUrl
              ? `<img src="${e(brandLogoUrl)}" alt="${e(brand.brandName)}" style="width:46px;height:46px;object-fit:contain;border-radius:10px;">`
              : `<svg xmlns="http://www.w3.org/2000/svg" width="35" height="35" fill="#1abc9c" viewBox="0 0 16 16">
                <path d="M5.525 3.025a3.5 3.5 0 0 1 4.95 0 .5.5 0 1 0 .707-.707 4.5 4.5 0 0 0-6.364 0 .5.5 0 0 0 .707.707Z"/>
                <path d="M8 7a1 1 0 1 1 0 2 1 1 0 0 1 0-2Z"/>
                <path d="M0 13a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H1a1 1 0 0 1-1-1v-2Z"/>
            </svg>`}
            <div class="mt-2 h5">
                <span style="font-weight:bold; color:#e74c3c;">${e(brand.dn)}</span><span style="font-weight:bold; color:#f1c40f;">${e(brand.ns)}</span>
            </div>
            <small id="timeDiv" class="d-block text-muted" style="font-size:10px"></small>
            ${routerSwitcher}
        </div>
    </div>

    <div class="sidebar-nav-container">
        <ul class="nav flex-column">
            <li class="nav-item"><a class="nav-link" href="/simple/admin">🏠 Dashboard</a></li>
            <li class="nav-item">
                <a class="nav-link d-flex align-items-center justify-content-between" href="/simple/admin/agenda">
                    <span>📋 Agenda &amp; Deposit</span>
                    <span id="sidebar-agenda-badge" class="badge badge-danger badge-pill" style="${agendaOpen > 0 ? '' : 'display:none;'}">${agendaOpen}</span>
                </a>
            </li>
            <li class="nav-item"><a class="nav-link" href="/simple/admin/map">🗺️ Peta Jaringan &amp; ODP</a></li>
            <li class="nav-item">
                <a class="nav-link" href="#incomeSub" data-toggle="collapse">🎟️ Pendapatan <span class="float-right small">▾</span></a>
                <div class="collapse" id="incomeSub">
                    <a class="nav-link" href="/simple/admin/income">Laporan Income</a>
                    <a class="nav-link" href="/simple/admin/billing">Tagihan Bulanan</a>
                    <a class="nav-link" href="/simple/invoice?settings=1">🎨 Tema Invoice &amp; Voucher</a>
                </div>
            </li>
            <li class="nav-item">
                <a class="nav-link" href="#hotspotSub" data-toggle="collapse">📡 Hotspot <span class="float-right small">▾</span></a>
                <div class="collapse" id="hotspotSub">
                    <a class="nav-link" href="/simple/admin/hotspot/active">User Aktif</a>
                    <a class="nav-link" href="/simple/admin/hotspot/profiles">Profil Paket</a>
                    <a class="nav-link" href="/simple/admin/hotspot/users">Hotspot User</a>
                    <a class="nav-link" href="/simple/admin/hotspot/hosts">Hotspot Host</a>
                    <a class="nav-link" href="/simple/admin/hotspot/bindings">IP Binding</a>
                    <a class="nav-link" href="/simple/seller">📜 Generate Voucher</a>
                </div>
            </li>
            <li class="nav-item">
                <a class="nav-link" href="#clientSub" data-toggle="collapse">👤 Client <span class="float-right small">▾</span></a>
                <div class="collapse" id="clientSub">
                    <a class="nav-link" href="/simple/admin/pppoe">PPPoE Secrets</a>
                    <a class="nav-link" href="/simple/admin/static">Static / AP</a>
                    <a class="nav-link" href="/simple/admin/acs">ACS Management</a>
                    <a class="nav-link" href="/simple/admin/radius">🔐 RadiusSqlite3</a>
                </div>
            </li>
            <li class="nav-item">
                <a class="nav-link" href="#paymentSub" data-toggle="collapse">📜 Payment <span class="float-right small">▾</span></a>
                <div class="collapse" id="paymentSub">
                    <a class="nav-link" href="/simple/admin/orders">Order</a>
                    <a class="nav-link" href="/simple/admin/gateway">Payment Gateway</a>
                    <a class="nav-link" href="/simple/admin/qris">📷 QRIS Converter</a>
                </div>
            </li>
            <li class="nav-item"><a class="nav-link" href="/simple/admin/sellers">📋 Seller</a></li>
            <li class="nav-item"><a class="nav-link" href="/simple/admin/teknisi">🛠️ Teknisi</a></li>
            <li class="nav-item">
                <a class="nav-link d-flex align-items-center justify-content-between" href="#settingSub" data-toggle="collapse">
                    <span>⚙️ Settings <span id="sidebar-setting-update-badge" class="badge badge-danger badge-pill ml-1" style="display:none;font-size:9.5px;">NEW</span></span><span class="small">▾</span>
                </a>
                <div class="collapse" id="settingSub">
                    <a class="nav-link" href="/simple/admin/settings">Pengaturan Umum</a>
                    <a class="nav-link" href="/simple/admin/wa-gateway">💬 WA Gateway</a>
                    ${isSuperAdmin ? '<a class="nav-link" href="/simple/admin/routers">Router &amp; Admin</a>' : ''}
                    <a class="nav-link" href="/simple/admin/media">Media &amp; Banner</a>
                    ${isSuperAdmin ? '<a class="nav-link" href="/simple/admin/backup">Backup &amp; Restore</a>' : ''}
                    ${isSuperAdmin ? '<a class="nav-link d-flex align-items-center justify-content-between" href="/simple/admin/update"><span>🔄 Pembaruan Sistem</span><span id="sidebar-update-badge" class="badge badge-danger badge-pill" style="display:none;font-size:9.5px;">NEW</span></a>' : ''}
                </div>
            </li>
        </ul>
    </div>

    <div class="sidebar-footer">
        <ul class="nav flex-column mb-2">
            <li class="nav-item">
                <a class="nav-link px-0 d-flex align-items-center justify-content-between" href="/simple/admin/about">
                    <span>🚀 DOiTWiFi</span>
                    <span class="badge badge-secondary" style="font-size:10px;opacity:.85;">v${APP_VERSION}</span>
                </a>
            </li>
        </ul>
        <div class="mb-2 px-1 d-flex align-items-center justify-content-between" style="gap:6px;">
            <div>
                <small class="text-muted d-block" style="font-size:10.5px;">LOGGED IN AS:</small>
                <strong style="color:#1abc9c;font-size:13.5px;">${e(username)}</strong>
            </div>
            <div data-theme-mount></div>
        </div>
        <button onclick="logOut()" class="btn btn-block btn-outline-warning btn-sm" style="border-radius: 8px;">🚪 Logout</button>
    </div>
</div>

<div id="main-content">
<script src="https://code.jquery.com/jquery-3.6.0.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/bootstrap@4.6.2/dist/js/bootstrap.bundle.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/sweetalert2@11"></script>
<script>
window.DOIT_LOGOUT_URL = "/simple/logout";
window.DOIT_AGENDA_URL = "/simple/admin/agenda";
window.DOIT_ROUTER_ID  = ${activeRid};
window.DOIT_SW_URL     = "/sw-notif.js";
window.DOIT_APP_ICON   = "${DEFAULT_FAVICON}";
window.DOIT_UPDATE_URL = ${isSuperAdmin ? '"/simple/admin/update"' : 'null'};
window.DOIT_BACKUP_URL = ${isSuperAdmin ? '"/simple/admin/backup"' : 'null'};
${
  isSuperAdmin && sidebarRouterCsrf
    ? `(function () {
    var sw = document.getElementById('sidebar-router-switcher');
    if (!sw) return;
    sw.addEventListener('change', function () {
        var fd = new FormData();
        fd.append('ajax', 'switch');
        fd.append('csrf', ${JSON.stringify(sidebarRouterCsrf)});
        fd.append('router_id', sw.value);
        sw.disabled = true;
        fetch('/simple/admin/routers', { method: 'POST', body: fd, cache: 'no-store' })
            .then(function (r) { return r.json(); })
            .then(function (d) { if (d && d.ok) location.reload(); else { alert((d && d.message) || 'Gagal mengganti router.'); sw.disabled = false; } })
            .catch(function () { sw.disabled = false; });
    });
})();`
    : ''
}
</script>
<script src="/assets/backend/js/panel.js" defer></script>

${content}

</div>
${extraScripts}
</body>
</html>`;
};
