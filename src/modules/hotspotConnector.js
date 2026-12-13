'use strict';

/**
 * Dynamic MikroTik Connector Generators (Exact parity with PHP hotspot/login.php & error.php):
 *  - GET /hotspot/login.php?r=<slug>[&dl=1]  -> Preview or Download standalone MikroTik Hotspot login.html
 *  - GET /hotspot/download.zip?r=<slug>      -> Download full MikroTik hotspot/ folder as ZIP (pre-configured for router slug)
 *  - GET /error.php?r=<slug>[&dl=1]          -> Preview or Download MikroTik Web Proxy error.html (<3 KB, 0 '$' chars)
 *
 * Also aliased at /hotspot/connect/login.html, /hotspot/connect/error.html & /hotspot/hotspot.zip for direct download.
 */

const fs = require('node:fs');
const path = require('node:path');
const store = require('../lib/db');
const { buildZipBuffer } = require('../lib/backupEngine');
const { e, splitDnsBrand, normalizeWa62 } = require('../lib/utils');

const HOTSPOT_PUBLIC_DIR = path.resolve(__dirname, '..', '..', 'public', 'hotspot');

function resolveConnectorRouter(req) {
  const slug = String(req.query.r || req.query.slug || '').trim();
  const rid = Number(req.query.router || req.query.router_id || 0);
  if (slug) {
    const found = store.findRouterBySlug(slug);
    if (found) return found;
  }
  if (rid > 0) {
    const found = store.findRouterById(rid);
    if (found) return found;
  }
  return store.resolveActiveRouter(req);
}

function routerConnectorMeta(req, router) {
  const slug = String(router?.slug || '').trim();
  const rid = Number(router?.id || 0);
  const brandRaw = String(router?.hotspot_dns || router?.name || 'DOiT@WiFi').trim();
  const brand = splitDnsBrand(brandRaw);
  const mtDns = String(router?.mt_dns || '').trim() || 'hotspot.local';

  const origin = String(req.origin || 'http://192.168.45.252:8000').replace(/\/+$/, '');
  const qsRouter = slug ? `r=${encodeURIComponent(slug)}` : rid > 0 ? `router=${rid}` : '';
  const apiBase = `${origin}/shop/api.php${qsRouter ? `?${qsRouter}` : ''}`;
  const portalUrl = `${origin}/Tagihan/index.php${qsRouter ? `?${qsRouter}` : ''}`;
  const loginUrl = `${origin}/hotspot/login.php${qsRouter ? `?${qsRouter}` : ''}`;
  const errorUrl = `${origin}/error.php${qsRouter ? `?${qsRouter}` : ''}`;

  let waDigits = normalizeWa62(router?.wa_admin || store.getSetting('wa_admin', '') || '6288216096137');
  if (!waDigits) waDigits = '6288216096137';
  const waDisplay = waDigits.startsWith('62') ? '0' + waDigits.slice(2) : waDigits;

  return {
    slug,
    rid,
    b1: brand.dn || 'DOiT',
    b2: brand.ns || 'WiFi',
    brandPlain: brand.brandName || 'DOiTWiFi',
    mtDns,
    origin,
    apiBase,
    portalUrl,
    loginUrl,
    errorUrl,
    waDigits,
    waDisplay,
  };
}

// ==================== 1. GENERATOR LOGIN.HTML (/hotspot/login.php) ====================

function buildLoginHtml(meta, isDownload) {
  const mtFormAction = isDownload ? '$(link-login-only)' : `http://${meta.mtDns}/login`;
  const mtDstVal = isDownload ? '$(link-orig)' : '';
  const mtErrorBlock = isDownload
    ? '$(if error)\n<div class="hs-err" id="infoError">$(error)</div>\n$(endif)'
    : '';
  const mtChapBlock = isDownload
    ? `$(if chap-id)
<form name="sendin" action="$(link-login-only)" method="post" style="display:none">
  <input type="hidden" name="username" />
  <input type="hidden" name="password" />
  <input type="hidden" name="dst" value="$(link-orig)" />
  <input type="hidden" name="popup" value="false" />
</form>
<script type="text/javascript" src="md5.js"></script>
<script type="text/javascript">
function doChapLogin() {
  if (typeof hexMD5 !== 'function' || !document.forms['sendin']) return true;
  document.sendin.username.value = document.login.username.value;
  document.sendin.password.value = hexMD5('$(chap-id)' + document.login.password.value + '$(chap-challenge)');
  document.sendin.submit();
  return false;
}
</script>
$(endif)`
    : '';

  return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#0f172a">
<title>Login Hotspot — ${e(meta.brandPlain)}</title>
<style>
*,*::before,*::after{box-sizing:border-box}
body{margin:0;min-height:100vh;padding:16px 12px 28px;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:radial-gradient(circle at 12% 10%,rgba(37,99,235,.22),transparent 42%),linear-gradient(160deg,#0f172a 0%,#1e293b 100%);color:#0f172a;display:flex;align-items:flex-start;justify-content:center}
.wrap{width:100%;max-width:440px;background:#fff;border-radius:20px;overflow:hidden;box-shadow:0 24px 54px rgba(0,0,0,.42)}
.hd{background:linear-gradient(135deg,#0f172a 0%,#1e3a8a 60%,#2563eb 100%);color:#fff;padding:20px 18px 18px;text-align:center}
.brand{font-size:26px;font-weight:900;letter-spacing:-.4px;line-height:1.1}
.brand .a{color:#ff5b36}
.brand .b{color:#facc15}
.sub{font-size:12px;color:rgba(241,245,249,.88);margin-top:4px}
.bd{padding:18px 16px 20px}
.tabs{display:grid;grid-template-columns:1fr 1fr;gap:6px;background:#f1f5f9;padding:4px;border-radius:12px;margin-bottom:14px}
.tab{border:0;background:transparent;padding:9px 8px;border-radius:9px;font-size:12.5px;font-weight:800;color:#475569;cursor:pointer}
.tab.active{background:#fff;color:#1d4ed8;box-shadow:0 2px 8px rgba(15,23,42,.1)}
.fg{margin-bottom:10px}
.fg label{display:block;font-size:11.5px;font-weight:700;color:#334155;margin-bottom:4px}
.fg input,.fg select{width:100%;padding:11px 12px;border:1.5px solid #cbd5e1;border-radius:11px;font-size:14px;outline:none;background:#f8fafc;color:#0f172a}
.fg input:focus,.fg select:focus{border-color:#2563eb;background:#fff}
.btn{display:flex;align-items:center;justify-content:center;gap:6px;width:100%;padding:12px 14px;border:0;border-radius:11px;font-size:14px;font-weight:800;cursor:pointer;text-decoration:none}
.btn-pri{background:linear-gradient(135deg,#2563eb,#0ea5e9);color:#fff;box-shadow:0 8px 18px -8px rgba(37,99,235,.65)}
.btn-grn{background:linear-gradient(135deg,#16a34a,#22c55e);color:#fff;margin-top:10px}
.btn-soft{background:#f1f5f9;color:#1e293b;border:1px solid #cbd5e1;font-size:12.5px;padding:10px}
.btn-row{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:10px}
.hs-err{background:#fef2f2;border:1px solid #fecaca;color:#b91c1c;border-radius:10px;padding:9px 11px;font-size:12px;font-weight:700;margin-bottom:12px;text-align:center}
.pkg-head{display:flex;align-items:center;justify-content:space-between;margin:16px 0 8px;font-size:12.5px;font-weight:800;color:#0f172a}
.pkg-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.pkg-card{border:0;border-radius:12px;padding:11px 10px;text-align:left;color:#fff;cursor:pointer;position:relative;overflow:hidden}
.pkg-card strong{display:block;font-size:13px;font-weight:900}
.pkg-card span{display:block;font-size:11px;opacity:.9;margin-top:2px}
.pkg-card .pr{font-size:14.5px;font-weight:900;margin-top:6px}
.ft{padding:12px 16px;background:#f8fafc;border-top:1px solid #e2e8f0;display:flex;justify-content:space-between;align-items:center;font-size:11px;color:#64748b;flex-wrap:wrap;gap:6px}
.ft a{color:#2563eb;font-weight:700;text-decoration:none}
.modal-bg{display:none;position:fixed;inset:0;background:rgba(15,23,42,.72);z-index:9999;align-items:center;justify-content:center;padding:14px}
.modal-bg.open{display:flex}
.modal-box{background:#fff;width:100%;max-width:390px;border-radius:16px;padding:18px;max-height:90vh;overflow-y:auto;position:relative}
.modal-x{position:absolute;top:10px;right:12px;border:0;background:#f1f5f9;width:30px;height:30px;border-radius:8px;font-size:18px;font-weight:800;cursor:pointer;color:#475569}
.qr-wrap{text-align:center;display:none;margin-top:10px}
.qr-wrap img{max-width:220px;border:1px solid #e2e8f0;padding:6px;border-radius:10px;background:#fff}
.vc-ok{background:#ecfdf5;border:1.5px dashed #16a34a;border-radius:12px;padding:12px;margin-top:10px;text-align:center;display:none}
.vc-code{font-size:22px;font-weight:900;letter-spacing:2px;color:#15803d;margin:6px 0}
</style>
</head>
<body>
<div class="wrap">
  <div class="hd">
    <div class="brand"><span class="a">${e(meta.b1)}</span><span class="b">${e(meta.b2)}</span></div>
    <div class="sub">Hotspot Login · ${e(meta.mtDns)}</div>
  </div>
  <div class="bd">
    ${mtErrorBlock}
    <div class="tabs">
      <button type="button" class="tab active" id="tabVoucher" onclick="setMode('voucher')">🎫 Voucher</button>
      <button type="button" class="tab" id="tabMember" onclick="setMode('member')">👤 Member</button>
    </div>

    <form name="login" action="${mtFormAction}" method="post" onsubmit="return handleLoginSubmit(event)">
      <input type="hidden" name="dst" value="${mtDstVal}">
      <input type="hidden" name="popup" value="false">
      <div class="fg">
        <label for="username" id="lblUser">Kode Voucher</label>
        <input id="username" name="username" type="text" autocomplete="off" required placeholder="Masukkan kode voucher...">
      </div>
      <div class="fg" id="passWrap" style="display:none;">
        <label for="password">Password</label>
        <input id="password" name="password" type="hidden" autocomplete="off" placeholder="Masukkan password...">
      </div>
      <button type="submit" class="btn btn-pri">🚀 LOGIN HOTSPOT</button>
    </form>

    <button type="button" class="btn btn-grn" onclick="openBuyModal()">💳 Beli Voucher Otomatis (QRIS)</button>

    <div class="btn-row">
      <a class="btn btn-soft" href="${e(meta.portalUrl)}">🧾 Cek Tagihan / PSB</a>
      <a class="btn btn-soft" href="https://wa.me/${e(meta.waDigits)}" target="_blank" rel="noopener">💬 WA ${e(meta.waDisplay)}</a>
    </div>

    <div class="pkg-head">
      <span>⚡ Paket Voucher Cepat</span>
      <span style="font-size:11px;color:#64748b;">Klik untuk beli QRIS</span>
    </div>
    <div class="pkg-grid" id="pkgGrid">
      <div style="grid-column:1/-1;text-align:center;font-size:12px;color:#64748b;padding:10px;">Memuat daftar paket...</div>
    </div>
  </div>
  <div class="ft">
    <span>${e(meta.brandPlain)} · Hotspot 24 Jam</span>
    ${
      isDownload
        ? `<a href="${e(meta.portalUrl)}">Portal Layanan →</a>`
        : `<a href="${e(meta.loginUrl)}${meta.loginUrl.includes('?') ? '&' : '?'}dl=1">⬇️ Download login.html</a>`
    }
  </div>
</div>

<div id="modalBuy" class="modal-bg">
  <div class="modal-box">
    <button type="button" class="modal-x" onclick="closeBuyModal()">&times;</button>
    <h3 style="margin:0 0 12px;font-size:16px;font-weight:800;">💳 Beli Voucher QRIS — ${e(meta.brandPlain)}</h3>
    <form id="formBuy" onsubmit="processBuy(event)">
      <div class="fg">
        <label>Nama Anda</label>
        <input type="text" id="buyNama" required placeholder="Contoh: Budi">
      </div>
      <div class="fg">
        <label>No. WhatsApp</label>
        <input type="tel" id="buyWa" required placeholder="0812xxxxxxxx">
      </div>
      <div class="fg">
        <label>Pilih Paket Voucher</label>
        <select id="buyPaket" required><option value="">-- Memuat Paket --</option></select>
      </div>
      <button type="submit" id="btnSubmitBuy" class="btn btn-pri">Bayar via QRIS</button>
    </form>
    <div id="qrisBox" class="qr-wrap">
      <div id="payStatus" style="display:inline-block;padding:4px 10px;border-radius:999px;font-size:11.5px;font-weight:800;background:#fef3c7;color:#92400e;">⏳ Menunggu Pembayaran...</div>
      <div id="payTotal" style="font-size:20px;font-weight:900;margin:8px 0 6px;color:#0f172a;"></div>
      <div id="qrImgWrap"></div>
      <p id="qrScanHint" style="font-size:11.5px;color:#64748b;margin:8px 0 0;">Scan QRIS &amp; bayar sesuai nominal unik. Voucher langsung aktif otomatis.</p>
      <div id="vcResult" class="vc-ok"></div>
    </div>
  </div>
</div>

${mtChapBlock}

<script>
var API_BASE = ${JSON.stringify(meta.apiBase)};
var MT_DNS   = ${JSON.stringify(meta.mtDns)};
var pollTimer = null;
var autoLoginTimer = null;
var countdownTimer = null;
var cachedPaket = [];
var mode = 'voucher';

function apiUrl(qs) {
  return API_BASE + (API_BASE.indexOf('?') >= 0 ? '&' : '?') + qs;
}
function syncPass() {
  if (mode === 'voucher') {
    document.getElementById('password').value = document.getElementById('username').value;
  }
}
function clearAutoLoginTimers() {
  if (autoLoginTimer) { clearTimeout(autoLoginTimer); autoLoginTimer = null; }
  if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
}
function resolveHotspotLoginUrl() {
  try {
    var sp = new URLSearchParams(window.location.search || '');
    var qUrl = sp.get('login_url') || sp.get('link_login') || sp.get('link-login-only') || '';
    if (qUrl) return qUrl;
  } catch (e) {}
  var form = document.forms['login'];
  if (form) {
    var act = (form.getAttribute('action') || '').trim();
    if (act && act !== '#' && act.indexOf('$(link-login-only)') === -1) return act;
  }
  var host = String(MT_DNS || 'hotspot.local').replace(/^https?:\\/\\//i, '').replace(/\\/+$/, '');
  return 'http://' + host + '/login';
}
function handleLoginSubmit(ev) {
  var uEl = document.getElementById('username');
  var pEl = document.getElementById('password');
  var uVal = (uEl.value || '').trim();
  if (!uVal) {
    uEl.focus();
    if (ev && ev.preventDefault) ev.preventDefault();
    return false;
  }
  uEl.value = uVal;
  if (mode === 'voucher') pEl.value = uVal;
  if (typeof doChapLogin === 'function' && document.forms['sendin'] && typeof hexMD5 === 'function') {
    var sAct = (document.forms['sendin'].getAttribute('action') || '');
    if (sAct && sAct.indexOf('$(link-login-only)') === -1) return doChapLogin();
  }
  var form = document.forms['login'];
  if (form) {
    form.action = resolveHotspotLoginUrl();
    try {
      var sp = new URLSearchParams(window.location.search || '');
      var dstEl = form.elements['dst'];
      if (dstEl && (!dstEl.value || dstEl.value.indexOf('$(link-orig)') !== -1)) {
        dstEl.value = sp.get('dst') || '';
      }
    } catch (ex) {}
  }
  return true;
}
function setMode(m) {
  mode = m;
  var u = document.getElementById('username');
  var p = document.getElementById('password');
  var pw = document.getElementById('passWrap');
  document.getElementById('tabVoucher').className = 'tab' + (m === 'voucher' ? ' active' : '');
  document.getElementById('tabMember').className  = 'tab' + (m === 'member'  ? ' active' : '');
  if (m === 'voucher') {
    document.getElementById('lblUser').textContent = 'Kode Voucher';
    u.placeholder = 'Masukkan kode voucher...';
    pw.style.display = 'none';
    p.type = 'hidden';
    p.value = u.value;
  } else {
    document.getElementById('lblUser').textContent = 'Username Member';
    u.placeholder = 'Masukkan username...';
    pw.style.display = 'block';
    p.type = 'password';
    p.value = '';
  }
}
document.getElementById('username').addEventListener('input', syncPass);
setMode('voucher');

var PALETTES = [
  'linear-gradient(135deg,#2563eb,#0ea5e9)',
  'linear-gradient(135deg,#7c3aed,#a855f7)',
  'linear-gradient(135deg,#059669,#10b981)',
  'linear-gradient(135deg,#d97706,#f59e0b)'
];

function loadPaket(preselectId) {
  fetch(apiUrl('action=get_paket&jenis=hotspot'))
    .then(function(r){ return r.json(); })
    .then(function(list){
      if (!Array.isArray(list)) list = [];
      cachedPaket = list;
      var sel = document.getElementById('buyPaket');
      sel.innerHTML = '<option value="">-- Pilih Paket --</option>';
      var grid = document.getElementById('pkgGrid');
      var html = '';
      list.forEach(function(p, idx){
        var o = document.createElement('option');
        o.value = p.id;
        o.textContent = p.name + ' - Rp ' + Number(p.amount).toLocaleString('id-ID') + (p.validity ? ' (' + p.validity + ')' : '');
        sel.appendChild(o);
        if (idx < 4) {
          html += '<button type="button" class="pkg-card" style="background:' + PALETTES[idx % PALETTES.length] + '" onclick="openBuyModal(' + Number(p.id) + ')">'
               + '<strong>' + String(p.name).replace(/</g,'&lt;') + '</strong>'
               + '<span>' + String(p.validity || 'Hotspot').replace(/</g,'&lt;') + '</span>'
               + '<div class="pr">Rp ' + Number(p.amount).toLocaleString('id-ID') + '</div></button>';
        }
      });
      grid.innerHTML = html || '<div style="grid-column:1/-1;text-align:center;font-size:12px;color:#64748b;">Paket belum tersedia.</div>';
      if (preselectId) sel.value = String(preselectId);
    })
    .catch(function(){
      document.getElementById('pkgGrid').innerHTML = '<div style="grid-column:1/-1;text-align:center;font-size:12px;color:#64748b;">Hubungkan ke jaringan untuk memuat paket QRIS.</div>';
    });
}

function openBuyModal(paketId) {
  clearAutoLoginTimers();
  document.getElementById('formBuy').style.display = 'block';
  document.getElementById('qrisBox').style.display = 'none';
  document.getElementById('vcResult').style.display = 'none';
  document.getElementById('payTotal').style.display = 'block';
  document.getElementById('qrImgWrap').style.display = 'block';
  document.getElementById('qrImgWrap').innerHTML = '';
  var hint = document.getElementById('qrScanHint');
  if (hint) hint.style.display = 'block';
  var ps = document.getElementById('payStatus');
  if (ps) { ps.textContent = '⏳ Menunggu Pembayaran...'; ps.style.background = '#fef3c7'; ps.style.color = '#92400e'; }
  document.getElementById('modalBuy').classList.add('open');
  if (cachedPaket.length) {
    if (paketId) document.getElementById('buyPaket').value = String(paketId);
  } else {
    loadPaket(paketId);
  }
}
function closeBuyModal() {
  document.getElementById('modalBuy').classList.remove('open');
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  clearAutoLoginTimers();
}
function processBuy(ev) {
  ev.preventDefault();
  var btn = document.getElementById('btnSubmitBuy');
  btn.disabled = true;
  btn.textContent = 'Membuat QRIS...';
  fetch(apiUrl('action=buy'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      nama: document.getElementById('buyNama').value,
      wa: document.getElementById('buyWa').value,
      paket: document.getElementById('buyPaket').value
    })
  })
  .then(function(r){ return r.json(); })
  .then(function(res){
    btn.disabled = false;
    btn.textContent = 'Bayar via QRIS';
    if (!res.ok) { alert(res.message || 'Gagal membuat QRIS'); return; }
    document.getElementById('formBuy').style.display = 'none';
    document.getElementById('qrisBox').style.display = 'block';
    document.getElementById('payTotal').style.display = 'block';
    document.getElementById('qrImgWrap').style.display = 'block';
    var hint = document.getElementById('qrScanHint');
    if (hint) hint.style.display = 'block';
    document.getElementById('payTotal').textContent = 'Rp ' + Number(res.total).toLocaleString('id-ID');
    var qrSrc = res.qr_image || ('https://api.qrserver.com/v1/create-qr-code/?size=240x240&data=' + encodeURIComponent(res.qr_string || ''));
    document.getElementById('qrImgWrap').innerHTML = '<img src="' + qrSrc + '" alt="QRIS">';
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(function(){
      fetch(apiUrl('action=status&order_id=' + encodeURIComponent(res.order_id)))
        .then(function(r){ return r.json(); })
        .then(function(st){
          if (st.status === 'paid' || st.paid) {
            clearInterval(pollTimer);
            pollTimer = null;
            document.getElementById('qrImgWrap').innerHTML = '';
            document.getElementById('qrImgWrap').style.display = 'none';
            document.getElementById('payTotal').style.display = 'none';
            var h = document.getElementById('qrScanHint');
            if (h) h.style.display = 'none';
            var ps = document.getElementById('payStatus');
            ps.textContent = '✅ PEMBAYARAN LUNAS!';
            ps.style.background = '#dcfce7';
            ps.style.color = '#166534';
            var vc = String(st.voucher || '').trim();
            var box = document.getElementById('vcResult');
            box.style.display = 'block';
            box.innerHTML = '<div style="font-size:12px;font-weight:700;color:#166534;">Kode Voucher Aktif:</div>'
              + '<div class="vc-code">' + vc.replace(/</g,'&lt;') + '</div>'
              + '<div id="autoLoginCd" style="font-size:12px;font-weight:800;color:#15803d;margin:6px 0 8px;">Auto-login dalam 10 detik...</div>'
              + '<button type="button" class="btn btn-grn" onclick="autoLogin(\\'' + vc.replace(/'/g,"\\\\'") + '\\')">🚀 Langsung Login Sekarang</button>';
            if (vc) {
              clearAutoLoginTimers();
              var left = 10;
              countdownTimer = setInterval(function(){
                left--;
                var cdEl = document.getElementById('autoLoginCd');
                if (cdEl) cdEl.textContent = left > 0 ? ('Auto-login dalam ' + left + ' detik...') : 'Sedang login...';
                if (left <= 0) { clearInterval(countdownTimer); countdownTimer = null; }
              }, 1000);
              autoLoginTimer = setTimeout(function(){
                clearAutoLoginTimers();
                autoLogin(vc);
              }, 10000);
            }
          }
        }).catch(function(){});
    }, 3000);
  })
  .catch(function(){
    btn.disabled = false;
    btn.textContent = 'Bayar via QRIS';
    alert('Gagal terhubung ke server.');
  });
}
function autoLogin(code) {
  var vc = String(code || '').trim();
  if (!vc) return;
  closeBuyModal();
  setMode('voucher');
  document.getElementById('username').value = vc;
  document.getElementById('password').value = vc;
  if (typeof doChapLogin === 'function' && document.forms['sendin'] && typeof hexMD5 === 'function') {
    var sAct = (document.forms['sendin'].getAttribute('action') || '');
    if (sAct && sAct.indexOf('$(link-login-only)') === -1) { doChapLogin(); return; }
  }
  var form = document.forms['login'];
  if (form) { form.action = resolveHotspotLoginUrl(); form.submit(); }
}
loadPaket();
</script>
</body>
</html>
`;
}

// ==================== 2. GENERATOR ERROR.HTML (/error.php) ====================

function buildErrorHtml(meta) {
  // MikroTik Web Proxy requirement: < 3 KB and 0 '$' characters!
  const escNoDollar = (v) => e(v).replace(/\$/g, '');
  const jsUrl = String(meta.portalUrl || '')
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\$/g, '');

  return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta http-equiv="refresh" content="0;url=${escNoDollar(meta.portalUrl)}">
<title>${escNoDollar(meta.brandPlain)} - Portal Tagihan &amp; Layanan</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:18px;background:linear-gradient(160deg,#0f172a,#1e293b);font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#0f172a}
.card{width:100%;max-width:390px;background:#fff;border-radius:18px;overflow:hidden;box-shadow:0 20px 45px rgba(0,0,0,.35);text-align:center}
.hd{background:linear-gradient(135deg,#0f172a,#1e293b);padding:18px 20px;border-bottom:4px solid #2563eb;color:#fff}
.brand{font-size:22px;font-weight:900;letter-spacing:.2px}
.brand .a{color:#ef4444}
.brand .b{color:#fff}
.sub{font-size:12px;color:#cbd5e1;margin-top:3px}
.bd{padding:22px 20px 24px}
.sp{width:34px;height:34px;margin:0 auto 12px;border:3px solid #e2e8f0;border-top-color:#2563eb;border-radius:50%;animation:r .8s linear infinite}
@keyframes r{to{transform:rotate(360deg)}}
h1{margin:0 0 6px;font-size:17px;font-weight:800;color:#0f172a}
p{margin:0 0 16px;font-size:13px;color:#475569;line-height:1.5}
.btn{display:block;width:100%;padding:12px 14px;border-radius:11px;text-decoration:none;font-size:14px;font-weight:800;margin-bottom:9px}
.btn-p{background:linear-gradient(135deg,#2563eb,#0ea5e9);color:#fff}
.btn-w{background:#ecfdf5;color:#047857;border:1px solid #a7f3d0;margin-bottom:0}
</style>
<script>
(function(){
  var u='${jsUrl}';
  try{window.location.replace(u);}catch(e){window.location.href=u;}
})();
</script>
</head>
<body>
<div class="card">
  <div class="hd">
    <div class="brand"><span class="a">${escNoDollar(meta.b1)}</span><span class="b">${escNoDollar(meta.b2)}</span></div>
    <div class="sub">Portal Tagihan &amp; Layanan Wi-Fi</div>
  </div>
  <div class="bd">
    <div class="sp"></div>
    <h1>Mengalihkan ke Portal Tagihan...</h1>
    <p>Jika halaman tidak berpindah otomatis, silakan tekan tombol di bawah untuk melihat status tagihan, pembayaran QRIS, atau beli voucher Wi-Fi.</p>
    <a class="btn btn-p" href="${escNoDollar(meta.portalUrl)}">Buka Portal Tagihan &amp; Voucher</a>
    <a class="btn btn-w" href="https://wa.me/${escNoDollar(meta.waDigits)}">Hubungi Admin via WhatsApp</a>
  </div>
</div>
</body>
</html>
`;
}

function handleHotspotLoginConnector(req, res) {
  const router = resolveConnectorRouter(req);
  const meta = routerConnectorMeta(req, router);
  const isDownload = req.query.dl === '1' || req.pathname.endsWith('/connect/login.html');
  const html = buildLoginHtml(meta, isDownload);
  if (isDownload) {
    return res.download(Buffer.from(html, 'utf8'), 'login.html', 'text/html; charset=utf-8');
  }
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.html(html);
}

function handleErrorConnector(req, res) {
  const router = resolveConnectorRouter(req);
  const meta = routerConnectorMeta(req, router);
  const isDownload = req.query.dl === '1' || req.pathname.endsWith('/connect/error.html');
  const html = buildErrorHtml(meta);
  if (isDownload) {
    return res.download(Buffer.from(html, 'utf8'), 'error.html', 'text/html; charset=utf-8');
  }
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.html(html);
}

function renderHotspotTemplateHtml(html, meta) {
  const escAttr = (v) => String(v || '').replace(/\\/g, '\\\\').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const map = {
    '{{BRAND_PLAIN}}': escAttr(meta.brandPlain),
    '{{BRAND_A}}': escAttr(meta.b1),
    '{{BRAND_B}}': escAttr(meta.b2),
    '{{ROUTER_SLUG}}': escAttr(meta.slug),
    '{{MT_DNS}}': escAttr(meta.mtDns),
    '{{API_ENDPOINT}}': String(meta.apiBase || '').replace(/["<>\\]/g, ''),
    '{{PORTAL_URL}}': String(meta.portalUrl || '').replace(/["<>\\]/g, ''),
    '{{WA_DIGITS}}': String(meta.waDigits || '').replace(/[^0-9]/g, ''),
    '{{WA_DISPLAY}}': escAttr(meta.waDisplay),
  };
  let out = String(html);
  for (const [token, val] of Object.entries(map)) {
    if (out.includes(token)) out = out.split(token).join(val);
  }
  return out;
}

function collectHotspotFiles(dir, relPrefix, entries, meta) {
  const items = fs.readdirSync(dir, { withFileTypes: true });
  items.sort((a, b) => a.name.localeCompare(b.name));
  for (const item of items) {
    if (item.name.startsWith('.')) continue;
    const fullPath = path.join(dir, item.name);
    const relPath = relPrefix ? `${relPrefix}/${item.name}` : item.name;
    if (item.isDirectory()) {
      collectHotspotFiles(fullPath, relPath, entries, meta);
    } else if (item.isFile()) {
      const zipEntryName = `hotspot/${relPath}`;
      if (/\.html?$/i.test(item.name)) {
        const raw = fs.readFileSync(fullPath, 'utf8');
        entries[zipEntryName] = Buffer.from(renderHotspotTemplateHtml(raw, meta), 'utf8');
      } else {
        entries[zipEntryName] = fs.readFileSync(fullPath);
      }
    }
  }
}

function buildHotspotZipBuffer(meta) {
  if (!fs.existsSync(HOTSPOT_PUBLIC_DIR)) {
    throw new Error('Folder template hotspot (public/hotspot) tidak ditemukan.');
  }
  const entries = {};
  collectHotspotFiles(HOTSPOT_PUBLIC_DIR, '', entries, meta);
  const hostOnly = String(meta.origin || '')
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '') || 'localhost';
  const safeSlug = String(meta.slug || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'hotspot';
  entries['hotspot/CARA-UPLOAD.txt'] = Buffer.from(
    [
      '============================================================',
      `PAKET HOTSPOT MIKROTIK — ${meta.brandPlain}`,
      '============================================================',
      `Router / Slug : ${meta.brandPlain} (${safeSlug})`,
      `MT DNS        : ${meta.mtDns}`,
      `API QRIS      : ${meta.apiBase}`,
      `Portal Tagihan: ${meta.portalUrl}`,
      `WhatsApp Admin: ${meta.waDisplay}`,
      '',
      '1. UPLOAD KE MIKROTIK:',
      '   - Ekstrak isi ZIP ini lalu unggah folder hotspot/ ke MikroTik (WinBox -> Files).',
      '   - Pastikan IP -> Hotspot -> Server Profiles -> HTML Directory mengarah ke folder hotspot.',
      '',
      '2. WAJIB ATUR WALLED GARDEN (agar beli voucher QRIS jalan sebelum login):',
      '   Jalankan di Terminal MikroTik:',
      `   /ip hotspot walled-garden add dst-host="${hostOnly}" action=allow comment="DOiTWiFi Billing"`,
      '   /ip hotspot walled-garden add dst-host="api.qrserver.com" action=allow comment="DOiTWiFi QRIS"',
      '============================================================',
    ].join('\r\n'),
    'utf8'
  );
  return buildZipBuffer(entries);
}

function handleHotspotZipDownload(req, res) {
  const router = resolveConnectorRouter(req);
  const meta = routerConnectorMeta(req, router);
  const zipBuf = buildHotspotZipBuffer(meta);
  const safeSlug = String(meta.slug || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  const filename = safeSlug ? `hotspot-${safeSlug}.zip` : 'hotspot.zip';
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  return res.download(zipBuf, filename, 'application/zip');
}

function registerHotspotConnectorRoutes(router) {
  router.all('/hotspot/login.php', handleHotspotLoginConnector);
  router.all('/hotspot/connect/login.html', handleHotspotLoginConnector);
  router.all('/hotspot/bundle.php', handleHotspotZipDownload);
  router.all('/hotspot/download.zip', handleHotspotZipDownload);
  router.all('/hotspot/hotspot.zip', handleHotspotZipDownload);
  router.all('/error.php', handleErrorConnector);
  router.all('/hotspot/connect/error.html', handleErrorConnector);
}

module.exports = { registerHotspotConnectorRoutes, buildLoginHtml, buildErrorHtml, buildHotspotZipBuffer };
