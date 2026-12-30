'use strict';

const http = require('node:http');
const { CONFIG, resolveRequestHost } = require('./config');
const { getAllSettings } = require('./db');

function renderUiHtml(serverHost, timeoutSec) {
  const cwmpUrl = `http://${serverHost}:${CONFIG.CWMP_PORT}`;
  const nbiUrl = `http://${serverHost}:${CONFIG.NBI_PORT}`;
  const timeoutMin = Math.round(timeoutSec / 60);
  const timeoutMs = timeoutSec * 1000;

  return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>TR-069 SQLite3 ACS · ${serverHost}</title>
<style>
  :root{--bg:#0f172a;--card:#1e293b;--border:#334155;--text:#e2e8f0;--muted:#94a3b8;--pri:#3b82f6;--ok:#10b981;--warn:#f59e0b;--bad:#ef4444}
  *{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--text);padding:18px}
  .top{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px;margin-bottom:18px}
  .title h1{margin:0;font-size:1.3rem}.sub{color:var(--muted);font-size:.82rem;margin-top:3px}
  .chips{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
  .chip{background:var(--card);border:1px solid var(--border);padding:5px 10px;border-radius:999px;font-size:.78rem;color:#cbd5e1}
  .chip code{color:#60a5fa}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:18px}
  .stat{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:14px}
  .stat .lbl{font-size:.74rem;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
  .stat .val{font-size:1.65rem;font-weight:800;margin-top:4px}
  .card{background:var(--card);border:1px solid var(--border);border-radius:12px;overflow:hidden;margin-bottom:16px}
  .bar{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:10px;padding:12px 14px;border-bottom:1px solid var(--border)}
  .btn{border:1px solid var(--border);background:#0b1220;color:var(--text);padding:6px 11px;border-radius:8px;font-size:.8rem;cursor:pointer;font-weight:600}
  .btn:hover{border-color:#60a5fa}.btn.pri{background:var(--pri);border-color:var(--pri);color:#fff}
  .btn.ok{background:#065f46;border-color:#10b981}.btn.bad{background:#7f1d1d;border-color:#ef4444}
  .btn.sm{padding:4px 8px;font-size:.74rem}
  table{width:100%;border-collapse:collapse;font-size:.84rem}
  th,td{padding:10px 12px;text-align:left;border-bottom:1px solid rgba(51,65,85,.6);vertical-align:top}
  th{font-size:.72rem;color:var(--muted);text-transform:uppercase;background:#162033}
  .badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:.72rem;font-weight:700}
  .b-ok{background:rgba(16,185,129,.15);color:#34d399}.b-off{background:rgba(148,163,184,.18);color:#cbd5e1}.b-bad{background:rgba(239,68,68,.18);color:#f87171}.b-pri{background:rgba(59,130,246,.18);color:#60a5fa}
  .mono{font-family:ui-monospace,Consolas,monospace;font-size:.78rem}
  .search{background:#0f172a;border:1px solid var(--border);color:var(--text);padding:6px 10px;border-radius:8px;font-size:.82rem;min-width:220px}
  .empty{padding:28px;text-align:center;color:var(--muted);font-size:.9rem}
  .tabs{display:flex;flex-wrap:wrap;gap:8px}.tab.active{background:var(--pri);border-color:var(--pri);color:#fff}
  pre{margin:0;padding:12px;background:#0b1220;color:#cbd5e1;font-size:.75rem;overflow:auto;max-height:420px}
  dialog{background:var(--card);color:var(--text);border:1px solid var(--border);border-radius:12px;max-width:600px;width:95%;padding:16px}
  dialog::backdrop{background:rgba(0,0,0,.65)}
  label{display:block;font-size:.78rem;color:var(--muted);margin:10px 0 4px}
  input,select,textarea{width:100%;padding:8px 10px;border-radius:8px;border:1px solid var(--border);background:#0f172a;color:var(--text);font-family:inherit;font-size:.84rem}
  textarea{min-height:130px;font-family:ui-monospace,Consolas,monospace;font-size:.76rem}
  .row2{display:grid;grid-template-columns:1fr 1fr;gap:10px}
  .chk{display:flex;align-items:center;gap:8px;margin-top:10px;font-size:.82rem;color:#cbd5e1}
  .chk input{width:auto}
  .pad{padding:16px}
  .hint{font-size:.74rem;color:var(--muted);margin-top:3px}
  .toast{position:fixed;right:18px;bottom:18px;background:#065f46;border:1px solid #10b981;color:#fff;padding:9px 14px;border-radius:8px;font-size:.82rem;display:none;z-index:99}
</style>
</head>
<body>
<div class="top">
  <div class="title">
    <h1>🛰️ TR-069 Micro-ACS (SQLite3)</h1>
    <div class="sub">Ringan · Zero MongoDB · Modular · IP Otomatis (${serverHost})</div>
  </div>
  <div class="chips">
    <span class="chip">CWMP (OLT): <code id="cwmpUrl">${cwmpUrl}</code></span>
    <span class="chip">NBI (DOiTWiFi): <code id="nbiUrl">${nbiUrl}</code></span>
    <button class="btn pri" onclick="loadAll()">🔄 Refresh</button>
  </div>
</div>

<div class="grid">
  <div class="stat"><div class="lbl">Total ONT</div><div class="val" id="sTotal">0</div></div>
  <div class="stat"><div class="lbl">Online (&lt;<span id="sToutLbl">${timeoutMin}</span>m)</div><div class="val" style="color:var(--ok)" id="sOnline">0</div></div>
  <div class="stat"><div class="lbl">Offline</div><div class="val" style="color:var(--muted)" id="sOffline">0</div></div>
  <div class="stat"><div class="lbl">RX Buruk (≤-27)</div><div class="val" style="color:var(--bad)" id="sBadRx">0</div></div>
  <div class="stat"><div class="lbl">Pending Tasks</div><div class="val" style="color:var(--warn)" id="sPending">0</div></div>
</div>

<div class="card">
  <div class="bar">
    <div class="tabs">
      <button class="btn tab active" id="tDev" onclick="showTab('dev')">📡 Perangkat ONT</button>
      <button class="btn tab" id="tVirt" onclick="showTab('virt')">🧩 Virtual Params</button>
      <button class="btn tab" id="tSet" onclick="showTab('set')">⚙️ Pengaturan</button>
      <button class="btn tab" id="tLog" onclick="showTab('log')">📜 Log CWMP</button>
    </div>
    <div style="display:flex;gap:8px;align-items:center">
      <button class="btn pri" id="btnAddVirt" style="display:none" onclick="openVirtModal()">➕ Tambah Virtual</button>
      <input class="search" id="q" placeholder="Cari serial / model / IP / SSID / PPPoE..." oninput="renderDevices()">
    </div>
  </div>

  <!-- TAB 1: DEVICES -->
  <div id="pDev" style="overflow-x:auto">
    <table>
      <thead><tr><th>Status</th><th>Serial / ID</th><th>Vendor / Model</th><th>IP / PPPoE</th><th>SSID</th><th>RX (dBm)</th><th>Last Inform</th><th>Aksi</th></tr></thead>
      <tbody id="tbDev"></tbody>
    </table>
    <div class="empty" id="empDev" style="display:none">Belum ada ONT yang mengirim Inform ke <code id="empCwmp">${cwmpUrl}</code>.</div>
  </div>

  <!-- TAB 2: VIRTUAL PARAMS -->
  <div id="pVirt" style="display:none;overflow-x:auto">
    <table>
      <thead><tr><th>Status</th><th>Key / Label</th><th>Normalizer</th><th>Daftar Path OID TR-069</th><th>Probe</th><th>Aksi</th></tr></thead>
      <tbody id="tbVirt"></tbody>
    </table>
  </div>

  <!-- TAB 3: SETTINGS -->
  <div id="pSet" style="display:none" class="pad">
    <div style="max-width:640px">
      <div class="row2">
        <div>
          <label>Periodic Inform Interval (detik)</label>
          <input id="stInterval" type="number" min="30">
          <div class="hint">Standar: 300 detik (5 menit)</div>
        </div>
        <div>
          <label>Batas Status Online (detik)</label>
          <input id="stTimeout" type="number" min="60">
          <div class="hint">Standar: 1800 detik (30 menit)</div>
        </div>
      </div>
      <label>Override IP Server (kosongkan = otomatis)</label>
      <input id="stPublicIp" placeholder="Otomatis mengikuti server">
      <div class="hint" id="stDetectedHint">IP container terdeteksi: -</div>
      <div class="row2">
        <div>
          <label>CWMP Username (opsional)</label>
          <input id="stCwmpUser" placeholder="Kosong = tanpa auth">
        </div>
        <div>
          <label>CWMP Password (opsional)</label>
          <input id="stCwmpPass" type="password" placeholder="Kosong = tanpa auth">
        </div>
      </div>
      <label>NBI API Bearer Token (opsional)</label>
      <input id="stNbiToken" placeholder="Kosong = terbuka di LAN">
      <div class="hint">Jika diisi, panel DOiTWiFi harus mengirim token yang sama di kolom API Token.</div>
      <div style="margin-top:16px;display:flex;gap:8px">
        <button class="btn pri" onclick="saveSettingsForm()">💾 Simpan Pengaturan</button>
        <button class="btn" onclick="loadSettings()">↻ Muat Ulang</button>
      </div>
    </div>
  </div>

  <!-- TAB 4: LOGS -->
  <div id="pLog" style="display:none;overflow-x:auto">
    <table>
      <thead><tr><th>Waktu</th><th>Level</th><th>Device</th><th>Event</th><th>Detail</th></tr></thead>
      <tbody id="tbLog"></tbody>
    </table>
  </div>
</div>

<!-- MODAL: WIFI -->
<dialog id="dlgWifi">
  <h3 style="margin:0 0 8px">📶 Ubah Wi-Fi ONT</h3>
  <div class="mono" id="wifiDevId" style="color:var(--muted);margin-bottom:8px"></div>
  <label>SSID Baru</label><input id="inSsid" placeholder="Contoh: WiFi-Rumah">
  <label>Password Baru (min 8 karakter, kosongkan jika tidak diubah)</label><input id="inPass" placeholder="Minimal 8 karakter">
  <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:14px">
    <button class="btn" onclick="dlgWifi.close()">Batal</button>
    <button class="btn pri" onclick="submitWifi()">Kirim Task</button>
  </div>
</dialog>

<!-- MODAL: VIRTUAL PARAM ADD/EDIT -->
<dialog id="dlgVirt">
  <h3 style="margin:0 0 6px" id="vpModalTitle">➕ Tambah Virtual Parameter</h3>
  <input type="hidden" id="vpId">
  <div class="row2">
    <div>
      <label>Nama Key (tanpa spasi)</label>
      <input id="vpName" placeholder="mis. tx_power / serial_pon">
    </div>
    <div>
      <label>Label Tampilan</label>
      <input id="vpLabel" placeholder="mis. TX Power (dBm)">
    </div>
  </div>
  <div class="row2">
    <div>
      <label>Normalizer</label>
      <select id="vpNorm">
        <option value="none">none (apa adanya)</option>
        <option value="rx_dbm">rx_dbm (konversi 0.1uW / 0.01dBm → dBm)</option>
        <option value="temp_c">temp_c (konversi 1/256 → °C)</option>
        <option value="ip">ip (skip 0.0.0.0)</option>
      </select>
    </div>
    <div>
      <label>Skip Values (pisah koma)</label>
      <input id="vpSkip" placeholder="mis. 0, N/A, -">
    </div>
  </div>
  <label>Daftar Path OID TR-069 (1 baris = 1 path, prioritas dari atas ke bawah)</label>
  <textarea id="vpPaths" placeholder="InternetGatewayDevice.WANDevice.1.X_ZTE-COM_WANPONInterfaceConfig.TXPower"></textarea>
  <div style="display:flex;gap:18px;flex-wrap:wrap">
    <label class="chk"><input type="checkbox" id="vpProbe" checked> Auto-Probe saat Refresh / Discovery</label>
    <label class="chk"><input type="checkbox" id="vpEnabled" checked> Aktif</label>
  </div>
  <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:16px">
    <button class="btn" onclick="dlgVirt.close()">Batal</button>
    <button class="btn pri" onclick="submitVirt()">💾 Simpan</button>
  </div>
</dialog>

<!-- MODAL: JSON -->
<dialog id="dlgJson">
  <h3 style="margin:0 0 8px">🔍 Detail JSON Perangkat</h3>
  <pre id="jsonBox"></pre>
  <div style="display:flex;justify-content:flex-end;margin-top:10px"><button class="btn" onclick="dlgJson.close()">Tutup</button></div>
</dialog>

<div class="toast" id="toast"></div>

<script>
const host = location.hostname || '${serverHost}';
const CWMP = 'http://' + host + ':${CONFIG.CWMP_PORT}';
const NBI = location.protocol + '//' + host + ':${CONFIG.NBI_PORT}';
let onlineTimeoutMs = ${timeoutMs};
document.getElementById('cwmpUrl').textContent = CWMP;
document.getElementById('nbiUrl').textContent = NBI;
document.getElementById('empCwmp').textContent = CWMP;
let devices = [], virtuals = [], activeWifiId = '', activeTab = 'dev';

function esc(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function toast(msg, err){
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.style.background = err ? '#7f1d1d' : '#065f46';
  el.style.borderColor = err ? '#ef4444' : '#10b981';
  el.style.display = 'block';
  setTimeout(()=>{el.style.display='none';}, 2800);
}
function showTab(t){
  activeTab = t;
  ['dev','virt','set','log'].forEach(k=>{
    document.getElementById('p'+k.charAt(0).toUpperCase()+k.slice(1)).style.display = t===k?'':'none';
    document.getElementById('t'+k.charAt(0).toUpperCase()+k.slice(1)).classList.toggle('active', t===k);
  });
  document.getElementById('q').style.display = t==='dev' ? '' : 'none';
  document.getElementById('btnAddVirt').style.display = t==='virt' ? '' : 'none';
  if(t==='virt') loadVirtuals();
  if(t==='set') loadSettings();
}
async function loadAll(){
  try{
    const [st, dv, lg] = await Promise.all([
      fetch(NBI+'/stats').then(r=>r.json()),
      fetch(NBI+'/devices').then(r=>r.json()),
      fetch(NBI+'/logs').then(r=>r.json()),
    ]);
    sTotal.textContent = st.total ?? 0;
    sOnline.textContent = st.online ?? 0;
    sOffline.textContent = st.offline ?? 0;
    sBadRx.textContent = st.low_rx ?? 0;
    sPending.textContent = st.pending_tasks ?? 0;
    if(st.online_timeout_sec){
      onlineTimeoutMs = st.online_timeout_sec * 1000;
      sToutLbl.textContent = Math.round(st.online_timeout_sec / 60);
    }
    devices = Array.isArray(dv) ? dv : [];
    renderDevices();
    tbLog.innerHTML = (Array.isArray(lg)?lg:[]).map(l=>
      '<tr><td class="mono">'+esc((l.ts||'').replace('T',' ').slice(0,19))+'</td><td>'+esc(l.level)+'</td><td class="mono">'+esc(l.device_id||'-')+'</td><td><b>'+esc(l.event)+'</b></td><td class="mono">'+esc(l.detail||'')+'</td></tr>'
    ).join('') || '<tr><td colspan="5" class="empty">Belum ada log.</td></tr>';
    if(activeTab==='virt') loadVirtuals();
    if(activeTab==='set') loadSettings();
  }catch(e){
    tbDev.innerHTML = '<tr><td colspan="8" class="empty" style="color:#f87171">Gagal terhubung ke NBI '+esc(NBI)+': '+esc(e.message)+'</td></tr>';
  }
}
function renderDevices(){
  const kw = (q.value||'').trim().toLowerCase();
  const now = Date.now();
  const list = devices.filter(d=>{
    if(!kw) return true;
    const blob = [d._id,d._deviceId?._SerialNumber,d._deviceId?._Manufacturer,d._deviceId?._ProductClass,d.VirtualParameters?.get_active_ip?._value,d.VirtualParameters?.pppoeUsername?._value,d.VirtualParameters?.ssid?._value].join(' ').toLowerCase();
    return blob.includes(kw);
  });
  empDev.style.display = list.length ? 'none' : '';
  tbDev.innerHTML = list.map(d=>{
    const ts = d._lastInform ? Date.parse(d._lastInform) : 0;
    const on = ts > 0 && (now - ts) < onlineTimeoutMs;
    const rx = d.VirtualParameters?.rx_power?._value || '';
    const rxN = parseFloat(rx);
    const rxCls = Number.isFinite(rxN) && rxN <= -27 ? 'b-bad' : 'b-ok';
    const pppoe = d.VirtualParameters?.pppoeUsername?._value || '';
    const ip = d.VirtualParameters?.get_active_ip?._value || d._remoteIp || '-';
    return '<tr>'+
      '<td><span class="badge '+(on?'b-ok':'b-off')+'">'+(on?'● Online':'○ Offline')+'</span></td>'+
      '<td><div class="mono"><b>'+esc(d._deviceId?._SerialNumber||d._id)+'</b></div><div class="mono" style="color:var(--muted);font-size:.7rem">'+esc(d._id)+'</div></td>'+
      '<td>'+esc(d._deviceId?._Manufacturer||'-')+'<br><span style="color:var(--muted);font-size:.76rem">'+esc(d._deviceId?._ProductClass||'-')+'</span></td>'+
      '<td class="mono">'+esc(ip)+(pppoe?'<br><span style="color:#60a5fa;font-size:.74rem">'+esc(pppoe)+'</span>':'')+'</td>'+
      '<td>'+esc(d.VirtualParameters?.ssid?._value||'-')+'</td>'+
      '<td>'+(rx?'<span class="badge '+rxCls+'">'+esc(rx)+' dBm</span>':'-')+'</td>'+
      '<td class="mono">'+esc(d._lastInform ? d._lastInform.replace('T',' ').slice(0,19) : '-')+'</td>'+
      '<td style="white-space:nowrap">'+
        '<button class="btn sm ok" onclick="sendTask(\\''+esc(d._id)+'\\',{name:\\'refreshObject\\'})">↻</button> '+
        '<button class="btn sm" onclick="openWifi(\\''+esc(d._id)+'\\',\\''+esc(d.VirtualParameters?.ssid?._value||'')+'\\')">📶</button> '+
        '<button class="btn sm" onclick="sendTask(\\''+esc(d._id)+'\\',{name:\\'reboot\\'},true)">⏻</button> '+
        '<button class="btn sm" onclick="showJson(\\''+esc(d._id)+'\\')">{}</button> '+
        '<button class="btn sm bad" onclick="delDev(\\''+esc(d._id)+'\\')">🗑</button>'+
      '</td></tr>';
  }).join('');
}
async function loadVirtuals(){
  try{
    const list = await fetch(NBI+'/virtual-params').then(r=>r.json());
    virtuals = Array.isArray(list) ? list : [];
    tbVirt.innerHTML = virtuals.map(v=>
      '<tr>'+
      '<td><span class="badge '+(v.enabled?'b-ok':'b-off')+'">'+(v.enabled?'Aktif':'Nonaktif')+'</span></td>'+
      '<td><div class="mono"><b>'+esc(v.name)+'</b></div><div style="color:var(--muted);font-size:.76rem">'+esc(v.label)+'</div></td>'+
      '<td><span class="badge b-pri">'+esc(v.normalizer)+'</span></td>'+
      '<td class="mono" style="font-size:.72rem;max-width:440px">'+(v.paths||[]).map(p=>esc(p)).join('<br>')+'</td>'+
      '<td>'+(v.is_default_probe?'<span class="badge b-ok">Ya</span>':'<span class="badge b-off">Tidak</span>')+'</td>'+
      '<td style="white-space:nowrap">'+
        '<button class="btn sm" onclick="openVirtModal('+v.id+')">✏️ Edit</button> '+
        '<button class="btn sm bad" onclick="delVirt('+v.id+',\\''+esc(v.name)+'\\')">🗑</button>'+
      '</td></tr>'
    ).join('') || '<tr><td colspan="6" class="empty">Belum ada virtual parameter.</td></tr>';
  }catch(e){ toast('Gagal memuat virtual params: '+e.message, true); }
}
function openVirtModal(id){
  const v = id ? virtuals.find(x=>x.id===id) : null;
  vpModalTitle.textContent = v ? '✏️ Edit Virtual Parameter' : '➕ Tambah Virtual Parameter';
  vpId.value = v ? v.id : '';
  vpName.value = v ? v.name : '';
  vpLabel.value = v ? v.label : '';
  vpNorm.value = v ? v.normalizer : 'none';
  vpSkip.value = v ? (v.skip_values||[]).join(', ') : '';
  vpPaths.value = v ? (v.paths||[]).join('\\n') : '';
  vpProbe.checked = v ? Boolean(v.is_default_probe) : true;
  vpEnabled.checked = v ? Boolean(v.enabled) : true;
  dlgVirt.showModal();
}
async function submitVirt(){
  const id = vpId.value;
  const body = {
    name: vpName.value.trim(),
    label: vpLabel.value.trim(),
    normalizer: vpNorm.value,
    skip_values: vpSkip.value,
    paths: vpPaths.value,
    is_default_probe: vpProbe.checked,
    enabled: vpEnabled.checked,
  };
  const r = await fetch(NBI+'/virtual-params'+(id?'/'+id:''), {
    method: id ? 'PUT' : 'POST',
    headers: {'Content-Type':'application/json'},
    body: JSON.stringify(body),
  });
  const d = await r.json();
  if(!r.ok) return toast(d.error || ('Gagal HTTP '+r.status), true);
  dlgVirt.close();
  toast(id ? 'Virtual parameter diperbarui' : 'Virtual parameter ditambahkan');
  loadVirtuals();
}
async function delVirt(id, name){
  if(!confirm('Hapus virtual parameter "'+name+'"?')) return;
  const r = await fetch(NBI+'/virtual-params/'+id, {method:'DELETE'});
  if(!r.ok) return toast('Gagal menghapus', true);
  toast('Virtual parameter dihapus');
  loadVirtuals();
}
async function loadSettings(){
  try{
    const s = await fetch(NBI+'/settings').then(r=>r.json());
    stInterval.value = s.inform_interval ?? 300;
    stTimeout.value = s.online_timeout_sec ?? 1800;
    stPublicIp.value = s.public_ip ?? '';
    stCwmpUser.value = s.cwmp_user ?? '';
    stCwmpPass.value = s.cwmp_pass ?? '';
    stNbiToken.value = s.nbi_token ?? '';
    stDetectedHint.textContent = 'IP container terdeteksi: ' + (s.detected_ip || '-') + ' · IP aktif: ' + (s.server_ip || '-');
  }catch(e){ toast('Gagal memuat pengaturan: '+e.message, true); }
}
async function saveSettingsForm(){
  const r = await fetch(NBI+'/settings', {
    method: 'PUT',
    headers: {'Content-Type':'application/json'},
    body: JSON.stringify({
      inform_interval: stInterval.value,
      online_timeout_sec: stTimeout.value,
      public_ip: stPublicIp.value.trim(),
      cwmp_user: stCwmpUser.value.trim(),
      cwmp_pass: stCwmpPass.value,
      nbi_token: stNbiToken.value.trim(),
    }),
  });
  const d = await r.json();
  if(!r.ok) return toast(d.error || 'Gagal menyimpan', true);
  toast('Pengaturan disimpan!');
  loadAll();
}
async function sendTask(id, payload, confirmIt){
  if(confirmIt && !confirm('Kirim perintah Reboot ke '+id+'?')) return;
  const r = await fetch(NBI+'/devices/'+encodeURIComponent(id)+'/tasks?connection_request',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
  toast(r.ok ? 'Task terkirim ('+r.status+')' : 'Gagal: HTTP '+r.status, !r.ok);
  loadAll();
}
function openWifi(id, ssid){activeWifiId=id;wifiDevId.textContent=id;inSsid.value=ssid;inPass.value='';dlgWifi.showModal();}
async function submitWifi(){
  const ssid = inSsid.value.trim(), pass = inPass.value.trim();
  if(!ssid) return toast('SSID wajib diisi', true);
  if(pass && pass.length < 8) return toast('Password min 8 karakter', true);
  const pv = [['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID',ssid,'xsd:string']];
  if(pass){pv.push(['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.KeyPassphrase',pass,'xsd:string']);}
  await sendTask(activeWifiId,{name:'setParameterValues',parameterValues:pv});
  dlgWifi.close();
}
function showJson(id){const d = devices.find(x=>x._id===id);jsonBox.textContent=JSON.stringify(d||{},null,2);dlgJson.showModal();}
async function delDev(id){if(!confirm('Hapus perangkat '+id+' dari SQLite3?'))return;await fetch(NBI+'/devices/'+encodeURIComponent(id),{method:'DELETE'});loadAll();}
loadAll();
setInterval(loadAll, 15000);
</script>
</body>
</html>`;
}

function createUiServer() {
  return http.createServer((req, res) => {
    const s = getAllSettings();
    const serverHost = String(s.public_ip || '').trim() || resolveRequestHost(req, CONFIG.DETECTED_IP);
    const timeoutSec = Math.max(60, parseInt(s.online_timeout_sec || CONFIG.ONLINE_TIMEOUT_SEC, 10) || 1800);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(renderUiHtml(serverHost, timeoutSec));
  });
}

module.exports = {
  createUiServer,
  renderUiHtml,
};
