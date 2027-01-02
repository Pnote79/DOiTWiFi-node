'use strict';

/**
 * Admin UI & API for RadiusSqlite3 (/simple/admin/radius)
 */

const store = require('../lib/db');
const radius = require('../lib/radiusSqlite');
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
      `SELECT rc.id, rc.username, rc.attribute, rc.value AS password, rc.is_active, rc.expired_at, rc.created_at,
              (SELECT groupname FROM radusergroup rug WHERE rug.username = rc.username ORDER BY priority ASC LIMIT 1) AS groupname,
              (SELECT value FROM radreply rr WHERE rr.username = rc.username AND rr.attribute = 'Mikrotik-Rate-Limit' LIMIT 1) AS rate_limit,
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
      idle_timeout: map['Idle-Timeout'] || '',
      framed_pool: map['Framed-Pool'] || '',
      sim_use: map['Simultaneous-Use'] || '',
      address_list: map['Mikrotik-Address-List'] || '',
    };
  });

  const nasList = d.prepare('SELECT * FROM nas ORDER BY id ASC').all();
  const activeSessions = d
    .prepare('SELECT * FROM radacct WHERE acctstoptime IS NULL ORDER BY acctstarttime DESC LIMIT 150')
    .all();
  const recentSessions = d
    .prepare('SELECT * FROM radacct WHERE acctstoptime IS NOT NULL ORDER BY radacctid DESC LIMIT 80')
    .all();
  const postAuths = d
    .prepare('SELECT * FROM radpostauth ORDER BY id DESC LIMIT 100')
    .all();

  const hostIp = String(req.headers.host || '127.0.0.1').split(':')[0];
  const defaultNasSecret = nasList[0]?.secret || 'doitwifi123';

  const content = `
<div class="main">
  <header class="topbar">
    <div class="topbar-left">
      <h2>🔐 RadiusSqlite3 · Server &amp; Manajemen</h2>
    </div>
    <div class="right">
      <span class="status-pill">
        <span class="status-dot ${status.running ? 'online' : ''}" style="background:${status.running ? '#22c55e' : '#ef4444'}"></span>
        <span>${status.running ? `Aktif (:${status.authPort} / :${status.acctPort})` : 'Nonaktif'}</span>
      </span>
      <span class="status-pill">👥 ${formatNumber(status.users)} User</span>
      <span class="status-pill">🟢 ${formatNumber(status.activeSessions)} Sesi Aktif</span>
      <div data-theme-mount></div>
    </div>
  </header>

  <div class="content">
    <div class="panel mb-3">
      <div class="panel-head d-flex align-items-center justify-content-between">
        <span>⚙️ Kontrol Server RADIUS (SQLite3: <code>storage/radius.sqlite</code>)</span>
        <div class="d-flex" style="gap:6px;">
          <button type="button" class="btn btn-sm ${status.running ? 'btn-warning' : 'btn-success'}" onclick="radAction('${status.running ? 'stop_server' : 'start_server'}')">
            ${status.running ? '⏹️ Stop Server' : '▶️ Start Server'}
          </button>
          <button type="button" class="btn btn-sm btn-info" onclick="radAction('restart_server')">🔄 Restart</button>
        </div>
      </div>
      <div class="panel-body">
        <form id="formRadConfig" class="row align-items-end">
          <div class="col-md-3 form-group mb-2">
            <label class="small font-weight-bold">Status Auto-Start</label>
            <select name="radius_enabled" class="form-control form-control-sm">
              <option value="1" ${status.enabled ? 'selected' : ''}>Aktif (Auto-start)</option>
              <option value="0" ${!status.enabled ? 'selected' : ''}>Nonaktif</option>
            </select>
          </div>
          <div class="col-md-2 form-group mb-2">
            <label class="small font-weight-bold">Port Auth (UDP)</label>
            <input type="number" name="radius_auth_port" class="form-control form-control-sm" value="${status.authPort}" min="1024" max="65535">
          </div>
          <div class="col-md-2 form-group mb-2">
            <label class="small font-weight-bold">Port Acct (UDP)</label>
            <input type="number" name="radius_acct_port" class="form-control form-control-sm" value="${status.acctPort}" min="1024" max="65535">
          </div>
          <div class="col-md-3 form-group mb-2">
            <div class="small text-muted">
              Accept: <b class="text-success">${formatNumber(status.authAccepts)}</b> ·
              Reject: <b class="text-danger">${formatNumber(status.authRejects)}</b> ·
              Acct: <b class="text-info">${formatNumber(status.acctRequests)}</b>
            </div>
          </div>
          <div class="col-md-2 form-group mb-2">
            <button type="submit" class="btn btn-primary btn-sm btn-block">💾 Simpan &amp; Apply</button>
          </div>
        </form>
      </div>
    </div>

    <ul class="nav nav-tabs mb-3" id="radTabs" role="tablist">
      <li class="nav-item"><a class="nav-link active" data-toggle="tab" href="#tab-users">👤 User RADIUS (${users.length})</a></li>
      <li class="nav-item"><a class="nav-link" data-toggle="tab" href="#tab-groups">📦 Group / Profil (${groups.length})</a></li>
      <li class="nav-item"><a class="nav-link" data-toggle="tab" href="#tab-nas">🛰️ NAS &amp; Script MikroTik (${nasList.length})</a></li>
      <li class="nav-item"><a class="nav-link" data-toggle="tab" href="#tab-sessions">🟢 Sesi Aktif (${activeSessions.length})</a></li>
      <li class="nav-item"><a class="nav-link" data-toggle="tab" href="#tab-logs">📜 Auth Logs (${postAuths.length})</a></li>
    </ul>

    <div class="tab-content">
      <!-- TAB USERS -->
      <div class="tab-pane fade show active" id="tab-users">
        <div class="panel mb-3">
          <div class="panel-head"><span>➕ Tambah / Update User RADIUS</span></div>
          <div class="panel-body">
            <form id="formRadUser" class="row align-items-end">
              <div class="col-md-2 form-group mb-2">
                <label class="small">Username</label>
                <input type="text" name="username" class="form-control form-control-sm" required placeholder="user01">
              </div>
              <div class="col-md-2 form-group mb-2">
                <label class="small">Password</label>
                <input type="text" name="password" class="form-control form-control-sm" required placeholder="123456">
              </div>
              <div class="col-md-2 form-group mb-2">
                <label class="small">Group / Profil</label>
                <select name="groupname" class="form-control form-control-sm">
                  <option value="">-- Tanpa Group --</option>
                  ${groups.map((g) => `<option value="${e(g.groupname)}">${e(g.groupname)}</option>`).join('')}
                </select>
              </div>
              <div class="col-md-2 form-group mb-2">
                <label class="small">Rate-Limit (opsional)</label>
                <input type="text" name="rate_limit" class="form-control form-control-sm" placeholder="5M/10M">
              </div>
              <div class="col-md-1 form-group mb-2">
                <label class="small">Sim-Use</label>
                <input type="number" name="sim_use" class="form-control form-control-sm" min="0" placeholder="1">
              </div>
              <div class="col-md-2 form-group mb-2">
                <label class="small">Expired (opsional)</label>
                <input type="text" name="expired_at" class="form-control form-control-sm" placeholder="2027-12-31 23:59:59">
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
                  <th>Group</th>
                  <th>Rate-Limit</th>
                  <th>Sim-Use</th>
                  <th>Expired</th>
                  <th>Status</th>
                  <th class="text-right">Aksi</th>
                </tr>
              </thead>
              <tbody>
                ${
                  users.length
                    ? users
                        .map(
                          (u) => `<tr>
                      <td><b>${e(u.username)}</b></td>
                      <td><code>${e(u.password)}</code></td>
                      <td>${u.groupname ? `<span class="badge badge-info">${e(u.groupname)}</span>` : '-'}</td>
                      <td><code>${e(u.rate_limit || '-')}</code></td>
                      <td>${e(u.sim_use || '-')}</td>
                      <td><small>${e(u.expired_at || '-')}</small></td>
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
                    </tr>`
                        )
                        .join('')
                    : '<tr><td colspan="8" class="text-center text-muted py-3">Belum ada user RADIUS.</td></tr>'
                }
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- TAB GROUPS -->
      <div class="tab-pane fade" id="tab-groups">
        <div class="panel mb-3">
          <div class="panel-head d-flex justify-content-between align-items-center">
            <span>➕ Tambah / Update Group RADIUS</span>
            <button type="button" class="btn btn-xs btn-outline-primary" onclick="radAction('sync_profiles')">🔄 Sync dari Profil Paket</button>
          </div>
          <div class="panel-body">
            <form id="formRadGroup" class="row align-items-end">
              <div class="col-md-2 form-group mb-2">
                <label class="small">Nama Group</label>
                <input type="text" name="groupname" class="form-control form-control-sm" required placeholder="paket-10m">
              </div>
              <div class="col-md-2 form-group mb-2">
                <label class="small">Mikrotik-Rate-Limit</label>
                <input type="text" name="rate_limit" class="form-control form-control-sm" placeholder="5M/10M">
              </div>
              <div class="col-md-2 form-group mb-2">
                <label class="small">Session-Timeout (dtk)</label>
                <input type="number" name="session_timeout" class="form-control form-control-sm" placeholder="86400">
              </div>
              <div class="col-md-2 form-group mb-2">
                <label class="small">Framed-Pool</label>
                <input type="text" name="framed_pool" class="form-control form-control-sm" placeholder="pool-pppoe">
              </div>
              <div class="col-md-2 form-group mb-2">
                <label class="small">Simultaneous-Use</label>
                <input type="number" name="sim_use" class="form-control form-control-sm" placeholder="1">
              </div>
              <div class="col-md-2 form-group mb-2">
                <button type="submit" class="btn btn-success btn-sm btn-block">Simpan Group</button>
              </div>
            </form>
          </div>
        </div>

        <div class="panel">
          <div class="panel-body table-responsive p-0">
            <table class="table table-sm table-hover mb-0">
              <thead>
                <tr>
                  <th>Group</th>
                  <th>Mikrotik-Rate-Limit</th>
                  <th>Session-Timeout</th>
                  <th>Framed-Pool</th>
                  <th>Sim-Use</th>
                  <th class="text-right">Aksi</th>
                </tr>
              </thead>
              <tbody>
                ${
                  groups.length
                    ? groups
                        .map(
                          (g) => `<tr>
                      <td><b>${e(g.groupname)}</b></td>
                      <td><code>${e(g.rate_limit || '-')}</code></td>
                      <td>${e(g.session_timeout || '-')}</td>
                      <td>${e(g.framed_pool || '-')}</td>
                      <td>${e(g.sim_use || '-')}</td>
                      <td class="text-right">
                        <button type="button" class="btn btn-xs btn-danger"
                                onclick="radAction('delete_group', {groupname:${JSON.stringify(g.groupname).replace(/"/g, '&quot;')}})">Hapus</button>
                      </td>
                    </tr>`
                        )
                        .join('')
                    : '<tr><td colspan="6" class="text-center text-muted py-3">Belum ada group.</td></tr>'
                }
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- TAB NAS & SCRIPT -->
      <div class="tab-pane fade" id="tab-nas">
        <div class="panel mb-3">
          <div class="panel-head"><span>➕ Tambah NAS (MikroTik Client)</span></div>
          <div class="panel-body">
            <form id="formRadNas" class="row align-items-end">
              <div class="col-md-3 form-group mb-2">
                <label class="small">IP NAS (0.0.0.0 = semua)</label>
                <input type="text" name="nasname" class="form-control form-control-sm" required placeholder="192.168.88.1">
              </div>
              <div class="col-md-2 form-group mb-2">
                <label class="small">Shortname</label>
                <input type="text" name="shortname" class="form-control form-control-sm" placeholder="rb-pusat">
              </div>
              <div class="col-md-3 form-group mb-2">
                <label class="small">RADIUS Secret</label>
                <input type="text" name="secret" class="form-control form-control-sm" required placeholder="doitwifi123">
              </div>
              <div class="col-md-2 form-group mb-2">
                <label class="small">Port CoA</label>
                <input type="number" name="ports" class="form-control form-control-sm" value="3799">
              </div>
              <div class="col-md-2 form-group mb-2">
                <button type="submit" class="btn btn-success btn-sm btn-block">Tambah NAS</button>
              </div>
            </form>
          </div>
        </div>

        <div class="panel mb-3">
          <div class="panel-body table-responsive p-0">
            <table class="table table-sm table-hover mb-0">
              <thead>
                <tr><th>IP NAS</th><th>Shortname</th><th>Secret</th><th>CoA Port</th><th>Status</th><th class="text-right">Aksi</th></tr>
              </thead>
              <tbody>
                ${nasList
                  .map(
                    (n) => `<tr>
                    <td><code>${e(n.nasname)}</code></td>
                    <td>${e(n.shortname)}</td>
                    <td><code>${e(n.secret)}</code></td>
                    <td>${Number(n.ports || 3799)}</td>
                    <td>${Number(n.is_active) ? '<span class="badge badge-success">Aktif</span>' : '<span class="badge badge-secondary">Off</span>'}</td>
                    <td class="text-right">
                      <button type="button" class="btn btn-xs btn-danger" onclick="radAction('delete_nas', {id:${n.id}})">Hapus</button>
                    </td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table>
          </div>
        </div>

        <div class="panel">
          <div class="panel-head"><span>📋 Script Konfigurasi MikroTik RouterOS (Copy-Paste Terminal)</span></div>
          <div class="panel-body">
<pre class="p-2 rounded bg-dark text-light mb-0" style="font-size:12px;">/radius add service=hotspot,ppp address=${e(hostIp)} secret="${e(defaultNasSecret)}" authentication-port=${status.authPort} accounting-port=${status.acctPort} timeout=3000ms
/radius incoming set accept=yes port=3799
/ppp aaa set use-radius=yes accounting=yes interim-update=5m
/ip hotspot profile set [find] use-radius=yes</pre>
          </div>
        </div>
      </div>

      <!-- TAB SESSIONS -->
      <div class="tab-pane fade" id="tab-sessions">
        <div class="panel mb-3">
          <div class="panel-head"><span>🟢 Sesi Aktif (Online)</span></div>
          <div class="panel-body table-responsive p-0">
            <table class="table table-sm table-hover mb-0">
              <thead>
                <tr><th>User</th><th>IP Framed</th><th>MAC / Calling ID</th><th>NAS IP</th><th>Durasi</th><th>Upload / Download</th><th class="text-right">Aksi</th></tr>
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
                        <button type="button" class="btn btn-xs btn-warning" onclick="radAction('kick_session', {radacctid:${s.radacctid}})">⚡ Kick CoA</button>
                        <button type="button" class="btn btn-xs btn-outline-danger" onclick="radAction('close_session', {radacctid:${s.radacctid}})">Tutup</button>
                      </td>
                    </tr>`
                        )
                        .join('')
                    : '<tr><td colspan="7" class="text-center text-muted py-3">Tidak ada sesi aktif.</td></tr>'
                }
              </tbody>
            </table>
          </div>
        </div>

        <div class="panel">
          <div class="panel-head"><span>📜 Riwayat Sesi Selesai</span></div>
          <div class="panel-body table-responsive p-0">
            <table class="table table-sm table-hover mb-0">
              <thead><tr><th>User</th><th>IP</th><th>Mulai</th><th>Selesai</th><th>Durasi</th><th>Traffic</th></tr></thead>
              <tbody>
                ${
                  recentSessions.length
                    ? recentSessions
                        .map(
                          (s) => `<tr>
                      <td>${e(s.username)}</td>
                      <td><code>${e(s.framedipaddress || '-')}</code></td>
                      <td><small>${e(s.acctstarttime || '-')}</small></td>
                      <td><small>${e(s.acctstoptime || '-')}</small></td>
                      <td>${formatDuration(s.acctsessiontime)}</td>
                      <td><small>↑ ${formatBytes(s.acctinputoctets)} · ↓ ${formatBytes(s.acctoutputoctets)}</small></td>
                    </tr>`
                        )
                        .join('')
                    : '<tr><td colspan="6" class="text-center text-muted py-3">Belum ada riwayat sesi.</td></tr>'
                }
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- TAB AUTH LOGS -->
      <div class="tab-pane fade" id="tab-logs">
        <div class="panel">
          <div class="panel-head d-flex justify-content-between align-items-center">
            <span>📜 Log Autentikasi Terakhir</span>
            <button type="button" class="btn btn-xs btn-outline-danger" onclick="radAction('clear_logs')">🗑️ Bersihkan Log</button>
          </div>
          <div class="panel-body table-responsive p-0">
            <table class="table table-sm table-hover mb-0">
              <thead><tr><th>Waktu</th><th>Username</th><th>Hasil</th><th>Alasan / Group</th><th>NAS IP</th><th>MAC / Calling ID</th></tr></thead>
              <tbody>
                ${
                  postAuths.length
                    ? postAuths
                        .map(
                          (l) => `<tr>
                      <td><small>${e(l.authdate)}</small></td>
                      <td><b>${e(l.username)}</b></td>
                      <td><span class="badge ${l.reply === 'Access-Accept' ? 'badge-success' : 'badge-danger'}">${e(l.reply)}</span></td>
                      <td><small>${e(l.reason || '-')}</small></td>
                      <td><code>${e(l.nasipaddress || '-')}</code></td>
                      <td><small>${e(l.callingstationid || '-')}</small></td>
                    </tr>`
                        )
                        .join('')
                    : '<tr><td colspan="6" class="text-center text-muted py-3">Belum ada log autentikasi.</td></tr>'
                }
              </tbody>
            </table>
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
</script>`;

  res.html(renderLayout(req, {
    pageTitle: 'RadiusSqlite3',
    content,
    extraScripts,
  }));
}

async function handleRadiusApi(req, res) {
  if (!requireAdmin(req, res)) return;
  if (!req.verifyCsrf('csrf_radius', req.body.csrf)) {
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
      return res.json({ ok: true, msg: 'Konfigurasi RadiusSqlite3 disimpan.' });
    }

    if (action === 'start_server') {
      store.setSetting('radius_enabled', '1');
      const r = radius.startRadiusServers();
      return res.json({ ok: true, msg: r.running ? 'Server RADIUS dijalankan.' : 'Server RADIUS aktif.' });
    }

    if (action === 'stop_server') {
      store.setSetting('radius_enabled', '0');
      radius.stopRadiusServers();
      return res.json({ ok: true, msg: 'Server RADIUS dihentikan.' });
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
      const simUse = Number(req.body.sim_use || 0);
      const expiredAt = String(req.body.expired_at || '').trim();
      if (!username || !password) return res.json({ ok: false, msg: 'Username & password wajib diisi.' }, 400);

      d.prepare("DELETE FROM radcheck WHERE username = ? AND attribute IN ('Cleartext-Password','User-Password','Simultaneous-Use')").run(username);
      d.prepare("INSERT INTO radcheck (username, attribute, op, value, is_active, expired_at) VALUES (?, 'Cleartext-Password', ':=', ?, 1, ?)").run(username, password, expiredAt);
      if (simUse > 0) {
        d.prepare("INSERT INTO radcheck (username, attribute, op, value, is_active) VALUES (?, 'Simultaneous-Use', ':=', ?, 1)").run(username, String(simUse));
      }

      d.prepare('DELETE FROM radusergroup WHERE username = ?').run(username);
      if (groupname) {
        d.prepare('INSERT INTO radusergroup (username, groupname, priority) VALUES (?, ?, 1)').run(username, groupname);
      }

      d.prepare("DELETE FROM radreply WHERE username = ? AND attribute = 'Mikrotik-Rate-Limit'").run(username);
      if (rateLimit) {
        d.prepare("INSERT INTO radreply (username, attribute, op, value) VALUES (?, 'Mikrotik-Rate-Limit', ':=', ?)").run(username, rateLimit);
      }
      return res.json({ ok: true, msg: `User RADIUS '${username}' disimpan.` });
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
      if (!groupname) return res.json({ ok: false, msg: 'Nama group wajib diisi.' }, 400);
      d.prepare('DELETE FROM radgroupreply WHERE groupname = ?').run(groupname);
      d.prepare('DELETE FROM radgroupcheck WHERE groupname = ?').run(groupname);

      const pairs = [
        ['Mikrotik-Rate-Limit', String(req.body.rate_limit || '').trim()],
        ['Session-Timeout', String(req.body.session_timeout || '').trim()],
        ['Framed-Pool', String(req.body.framed_pool || '').trim()],
      ];
      for (const [attr, val] of pairs) {
        if (val) d.prepare("INSERT INTO radgroupreply (groupname, attribute, op, value) VALUES (?, ?, ':=', ?)").run(groupname, attr, val);
      }
      const simUse = Number(req.body.sim_use || 0);
      if (simUse > 0) {
        d.prepare("INSERT INTO radgroupcheck (groupname, attribute, op, value) VALUES (?, 'Simultaneous-Use', ':=', ?)").run(groupname, String(simUse));
      }
      return res.json({ ok: true, msg: `Group '${groupname}' disimpan.` });
    }

    if (action === 'delete_group') {
      const groupname = String(req.body.groupname || '').trim();
      d.prepare('DELETE FROM radgroupreply WHERE groupname = ?').run(groupname);
      d.prepare('DELETE FROM radgroupcheck WHERE groupname = ?').run(groupname);
      return res.json({ ok: true, msg: `Group '${groupname}' dihapus.` });
    }

    if (action === 'sync_profiles') {
      const profiles = store.app().prepare('SELECT * FROM profiles').all();
      let count = 0;
      for (const p of profiles) {
        const gname = String(p.profile || p.name || '').trim();
        if (!gname) continue;
        const exists = d.prepare('SELECT id FROM radgroupreply WHERE groupname = ? LIMIT 1').get(gname);
        if (!exists) {
          // Convert validity like '1d', '30d', '1h' to seconds if possible
          let sec = 0;
          const m = String(p.validity || '').trim().match(/^(\d+)\s*([dhm])$/i);
          if (m) {
            const n = Number(m[1]);
            const u = m[2].toLowerCase();
            sec = u === 'd' ? n * 86400 : u === 'h' ? n * 3600 : n * 60;
          }
          if (sec > 0) {
            d.prepare("INSERT INTO radgroupreply (groupname, attribute, op, value) VALUES (?, 'Session-Timeout', ':=', ?)").run(gname, String(sec));
          } else {
            d.prepare("INSERT INTO radgroupreply (groupname, attribute, op, value) VALUES (?, 'Acct-Interim-Interval', ':=', '300')").run(gname);
          }
          count++;
        }
      }
      return res.json({ ok: true, msg: `${count} profil paket disinkronkan ke radgroupreply.` });
    }

    if (action === 'save_nas') {
      const nasname = String(req.body.nasname || '').trim();
      const shortname = String(req.body.shortname || nasname).trim();
      const secret = String(req.body.secret || '').trim();
      const ports = Number(req.body.ports || 3799);
      if (!nasname || !secret) return res.json({ ok: false, msg: 'IP NAS & Secret wajib diisi.' }, 400);
      d.prepare('INSERT INTO nas (nasname, shortname, type, ports, secret, is_active) VALUES (?, ?, ?, ?, ?, 1)').run(
        nasname,
        shortname,
        'mikrotik',
        ports,
        secret
      );
      return res.json({ ok: true, msg: `NAS ${nasname} ditambahkan.` });
    }

    if (action === 'delete_nas') {
      const id = Number(req.body.id || 0);
      d.prepare('DELETE FROM nas WHERE id = ?').run(id);
      return res.json({ ok: true, msg: 'NAS dihapus.' });
    }

    if (action === 'kick_session') {
      const radacctid = Number(req.body.radacctid || 0);
      const sess = d.prepare('SELECT * FROM radacct WHERE radacctid = ?').get(radacctid);
      if (!sess) return res.json({ ok: false, msg: 'Sesi tidak ditemukan.' }, 404);
      const nas = d.prepare('SELECT * FROM nas WHERE nasname = ? AND is_active = 1 LIMIT 1').get(sess.nasipaddress)
        || d.prepare("SELECT * FROM nas WHERE nasname IN ('0.0.0.0', '*') AND is_active = 1 LIMIT 1").get();
      if (!nas) return res.json({ ok: false, msg: 'NAS tidak ditemukan untuk CoA.' }, 404);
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
      const radacctid = Number(req.body.radacctid || 0);
      d.prepare("UPDATE radacct SET acctstoptime = ?, acctterminatecause = 'Admin-Close' WHERE radacctid = ?").run(nowDateTime(), radacctid);
      return res.json({ ok: true, msg: 'Sesi ditutup secara lokal.' });
    }

    if (action === 'clear_logs') {
      d.exec('DELETE FROM radpostauth');
      return res.json({ ok: true, msg: 'Log autentikasi dibersihkan.' });
    }

    return res.json({ ok: false, msg: `Aksi '${action}' tidak dikenal.` }, 400);
  } catch (err) {
    return res.json({ ok: false, msg: err.message || 'Server error' }, 500);
  }
}

function registerAdminRadiusRoutes(router) {
  router.get('/simple/admin/radius', handleRadiusPage);
  router.post('/simple/admin/radius/api', handleRadiusApi);
}

module.exports = { registerAdminRadiusRoutes };
