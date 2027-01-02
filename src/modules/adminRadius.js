'use strict';

/**
 * Simple MikroTik Hotspot & PPPoE RADIUS Interface (/simple/admin/radius)
 * Backed by RadiusSqlite3 (storage/radius.sqlite).
 */

const os = require('node:os');
const store = require('../lib/db');
const radius = require('../lib/radiusSqlite');
const RouterOSAPI = require('../lib/routeros');
const renderLayout = require('../views/layout');
const { requireAdmin } = require('./auth');
const { e, formatBytes, formatNumber, nowDateTime } = require('../lib/utils');

function formatDuration(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = Math.floor(s % 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

async function handleRadiusPage(req, res) {
  if (!requireAdmin(req, res)) return;
  const csrf = req.ensureCsrf('csrf_radius');
  const router = store.resolveActiveRouter(req);
  const status = radius.getRadiusStatus();
  const d = radius.db();

  const users = d
    .prepare(
      `SELECT rc.id, rc.username, rc.value AS password, rc.is_active, rc.expired_at,
              (SELECT groupname FROM radusergroup rug WHERE rug.username = rc.username ORDER BY priority ASC LIMIT 1) AS groupname,
              (SELECT value FROM radreply rr WHERE rr.username = rc.username AND rr.attribute = 'Mikrotik-Rate-Limit' LIMIT 1) AS rate_limit,
              (SELECT value FROM radreply rr WHERE rr.username = rc.username AND rr.attribute = 'Framed-IP-Address' LIMIT 1) AS static_ip,
              (SELECT value FROM radreply rr WHERE rr.username = rc.username AND rr.attribute = 'Service-Type' LIMIT 1) AS service_type,
              (SELECT value FROM radcheck rc2 WHERE rc2.username = rc.username AND rc2.attribute = 'Simultaneous-Use' LIMIT 1) AS sim_use
       FROM radcheck rc
       WHERE rc.attribute IN ('Cleartext-Password', 'User-Password', 'Auth-Type')
       ORDER BY rc.id DESC LIMIT 250`
    )
    .all();

  const groupNames = d
    .prepare('SELECT DISTINCT groupname FROM radgroupreply ORDER BY groupname ASC')
    .all()
    .map((g) => g.groupname);

  const groups = groupNames.map((gname) => {
    const replies = d.prepare('SELECT attribute, value FROM radgroupreply WHERE groupname = ?').all(gname);
    const checks = d.prepare('SELECT attribute, value FROM radgroupcheck WHERE groupname = ?').all(gname);
    const map = {};
    for (const r of replies) map[r.attribute] = r.value;
    for (const c of checks) map[c.attribute] = c.value;
    return {
      groupname: gname,
      rate_limit: map['Mikrotik-Rate-Limit'] || '',
      session_timeout: map['Session-Timeout'] || '',
      framed_pool: map['Framed-Pool'] || '',
      sim_use: map['Simultaneous-Use'] || '',
    };
  });

  const nasList = d.prepare('SELECT * FROM nas ORDER BY id ASC').all();
  const activeSessions = d
    .prepare('SELECT * FROM radacct WHERE acctstoptime IS NULL ORDER BY acctstarttime DESC LIMIT 150')
    .all();
  const postAuths = d
    .prepare('SELECT * FROM radpostauth ORDER BY id DESC LIMIT 60')
    .all();

  let hostIp = String(req.headers.host || '127.0.0.1').split(':')[0];
  try {
    const ifaces = os.networkInterfaces();
    for (const list of Object.values(ifaces)) {
      for (const iface of list || []) {
        if (iface.family === 'IPv4' && !iface.internal) {
          hostIp = iface.address;
          break;
        }
      }
      if (hostIp !== String(req.headers.host || '').split(':')[0]) break;
    }
  } catch {}
  const defaultNasSecret = nasList[0]?.secret || 'doitwifi123';

  const content = `
<div class="main">
  <header class="topbar">
    <div class="topbar-left">
      <h2>🔐 RADIUS Hotspot &amp; PPPoE</h2>
    </div>
    <div class="right">
      <span class="status-pill">
        <span class="status-dot ${status.running ? 'online' : ''}" style="background:${status.running ? '#22c55e' : '#ef4444'}"></span>
        <span>${status.running ? `Aktif (:${status.authPort} / :${status.acctPort})` : 'Mati'}</span>
      </span>
      <span class="status-pill">👥 ${formatNumber(status.users)} User</span>
      <span class="status-pill">🟢 ${formatNumber(status.activeSessions)} Online</span>
      <div data-theme-mount></div>
    </div>
  </header>

  <div class="content">
    <!-- KONTROL RINGKAS -->
    <div class="panel mb-3">
      <div class="panel-body py-2">
        <div class="row align-items-center">
          <div class="col-md-5 mb-2 mb-md-0">
            <div class="d-flex align-items-center" style="gap:8px;">
              <button type="button" class="btn btn-sm ${status.running ? 'btn-warning' : 'btn-success'}" onclick="radAction('${status.running ? 'stop_server' : 'start_server'}')">
                ${status.running ? '⏹️ Matikan RADIUS' : '▶️ Hidupkan RADIUS'}
              </button>
              <button type="button" class="btn btn-sm btn-outline-info" onclick="radAction('restart_server')">🔄 Restart</button>
              <span class="small text-muted">
                Accept: <b class="text-success">${formatNumber(status.authAccepts)}</b> ·
                Reject: <b class="text-danger">${formatNumber(status.authRejects)}</b>
              </span>
            </div>
          </div>
          <div class="col-md-7">
            <form id="formRadConfig" class="form-inline justify-content-md-end" style="gap:6px;">
              <label class="small mb-0">Auth:</label>
              <input type="number" name="radius_auth_port" class="form-control form-control-sm" style="width:76px;" value="${status.authPort}">
              <label class="small mb-0">Acct:</label>
              <input type="number" name="radius_acct_port" class="form-control form-control-sm" style="width:76px;" value="${status.acctPort}">
              <input type="hidden" name="radius_enabled" value="${status.enabled ? '1' : '0'}">
              <button type="submit" class="btn btn-primary btn-sm">💾 Simpan Port</button>
            </form>
          </div>
        </div>
      </div>
    </div>

    <ul class="nav nav-tabs mb-3" role="tablist">
      <li class="nav-item"><a class="nav-link active" data-toggle="tab" href="#tab-users">👤 User Hotspot &amp; PPPoE (${users.length})</a></li>
      <li class="nav-item"><a class="nav-link" data-toggle="tab" href="#tab-groups">📦 Paket / Limit (${groups.length})</a></li>
      <li class="nav-item"><a class="nav-link" data-toggle="tab" href="#tab-sessions">🟢 Online Sekarang (${activeSessions.length})</a></li>
      <li class="nav-item"><a class="nav-link" data-toggle="tab" href="#tab-mikrotik">🛰️ MikroTik &amp; Log</a></li>
    </ul>

    <div class="tab-content">
      <!-- TAB 1: USER HOTSPOT & PPPOE -->
      <div class="tab-pane fade show active" id="tab-users">
        <div class="panel mb-3">
          <div class="panel-head d-flex flex-wrap justify-content-between align-items-center" style="gap:6px;">
            <span>➕ Tambah User Hotspot / PPPoE</span>
            <div class="d-flex flex-wrap" style="gap:6px;">
              <button type="button" class="btn btn-xs btn-info" onclick="radAction('import_mt_hotspot')">📥 Import Hotspot MikroTik</button>
              <button type="button" class="btn btn-xs btn-outline-info" onclick="radAction('import_mt_pppoe')">📥 Import PPPoE MikroTik</button>
            </div>
          </div>
          <div class="panel-body">
            <form id="formRadUser" class="row align-items-end">
              <div class="col-md-2 form-group mb-2">
                <label class="small">Username</label>
                <input type="text" name="username" class="form-control form-control-sm" required placeholder="pelanggan01">
              </div>
              <div class="col-md-2 form-group mb-2">
                <label class="small">Password</label>
                <input type="text" name="password" class="form-control form-control-sm" required placeholder="123456">
              </div>
              <div class="col-md-2 form-group mb-2">
                <label class="small">Layanan</label>
                <select name="service_type" class="form-control form-control-sm">
                  <option value="">Hotspot &amp; PPPoE</option>
                  <option value="2">PPPoE (Framed)</option>
                  <option value="1">Hotspot (Login)</option>
                </select>
              </div>
              <div class="col-md-2 form-group mb-2">
                <label class="small">Paket / Profil</label>
                <select name="groupname" class="form-control form-control-sm">
                  <option value="">-- Custom --</option>
                  ${groups.map((g) => `<option value="${e(g.groupname)}">${e(g.groupname)}</option>`).join('')}
                </select>
              </div>
              <div class="col-md-2 form-group mb-2">
                <label class="small">Limit (Up/Down)</label>
                <input type="text" name="rate_limit" class="form-control form-control-sm" placeholder="5M/10M">
              </div>
              <div class="col-md-1 form-group mb-2">
                <label class="small">IP Static</label>
                <input type="text" name="static_ip" class="form-control form-control-sm" placeholder="opsional">
              </div>
              <div class="col-md-1 form-group mb-2">
                <button type="submit" class="btn btn-success btn-sm btn-block">Simpan</button>
              </div>
            </form>
          </div>
        </div>

        <div class="panel">
          <div class="panel-body table-responsive p-0">
            <table class="table table-sm table-hover mb-0">
              <thead>
                <tr>
                  <th>Username</th>
                  <th>Password</th>
                  <th>Layanan</th>
                  <th>Paket</th>
                  <th>Limit</th>
                  <th>IP Static</th>
                  <th>Status</th>
                  <th class="text-right">Aksi</th>
                </tr>
              </thead>
              <tbody>
                ${
                  users.length
                    ? users
                        .map((u) => {
                          const svc = u.service_type === '2' ? 'PPPoE' : u.service_type === '1' ? 'Hotspot' : 'Semua';
                          return `<tr>
                      <td><b>${e(u.username)}</b></td>
                      <td><code>${e(u.password)}</code></td>
                      <td><span class="badge badge-secondary">${svc}</span></td>
                      <td>${u.groupname ? `<span class="badge badge-info">${e(u.groupname)}</span>` : '-'}</td>
                      <td><code>${e(u.rate_limit || '-')}</code></td>
                      <td><code>${e(u.static_ip || '-')}</code></td>
                      <td>
                        <button type="button" class="btn btn-xs ${Number(u.is_active) ? 'btn-success' : 'btn-secondary'}"
                                onclick="radAction('toggle_user', {username:${JSON.stringify(u.username).replace(/"/g, '&quot;')}})">
                          ${Number(u.is_active) ? 'Aktif' : 'Nonaktif'}
                        </button>
                      </td>
                      <td class="text-right">
                        <button type="button" class="btn btn-xs btn-danger"
                                onclick="radAction('delete_user', {username:${JSON.stringify(u.username).replace(/"/g, '&quot;')}})">Hapus</button>
                      </td>
                    </tr>`;
                        })
                        .join('')
                    : '<tr><td colspan="8" class="text-center text-muted py-3">Belum ada user RADIUS.</td></tr>'
                }
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- TAB 2: PAKET / LIMIT -->
      <div class="tab-pane fade" id="tab-groups">
        <div class="panel mb-3">
          <div class="panel-head d-flex justify-content-between align-items-center">
            <span>➕ Buat Paket / Profil Kecepatan</span>
            <button type="button" class="btn btn-xs btn-outline-primary" onclick="radAction('sync_profiles')">🔄 Sync dari Profil Hotspot</button>
          </div>
          <div class="panel-body">
            <form id="formRadGroup" class="row align-items-end">
              <div class="col-md-3 form-group mb-2">
                <label class="small">Nama Paket</label>
                <input type="text" name="groupname" class="form-control form-control-sm" required placeholder="paket-10m">
              </div>
              <div class="col-md-3 form-group mb-2">
                <label class="small">Rate Limit (Upload/Download)</label>
                <input type="text" name="rate_limit" class="form-control form-control-sm" placeholder="5M/10M">
              </div>
              <div class="col-md-2 form-group mb-2">
                <label class="small">IP Pool PPPoE (opsional)</label>
                <input type="text" name="framed_pool" class="form-control form-control-sm" placeholder="pool-pppoe">
              </div>
              <div class="col-md-2 form-group mb-2">
                <label class="small">Max Login (Perangkat)</label>
                <input type="number" name="sim_use" class="form-control form-control-sm" placeholder="1">
              </div>
              <div class="col-md-2 form-group mb-2">
                <button type="submit" class="btn btn-success btn-sm btn-block">Simpan Paket</button>
              </div>
            </form>
          </div>
        </div>

        <div class="panel">
          <div class="panel-body table-responsive p-0">
            <table class="table table-sm table-hover mb-0">
              <thead>
                <tr><th>Nama Paket</th><th>Rate Limit</th><th>IP Pool</th><th>Max Login</th><th class="text-right">Aksi</th></tr>
              </thead>
              <tbody>
                ${
                  groups.length
                    ? groups
                        .map(
                          (g) => `<tr>
                      <td><b>${e(g.groupname)}</b></td>
                      <td><code>${e(g.rate_limit || '-')}</code></td>
                      <td>${e(g.framed_pool || '-')}</td>
                      <td>${e(g.sim_use || 'Unlimited')}</td>
                      <td class="text-right">
                        <button type="button" class="btn btn-xs btn-danger"
                                onclick="radAction('delete_group', {groupname:${JSON.stringify(g.groupname).replace(/"/g, '&quot;')}})">Hapus</button>
                      </td>
                    </tr>`
                        )
                        .join('')
                    : '<tr><td colspan="5" class="text-center text-muted py-3">Belum ada paket.</td></tr>'
                }
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- TAB 3: ONLINE SEKARANG -->
      <div class="tab-pane fade" id="tab-sessions">
        <div class="panel">
          <div class="panel-head"><span>🟢 User Hotspot &amp; PPPoE Sedang Online</span></div>
          <div class="panel-body table-responsive p-0">
            <table class="table table-sm table-hover mb-0">
              <thead>
                <tr><th>User</th><th>IP</th><th>MAC / Caller</th><th>Router</th><th>Durasi</th><th>Traffic</th><th class="text-right">Aksi</th></tr>
              </thead>
              <tbody>
                ${
                  activeSessions.length
                    ? activeSessions
                        .map(
                          (s) => `<tr>
                      <td><b>${e(s.username)}</b></td>
                      <td><code>${e(s.framedipaddress || '-')}</code></td>
                      <td><small>${e(s.callingstationid || '-')}</small></td>
                      <td><code>${e(s.nasipaddress)}</code></td>
                      <td>${formatDuration(s.acctsessiontime)}</td>
                      <td><small>↑ ${formatBytes(s.acctinputoctets)} · ↓ ${formatBytes(s.acctoutputoctets)}</small></td>
                      <td class="text-right">
                        <button type="button" class="btn btn-xs btn-warning" onclick="radAction('kick_session', {radacctid:${s.radacctid}})">⚡ Kick</button>
                        <button type="button" class="btn btn-xs btn-outline-danger" onclick="radAction('close_session', {radacctid:${s.radacctid}})">Tutup</button>
                      </td>
                    </tr>`
                        )
                        .join('')
                    : '<tr><td colspan="7" class="text-center text-muted py-3">Belum ada user online via RADIUS.</td></tr>'
                }
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- TAB 4: MIKROTIK & LOG -->
      <div class="tab-pane fade" id="tab-mikrotik">
        <div class="row">
          <div class="col-lg-6">
            <div class="panel mb-3">
              <div class="panel-head"><span>⚡ Pasang Otomatis ke MikroTik (${e(router.name || router.host || '-')})</span></div>
              <div class="panel-body">
                <form id="formApplyMt" class="row align-items-end mb-2">
                  <div class="col-md-5 form-group mb-2">
                    <label class="small">IP Server RADIUS (terlihat dari MikroTik)</label>
                    <input type="text" name="radius_ip" class="form-control form-control-sm" value="${e(hostIp)}" required>
                  </div>
                  <div class="col-md-4 form-group mb-2">
                    <label class="small">Secret RADIUS</label>
                    <input type="text" name="secret" class="form-control form-control-sm" value="${e(defaultNasSecret)}" required>
                  </div>
                  <div class="col-md-3 form-group mb-2">
                    <button type="submit" class="btn btn-primary btn-sm btn-block">⚡ Pasang</button>
                  </div>
                </form>
                <small class="text-muted d-block mb-2">Mode MikroTik: <b>Local dulu → jika tidak ada baru ke RADIUS</b> (default <code>use-radius=yes</code>). Copy-paste Terminal:</small>
<pre class="p-2 rounded bg-dark text-light mb-0" style="font-size:11.5px;">/radius add service=hotspot,ppp address=${e(hostIp)} secret="${e(defaultNasSecret)}" authentication-port=${status.authPort} accounting-port=${status.acctPort}
/radius incoming set accept=yes port=3799
/ppp aaa set use-radius=yes accounting=yes interim-update=5m
/ip hotspot profile set [find] use-radius=yes</pre>
              </div>
            </div>

            <div class="panel mb-3">
              <div class="panel-head"><span>🛰️ Daftar NAS / Router Diizinkan</span></div>
              <div class="panel-body">
                <form id="formRadNas" class="row align-items-end mb-2">
                  <div class="col-4"><input type="text" name="nasname" class="form-control form-control-sm" required placeholder="IP (0.0.0.0)"></div>
                  <div class="col-3"><input type="text" name="shortname" class="form-control form-control-sm" placeholder="Nama"></div>
                  <div class="col-3"><input type="text" name="secret" class="form-control form-control-sm" required placeholder="Secret"></div>
                  <div class="col-2"><button type="submit" class="btn btn-success btn-sm btn-block">+</button></div>
                </form>
                <table class="table table-sm mb-0">
                  <thead><tr><th>IP NAS</th><th>Nama</th><th>Secret</th><th class="text-right">Aksi</th></tr></thead>
                  <tbody>
                    ${nasList
                      .map(
                        (n) => `<tr>
                        <td><code>${e(n.nasname)}</code></td>
                        <td>${e(n.shortname)}</td>
                        <td><code>${e(n.secret)}</code></td>
                        <td class="text-right"><button type="button" class="btn btn-xs btn-danger" onclick="radAction('delete_nas', {id:${n.id}})">Hapus</button></td>
                      </tr>`
                      )
                      .join('')}
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          <div class="col-lg-6">
            <div class="panel mb-3">
              <div class="panel-head"><span>📥 Import dari Database RADIUS Lama (.db / .sqlite)</span></div>
              <div class="panel-body">
                <form id="formRadImport" enctype="multipart/form-data" class="row align-items-end">
                  <div class="col-8 form-group mb-1">
                    <label class="small">Pilih file <code>radius.db</code> / <code>radius.sqlite</code></label>
                    <input type="file" name="dbfile" accept=".db,.sqlite,.sqlite3" class="form-control-file form-control-sm" required>
                  </div>
                  <div class="col-4 form-group mb-1">
                    <button type="submit" class="btn btn-info btn-sm btn-block">📥 Import</button>
                  </div>
                </form>
                <small class="text-muted">Mendukung tabel standar FreeRADIUS maupun database KWHotspot RADIUS.</small>
              </div>
            </div>

            <div class="panel">
              <div class="panel-head d-flex justify-content-between align-items-center">
                <span>📜 Log Login Terakhir</span>
                <button type="button" class="btn btn-xs btn-outline-danger" onclick="radAction('clear_logs')">🗑️ Bersihkan</button>
              </div>
              <div class="panel-body table-responsive p-0">
                <table class="table table-sm table-hover mb-0">
                  <thead><tr><th>Waktu</th><th>User</th><th>Hasil</th><th>Keterangan</th></tr></thead>
                  <tbody>
                    ${
                      postAuths.length
                        ? postAuths
                            .map(
                              (l) => `<tr>
                          <td><small>${e(l.authdate)}</small></td>
                          <td><b>${e(l.username)}</b></td>
                          <td><span class="badge ${l.reply === 'Access-Accept' ? 'badge-success' : 'badge-danger'}">${l.reply === 'Access-Accept' ? 'OK' : 'Tolak'}</span></td>
                          <td><small>${e(l.reason || '-')}</small></td>
                        </tr>`
                            )
                            .join('')
                        : '<tr><td colspan="4" class="text-center text-muted py-3">Belum ada log login.</td></tr>'
                    }
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</div>`;

  const extraScripts = `
<script>
const RAD_CSRF = ${JSON.stringify(csrf)};
async function radPost(payload) {
  const res = await fetch('/simple/admin/radius/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ csrf: RAD_CSRF, ...payload })
  });
  return res.json();
}
async function radAction(action, extra = {}) {
  const d = await radPost({ action, ...extra });
  if (d && d.ok) {
    Swal.fire({ icon: 'success', title: 'Berhasil', text: d.msg || 'OK', timer: 1400, showConfirmButton: false })
      .then(() => location.reload());
  } else {
    Swal.fire('Gagal', (d && d.msg) || 'Terjadi kesalahan', 'error');
  }
}
function bindRadForm(id, action) {
  const f = document.getElementById(id);
  if (!f) return;
  f.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const data = Object.fromEntries(new FormData(f).entries());
    await radAction(action, data);
  });
}
bindRadForm('formRadConfig', 'save_config');
bindRadForm('formRadUser', 'save_user');
bindRadForm('formRadGroup', 'save_group');
bindRadForm('formRadNas', 'save_nas');
bindRadForm('formApplyMt', 'apply_mikrotik');

document.getElementById('formRadImport')?.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  fd.append('csrf', RAD_CSRF);
  const res = await fetch('/simple/admin/radius/import', { method: 'POST', body: fd });
  const d = await res.json();
  if (d && d.ok) {
    Swal.fire({ icon: 'success', title: 'Import Berhasil', text: d.msg, timer: 1800, showConfirmButton: false })
      .then(() => location.reload());
  } else {
    Swal.fire('Gagal', (d && d.msg) || 'Gagal import database', 'error');
  }
});
</script>`;

  res.html(renderLayout(req, {
    pageTitle: 'RADIUS Hotspot & PPPoE',
    content,
    extraScripts,
  }));
}

async function handleRadiusApi(req, res) {
  if (!requireAdmin(req, res)) return;
  if (!req.verifyCsrf(req.body?.csrf, 'csrf_radius')) {
    return res.json({ ok: false, msg: 'CSRF token tidak valid.' }, 403);
  }

  const action = String(req.body.action || '').trim();
  const d = radius.db();

  try {
    if (action === 'save_config') {
      const enabled = String(req.body.radius_enabled || '0') === '1' ? '1' : '0';
      const authPort = Math.max(1024, Math.min(65535, Number(req.body.radius_auth_port) || 1812));
      const acctPort = Math.max(1024, Math.min(65535, Number(req.body.radius_acct_port) || 1813));
      store.setSetting('radius_enabled', enabled);
      store.setSetting('radius_auth_port', String(authPort));
      store.setSetting('radius_acct_port', String(acctPort));
      if (enabled === '1') radius.restartRadiusServers();
      else radius.stopRadiusServers();
      return res.json({ ok: true, msg: 'Port RADIUS disimpan.' });
    }

    if (action === 'start_server') {
      store.setSetting('radius_enabled', '1');
      radius.startRadiusServers();
      return res.json({ ok: true, msg: 'Server RADIUS dihidupkan.' });
    }

    if (action === 'stop_server') {
      store.setSetting('radius_enabled', '0');
      radius.stopRadiusServers();
      return res.json({ ok: true, msg: 'Server RADIUS dimatikan.' });
    }

    if (action === 'restart_server') {
      store.setSetting('radius_enabled', '1');
      radius.restartRadiusServers();
      return res.json({ ok: true, msg: 'Server RADIUS di-restart.' });
    }

    if (action === 'save_user') {
      const username = String(req.body.username || '').trim();
      const password = String(req.body.password || '').trim();
      const groupname = String(req.body.groupname || '').trim();
      const rateLimit = String(req.body.rate_limit || '').trim();
      const staticIp = String(req.body.static_ip || '').trim();
      const serviceType = String(req.body.service_type || '').trim();
      if (!username || !password) return res.json({ ok: false, msg: 'Username & password wajib diisi.' }, 400);

      d.prepare("DELETE FROM radcheck WHERE username = ? AND attribute IN ('Cleartext-Password','User-Password')").run(username);
      d.prepare("INSERT INTO radcheck (username, attribute, op, value, is_active) VALUES (?, 'Cleartext-Password', ':=', ?, 1)").run(username, password);

      d.prepare('DELETE FROM radusergroup WHERE username = ?').run(username);
      if (groupname) {
        d.prepare('INSERT INTO radusergroup (username, groupname, priority) VALUES (?, ?, 1)').run(username, groupname);
      }

      d.prepare("DELETE FROM radreply WHERE username = ? AND attribute IN ('Mikrotik-Rate-Limit','Framed-IP-Address','Service-Type')").run(username);
      if (rateLimit) d.prepare("INSERT INTO radreply (username, attribute, op, value) VALUES (?, 'Mikrotik-Rate-Limit', ':=', ?)").run(username, rateLimit);
      if (staticIp) d.prepare("INSERT INTO radreply (username, attribute, op, value) VALUES (?, 'Framed-IP-Address', ':=', ?)").run(username, staticIp);
      if (serviceType) d.prepare("INSERT INTO radreply (username, attribute, op, value) VALUES (?, 'Service-Type', ':=', ?)").run(username, serviceType);

      return res.json({ ok: true, msg: `User '${username}' disimpan.` });
    }

    if (action === 'toggle_user') {
      const username = String(req.body.username || '').trim();
      const row = d.prepare('SELECT is_active FROM radcheck WHERE username = ? LIMIT 1').get(username);
      if (!row) return res.json({ ok: false, msg: 'User tidak ditemukan.' }, 404);
      const next = Number(row.is_active) ? 0 : 1;
      d.prepare('UPDATE radcheck SET is_active = ? WHERE username = ?').run(next, username);
      return res.json({ ok: true, msg: `User '${username}' ${next ? 'diaktifkan' : 'dinonaktifkan'}.` });
    }

    if (action === 'delete_user') {
      const username = String(req.body.username || '').trim();
      d.prepare('DELETE FROM radcheck WHERE username = ?').run(username);
      d.prepare('DELETE FROM radreply WHERE username = ?').run(username);
      d.prepare('DELETE FROM radusergroup WHERE username = ?').run(username);
      return res.json({ ok: true, msg: `User '${username}' dihapus.` });
    }

    if (action === 'save_group') {
      const groupname = String(req.body.groupname || '').trim();
      if (!groupname) return res.json({ ok: false, msg: 'Nama paket wajib diisi.' }, 400);
      d.prepare('DELETE FROM radgroupreply WHERE groupname = ?').run(groupname);
      d.prepare('DELETE FROM radgroupcheck WHERE groupname = ?').run(groupname);

      const rateLimit = String(req.body.rate_limit || '').trim();
      const framedPool = String(req.body.framed_pool || '').trim();
      if (rateLimit) d.prepare("INSERT INTO radgroupreply (groupname, attribute, op, value) VALUES (?, 'Mikrotik-Rate-Limit', ':=', ?)").run(groupname, rateLimit);
      if (framedPool) d.prepare("INSERT INTO radgroupreply (groupname, attribute, op, value) VALUES (?, 'Framed-Pool', ':=', ?)").run(groupname, framedPool);
      const simUse = Number(req.body.sim_use || 0);
      if (simUse > 0) {
        d.prepare("INSERT INTO radgroupcheck (groupname, attribute, op, value) VALUES (?, 'Simultaneous-Use', ':=', ?)").run(groupname, String(simUse));
      }
      return res.json({ ok: true, msg: `Paket '${groupname}' disimpan.` });
    }

    if (action === 'delete_group') {
      const groupname = String(req.body.groupname || '').trim();
      d.prepare('DELETE FROM radgroupreply WHERE groupname = ?').run(groupname);
      d.prepare('DELETE FROM radgroupcheck WHERE groupname = ?').run(groupname);
      return res.json({ ok: true, msg: `Paket '${groupname}' dihapus.` });
    }

    if (action === 'sync_profiles') {
      const profiles = store.app().prepare('SELECT * FROM profiles').all();
      let count = 0;
      for (const p of profiles) {
        const gname = String(p.profile || p.name || '').trim();
        if (!gname) continue;
        const exists = d.prepare('SELECT id FROM radgroupreply WHERE groupname = ? LIMIT 1').get(gname);
        if (!exists) {
          d.prepare("INSERT INTO radgroupreply (groupname, attribute, op, value) VALUES (?, 'Acct-Interim-Interval', ':=', '300')").run(gname);
          count++;
        }
      }
      return res.json({ ok: true, msg: `${count} profil disinkronkan.` });
    }

    if (action === 'save_nas') {
      const nasname = String(req.body.nasname || '').trim();
      const shortname = String(req.body.shortname || nasname).trim();
      const secret = String(req.body.secret || '').trim();
      if (!nasname || !secret) return res.json({ ok: false, msg: 'IP NAS & Secret wajib diisi.' }, 400);
      d.prepare('INSERT INTO nas (nasname, shortname, type, ports, secret, is_active) VALUES (?, ?, ?, 3799, ?, 1)').run(
        nasname,
        shortname,
        'mikrotik',
        secret
      );
      return res.json({ ok: true, msg: `NAS ${nasname} ditambahkan.` });
    }

    if (action === 'delete_nas') {
      d.prepare('DELETE FROM nas WHERE id = ?').run(Number(req.body.id || 0));
      return res.json({ ok: true, msg: 'NAS dihapus.' });
    }

    if (action === 'import_mt_hotspot') {
      const router = store.resolveActiveRouter(req);
      if (!router?.host) return res.json({ ok: false, msg: 'MikroTik aktif belum dikonfigurasi.' }, 400);
      const api = new RouterOSAPI({ timeout: 12000 });
      const ok = await api.connect(router.host, router.username, router.password, router.port || 8728);
      if (!ok) return res.json({ ok: false, msg: `Gagal konek ke MikroTik: ${api.errorStr}` }, 500);

      const profs = await api.comm('/ip/hotspot/user/profile/print');
      let grpCount = 0;
      for (const p of profs) {
        const gname = String(p.name || '').trim();
        if (!gname) continue;
        const ex = d.prepare('SELECT id FROM radgroupreply WHERE groupname = ? LIMIT 1').get(gname);
        if (!ex) {
          const rate = String(p['rate-limit'] || '').trim();
          const shared = Number(p['shared-users'] || 0);
          if (rate) d.prepare("INSERT INTO radgroupreply (groupname, attribute, op, value) VALUES (?, 'Mikrotik-Rate-Limit', ':=', ?)").run(gname, rate);
          else d.prepare("INSERT INTO radgroupreply (groupname, attribute, op, value) VALUES (?, 'Acct-Interim-Interval', ':=', '300')").run(gname);
          if (shared > 0) d.prepare("INSERT INTO radgroupcheck (groupname, attribute, op, value) VALUES (?, 'Simultaneous-Use', ':=', ?)").run(gname, String(shared));
          grpCount++;
        }
      }

      const users = await api.comm('/ip/hotspot/user/print');
      let usrCount = 0;
      for (const u of users) {
        const uname = String(u.name || '').trim();
        if (!uname || uname === 'default-trial') continue;
        const pass = String(u.password || uname).trim();
        const active = u.disabled === 'true' ? 0 : 1;
        const ex = d.prepare("SELECT id FROM radcheck WHERE username = ? AND attribute = 'Cleartext-Password' LIMIT 1").get(uname);
        if (!ex) {
          d.prepare("INSERT INTO radcheck (username, attribute, op, value, is_active) VALUES (?, 'Cleartext-Password', ':=', ?, ?)").run(uname, pass, active);
          const grp = String(u.profile || '').trim();
          if (grp) d.prepare('INSERT INTO radusergroup (username, groupname, priority) VALUES (?, ?, 1)').run(uname, grp);
          d.prepare("INSERT INTO radreply (username, attribute, op, value) VALUES (?, 'Service-Type', ':=', '1')").run(uname);
          usrCount++;
        }
      }
      return res.json({ ok: true, msg: `Berhasil import ${usrCount} user Hotspot & ${grpCount} profil dari MikroTik.` });
    }

    if (action === 'import_mt_pppoe') {
      const router = store.resolveActiveRouter(req);
      if (!router?.host) return res.json({ ok: false, msg: 'MikroTik aktif belum dikonfigurasi.' }, 400);
      const api = new RouterOSAPI({ timeout: 12000 });
      const ok = await api.connect(router.host, router.username, router.password, router.port || 8728);
      if (!ok) return res.json({ ok: false, msg: `Gagal konek ke MikroTik: ${api.errorStr}` }, 500);

      const secrets = await api.comm('/ppp/secret/print');
      let usrCount = 0;
      for (const s of secrets) {
        const uname = String(s.name || '').trim();
        if (!uname) continue;
        const pass = String(s.password || uname).trim();
        const active = s.disabled === 'true' ? 0 : 1;
        const ex = d.prepare("SELECT id FROM radcheck WHERE username = ? AND attribute = 'Cleartext-Password' LIMIT 1").get(uname);
        if (!ex) {
          d.prepare("INSERT INTO radcheck (username, attribute, op, value, is_active) VALUES (?, 'Cleartext-Password', ':=', ?, ?)").run(uname, pass, active);
          const grp = String(s.profile || '').trim();
          if (grp) d.prepare('INSERT INTO radusergroup (username, groupname, priority) VALUES (?, ?, 1)').run(uname, grp);
          d.prepare("INSERT INTO radreply (username, attribute, op, value) VALUES (?, 'Service-Type', ':=', '2')").run(uname);
          if (s['remote-address']) {
            d.prepare("INSERT INTO radreply (username, attribute, op, value) VALUES (?, 'Framed-IP-Address', ':=', ?)").run(uname, String(s['remote-address']));
          }
          usrCount++;
        }
      }
      return res.json({ ok: true, msg: `Berhasil import ${usrCount} user PPPoE dari MikroTik.` });
    }

    if (action === 'apply_mikrotik') {
      const router = store.resolveActiveRouter(req);
      if (!router?.host) return res.json({ ok: false, msg: 'MikroTik aktif belum dikonfigurasi.' }, 400);
      const radIp = String(req.body.radius_ip || '').trim();
      const secret = String(req.body.secret || 'doitwifi123').trim();
      const status = radius.getRadiusStatus();
      // Ensure NAS entry exists for Docker bridge / router IP with matching secret
      for (const nasIp of ['172.17.0.1', router.host, '0.0.0.0']) {
        const ex = d.prepare('SELECT id FROM nas WHERE nasname = ? LIMIT 1').get(nasIp);
        if (ex) d.prepare('UPDATE nas SET secret = ?, is_active = 1 WHERE id = ?').run(secret, ex.id);
        else d.prepare('INSERT INTO nas (nasname, shortname, type, ports, secret, is_active) VALUES (?, ?, ?, 3799, ?, 1)').run(nasIp, nasIp, 'mikrotik', secret);
      }
      const api = new RouterOSAPI({ timeout: 8000 });
      const ok = await api.connect(router.host, router.username, router.password, router.port || 8728);
      if (!ok) return res.json({ ok: false, msg: `Gagal konek ke MikroTik: ${api.errorStr}` }, 500);

      await api.comm('/radius/add', [
        '=service=hotspot,ppp',
        `=address=${radIp}`,
        `=secret=${secret}`,
        `=authentication-port=${status.authPort}`,
        `=accounting-port=${status.acctPort}`,
        '=timeout=3s',
      ]);
      await api.comm('/radius/incoming/set', ['=accept=yes', '=port=3799']);
      await api.comm('/ppp/aaa/set', ['=use-radius=yes', '=accounting=yes', '=interim-update=5m']);
      const hsProfs = await api.comm('/ip/hotspot/profile/print');
      for (const hp of hsProfs) {
        if (hp['.id']) await api.comm('/ip/hotspot/profile/set', [`=.id=${hp['.id']}`, '=use-radius=yes']);
      }
      return res.json({ ok: true, msg: 'RADIUS Hotspot & PPPoE berhasil dipasang ke MikroTik!' });
    }

    if (action === 'kick_session') {
      const radacctid = Number(req.body.radacctid || 0);
      const sess = d.prepare('SELECT * FROM radacct WHERE radacctid = ?').get(radacctid);
      if (!sess) return res.json({ ok: false, msg: 'Sesi tidak ditemukan.' }, 404);
      const nas =
        d.prepare('SELECT * FROM nas WHERE nasname = ? AND is_active = 1 LIMIT 1').get(sess.nasipaddress) ||
        d.prepare("SELECT * FROM nas WHERE nasname IN ('0.0.0.0', '*') AND is_active = 1 LIMIT 1").get();
      if (!nas) return res.json({ ok: false, msg: 'NAS tidak ditemukan.' }, 404);
      const r = await radius.sendDisconnectRequest({
        nasIp: sess.nasipaddress,
        port: nas.ports || 3799,
        secret: nas.secret,
        username: sess.username,
        sessionId: sess.acctsessionid,
        framedIp: sess.framedipaddress,
      });
      if (r.ok) {
        d.prepare("UPDATE radacct SET acctstoptime = ?, acctterminatecause = 'Admin-Reset' WHERE radacctid = ?").run(nowDateTime(), radacctid);
      }
      return res.json(r);
    }

    if (action === 'close_session') {
      d.prepare("UPDATE radacct SET acctstoptime = ?, acctterminatecause = 'Admin-Close' WHERE radacctid = ?").run(
        nowDateTime(),
        Number(req.body.radacctid || 0)
      );
      return res.json({ ok: true, msg: 'Sesi ditutup.' });
    }

    if (action === 'clear_logs') {
      d.exec('DELETE FROM radpostauth');
      return res.json({ ok: true, msg: 'Log dibersihkan.' });
    }

    return res.json({ ok: false, msg: `Aksi '${action}' tidak dikenal.` }, 400);
  } catch (err) {
    return res.json({ ok: false, msg: err.message || 'Server error' }, 500);
  }
}

async function handleRadiusImport(req, res) {
  if (!requireAdmin(req, res)) return;
  if (!req.verifyCsrf(req.body?.csrf, 'csrf_radius')) {
    return res.json({ ok: false, msg: 'CSRF token tidak valid.' }, 403);
  }
  const file = req.files?.dbfile;
  if (!file || !file.buffer) {
    return res.json({ ok: false, msg: 'File database tidak ditemukan.' }, 400);
  }
  try {
    const r = radius.importFromSqliteBuffer(file.buffer);
    return res.json({
      ok: true,
      msg: `Import selesai: +${r.stats.users} user, +${r.stats.groups} paket, +${r.stats.nas} NAS.`,
    });
  } catch (err) {
    return res.json({ ok: false, msg: err.message || 'Gagal membaca file SQLite.' }, 400);
  }
}

function registerAdminRadiusRoutes(router) {
  router.all('/simple/admin/radius', handleRadiusPage);
  router.all('/simple/admin/radius/api', handleRadiusApi);
  router.all('/simple/admin/radius/import', handleRadiusImport);
}

module.exports = { registerAdminRadiusRoutes };
