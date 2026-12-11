'use strict';

/**
 * Admin Network Modules — Pro UI Edition (Hotspot + PPPoE + Static/AP + ACS)
 */

const store = require('../lib/db');
const renderLayout = require('../views/layout');
const { requireAdmin } = require('./auth');
const { createHotspotVoucherInRouter } = require('./shop');
const { e, formatNumber, formatBytes } = require('../lib/utils');

function offlineBanner(online) {
  return online
    ? ''
    : '<div class="alert alert-danger py-2 px-3 small mb-3" style="border-radius:10px;">⚠️ Router MikroTik sedang tidak terhubung. <a href="/simple/admin/settings" class="alert-link ml-1">Buka Settings</a></div>';
}

// ==================== HOTSPOT ACTIVE ====================

async function handleHotspotActive(req, res) {
  if (!requireAdmin(req, res, req.method === 'POST')) return;
  const router = store.resolveActiveRouter(req);
  const api = await store.connectRouter(router, 5000);

  if (req.method === 'POST') {
    if (!api) return res.json({ ok: false, error: 'MikroTik offline' }, 503);
    try {
      const id = String(req.body.id || '').trim();
      if (req.body.act === 'kick' && id) {
        await api.comm('/ip/hotspot/active/remove', { '.id': id });
        return res.json({ ok: true });
      }
      return res.json({ ok: false, error: 'Aksi tidak valid' }, 400);
    } finally {
      api.disconnect();
    }
  }

  let list = [];
  const online = Boolean(api);
  if (api) {
    try { list = await api.comm('/ip/hotspot/active/print'); } finally { api.disconnect(); }
  }

  const totalDown = list.reduce((s, r) => s + Number(r['bytes-out'] || 0), 0);
  const totalUp = list.reduce((s, r) => s + Number(r['bytes-in'] || 0), 0);

  const trs = list.length
    ? list
        .map(
          (r) => `<tr>
        <td><strong>${e(r.user || '-')}</strong><div class="small text-muted">${e(r.server || 'all')}</div></td>
        <td><code>${e(r.address || '-')}</code></td>
        <td><code style="font-size:11px;">${e(r['mac-address'] || '-')}</code></td>
        <td>${e(r.uptime || '-')}</td>
        <td><span class="text-danger font-weight-bold">⬇ ${formatBytes(r['bytes-out'])}</span> · <span class="text-success font-weight-bold">⬆ ${formatBytes(r['bytes-in'])}</span></td>
        <td class="text-right"><button class="btn btn-xs btn-outline-danger" onclick="hsKick('${e(r['.id'])}','${e(r.user)}')">Putuskan</button></td>
      </tr>`
        )
        .join('')
    : '<tr><td colspan="6" class="text-center text-muted py-4">Tidak ada user hotspot aktif saat ini.</td></tr>';

  const content = `
<header class="pro-topbar">
  <div><h2>📡 Hotspot User Aktif</h2><div class="pro-sub">Pantau sesi login hotspot realtime &amp; putuskan sesi jika diperlukan</div></div>
  <div class="pro-actions">
    <input type="text" id="qSearch" class="form-control form-control-sm pro-search" placeholder="🔍 Cari user, IP, MAC..." oninput="filterTbl()">
    <button class="btn btn-sm btn-outline-primary" onclick="location.reload()">🔄 Refresh</button>
  </div>
</header>
<div class="pro-wrap">
  ${offlineBanner(online)}
  <div class="pro-kpis">
    <div class="pro-kpi accent-red"><div class="pro-kpi-lbl">Sesi Aktif</div><div class="pro-kpi-val">${list.length}</div><div class="pro-kpi-sub">User sedang online</div></div>
    <div class="pro-kpi accent-blue"><div class="pro-kpi-lbl">Total Download</div><div class="pro-kpi-val">${formatBytes(totalDown)}</div><div class="pro-kpi-sub">Trafik sesi aktif</div></div>
    <div class="pro-kpi accent-green"><div class="pro-kpi-lbl">Total Upload</div><div class="pro-kpi-val">${formatBytes(totalUp)}</div><div class="pro-kpi-sub">Trafik sesi aktif</div></div>
  </div>
  <div class="card"><div class="table-responsive">
    <table class="table table-hover" id="dataTbl">
      <thead><tr><th>User / Server</th><th>IP Address</th><th>MAC Address</th><th>Uptime</th><th>Traffic</th><th class="text-right">Aksi</th></tr></thead>
      <tbody>${trs}</tbody>
    </table>
  </div></div>
</div>
<script>
function filterTbl(){var q=document.getElementById('qSearch').value.toLowerCase();document.querySelectorAll('#dataTbl tbody tr').forEach(tr=>tr.style.display=tr.textContent.toLowerCase().includes(q)?'':'none');}
function hsKick(id,u){Swal.fire({title:'Putuskan Sesi?',text:'Kick user '+u+' dari hotspot?',icon:'warning',showCancelButton:true,confirmButtonColor:'#e11d48',confirmButtonText:'Ya, Kick'}).then(r=>{if(!r.isConfirmed)return;fetch('/simple/admin/hotspot/active',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({act:'kick',id:id})}).then(x=>x.json()).then(d=>d.ok?location.reload():Swal.fire('Gagal',d.error,'error'));});}
</script>`;
  res.html(renderLayout(req, { pageTitle: 'Hotspot Active', content }));
}

// ==================== HOTSPOT USERS ====================

async function handleHotspotUsers(req, res) {
  if (!requireAdmin(req, res, req.method === 'POST')) return;
  const router = store.resolveActiveRouter(req);

  if (req.method === 'POST') {
    const act = String(req.body.act || '');
    if (act === 'quick_gen') {
      const paket = store.getPaketById(req.body.paket_id);
      if (!paket) return res.json({ ok: false, error: 'Paket tidak ditemukan' }, 404);
      try {
        const out = await createHotspotVoucherInRouter(paket, { router, qty: Number(req.body.qty || 1) });
        return res.json({ ok: true, codes: out.codes, voucher: out.voucher });
      } catch (err) {
        return res.json({ ok: false, error: err.message }, 400);
      }
    }
    const api = await store.connectRouter(router, 5000);
    if (!api) return res.json({ ok: false, error: 'MikroTik offline' }, 503);
    try {
      const id = String(req.body.id || '');
      if (act === 'remove' && id) { await api.comm('/ip/hotspot/user/remove', { '.id': id }); return res.json({ ok: true }); }
      if (act === 'toggle' && id) { await api.comm('/ip/hotspot/user/set', { '.id': id, disabled: req.body.disabled === 'true' ? 'no' : 'yes' }); return res.json({ ok: true }); }
      return res.json({ ok: false, error: 'Aksi tidak valid' }, 400);
    } finally { api.disconnect(); }
  }

  const api = await store.connectRouter(router, 5000);
  const online = Boolean(api);
  let users = [];
  if (api) { try { users = await api.comm('/ip/hotspot/user/print'); } finally { api.disconnect(); } }

  const disabledCnt = users.filter((u) => u.disabled === 'true').length;
  const pakets = store.getPakets('hotspot');
  const pkgOpts = pakets.map((p) => `<option value="${p.id}">${e(p.name)} — Rp ${formatNumber(p.amount)}</option>`).join('');

  const trs = users.slice(0, 300).map((u) => `<tr>
    <td><code>${e(u.name || '-')}</code></td>
    <td><span class="badge badge-info">${e(u.profile || '-')}</span></td>
    <td>${e(u['limit-uptime'] || '-')}</td>
    <td>${e(u.uptime || '0s')}</td>
    <td><span class="badge badge-${u.disabled === 'true' ? 'secondary' : 'success'}">${u.disabled === 'true' ? 'Disabled' : 'Aktif'}</span></td>
    <td class="small text-muted">${e(u.comment || '-')}</td>
    <td class="text-right text-nowrap">
      <button class="btn btn-xs btn-outline-warning" onclick="uAct('toggle','${e(u['.id'])}','${e(u.disabled)}')">${u.disabled === 'true' ? 'Enable' : 'Disable'}</button>
      <button class="btn btn-xs btn-outline-danger" onclick="uAct('remove','${e(u['.id'])}')">🗑</button>
    </td>
  </tr>`).join('');

  const content = `
<header class="pro-topbar">
  <div><h2>🎫 Hotspot Users &amp; Voucher</h2><div class="pro-sub">Kelola seluruh voucher hotspot &amp; generate cepat ke MikroTik</div></div>
  <div class="pro-actions">
    <select id="genPkg" class="form-control form-control-sm" style="width:auto;">${pkgOpts || '<option value="">Belum ada paket</option>'}</select>
    <input type="number" id="genQty" class="form-control form-control-sm" value="1" min="1" max="20" style="width:66px;" title="Jumlah">
    <button class="btn btn-sm btn-success" onclick="quickGen()">⚡ Generate</button>
    <input type="text" id="qSearch" class="form-control form-control-sm pro-search" placeholder="🔍 Cari kode / profile..." oninput="filterTbl()">
  </div>
</header>
<div class="pro-wrap">
  ${offlineBanner(online)}
  <div class="pro-kpis">
    <div class="pro-kpi accent-blue"><div class="pro-kpi-lbl">Total Voucher</div><div class="pro-kpi-val">${users.length}</div><div class="pro-kpi-sub">Menampilkan maks. 300 baris</div></div>
    <div class="pro-kpi accent-green"><div class="pro-kpi-lbl">Status Aktif</div><div class="pro-kpi-val">${users.length - disabledCnt}</div><div class="pro-kpi-sub">Siap / sedang dipakai</div></div>
    <div class="pro-kpi accent-amber"><div class="pro-kpi-lbl">Disabled</div><div class="pro-kpi-val">${disabledCnt}</div><div class="pro-kpi-sub">Dinonaktifkan</div></div>
  </div>
  <div class="card"><div class="table-responsive">
    <table class="table table-hover" id="dataTbl">
      <thead><tr><th>Kode / User</th><th>Profile</th><th>Limit</th><th>Uptime</th><th>Status</th><th>Komentar</th><th class="text-right">Aksi</th></tr></thead>
      <tbody>${trs || '<tr><td colspan="7" class="text-center text-muted py-4">Tidak ada data user hotspot.</td></tr>'}</tbody>
    </table>
  </div></div>
</div>
<script>
function filterTbl(){var q=document.getElementById('qSearch').value.toLowerCase();document.querySelectorAll('#dataTbl tbody tr').forEach(tr=>tr.style.display=tr.textContent.toLowerCase().includes(q)?'':'none');}
function quickGen(){
  var pid=document.getElementById('genPkg').value, qty=document.getElementById('genQty').value;
  if(!pid) return Swal.fire('Info','Tambahkan paket di menu Profil Paket dulu.','info');
  fetch('/simple/admin/hotspot/users',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({act:'quick_gen',paket_id:pid,qty:qty})})
    .then(r=>r.json()).then(d=>{if(d.ok) Swal.fire({icon:'success',title:'Voucher Dibuat!',html:'<code style="font-size:18px;">'+d.voucher+'</code>'}).then(()=>location.reload()); else Swal.fire('Gagal',d.error,'error');});
}
function uAct(act,id,dis){
  if(act==='remove' && !confirm('Hapus voucher ini?')) return;
  fetch('/simple/admin/hotspot/users',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({act:act,id:id,disabled:dis})})
    .then(r=>r.json()).then(d=>d.ok?location.reload():Swal.fire('Gagal',d.error,'error'));
}
</script>`;
  res.html(renderLayout(req, { pageTitle: 'Hotspot Users', content }));
}

// ==================== HOTSPOT PROFILES & PAKET DB ====================

async function handleHotspotProfiles(req, res) {
  if (!requireAdmin(req, res, req.method === 'POST')) return;
  const db = store.app();

  if (req.method === 'POST') {
    const act = String(req.body.act || '');
    if (act === 'save_paket') {
      const id = Number(req.body.id || 0);
      const type = String(req.body.type || 'hotspot');
      const name = String(req.body.name || '').trim();
      const profile = String(req.body.profile || 'default').trim();
      const validity = String(req.body.validity || '').trim();
      const amount = Number(req.body.amount || 0);
      const margin = Number(req.body.margin || 0);
      const limitBytes = String(req.body.limit_bytes || '').trim();
      const length = Math.max(4, Number(req.body.length || 6));
      if (!name || amount <= 0) return res.json({ ok: false, error: 'Nama & harga jual wajib diisi.' }, 400);
      if (id > 0) {
        db.prepare('UPDATE profiles SET type=?, name=?, profile=?, validity=?, amount=?, margin=?, limit_bytes=?, length=? WHERE id=?')
          .run(type, name, profile, validity, amount, margin, limitBytes, length, id);
      } else {
        db.prepare('INSERT INTO profiles (type, name, profile, validity, amount, margin, limit_bytes, quantity, length) VALUES (?,?,?,?,?,?,?,1,?)')
          .run(type, name, profile, validity, amount, margin, limitBytes, length);
      }
      return res.json({ ok: true });
    }
    if (act === 'delete_paket') {
      db.prepare('DELETE FROM profiles WHERE id=?').run(Number(req.body.id || 0));
      return res.json({ ok: true });
    }
    return res.json({ ok: false, error: 'Aksi tidak valid' }, 400);
  }

  const router = store.resolveActiveRouter(req);
  const api = await store.connectRouter(router, 4000);
  let mtProfiles = [];
  if (api) { try { mtProfiles = await api.comm('/ip/hotspot/user/profile/print'); } finally { api.disconnect(); } }
  const dbPakets = store.getPakets();

  const pRows = dbPakets.map((p) => {
    const sell = Number(p.amount || 0);
    const modal = Number(p.margin || 0) > 0 ? Number(p.margin) : sell;
    const profit = Math.max(0, sell - modal);
    return `<tr>
      <td><strong>${e(p.name)}</strong></td>
      <td><span class="badge badge-${p.type === 'member' ? 'warning' : 'primary'}">${e(p.type.toUpperCase())}</span></td>
      <td><code>${e(p.profile)}</code></td>
      <td>${e(p.validity || '-')}${p.limit_bytes ? ` · ${e(p.limit_bytes)} GB` : ''}</td>
      <td class="font-weight-bold">Rp ${formatNumber(sell)}</td>
      <td>Rp ${formatNumber(modal)} <small class="text-success">(+Rp ${formatNumber(profit)})</small></td>
      <td class="text-right"><button class="btn btn-xs btn-outline-danger" onclick="delPkg(${p.id})">🗑 Hapus</button></td>
    </tr>`;
  }).join('');

  const mtOpts = mtProfiles.map((m) => `<option value="${e(m.name)}">${e(m.name)}${m['rate-limit'] ? ` (${e(m['rate-limit'])})` : ''}</option>`).join('');

  const content = `
<header class="pro-topbar">
  <div><h2>📦 Profil Paket Voucher</h2><div class="pro-sub">Atur paket jual untuk Portal Tagihan QRIS &amp; Dashboard Seller (harga modal &amp; profit)</div></div>
</header>
<div class="pro-wrap">
  <div class="card mb-3">
    <div class="card-header">➕ Tambah Paket Baru</div>
    <div class="card-body">
      <form id="pkgForm" class="form-row align-items-end">
        <div class="form-group col-md-2 mb-2"><label class="small">Jenis</label><select name="type" class="form-control form-control-sm"><option value="hotspot">Hotspot</option><option value="member">Member</option></select></div>
        <div class="form-group col-md-2 mb-2"><label class="small">Nama Paket</label><input name="name" class="form-control form-control-sm" placeholder="24 Jam" required></div>
        <div class="form-group col-md-2 mb-2"><label class="small">Profile MikroTik</label>${mtOpts ? `<select name="profile" class="form-control form-control-sm">${mtOpts}</select>` : `<input name="profile" class="form-control form-control-sm" value="default">`}</div>
        <div class="form-group col-md-1 mb-2"><label class="small">Durasi</label><input name="validity" class="form-control form-control-sm" placeholder="1d"></div>
        <div class="form-group col-md-2 mb-2"><label class="small">Harga Jual (Rp)</label><input name="amount" type="number" class="form-control form-control-sm" placeholder="5000" required></div>
        <div class="form-group col-md-2 mb-2"><label class="small">Harga Modal Seller</label><input name="margin" type="number" class="form-control form-control-sm" placeholder="4000"></div>
        <div class="form-group col-md-1 mb-2"><button type="submit" class="btn btn-primary btn-sm btn-block">Simpan</button></div>
      </form>
    </div>
  </div>
  <div class="card"><div class="table-responsive">
    <table class="table table-hover">
      <thead><tr><th>Nama Paket</th><th>Jenis</th><th>Profile MikroTik</th><th>Durasi / Kuota</th><th>Harga Jual</th><th>Modal Seller (Profit)</th><th class="text-right">Aksi</th></tr></thead>
      <tbody>${pRows || '<tr><td colspan="7" class="text-center text-muted py-4">Belum ada paket terdaftar.</td></tr>'}</tbody>
    </table>
  </div></div>
</div>
<script>
document.getElementById('pkgForm').addEventListener('submit', function(ev){
  ev.preventDefault();
  var fd = new FormData(this); var obj = { act: 'save_paket' }; fd.forEach((v,k)=>obj[k]=v);
  fetch('/simple/admin/hotspot/profiles',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(obj)})
    .then(r=>r.json()).then(d=>d.ok?location.reload():Swal.fire('Gagal',d.error,'error'));
});
function delPkg(id){if(!confirm('Hapus paket ini?'))return;fetch('/simple/admin/hotspot/profiles',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({act:'delete_paket',id:id})}).then(()=>location.reload());}
</script>`;
  res.html(renderLayout(req, { pageTitle: 'Profil Paket', content }));
}

// ==================== HOTSPOT HOSTS & BINDINGS ====================

async function handleHotspotHosts(req, res) {
  if (!requireAdmin(req, res, req.method === 'POST')) return;
  const router = store.resolveActiveRouter(req);
  const api = await store.connectRouter(router, 5000);
  if (req.method === 'POST') {
    if (!api) return res.json({ ok: false, error: 'MikroTik offline' }, 503);
    try {
      if (req.body.act === 'remove' && req.body.id) { await api.comm('/ip/hotspot/host/remove', { '.id': String(req.body.id) }); return res.json({ ok: true }); }
      return res.json({ ok: false, error: 'Aksi tidak valid' }, 400);
    } finally { api.disconnect(); }
  }
  const online = Boolean(api);
  let hosts = [];
  if (api) { try { hosts = await api.comm('/ip/hotspot/host/print'); } finally { api.disconnect(); } }
  const authCnt = hosts.filter((h) => h.authorized === 'true').length;
  const bypassCnt = hosts.filter((h) => h.bypassed === 'true').length;

  const trs = hosts.slice(0, 250).map((h) => {
    const st = h.authorized === 'true' ? ['success', 'Authorized'] : h.bypassed === 'true' ? ['info', 'Bypassed'] : ['secondary', 'Guest'];
    return `<tr>
      <td><code>${e(h['mac-address'] || '-')}</code></td>
      <td>${e(h.address || '-')}</td>
      <td>${e(h['to-address'] || '-')}</td>
      <td><span class="badge badge-${st[0]}">${st[1]}</span></td>
      <td class="small text-muted">${e(h.comment || '-')}</td>
      <td class="text-right"><button class="btn btn-xs btn-outline-danger" onclick="rmHost('${e(h['.id'])}')">🗑</button></td>
    </tr>`;
  }).join('');

  res.html(renderLayout(req, {
    pageTitle: 'Hotspot Hosts',
    content: `<header class="pro-topbar">
      <div><h2>🖥️ Hotspot Hosts</h2><div class="pro-sub">Daftar perangkat yang terdeteksi di jaringan Hotspot</div></div>
      <div class="pro-actions"><input type="text" id="qSearch" class="form-control form-control-sm pro-search" placeholder="🔍 Cari MAC / IP..." oninput="filterTbl()"></div>
    </header>
    <div class="pro-wrap">
      ${offlineBanner(online)}
      <div class="pro-kpis">
        <div class="pro-kpi accent-blue"><div class="pro-kpi-lbl">Total Host</div><div class="pro-kpi-val">${hosts.length}</div></div>
        <div class="pro-kpi accent-green"><div class="pro-kpi-lbl">Authorized</div><div class="pro-kpi-val">${authCnt}</div></div>
        <div class="pro-kpi accent-amber"><div class="pro-kpi-lbl">Bypassed</div><div class="pro-kpi-val">${bypassCnt}</div></div>
      </div>
      <div class="card"><div class="table-responsive"><table class="table table-hover" id="dataTbl">
      <thead><tr><th>MAC Address</th><th>IP Address</th><th>To Address</th><th>Status</th><th>Komentar</th><th class="text-right">Aksi</th></tr></thead>
      <tbody>${trs || '<tr><td colspan="6" class="text-center text-muted py-4">Tidak ada host terdeteksi.</td></tr>'}</tbody></table></div></div>
    </div>
    <script>
      function filterTbl(){var q=document.getElementById('qSearch').value.toLowerCase();document.querySelectorAll('#dataTbl tbody tr').forEach(tr=>tr.style.display=tr.textContent.toLowerCase().includes(q)?'':'none');}
      function rmHost(id){fetch('/simple/admin/hotspot/hosts',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({act:'remove',id:id})}).then(()=>location.reload());}
    </script>`,
  }));
}

async function handleHotspotBindings(req, res) {
  if (!requireAdmin(req, res, req.method === 'POST')) return;
  const router = store.resolveActiveRouter(req);
  const api = await store.connectRouter(router, 5000);
  if (req.method === 'POST') {
    if (!api) return res.json({ ok: false, error: 'MikroTik offline' }, 503);
    try {
      if (req.body.act === 'add') {
        const params = { type: String(req.body.type || 'bypassed'), comment: String(req.body.comment || '').trim() };
        if (req.body.mac) params['mac-address'] = String(req.body.mac).trim();
        if (req.body.address) params.address = String(req.body.address).trim();
        await api.comm('/ip/hotspot/ip-binding/add', params);
        return res.json({ ok: true });
      }
      if (req.body.act === 'remove' && req.body.id) { await api.comm('/ip/hotspot/ip-binding/remove', { '.id': String(req.body.id) }); return res.json({ ok: true }); }
      return res.json({ ok: false, error: 'Aksi tidak valid' }, 400);
    } finally { api.disconnect(); }
  }
  const online = Boolean(api);
  let list = [];
  if (api) { try { list = await api.comm('/ip/hotspot/ip-binding/print'); } finally { api.disconnect(); } }
  const trs = list.map((b) => `<tr>
    <td><code>${e(b['mac-address'] || '-')}</code></td>
    <td>${e(b.address || '-')}</td>
    <td><span class="badge badge-${b.type === 'bypassed' ? 'success' : b.type === 'blocked' ? 'danger' : 'info'}">${e(b.type || 'regular')}</span></td>
    <td class="small text-muted">${e(b.comment || '-')}</td>
    <td class="text-right"><button class="btn btn-xs btn-outline-danger" onclick="rmBind('${e(b['.id'])}')">🗑</button></td>
  </tr>`).join('');

  res.html(renderLayout(req, {
    pageTitle: 'IP Bindings',
    content: `<header class="pro-topbar">
      <div><h2>🔗 Hotspot IP Bindings (${list.length})</h2><div class="pro-sub">Bypass / blokir perangkat berdasarkan MAC atau IP Address</div></div>
      <div class="pro-actions"><button class="btn btn-sm btn-primary" onclick="addBind()">➕ Tambah Binding</button></div>
    </header>
    <div class="pro-wrap">
      ${offlineBanner(online)}
      <div class="card"><div class="table-responsive"><table class="table table-hover">
      <thead><tr><th>MAC Address</th><th>Address</th><th>Tipe</th><th>Komentar</th><th class="text-right">Aksi</th></tr></thead>
      <tbody>${trs || '<tr><td colspan="5" class="text-center text-muted py-4">Belum ada IP Binding.</td></tr>'}</tbody></table></div></div>
    </div>
    <script>
      function addBind(){Swal.fire({title:'Tambah IP Binding',html:'<input id="b-m" class="swal2-input" placeholder="MAC Address"><input id="b-a" class="swal2-input" placeholder="IP Address (opsional)"><select id="b-t" class="swal2-input"><option value="bypassed">bypassed</option><option value="regular">regular</option><option value="blocked">blocked</option></select><input id="b-c" class="swal2-input" placeholder="Komentar">',showCancelButton:true,preConfirm:()=>({act:'add',mac:document.getElementById('b-m').value,address:document.getElementById('b-a').value,type:document.getElementById('b-t').value,comment:document.getElementById('b-c').value})}).then(r=>{if(!r.isConfirmed)return;fetch('/simple/admin/hotspot/bindings',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(r.value)}).then(()=>location.reload());});}
      function rmBind(id){if(!confirm('Hapus binding ini?'))return;fetch('/simple/admin/hotspot/bindings',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({act:'remove',id:id})}).then(()=>location.reload());}
    </script>`,
  }));
}

// ==================== PPPOE SECRETS & ACTIVE ====================

async function handlePppoe(req, res) {
  if (!requireAdmin(req, res, req.method === 'POST')) return;
  const router = store.resolveActiveRouter(req);
  const api = await store.connectRouter(router, 5000);

  if (req.method === 'POST') {
    if (!api) return res.json({ ok: false, error: 'MikroTik offline' }, 503);
    try {
      const act = String(req.body.act || '');
      if (act === 'add') {
        await api.comm('/ppp/secret/add', {
          name: String(req.body.name || '').trim(),
          password: String(req.body.password || '').trim(),
          service: 'pppoe',
          profile: String(req.body.profile || 'default').trim(),
          comment: String(req.body.comment || '').trim(),
        });
        return res.json({ ok: true });
      }
      if (act === 'toggle' && req.body.id) { await api.comm('/ppp/secret/set', { '.id': String(req.body.id), disabled: req.body.disabled === 'true' ? 'no' : 'yes' }); return res.json({ ok: true }); }
      if (act === 'kick' && req.body.id) { await api.comm('/ppp/active/remove', { '.id': String(req.body.id) }); return res.json({ ok: true }); }
      return res.json({ ok: false, error: 'Aksi tidak valid' }, 400);
    } finally { api.disconnect(); }
  }

  const online = Boolean(api);
  let secrets = [], active = [];
  if (api) {
    try {
      secrets = await api.comm('/ppp/secret/print');
      active = await api.comm('/ppp/active/print');
    } finally { api.disconnect(); }
  }
  const activeMap = new Map(active.map((a) => [a.name, a]));

  const trs = secrets.map((s) => {
    const a = activeMap.get(s.name);
    const dis = s.disabled === 'true';
    return `<tr>
      <td><strong>${e(s.name)}</strong>${dis ? ' <span class="badge badge-danger">Disabled</span>' : ''}</td>
      <td><span class="badge badge-info">${e(s.profile || '-')}</span></td>
      <td>${a ? `<span class="badge badge-success">ONLINE</span> <code>${e(a.address || '')}</code>` : '<span class="badge badge-secondary">OFFLINE</span>'}</td>
      <td>${e(a ? a.uptime : s['last-logged-out'] || '-')}</td>
      <td class="small text-muted">${e(s.comment || '-')}</td>
      <td class="text-right text-nowrap">
        <button class="btn btn-xs btn-outline-warning" onclick="pppAct('toggle','${e(s['.id'])}','${e(s.disabled)}')">${dis ? 'Enable' : 'Disable'}</button>
        ${a ? `<button class="btn btn-xs btn-outline-danger" onclick="pppAct('kick','${e(a['.id'])}')">Kick</button>` : ''}
      </td>
    </tr>`;
  }).join('');

  res.html(renderLayout(req, {
    pageTitle: 'PPPoE Secrets',
    content: `<header class="pro-topbar">
      <div><h2>🌐 PPPoE Secrets &amp; Active</h2><div class="pro-sub">Manajemen akun pelanggan PPPoE dan status koneksi realtime</div></div>
      <div class="pro-actions">
        <input type="text" id="qSearch" class="form-control form-control-sm pro-search" placeholder="🔍 Cari username / IP..." oninput="filterTbl()">
        <button class="btn btn-sm btn-primary" onclick="addPpp()">➕ Tambah PPPoE</button>
      </div>
    </header>
    <div class="pro-wrap">
      ${offlineBanner(online)}
      <div class="pro-kpis">
        <div class="pro-kpi accent-blue"><div class="pro-kpi-lbl">Total Secrets</div><div class="pro-kpi-val">${secrets.length}</div></div>
        <div class="pro-kpi accent-green"><div class="pro-kpi-lbl">Online</div><div class="pro-kpi-val">${active.length}</div></div>
        <div class="pro-kpi accent-red"><div class="pro-kpi-lbl">Offline</div><div class="pro-kpi-val">${Math.max(0, secrets.length - active.length)}</div></div>
      </div>
      <div class="card"><div class="table-responsive"><table class="table table-hover" id="dataTbl">
        <thead><tr><th>Username</th><th>Profile</th><th>Status / IP</th><th>Uptime / Terakhir</th><th>Komentar</th><th class="text-right">Aksi</th></tr></thead>
        <tbody>${trs || '<tr><td colspan="6" class="text-center text-muted py-4">Belum ada PPPoE secret.</td></tr>'}</tbody>
      </table></div></div>
    </div>
    <script>
      function filterTbl(){var q=document.getElementById('qSearch').value.toLowerCase();document.querySelectorAll('#dataTbl tbody tr').forEach(tr=>tr.style.display=tr.textContent.toLowerCase().includes(q)?'':'none');}
      function pppAct(act,id,dis){fetch('/simple/admin/pppoe',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({act:act,id:id,disabled:dis})}).then(()=>location.reload());}
      function addPpp(){Swal.fire({title:'Tambah PPPoE Secret',html:'<input id="p-u" class="swal2-input" placeholder="Username"><input id="p-p" class="swal2-input" placeholder="Password"><input id="p-pr" class="swal2-input" placeholder="Profile" value="default"><input id="p-c" class="swal2-input" placeholder="Komentar / WA">',showCancelButton:true,preConfirm:()=>({act:'add',name:document.getElementById('p-u').value,password:document.getElementById('p-p').value,profile:document.getElementById('p-pr').value,comment:document.getElementById('p-c').value})}).then(r=>{if(!r.isConfirmed)return;fetch('/simple/admin/pppoe',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(r.value)}).then(()=>location.reload());});}
    </script>`,
  }));
}

// ==================== STATIC / AP (NETWATCH) ====================

async function handleStatic(req, res) {
  if (!requireAdmin(req, res)) return;
  const router = store.resolveActiveRouter(req);
  const api = await store.connectRouter(router, 5000);
  const online = Boolean(api);
  let netwatch = [];
  if (api) { try { netwatch = await api.comm('/tool/netwatch/print'); } finally { api.disconnect(); } }
  const upCnt = netwatch.filter((n) => String(n.status).toLowerCase() === 'up').length;
  const downCnt = netwatch.filter((n) => String(n.status).toLowerCase() === 'down').length;

  const trs = netwatch.map((n) => {
    const isUp = String(n.status).toLowerCase() === 'up';
    return `<tr>
      <td><code>${e(n.host || '-')}</code></td>
      <td><span class="badge badge-${isUp ? 'success' : 'danger'}">${isUp ? '🟢 UP' : '🔴 DOWN'}</span></td>
      <td>${e(n.since || '-')}</td>
      <td>${e(n.interval || '-')}</td>
      <td><strong>${e(n.comment || '-')}</strong></td>
    </tr>`;
  }).join('');

  res.html(renderLayout(req, {
    pageTitle: 'Static / AP Monitor',
    content: `<header class="pro-topbar">
      <div><h2>📶 Monitor AP &amp; Netwatch</h2><div class="pro-sub">Pantau status UP/DOWN Access Point, OLT &amp; perangkat statis</div></div>
      <div class="pro-actions">
        <input type="text" id="qSearch" class="form-control form-control-sm pro-search" placeholder="🔍 Cari IP / nama AP..." oninput="filterTbl()">
        <button class="btn btn-sm btn-outline-primary" onclick="location.reload()">🔄 Refresh</button>
      </div>
    </header>
    <div class="pro-wrap">
      ${offlineBanner(online)}
      <div class="pro-kpis">
        <div class="pro-kpi accent-blue"><div class="pro-kpi-lbl">Total Host</div><div class="pro-kpi-val">${netwatch.length}</div></div>
        <div class="pro-kpi accent-green"><div class="pro-kpi-lbl">Online (UP)</div><div class="pro-kpi-val">${upCnt}</div></div>
        <div class="pro-kpi accent-red"><div class="pro-kpi-lbl">Offline (DOWN)</div><div class="pro-kpi-val">${downCnt}</div></div>
      </div>
      <div class="card"><div class="table-responsive"><table class="table table-hover" id="dataTbl">
      <thead><tr><th>Host / IP</th><th>Status</th><th>Sejak</th><th>Interval</th><th>Nama / Komentar</th></tr></thead>
      <tbody>${trs || '<tr><td colspan="5" class="text-center text-muted py-4">Belum ada data Netwatch di MikroTik.</td></tr>'}</tbody></table></div></div>
    </div>
    <script>function filterTbl(){var q=document.getElementById('qSearch').value.toLowerCase();document.querySelectorAll('#dataTbl tbody tr').forEach(tr=>tr.style.display=tr.textContent.toLowerCase().includes(q)?'':'none');}</script>`,
  }));
}

// ==================== ACS MANAGEMENT ====================

function handleAcs(req, res) {
  if (!requireAdmin(req, res)) return;
  const router = store.resolveActiveRouter(req);
  const acsUrl = String(router.acs_url || store.getSetting('acs_url', '')).trim();
  const body = acsUrl
    ? `<iframe src="${e(acsUrl)}" style="width:100%;height:78vh;border:1px solid var(--th-border,#cbd5e1);border-radius:14px;background:#fff;"></iframe>`
    : `<div class="card"><div class="card-body text-center py-5">
         <h5>URL ACS (GenieACS) Belum Diatur</h5>
         <p class="text-muted small">Silakan isi kolom <strong>ACS URL</strong> di menu Pengaturan Umum terlebih dahulu.</p>
         <a href="/simple/admin/settings" class="btn btn-primary btn-sm">⚙️ Buka Pengaturan Umum</a>
       </div></div>`;
  res.html(renderLayout(req, {
    pageTitle: 'ACS Management',
    content: `<header class="pro-topbar">
      <div><h2>📡 ACS Management (TR-069 / GenieACS)</h2><div class="pro-sub">Remote manajemen modem ONT pelanggan</div></div>
      <div class="pro-actions">${acsUrl ? `<a href="${e(acsUrl)}" target="_blank" class="btn btn-sm btn-primary">↗ Buka di Tab Baru</a>` : ''}</div>
    </header><div class="pro-wrap">${body}</div>`,
  }));
}

function registerAdminNetworkRoutes(router) {
  router.all('/simple/admin/hotspot/active', handleHotspotActive);
  router.all('/simple/admin/hotspot/users', handleHotspotUsers);
  router.all('/simple/admin/hotspot/profiles', handleHotspotProfiles);
  router.all('/simple/admin/hotspot/hosts', handleHotspotHosts);
  router.all('/simple/admin/hotspot/bindings', handleHotspotBindings);
  router.all('/simple/admin/pppoe', handlePppoe);
  router.all('/simple/admin/static', handleStatic);
  router.all('/simple/admin/acs', handleAcs);
}

module.exports = { registerAdminNetworkRoutes };
