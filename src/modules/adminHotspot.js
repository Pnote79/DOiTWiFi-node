'use strict';

/**
 * Exact Node.js port of all 5 PHP Hotspot Admin pages:
 *  - /simple/admin/hotspot/active   (simple/app/admin/hotspot/active.php)
 *  - /simple/admin/hotspot/profiles (simple/app/admin/hotspot/profile.php)
 *  - /simple/admin/hotspot/users    (simple/app/admin/hotspot/user.php)
 *  - /simple/admin/hotspot/hosts    (simple/app/admin/hotspot/host.php)
 *  - /simple/admin/hotspot/bindings (simple/app/admin/hotspot/binding.php)
 *
 * Uses 100% of original public/assets/backend/css/hotspot-*.css & js/hotspot-*.js
 * so all 5 global themes (light, dark, ocean, emerald, royal) & interactions match PHP identically.
 */

const crypto = require('node:crypto');
const store = require('../lib/db');
const renderLayout = require('../views/layout');
const { requireAdmin } = require('./auth');
const { e, formatNumber, nowDateTime, nowTime } = require('../lib/utils');

function hsFmtBytes(bytes) {
  const b = Math.max(0, Number(bytes) || 0);
  if (b >= 1073741824) return `${(b / 1073741824).toFixed(2).replace('.', ',')} GB`;
  if (b >= 1048576) return `${(b / 1048576).toFixed(1).replace('.', ',')} MB`;
  if (b >= 1024) return `${Math.round(b / 1024).toLocaleString('id-ID')} KB`;
  return `${Math.floor(b)} B`;
}

function safeJsonAttr(obj) {
  return e(JSON.stringify(obj));
}

function safeJsonScript(obj) {
  return JSON.stringify(obj).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

function getRouterDisplayName(router) {
  return String(router?.name || router?.host || 'MikroTik').trim() || 'MikroTik';
}

function parseVoucherComment(comment) {
  const c = String(comment || '').trim();
  if (!c) return { seller: 'Admin', generated: '-', note: '' };
  if (/qris/i.test(c)) return { seller: 'QRIS', generated: '-', note: c };
  if (c.includes('|')) {
    const parts = c.split('|').map((s) => s.trim());
    const seller = parts[1] || 'Admin';
    const gen = parts[3] || parts[2] || '-';
    return { seller, generated: gen, note: c };
  }
  return { seller: 'Admin', generated: '-', note: c };
}

function genRandomVoucher(len = 6, prefix = '') {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < len; i++) {
    out += chars[crypto.randomInt(0, chars.length)];
  }
  return String(prefix + out).toUpperCase();
}

function buildHotspotOnLogin(mtProfile, sellPrice, netPrice, validity, expMode = 'remc', lockMac = 'Enable') {
  const mode = ['remc', 'rem', 'ntfc', 'ntf'].includes(expMode) ? expMode : 'remc';
  const lock = lockMac === 'Disable' ? 'Disable' : 'Enable';
  const safeVal = String(validity || '').trim().replace(/[";\r\n]/g, '') || '1d';
  const safePro = String(mtProfile || '').trim().replace(/[";\r\n]/g, '');

  const lockCmd =
    lock === 'Enable'
      ? ':local mac $"mac-address"; /ip hotspot user set mac-address=$mac [find where name=$user];'
      : '';

  const recordCmd = ['remc', 'ntfc'].includes(mode)
    ? ':local time [/system clock get time];' +
      ':local date [/system clock get date];' +
      ':local year [:pick $date 0 4];' +
      ':local month [:pick $date 5 7];' +
      ':local mac $"mac-address";' +
      `:local scriptname "$date-|-$time-|-$user-|-${netPrice}-|-$address-|-$mac-|-${safeVal}-|-${safePro}-|-$comment";` +
      ':local owner "$month$year";' +
      '/system script add name=$scriptname owner=$owner source=$date comment="mikhmon";'
    : '';

  return (
    `:put ",${mode},${sellPrice},${safeVal},${netPrice},,${lock},";` +
    ':local comment [/ip hotspot user get [find where name=$user] comment];' +
    ':local ucode [:pick $comment 0 2];' +
    ':if ($ucode = "vc" or $ucode = "up" or $comment = "") do={' +
    ':local date [/system clock get date];' +
    ':local year [:pick $date 0 4];' +
    ':local month [:pick $date 5 7];' +
    '/system scheduler remove [find where name=$user];' +
    `/system scheduler add name=$user disable=no start-date=$date interval="${safeVal}";` +
    ':delay 2s;' +
    ':local sid [/system scheduler find where name=$user];' +
    ':if ($sid != "") do={' +
    ':local exp [/system scheduler get $sid next-run];' +
    ':local getxp [:len $exp];' +
    ':if ($getxp = 15) do={' +
    ':local d [:pick $exp 0 6];' +
    ':local t [:pick $exp 7 16];' +
    ':local s "/";' +
    ':set exp "$d$s$year $t";' +
    '/ip hotspot user set comment=$exp [find where name=$user];' +
    '};' +
    ':if ($getxp = 8) do={' +
    '/ip hotspot user set comment="$date $exp" [find where name=$user];' +
    '};' +
    ':if ($getxp > 15) do={' +
    '/ip hotspot user set comment=$exp [find where name=$user];' +
    '};' +
    '};' +
    ':delay 1s;' +
    '/system scheduler remove [find where name=$user];' +
    lockCmd +
    recordCmd +
    '};'
  );
}

function buildHotspotMonitorScript(mtProfile) {
  const safePro = String(mtProfile || '').trim().replace(/[";\r\n]/g, '');
  return (
    ':local dateint do={:local montharray ( "jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec" );' +
    ':local days [ :pick $d 4 6 ];' +
    ':local month [ :pick $d 0 3 ];' +
    ':local year [ :pick $d 7 11 ];' +
    ':local monthint ([ :find $montharray $month]);' +
    ':local month ($monthint + 1);' +
    ':if ( [len $month] = 1) do={:local zero ("0");:return [:tonum ("$year$zero$month$days")];} else={:return [:tonum ("$year$month$days")];}}; ' +
    ':local timeint do={ :local hours [ :pick $t 0 2 ]; :local minutes [ :pick $t 3 5 ]; :return ($hours * 60 + $minutes) ; }; ' +
    ':local date [ /system clock get date ]; ' +
    ':local time [ /system clock get time ]; ' +
    ':local today [$dateint d=$date] ; ' +
    ':local curtime [$timeint t=$time] ; ' +
    `:foreach i in [ /ip hotspot user find where profile="${safePro}" ] do={ ` +
    ':local comment [ /ip hotspot user get $i comment]; ' +
    ':local name [ /ip hotspot user get $i name]; ' +
    ':local gettime [:pic $comment 12 20]; ' +
    ':if ([:pic $comment 3] = "/" and [:pic $comment 6] = "/") do={' +
    ':local expd [$dateint d=$comment] ; ' +
    ':local expt [$timeint t=$gettime] ; ' +
    ':if (($expd < $today and $expt < $curtime) or ($expd < $today and $expt > $curtime) or ($expd = $today and $expt < $curtime)) do={ ' +
    '[ /ip hotspot user remove $i ]; [ /ip hotspot active remove [find where user=$name] ];}}}'
  );
}

function parseHotspotOnLoginMeta(onLogin) {
  const s = String(onLogin || '');
  const meta = {
    has_onlogin: s.trim() !== '',
    exp_mode: 'remc',
    lock_mac: 'Enable',
  };
  const m = s.match(/:put\s+",([^,"]*),([^,"]*),([^,"]*),([^,"]*),([^,"]*),([^,"]*),"/);
  if (m) {
    const em = String(m[1] || '').trim().toLowerCase();
    if (['remc', 'rem', 'ntfc', 'ntf', '0'].includes(em)) meta.exp_mode = em;
    const lmRaw = String(m[6] || '').trim().toLowerCase();
    const lm = lmRaw === 'disable' ? 'Disable' : lmRaw === 'enable' ? 'Enable' : '';
    if (lm) meta.lock_mac = lm;
  }
  return meta;
}

// ==================== 1. HOTSPOT ACTIVE (/simple/admin/hotspot/active) ====================

async function handleHotspotActive(req, res) {
  if (!requireAdmin(req, res)) return;
  const router = store.resolveActiveRouter(req);
  const csrfToken = req.ensureCsrf('hs_csrf');
  let successMessage = null;
  let errorMessage = null;

  if (req.method === 'POST' && String(req.body.action || '') === 'kick') {
    const postedToken = String(req.body.csrf_token || '');
    const activeId = String(req.body.active_id || '').trim();
    const userName = String(req.body.username || '').trim();

    if (!req.verifyCsrf(postedToken, 'hs_csrf')) {
      errorMessage = 'Token keamanan tidak valid. Muat ulang halaman lalu coba lagi.';
    } else if (!activeId) {
      errorMessage = 'ID sesi aktif tidak valid.';
    } else {
      const api = await store.connectRouter(router, 5000);
      if (!api) {
        errorMessage = `Tidak dapat terhubung ke router MikroTik (${router.host || '-'}:${router.port || 8728}).`;
      } else {
        try {
          await api.comm('/ip/hotspot/active/remove', { '.id': activeId });
          successMessage = `User hotspot ${userName || activeId} berhasil diputus (kick).`;
        } catch (err) {
          errorMessage = err.message;
        } finally {
          api.disconnect();
        }
      }
    }
  }

  const rows = [];
  const profileSet = new Set();
  const serverSet = new Set();
  let totalDown = 0;
  let totalUp = 0;

  const api = await store.connectRouter(router, 5000);
  if (!api) {
    if (!errorMessage) {
      errorMessage = `Tidak dapat terhubung ke router MikroTik (${router.host || '-'}:${router.port || 8728}).`;
    }
  } else {
    try {
      const activeList = await api.comm('/ip/hotspot/active/print', {
        '.proplist': '.id,user,address,mac-address,server,uptime,session-time-left,bytes-in,bytes-out,comment,login-by',
      });
      const userList = await api.comm('/ip/hotspot/user/print', {
        '.proplist': 'name,profile,comment',
      });
      const leaseList = await api.comm('/ip/dhcp-server/lease/print', {
        '.proplist': 'mac-address,active-mac-address,host-name',
      });

      const userMap = new Map();
      for (const u of userList) {
        const un = String(u.name || '').trim();
        if (un) {
          userMap.set(un, {
            profile: String(u.profile || 'default').trim() || 'default',
            comment: String(u.comment || '').trim(),
          });
        }
      }

      const leaseMap = new Map();
      for (const l of leaseList) {
        const hn = String(l['host-name'] || '').trim();
        if (!hn) continue;
        const m1 = String(l['active-mac-address'] || '').trim().toUpperCase();
        const m2 = String(l['mac-address'] || '').trim().toUpperCase();
        if (m1) leaseMap.set(m1, hn);
        if (m2) leaseMap.set(m2, hn);
      }

      for (const hs of activeList) {
        const uname = String(hs.user || '-').trim() || '-';
        const mac = String(hs['mac-address'] || '-').trim().toUpperCase() || '-';
        const addr = String(hs.address || '-').trim() || '-';
        const server = String(hs.server || 'hotspot').trim() || 'hotspot';
        const uInfo = userMap.get(uname) || { profile: '-', comment: '' };
        const profile = uInfo.profile;
        const comment = String(hs.comment || '').trim() || uInfo.comment;
        const host = leaseMap.get(mac) || 'Unknown Device';

        const bUp = Number(hs['bytes-in'] || 0) || 0;
        const bDown = Number(hs['bytes-out'] || 0) || 0;
        totalUp += bUp;
        totalDown += bDown;

        if (profile && profile !== '-') profileSet.add(profile);
        if (server) serverSet.add(server);

        rows.push({
          id: String(hs['.id'] || ''),
          user: uname,
          profile,
          address: addr,
          mac,
          hostname: host,
          server,
          uptime: String(hs.uptime || '-').trim() || '-',
          time_left: String(hs['session-time-left'] || '').trim(),
          login_by: String(hs['login-by'] || '').trim(),
          comment,
          down: bDown,
          up: bUp,
          total: bDown + bUp,
        });
      }
    } catch (err) {
      if (!errorMessage) errorMessage = err.message;
    } finally {
      api.disconnect();
    }
  }

  rows.sort((a, b) => b.total - a.total);
  const profileList = [...profileSet].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  const serverList = [...serverSet].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  const onlineCount = rows.length;
  const routerName = getRouterDisplayName(router);

  const trs = rows
    .map((row) => {
      const searchStr = `${row.user} ${row.profile} ${row.address} ${row.mac} ${row.hostname} ${row.server} ${row.comment}`.toLowerCase();
      return `<tr class="active-row"
          data-profile="${e(row.profile)}"
          data-server="${e(row.server)}"
          data-search="${e(searchStr)}">
          <td>
              <span class="u-code">${e(row.user)}</span>
              <span class="prof-tag">${e(row.profile)}</span>
          </td>
          <td>
              <span class="ip-chip">${e(row.address)}</span>
              <span class="u-meta">${e(row.server)}${row.login_by ? ' · ' + e(row.login_by) : ''}</span>
          </td>
          <td>
              <span style="font-weight:700;display:block;">${e(row.hostname)}</span>
              <span class="u-meta" style="font-family:monospace;">${e(row.mac)}</span>
          </td>
          <td>
              <div class="trf-row">
                  <span class="trf-dl">↓ ${e(hsFmtBytes(row.down))}</span>
                  <span class="trf-ul">↑ ${e(hsFmtBytes(row.up))}</span>
              </div>
          </td>
          <td>
              <span class="up-badge">⏱ ${e(row.uptime)}</span>
              ${
                row.time_left
                  ? `<span class="u-meta">Sisa: ${e(row.time_left)}</span>`
                  : row.comment
                  ? `<span class="u-meta">${e(row.comment)}</span>`
                  : ''
              }
          </td>
          <td>
              ${
                row.id
                  ? `<form method="post" class="kick-form" data-user="${e(row.user)}">
                      <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                      <input type="hidden" name="action" value="kick">
                      <input type="hidden" name="active_id" value="${e(row.id)}">
                      <input type="hidden" name="username" value="${e(row.user)}">
                      <button type="submit" class="btn-kick">⚡ Kick</button>
                  </form>`
                  : ''
              }
          </td>
      </tr>`;
    })
    .join('');

  const content = `
<header class="hs-topbar">
    <div class="hs-title-group">
        <h1>⚡ Hotspot Active</h1>
        <span class="hs-chip">📡 ${e(routerName)}</span>
    </div>
    <div class="hs-nav">
        <a href="/simple/admin/hotspot/active" class="hs-pill active">⚡ User Aktif</a>
        <a href="/simple/admin/hotspot/users" class="hs-pill">🎟️ User</a>
        <a href="/simple/admin/hotspot/profiles" class="hs-pill">🎛️ Profil</a>
        <a href="/simple/admin/hotspot/hosts" class="hs-pill">🖥️ Host</a>
        <a href="/simple/admin/hotspot/bindings" class="hs-pill">🔗 Binding</a>
        <button type="button" class="hs-pill" id="btn-auto" onclick="toggleAutoRefresh()">⏱ Auto 30s</button>
        <button type="button" class="hs-pill" onclick="location.reload()">🔄</button>
    </div>
</header>

<div class="hs-wrap">
    ${successMessage ? `<div class="hs-alert success" role="alert"><span>✅ ${e(successMessage)}</span></div>` : ''}
    ${
      errorMessage
        ? `<div class="hs-alert error" role="alert">
            <span>⚠️ ${e(errorMessage)}</span>
            <a href="/simple/admin/settings" class="hs-pill">⚙️ Cek Router</a>
        </div>`
        : ''
    }

    <section class="kpi-grid">
        <div class="kpi-card c-on">
            <div class="kpi-lbl">User Online</div>
            <div class="kpi-val">${onlineCount}</div>
            <div class="kpi-sub">Sesi hotspot aktif saat ini</div>
        </div>
        <div class="kpi-card c-down">
            <div class="kpi-lbl">Total Download</div>
            <div class="kpi-val">${e(hsFmtBytes(totalDown))}</div>
            <div class="kpi-sub">Akumulasi trafik masuk client</div>
        </div>
        <div class="kpi-card c-up">
            <div class="kpi-lbl">Total Upload</div>
            <div class="kpi-val">${e(hsFmtBytes(totalUp))}</div>
            <div class="kpi-sub">Akumulasi trafik keluar client</div>
        </div>
        <div class="kpi-card c-prof">
            <div class="kpi-lbl">Profil / Server</div>
            <div class="kpi-val">${profileList.length} / ${serverList.length}</div>
            <div class="kpi-sub">Profil &amp; server hotspot aktif</div>
        </div>
    </section>

    <section class="hs-panel">
        <div class="hs-toolbar">
            <input type="search" id="q" class="hs-input" placeholder="🔍 Cari kode voucher, IP, MAC, nama perangkat, atau catatan..." autocomplete="off">
            <div class="hs-nav">
                <select id="profileFilter" class="hs-select" aria-label="Filter Profil">
                    <option value="">Semua Profil</option>
                    ${profileList.map((pf) => `<option value="${e(pf)}">${e(pf)}</option>`).join('')}
                </select>
                ${
                  serverList.length > 1
                    ? `<select id="serverFilter" class="hs-select" aria-label="Filter Server">
                        <option value="">Semua Server</option>
                        ${serverList.map((sv) => `<option value="${e(sv)}">${e(sv)}</option>`).join('')}
                    </select>`
                    : ''
                }
            </div>
        </div>

        <div class="hs-table-wrap">
            <table class="hs-table">
                <thead>
                    <tr>
                        <th>User / Profil</th>
                        <th>IP &amp; Server</th>
                        <th>Perangkat</th>
                        <th>Traffic</th>
                        <th>Uptime &amp; Info</th>
                        <th>Aksi</th>
                    </tr>
                </thead>
                <tbody>
                    ${trs}
                    <tr id="emptyRow" style="${rows.length > 0 ? 'display:none;' : ''}">
                        <td colspan="6" class="empty-cell">Belum ada user hotspot yang sedang online.</td>
                    </tr>
                </tbody>
            </table>
        </div>

        <div class="hs-foot">
            <span id="visibleInfo">Menampilkan ${onlineCount} dari ${onlineCount} sesi aktif</span>
            <span>Terakhir dimuat: ${e(nowTime())} WIB</span>
        </div>
    </section>
</div>`;

  res.html(
    renderLayout(req, {
      pageTitle: 'Hotspot Active',
      bodyClass: 'light',
      pageCss: ['css/hotspot-active.css'],
      content,
      extraScripts: '<script src="/assets/backend/js/hotspot-active.js"></script>',
    })
  );
}

// ==================== 2. HOTSPOT PROFILES (/simple/admin/hotspot/profiles) ====================

async function handleHotspotProfiles(req, res) {
  if (!requireAdmin(req, res)) return;
  const router = store.resolveActiveRouter(req);
  const db = store.app();
  const csrfToken = req.ensureCsrf('hs_csrf');
  let successMessage = null;
  let errorMessage = null;
  let warningMessage = null;

  if (req.method === 'POST') {
    const postedToken = String(req.body.csrf_token || '');
    const action = String(req.body.action || '').trim();

    if (!req.verifyCsrf(postedToken, 'hs_csrf')) {
      errorMessage = 'Token keamanan tidak valid. Muat ulang halaman lalu coba lagi.';
    } else if (action === 'save_profile') {
      let dbId = Number(req.body.db_id || 0) || 0;
      const mtId = String(req.body.mt_id || '').trim();
      const dispName = String(req.body.p_name || '').trim();
      const mtProfile = String(req.body.p_profile || '').trim().replace(/\s+/g, '');
      const rateLimit = String(req.body.p_simple || '').trim();
      const addrPool = String(req.body.ppool || 'none').trim() || 'none';
      const sharedUsers = Math.max(1, Math.min(100, Number(req.body.shared_users || 1) || 1));
      const validity = String(req.body.p_validity || '1d').trim() || '1d';
      const amount = Math.max(0, Math.floor(Number(req.body.p_price || 0) || 0));
      const margin = Math.max(0, Math.floor(Number(req.body.p_margin || 0) || 0));
      const length = Math.max(4, Math.min(16, Math.floor(Number(req.body.p_length || 6) || 6)));
      const limitBytes = Math.max(0, Math.floor(Number(req.body.p_limitb || 0) || 0));
      const prefix = String(req.body.comment_prefix || '').trim().replace(/[^A-Za-z0-9\-_]/g, '');
      let expMode = String(req.body.exp_mode || 'remc').trim().toLowerCase();
      if (!['remc', 'rem', 'ntfc', 'ntf', '0'].includes(expMode)) expMode = 'remc';
      const lockMac = String(req.body.lock_mac || 'Enable').trim() === 'Disable' ? 'Disable' : 'Enable';
      const writeScript = Boolean(req.body.write_onlogin);

      if (!dispName || !mtProfile) {
        errorMessage = 'Nama tampilan voucher dan nama profile MikroTik wajib diisi.';
      } else {
        let dbOk = false;
        try {
          if (dbId <= 0) {
            const found = db.prepare("SELECT id FROM profiles WHERE type = 'hotspot' AND profile = ? LIMIT 1").get(mtProfile);
            dbId = Number(found?.id || 0);
          }
          if (dbId > 0) {
            db.prepare(
              `UPDATE profiles
               SET name = ?, profile = ?, validity = ?, amount = ?, margin = ?,
                   length = ?, limit_bytes = ?, comment_prefix = ?, p_simple = ?
               WHERE id = ?`
            ).run(dispName, mtProfile, validity, amount, margin, length, limitBytes, prefix, rateLimit, dbId);
          } else {
            db.prepare(
              `INSERT INTO profiles
                (type, name, profile, validity, amount, margin, quantity, length, limit_bytes, comment_prefix, p_simple)
               VALUES ('hotspot', ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`
            ).run(dispName, mtProfile, validity, amount, margin, length, limitBytes, prefix, rateLimit);
          }
          dbOk = true;
        } catch (err) {
          errorMessage = 'Gagal menyimpan ke database: ' + err.message;
        }

        if (dbOk) {
          let mtSynced = false;
          let mtErr = '';
          const api = await store.connectRouter(router, 5000);
          if (!api) {
            mtErr = `Tidak dapat terhubung ke router MikroTik (${router.host || '-'}:${router.port || 8728})`;
          } else {
            try {
              const mtParams = {
                name: mtProfile,
                'shared-users': String(sharedUsers),
                'address-pool': addrPool || 'none',
                'status-autorefresh': '1m',
              };
              if (rateLimit) mtParams['rate-limit'] = rateLimit;
              if (writeScript && mtProfile.toLowerCase() !== 'default') {
                if (expMode === '0') {
                  mtParams['on-login'] = '';
                } else {
                  const netPrice = margin > 0 ? margin : amount;
                  mtParams['on-login'] = buildHotspotOnLogin(mtProfile, amount, netPrice, validity, expMode, lockMac);
                }
              }

              let foundId = mtId;
              if (!foundId) {
                const existing = await api.comm('/ip/hotspot/user/profile/print', { '?name': mtProfile });
                if (Array.isArray(existing) && existing[0]?.['.id']) {
                  foundId = String(existing[0]['.id']);
                }
              }
              if (foundId) {
                mtParams['.id'] = foundId;
                await api.comm('/ip/hotspot/user/profile/set', mtParams);
              } else {
                await api.comm('/ip/hotspot/user/profile/add', mtParams);
              }

              const schName = 'MON-' + mtProfile;
              if (writeScript && mtProfile.toLowerCase() !== 'default') {
                let existingSch = await api.comm('/system/scheduler/print', { '?name': schName });
                if (!Array.isArray(existingSch) || !existingSch[0]?.['.id']) {
                  existingSch = await api.comm('/system/scheduler/print', { '?comment': schName });
                }
                const schId = existingSch?.[0]?.['.id'] ? String(existingSch[0]['.id']) : '';

                if (expMode === '0') {
                  if (schId) await api.comm('/system/scheduler/remove', { '.id': schId });
                } else {
                  const schParams = {
                    name: schName,
                    comment: schName,
                    'start-time': '00:01:00',
                    interval: '00:05:00',
                    'on-event': buildHotspotMonitorScript(mtProfile),
                  };
                  if (schId) {
                    schParams['.id'] = schId;
                    await api.comm('/system/scheduler/set', schParams);
                  } else {
                    await api.comm('/system/scheduler/add', schParams);
                  }
                }
              }
              mtSynced = true;
            } catch (err) {
              mtErr = err.message;
            } finally {
              api.disconnect();
            }
          }

          if (mtSynced) {
            successMessage =
              `Profil "${dispName}" (${mtProfile}) berhasil disimpan ke Database & MikroTik` +
              (writeScript && expMode !== '0' && mtProfile.toLowerCase() !== 'default'
                ? ` (+ on-login & scheduler MON-${mtProfile}).`
                : '.');
          } else {
            warningMessage = `Profil "${dispName}" tersimpan di Database, namun sinkron MikroTik gagal: ${mtErr}`;
          }
        }
      }
    } else if (action === 'delete_profile') {
      const dbId = Number(req.body.db_id || 0) || 0;
      const mtId = String(req.body.mt_id || '').trim();
      const mtName = String(req.body.mt_name || '').trim();

      if (mtName.toLowerCase() === 'default') {
        errorMessage = 'Profile bawaan "default" MikroTik tidak boleh dihapus.';
      } else {
        try {
          if (dbId > 0) {
            db.prepare("DELETE FROM profiles WHERE id = ? AND type = 'hotspot'").run(dbId);
          } else if (mtName) {
            db.prepare("DELETE FROM profiles WHERE profile = ? AND type = 'hotspot'").run(mtName);
          }

          let mtDeleted = false;
          if (mtId) {
            const api = await store.connectRouter(router, 5000);
            if (!api) {
              warningMessage = 'Data dihapus dari Database, tetapi gagal terhubung ke MikroTik.';
            } else {
              try {
                await api.comm('/ip/hotspot/user/profile/remove', { '.id': mtId });
                if (mtName) {
                  const schName = 'MON-' + mtName;
                  let existingSch = await api.comm('/system/scheduler/print', { '?name': schName });
                  if (!Array.isArray(existingSch) || !existingSch[0]?.['.id']) {
                    existingSch = await api.comm('/system/scheduler/print', { '?comment': schName });
                  }
                  if (existingSch?.[0]?.['.id']) {
                    await api.comm('/system/scheduler/remove', { '.id': String(existingSch[0]['.id']) });
                  }
                }
                mtDeleted = true;
              } catch (err) {
                warningMessage = 'Data dihapus dari Database, tetapi gagal menghapus dari MikroTik: ' + err.message;
              } finally {
                api.disconnect();
              }
            }
          }

          if (!warningMessage) {
            successMessage = `Profil ${mtName || '#' + dbId} berhasil dihapus${mtDeleted ? ' dari Database & MikroTik' : ' dari Database'}.`;
          }
        } catch (err) {
          errorMessage = 'Gagal menghapus profil: ' + err.message;
        }
      }
    }
  }

  // Load DB profiles
  const dbProfiles = new Map();
  try {
    const rowsDb = db
      .prepare(
        `SELECT id, name, profile, validity, amount, margin, length, limit_bytes, comment_prefix, p_simple
         FROM profiles WHERE type = 'hotspot' ORDER BY amount ASC, name ASC`
      )
      .all();
    for (const r of rowsDb) {
      const k = String(r.profile || '').trim();
      if (k) dbProfiles.set(k, r);
    }
  } catch {}

  // Load MikroTik profiles + pools + schedulers
  const mtProfiles = new Map();
  const mtSchedulers = new Map();
  const pools = [];
  let mtOnline = false;

  const api = await store.connectRouter(router, 5000);
  if (!api) {
    if (!errorMessage && !warningMessage) {
      warningMessage = `Router MikroTik tidak terjangkau — menampilkan profil dari database lokal.`;
    }
  } else {
    mtOnline = true;
    try {
      const rawMt = await api.comm('/ip/hotspot/user/profile/print', {
        '.proplist': '.id,name,rate-limit,address-pool,shared-users,session-timeout,on-login',
      });
      for (const p of rawMt) {
        const nm = String(p.name || '').trim();
        if (nm) mtProfiles.set(nm, p);
      }

      const rawPool = await api.comm('/ip/pool/print', { '.proplist': 'name' });
      for (const pl of rawPool) {
        const pn = String(pl.name || '').trim();
        if (pn) pools.push(pn);
      }

      const rawSch = await api.comm('/system/scheduler/print', { '.proplist': '.id,name,comment,interval' });
      for (const sc of rawSch) {
        const sn = String(sc.name || '').trim();
        const cm = String(sc.comment || '').trim();
        if (sn) mtSchedulers.set(sn, sc);
        if (cm) mtSchedulers.set(cm, sc);
      }
    } catch (err) {
      if (!errorMessage && !warningMessage) {
        warningMessage = `Router MikroTik tidak terjangkau — menampilkan profil dari database lokal. (${err.message})`;
      }
    } finally {
      api.disconnect();
    }
  }

  const allKeys = [...new Set([...dbProfiles.keys(), ...mtProfiles.keys()])];
  const merged = allKeys.map((profName) => {
    const d = dbProfiles.get(profName) || null;
    const m = mtProfiles.get(profName) || null;
    const amount = Number(d?.amount || 0) || 0;
    const margin = Number(d?.margin || 0) || 0;
    const profit = amount > 0 && margin > 0 ? Math.max(0, amount - margin) : 0;
    const sync = d && m ? 'synced' : m ? 'mt_only' : 'db_only';
    const onLogMeta = parseHotspotOnLoginMeta(m?.['on-login'] || '');
    const hasSch = mtSchedulers.has('MON-' + profName);

    return {
      db_id: Number(d?.id || 0),
      mt_id: String(m?.['.id'] || ''),
      profile: profName,
      display_name: String(d?.name || '').trim() || profName,
      validity: String(d?.validity || '').trim() || String(m?.['session-timeout'] || '').trim() || 'Unlimited',
      amount,
      margin,
      profit,
      limit_bytes: Number(d?.limit_bytes || 0) || 0,
      length: Number(d?.length || 6) || 6,
      comment_prefix: String(d?.comment_prefix || '').trim(),
      rate_limit: String(m?.['rate-limit'] || '').trim() || String(d?.p_simple || '').trim(),
      address_pool: String(m?.['address-pool'] || 'none').trim() || 'none',
      shared_users: Number(m?.['shared-users'] || 1) || 1,
      has_onlogin: onLogMeta.has_onlogin,
      has_scheduler: hasSch,
      exp_mode: onLogMeta.exp_mode,
      lock_mac: onLogMeta.lock_mac,
      sync,
    };
  });

  merged.sort((a, b) => {
    const ha = a.amount > 0 ? 0 : 1;
    const hb = b.amount > 0 ? 0 : 1;
    if (ha !== hb) return ha - hb;
    if (a.amount !== b.amount) return a.amount - b.amount;
    return a.profile.localeCompare(b.profile, undefined, { sensitivity: 'base' });
  });

  const totalAll = merged.length;
  const totalSynced = merged.filter((r) => r.sync === 'synced').length;
  const totalReady = merged.filter((r) => r.db_id > 0 && r.amount > 0).length;
  const profits = merged.map((r) => r.profit).filter((v) => v > 0);
  const avgProfit = profits.length > 0 ? Math.round(profits.reduce((a, b) => a + b, 0) / profits.length) : 0;
  const routerName = getRouterDisplayName(router);

  const trs = merged
    .map((p) => {
      const syncLabel = p.sync === 'synced' ? '✓ DB + MT' : p.sync === 'mt_only' ? 'MT Only' : 'DB Only';
      const searchStr = `${p.display_name} ${p.profile} ${p.rate_limit} ${p.validity}`.toLowerCase();
      return `<tr class="prof-row"
          data-sync="${e(p.sync)}"
          data-priced="${p.db_id > 0 && p.amount > 0 ? 'yes' : 'no'}"
          data-search="${e(searchStr)}">
          <td>
              <span class="p-title">${e(p.display_name)}</span>
              <span class="p-sub">
                  <span class="mono-chip">${e(p.profile)}</span>
                  ${p.rate_limit ? `<span>⚡ ${e(p.rate_limit)}</span>` : ''}
                  <span class="sync-pill ${e(p.sync)}">${syncLabel}</span>
                  ${
                    p.has_onlogin
                      ? `<span class="sync-pill synced" title="Script on-login aktif (${e(p.exp_mode)} · MAC ${e(p.lock_mac)})">⚡ On-Login</span>`
                      : ''
                  }
                  ${
                    p.has_scheduler
                      ? `<span class="sync-pill synced" title="System Scheduler monitoring aktif (MON-${e(p.profile)})">⏱ MON-${e(p.profile)}</span>`
                      : ''
                  }
              </span>
          </td>
          <td><span class="val-pill">⏱ ${e(p.validity)}</span></td>
          <td>
              ${
                p.amount > 0
                  ? `<span class="price-main">Rp ${formatNumber(p.amount)}</span>
                     <span class="price-sub">
                       Modal: Rp ${formatNumber(p.margin)}
                       ${p.profit > 0 ? ` · <span class="profit-tag">+Rp ${formatNumber(p.profit)}</span>` : ''}
                     </span>`
                  : `<span style="color:var(--hs-muted);font-size:.8rem;">Belum diatur</span>`
              }
          </td>
          <td>
              <span style="font-weight:700;display:block;">${p.limit_bytes > 0 ? `${p.limit_bytes} GB` : 'Unlimited'}</span>
              <span class="price-sub">👥 ${p.shared_users} User · Pool: ${e(p.address_pool)}</span>
          </td>
          <td>
              <span class="mono-chip">${p.length} digit</span>
              ${p.comment_prefix ? `<span class="price-sub">Prefix: ${e(p.comment_prefix)}</span>` : ''}
          </td>
          <td>
              <div class="act-row">
                  <button type="button" class="btn-act btn-ed" onclick='openEditProfile(${safeJsonAttr(p)})'>✏️ Edit</button>
                  ${
                    p.profile.toLowerCase() !== 'default'
                      ? `<form method="post" class="del-form" data-name="${e(`${p.display_name} (${p.profile})`)}">
                          <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                          <input type="hidden" name="action" value="delete_profile">
                          <input type="hidden" name="db_id" value="${p.db_id}">
                          <input type="hidden" name="mt_id" value="${e(p.mt_id)}">
                          <input type="hidden" name="mt_name" value="${e(p.profile)}">
                          <button type="submit" class="btn-act btn-del" title="Hapus profil">🗑️</button>
                      </form>`
                      : ''
                  }
              </div>
          </td>
      </tr>`;
    })
    .join('');

  const content = `
<header class="hs-topbar">
    <div class="hs-title-group">
        <h1>🎛️ Profil Paket Hotspot</h1>
        <span class="hs-chip">${mtOnline ? '🟢 ' + e(routerName) : '🟠 Mode DB Lokal'}</span>
    </div>
    <div class="hs-nav">
        <a href="/simple/admin/hotspot/active" class="hs-pill">⚡ User Aktif</a>
        <a href="/simple/admin/hotspot/users" class="hs-pill">🎟️ User</a>
        <a href="/simple/admin/hotspot/profiles" class="hs-pill active">🎛️ Profil</a>
        <a href="/simple/admin/hotspot/hosts" class="hs-pill">🖥️ Host</a>
        <a href="/simple/admin/hotspot/bindings" class="hs-pill">🔗 Binding</a>
        <button type="button" class="hs-pill primary" onclick="openAddProfile()">＋ Tambah Profil</button>
    </div>
</header>

<div class="hs-wrap">
    ${successMessage ? `<div class="hs-alert success" role="alert"><span>✅ ${e(successMessage)}</span></div>` : ''}
    ${warningMessage ? `<div class="hs-alert warn" role="alert"><span>⚠️ ${e(warningMessage)}</span></div>` : ''}
    ${errorMessage ? `<div class="hs-alert error" role="alert"><span>❌ ${e(errorMessage)}</span></div>` : ''}

    <section class="kpi-grid">
        <button type="button" class="kpi-card c-all" onclick="setSyncFilter('all')">
            <div class="kpi-lbl">Total Profil</div>
            <div class="kpi-val">${totalAll}</div>
            <div class="kpi-sub">Gabungan MikroTik &amp; DB</div>
        </button>
        <button type="button" class="kpi-card c-sync" onclick="setSyncFilter('synced')">
            <div class="kpi-lbl">Tersinkron DB+MT</div>
            <div class="kpi-val">${totalSynced}</div>
            <div class="kpi-sub">Aktif di router &amp; portal</div>
        </button>
        <button type="button" class="kpi-card c-ready" onclick="setSyncFilter('priced')">
            <div class="kpi-lbl">Siap Jual (Berharga)</div>
            <div class="kpi-val">${totalReady}</div>
            <div class="kpi-sub">Tampil di Seller &amp; QRIS</div>
        </button>
        <div class="kpi-card c-prof" style="cursor:default;">
            <div class="kpi-lbl">Rata-rata Profit</div>
            <div class="kpi-val">Rp ${formatNumber(avgProfit)}</div>
            <div class="kpi-sub">Selisih harga jual &amp; modal</div>
        </div>
    </section>

    <section class="hs-panel">
        <div class="hs-toolbar">
            <input type="search" id="q" class="hs-input" placeholder="🔍 Cari nama paket, profile MikroTik, kecepatan, atau masa aktif..." autocomplete="off">
            <div class="hs-nav">
                <button type="button" class="hs-pill active" data-sf="all">Semua (${totalAll})</button>
                <button type="button" class="hs-pill" data-sf="synced">Tersinkron (${totalSynced})</button>
                <button type="button" class="hs-pill" data-sf="unsynced">Belum Sinkron (${Math.max(0, totalAll - totalSynced)})</button>
            </div>
        </div>

        <div class="hs-table-wrap">
            <table class="hs-table">
                <thead>
                    <tr>
                        <th>Paket &amp; Profile MikroTik</th>
                        <th>Masa Aktif</th>
                        <th>Harga Jual / Modal</th>
                        <th>Kuota &amp; Shared</th>
                        <th>Kode Voucher</th>
                        <th>Aksi</th>
                    </tr>
                </thead>
                <tbody>
                    ${trs}
                    <tr id="emptyRow" style="${merged.length > 0 ? 'display:none;' : ''}">
                        <td colspan="6" class="empty-cell">Belum ada profil hotspot. Klik <b>＋ Tambah Profil</b> untuk membuat paket pertama.</td>
                    </tr>
                </tbody>
            </table>
        </div>
    </section>
</div>

<div class="modal fade" id="modalProfile" tabindex="-1" role="dialog" aria-hidden="true">
    <div class="modal-dialog modal-dialog-centered" role="document">
        <form method="post" class="modal-content">
            <div class="modal-header py-3">
                <h5 class="modal-title" id="modalTitle" style="font-weight:800;font-size:1rem;">🎛️ Form Profil Hotspot</h5>
                <button type="button" class="close" data-dismiss="modal" aria-label="Tutup" style="color:var(--hs-muted);">
                    <span aria-hidden="true">&times;</span>
                </button>
            </div>
            <div class="modal-body">
                <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                <input type="hidden" name="action" value="save_profile">
                <input type="hidden" name="db_id" id="f_db_id" value="0">
                <input type="hidden" name="mt_id" id="f_mt_id" value="">

                <div class="form-row">
                    <div class="col-12 form-group">
                        <label for="f_name">Nama Paket / Voucher (Tampilan Portal &amp; Seller)</label>
                        <input type="text" name="p_name" id="f_name" class="form-control" placeholder="Contoh: 1 Hari 5K" required>
                    </div>
                    <div class="col-6 form-group">
                        <label for="f_profile">Nama Profile MikroTik (Tanpa Spasi)</label>
                        <input type="text" name="p_profile" id="f_profile" class="form-control" placeholder="Contoh: 5K-1HARI" required>
                    </div>
                    <div class="col-6 form-group">
                        <label for="f_simple">Rate Limit (Upload/Download)</label>
                        <input type="text" name="p_simple" id="f_simple" class="form-control" placeholder="Contoh: 2M/5M">
                    </div>

                    <div class="col-4 form-group">
                        <label for="f_validity">Masa Aktif</label>
                        <input type="text" name="p_validity" id="f_validity" class="form-control" placeholder="1d / 6h / 30d" required>
                    </div>
                    <div class="col-4 form-group">
                        <label for="f_shared">Shared Users</label>
                        <input type="number" name="shared_users" id="f_shared" class="form-control" min="1" max="100" value="1">
                    </div>
                    <div class="col-4 form-group">
                        <label for="f_pool">Address Pool</label>
                        <select name="ppool" id="f_pool" class="form-control">
                            <option value="none">none</option>
                            ${pools.map((pl) => `<option value="${e(pl)}">${e(pl)}</option>`).join('')}
                        </select>
                    </div>

                    <div class="col-6 form-group">
                        <label for="f_price">Harga Jual (Rp)</label>
                        <input type="number" name="p_price" id="f_price" class="form-control" min="0" step="500" value="0" required>
                    </div>
                    <div class="col-6 form-group">
                        <label for="f_margin">Harga Modal Seller (Rp)</label>
                        <input type="number" name="p_margin" id="f_margin" class="form-control" min="0" step="500" value="0">
                    </div>

                    <div class="col-12 form-group">
                        <div class="profit-preview">
                            <span>Estimasi Profit Seller / Voucher</span>
                            <span id="profitVal">Rp 0</span>
                        </div>
                    </div>

                    <div class="col-4 form-group">
                        <label for="f_limitb">Kuota (GB, 0=Unl)</label>
                        <input type="number" name="p_limitb" id="f_limitb" class="form-control" min="0" value="0">
                    </div>
                    <div class="col-4 form-group">
                        <label for="f_length">Panjang Kode</label>
                        <input type="number" name="p_length" id="f_length" class="form-control" min="4" max="16" value="6">
                    </div>
                    <div class="col-4 form-group">
                        <label for="f_prefix">Prefix (Opsional)</label>
                        <input type="text" name="comment_prefix" id="f_prefix" class="form-control" maxlength="3" placeholder="Kosongkan">
                    </div>

                    <div class="col-6 form-group mb-2">
                        <label for="f_expmode">Expired Mode (On-Login)</label>
                        <select name="exp_mode" id="f_expmode" class="form-control">
                            <option value="remc">remc — Remove &amp; Record Mikhmon</option>
                            <option value="rem">rem — Remove Only</option>
                            <option value="ntfc">ntfc — Notice &amp; Record Mikhmon</option>
                            <option value="ntf">ntf — Notice Only</option>
                            <option value="0">0 — Tanpa Script On-Login</option>
                        </select>
                    </div>
                    <div class="col-6 form-group mb-2">
                        <label for="f_lockmac">Lock MAC Address</label>
                        <select name="lock_mac" id="f_lockmac" class="form-control">
                            <option value="Enable">Enable (Kunci 1 Perangkat)</option>
                            <option value="Disable">Disable (Bebas Ganti HP)</option>
                        </select>
                    </div>
                    <div class="col-12 form-group mb-0">
                        <div class="custom-control custom-checkbox mb-1">
                            <input type="checkbox" class="custom-control-input" id="f_write_onlogin" name="write_onlogin" value="1" checked>
                            <label class="custom-control-label" for="f_write_onlogin" style="font-size:.78rem;">
                                Tulis script <code>on-login</code> &amp; system scheduler (<code>MON-$profile</code>) dinamis ke MikroTik
                            </label>
                        </div>
                        <div id="onLoginPreview" style="font-family:monospace;font-size:.71rem;color:var(--hs-muted);background:var(--hs-soft);border:1px dashed var(--hs-border);border-radius:8px;padding:7px 9px;word-break:break-all;"></div>
                    </div>
                </div>
            </div>
            <div class="modal-footer py-2">
                <button type="button" class="btn btn-sm btn-secondary" data-dismiss="modal">Batal</button>
                <button type="submit" class="btn btn-sm btn-primary font-weight-bold px-3">💾 Simpan &amp; Sinkron</button>
            </div>
        </form>
    </div>
</div>`;

  res.html(
    renderLayout(req, {
      pageTitle: 'Profil Paket Hotspot',
      bodyClass: 'light',
      pageCss: ['css/hotspot-profile.css'],
      content,
      extraScripts: '<script src="/assets/backend/js/hotspot-profile.js"></script>',
    })
  );
}

// ==================== 3. HOTSPOT USERS (/simple/admin/hotspot/users) ====================

async function handleHotspotUsers(req, res) {
  if (!requireAdmin(req, res)) return;
  const router = store.resolveActiveRouter(req);
  const csrfToken = req.ensureCsrf('hs_csrf');
  let successMessage = null;
  let errorMessage = null;

  if (req.method === 'POST') {
    const postedToken = String(req.body.csrf_token || '');
    const action = String(req.body.action || '').trim();

    if (!req.verifyCsrf(postedToken, 'hs_csrf')) {
      errorMessage = 'Token keamanan tidak valid. Muat ulang halaman lalu coba lagi.';
    } else if (['add_user', 'unmac', 'reset', 'enable', 'disable', 'delete'].includes(action)) {
      const api = await store.connectRouter(router, 5000);
      if (!api) {
        errorMessage = `Tidak dapat terhubung ke router MikroTik (${router.host || '-'}:${router.port || 8728}).`;
      } else {
        try {
          if (action === 'add_user') {
            const mode = String(req.body.create_mode || 'manual').trim();
            const profile = String(req.body.profile || 'default').trim() || 'default';
            const limitTime = String(req.body.limit_uptime || '').trim();
            const limitGb = Math.max(0, Math.floor(Number(req.body.limit_gb || 0) || 0));
            const comment = String(req.body.comment || '').trim();
            const adminName = String(req.session?.username || 'admin');
            const stamp = nowDateTime().slice(0, 16);

            if (mode === 'auto') {
              const qty = Math.max(1, Math.min(20, Math.floor(Number(req.body.qty || 1) || 1)));
              const len = Math.max(4, Math.min(12, Math.floor(Number(req.body.code_len || 6) || 6)));
              const prefix = String(req.body.prefix || '').trim().replace(/[^A-Za-z0-9]/g, '');
              const cmt = comment || `vc-adm|${adminName}|0|${stamp}`;
              const created = [];

              for (let i = 0; i < qty; i++) {
                const code = genRandomVoucher(len, prefix);
                const params = { name: code, password: code, profile, comment: cmt };
                if (limitTime) params['limit-uptime'] = limitTime;
                if (limitGb > 0) params['limit-bytes-total'] = String(limitGb * 1073741824);
                await api.comm('/ip/hotspot/user/add', params);
                created.push(code);
              }
              successMessage = `Berhasil membuat ${created.length} voucher (${profile}): ${created.slice(0, 5).join(', ')}${created.length > 5 ? ' ...' : ''}`;
            } else {
              const uname = String(req.body.username || '').trim();
              const upass = String(req.body.password || '').trim() || uname;
              if (!uname) throw new Error('Username / Kode Voucher wajib diisi.');
              const params = {
                name: uname,
                password: upass,
                profile,
                comment: comment || `vc-adm|${adminName}|0|${stamp}`,
              };
              if (limitTime) params['limit-uptime'] = limitTime;
              if (limitGb > 0) params['limit-bytes-total'] = String(limitGb * 1073741824);
              await api.comm('/ip/hotspot/user/add', params);
              successMessage = `User hotspot "${uname}" (profil ${profile}) berhasil dibuat.`;
            }
          } else {
            const uid = String(req.body.user_id || '').trim();
            const uname = String(req.body.username || '').trim();
            const activeId = String(req.body.active_id || '').trim();
            if (!uid) throw new Error('ID user hotspot tidak valid.');

            if (action === 'unmac') {
              await api.comm('/ip/hotspot/user/set', { '.id': uid, 'mac-address': '00:00:00:00:00:00' });
              successMessage = `MAC binding untuk ${uname} berhasil di-reset.`;
            } else if (action === 'reset') {
              await api.comm('/ip/hotspot/user/reset-counters', { '.id': uid });
              successMessage = `Counter trafik & uptime ${uname} berhasil di-reset.`;
            } else if (action === 'disable') {
              await api.comm('/ip/hotspot/user/set', { '.id': uid, disabled: 'yes' });
              if (activeId) await api.comm('/ip/hotspot/active/remove', { '.id': activeId });
              successMessage = `User ${uname} berhasil dinonaktifkan.`;
            } else if (action === 'enable') {
              await api.comm('/ip/hotspot/user/set', { '.id': uid, disabled: 'no' });
              successMessage = `User ${uname} berhasil diaktifkan kembali.`;
            } else if (action === 'delete') {
              if (activeId) await api.comm('/ip/hotspot/active/remove', { '.id': activeId });
              await api.comm('/ip/hotspot/user/remove', { '.id': uid });
              successMessage = `User ${uname} berhasil dihapus dari MikroTik.`;
            }
          }
        } catch (err) {
          errorMessage = err.message;
        } finally {
          api.disconnect();
        }
      }
    }
  }

  const rows = [];
  const sellerSet = new Set();
  const profileList = [];
  let totalUsers = 0;
  let totalOnline = 0;
  let totalAktif = 0;
  let totalReady = 0;
  let totalDisabled = 0;

  const api = await store.connectRouter(router, 5000);
  if (!api) {
    if (!errorMessage) {
      errorMessage = `Tidak dapat terhubung ke router MikroTik (${router.host || '-'}:${router.port || 8728}).`;
    }
  } else {
    try {
      const rawUsers = await api.comm('/ip/hotspot/user/print', {
        '.proplist': '.id,name,password,profile,mac-address,uptime,bytes-in,bytes-out,limit-uptime,limit-bytes-total,disabled,comment',
      });
      const rawActive = await api.comm('/ip/hotspot/active/print', {
        '.proplist': '.id,user,address,mac-address,uptime,server',
      });
      const rawProfiles = await api.comm('/ip/hotspot/user/profile/print', { '.proplist': 'name' });
      const rawLeases = await api.comm('/ip/dhcp-server/lease/print', {
        '.proplist': 'mac-address,active-mac-address,host-name,address',
      });
      const rawSched = await api.comm('/system/scheduler/print', { '.proplist': 'name,next-run' });

      for (const p of rawProfiles) {
        const pn = String(p.name || '').trim();
        if (pn) profileList.push(pn);
      }
      profileList.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

      const activeMap = new Map();
      for (const a of rawActive) {
        const un = String(a.user || '').trim();
        if (un) {
          activeMap.set(un, {
            active_id: String(a['.id'] || ''),
            address: String(a.address || '').trim(),
            mac: String(a['mac-address'] || '').trim().toUpperCase(),
            uptime: String(a.uptime || '').trim(),
            server: String(a.server || '').trim(),
          });
        }
      }

      const leaseByMac = new Map();
      for (const l of rawLeases) {
        const hn = String(l['host-name'] || '').trim();
        const ip = String(l.address || '').trim();
        for (const k of ['active-mac-address', 'mac-address']) {
          const m = String(l[k] || '').trim().toUpperCase();
          if (m) leaseByMac.set(m, { host: hn, ip });
        }
      }

      const schedMap = new Map();
      for (const sc of rawSched) {
        const sn = String(sc.name || '').trim();
        const nr = String(sc['next-run'] || '').trim();
        if (sn && nr) schedMap.set(sn, nr);
      }

      for (const u of rawUsers) {
        const name = String(u.name || '').trim();
        if (!name || name === 'default-trial') continue;

        const disabled = String(u.disabled || 'false').toLowerCase() === 'true';
        const act = activeMap.get(name) || null;
        const uptime = String(u.uptime || '0s').trim();
        const bIn = Number(u['bytes-in'] || 0) || 0;
        const bOut = Number(u['bytes-out'] || 0) || 0;
        const used = (uptime !== '' && uptime !== '0s') || bIn + bOut > 0;

        let status = 'Ready';
        if (disabled) {
          status = 'Disabled';
          totalDisabled++;
        } else if (act) {
          status = 'Online';
          totalOnline++;
        } else if (used) {
          status = 'Aktif';
          totalAktif++;
        } else {
          status = 'Ready';
          totalReady++;
        }
        totalUsers++;

        const parsed = parseVoucherComment(u.comment || '');
        sellerSet.add(parsed.seller);

        let mac = String(act?.mac || u['mac-address'] || '').trim().toUpperCase();
        if (!mac || mac === '00:00:00:00:00:00') mac = '-';
        const lease = mac !== '-' && leaseByMac.has(mac) ? leaseByMac.get(mac) : { host: '-', ip: '-' };
        const ip = act?.address || lease.ip || '-';
        const hostname = lease.host || '-';

        const limitBytes = Number(u['limit-bytes-total'] || 0) || 0;
        const usedBytes = bIn + bOut;
        const sisaKuota =
          limitBytes > 0
            ? `${hsFmtBytes(Math.max(0, limitBytes - usedBytes))} / ${hsFmtBytes(limitBytes)}`
            : `Unlimited (${hsFmtBytes(usedBytes)})`;

        rows.push({
          id: String(u['.id'] || ''),
          active_id: act?.active_id || '',
          name,
          password: String(u.password || ''),
          profile: String(u.profile || 'default').trim() || 'default',
          seller: parsed.seller,
          generated: parsed.generated,
          comment: String(u.comment || '').trim(),
          status,
          mac,
          ip,
          hostname,
          server: act?.server || 'Hotspot',
          uptime: act?.uptime || uptime || '0s',
          exp: schedMap.get(name) || String(u['limit-uptime'] || '').trim() || 'Sesuai Profil',
          sisa: sisaKuota,
          used_fmt: hsFmtBytes(usedBytes),
        });
      }
    } catch (err) {
      if (!errorMessage) errorMessage = err.message;
    } finally {
      api.disconnect();
    }
  }

  const stWeight = { Online: 0, Aktif: 1, Ready: 2, Disabled: 3 };
  rows.sort((a, b) => {
    const wa = stWeight[a.status] ?? 9;
    const wb = stWeight[b.status] ?? 9;
    if (wa !== wb) return wa - wb;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });

  const uniqueSellers = [...sellerSet].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  const routerName = getRouterDisplayName(router);

  const content = `
<header class="hs-topbar">
    <div class="hs-title-group">
        <h1>🎟️ Hotspot User &amp; Voucher</h1>
        <span class="hs-chip">📡 ${e(routerName)}</span>
    </div>
    <div class="hs-nav">
        <a href="/simple/admin/hotspot/active" class="hs-pill">⚡ User Aktif</a>
        <a href="/simple/admin/hotspot/users" class="hs-pill active">🎟️ User</a>
        <a href="/simple/admin/hotspot/profiles" class="hs-pill">🎛️ Profil</a>
        <a href="/simple/admin/hotspot/hosts" class="hs-pill">🖥️ Host</a>
        <a href="/simple/admin/hotspot/bindings" class="hs-pill">🔗 Binding</a>
        <button type="button" class="hs-pill primary" onclick="$('#modalAddUser').modal('show')">＋ Tambah User</button>
        <button type="button" class="hs-pill" onclick="location.reload()">🔄</button>
    </div>
</header>

<div class="hs-wrap">
    ${successMessage ? `<div class="hs-alert success" role="alert"><span>✅ ${e(successMessage)}</span></div>` : ''}
    ${
      errorMessage
        ? `<div class="hs-alert error" role="alert">
            <span>⚠️ ${e(errorMessage)}</span>
            <a href="/simple/admin/settings" class="hs-pill">⚙️ Cek Router</a>
        </div>`
        : ''
    }

    <section class="kpi-grid">
        <button type="button" class="kpi-card c-all" onclick="setStatusFilter('')">
            <div class="kpi-lbl">Total Voucher</div>
            <div class="kpi-val">${totalUsers}</div>
            <div class="kpi-sub">${uniqueSellers.length} sumber seller</div>
        </button>
        <button type="button" class="kpi-card c-on" onclick="setStatusFilter('Online')">
            <div class="kpi-lbl">Online / Aktif</div>
            <div class="kpi-val">${totalOnline} <small style="font-size:.9rem;opacity:.85;">/ ${totalAktif}</small></div>
            <div class="kpi-sub">${totalOnline} online · ${totalAktif} terpakai</div>
        </button>
        <button type="button" class="kpi-card c-ready" onclick="setStatusFilter('Ready')">
            <div class="kpi-lbl">Stok Ready</div>
            <div class="kpi-val">${totalReady}</div>
            <div class="kpi-sub">Voucher belum digunakan</div>
        </button>
        <button type="button" class="kpi-card c-dis" onclick="setStatusFilter('Disabled')">
            <div class="kpi-lbl">Disabled</div>
            <div class="kpi-val">${totalDisabled}</div>
            <div class="kpi-sub">Voucher nonaktif</div>
        </button>
    </section>

    <section class="hs-panel">
        <div class="hs-toolbar">
            <div class="hs-filters">
                <input type="search" id="q" class="hs-input" placeholder="🔍 Cari kode voucher, MAC, IP, seller, atau catatan..." autocomplete="off">
                <select id="filterSeller" class="hs-select" aria-label="Filter Seller">
                    <option value="">Semua Seller</option>
                    ${uniqueSellers.map((sl) => `<option value="${e(sl)}">${e(sl)}</option>`).join('')}
                </select>
                <select id="filterProfile" class="hs-select" aria-label="Filter Profil">
                    <option value="">Semua Profil</option>
                    ${profileList.map((pf) => `<option value="${e(pf)}">${e(pf)}</option>`).join('')}
                </select>
            </div>

            <div class="hs-nav">
                <button type="button" class="hs-pill active" data-st="">Semua</button>
                <button type="button" class="hs-pill" data-st="Online">Online</button>
                <button type="button" class="hs-pill" data-st="Aktif">Aktif</button>
                <button type="button" class="hs-pill" data-st="Ready">Ready</button>
                <button type="button" class="hs-pill" data-st="Disabled">Disabled</button>
            </div>
        </div>

        <div class="hs-table-wrap">
            <table class="hs-table">
                <thead>
                    <tr>
                        <th>Kode Voucher / User</th>
                        <th>Status</th>
                        <th>Profil</th>
                        <th>Seller / Sumber</th>
                        <th>Uptime &amp; Pemakaian</th>
                        <th>Aksi</th>
                    </tr>
                </thead>
                <tbody id="vcBody"></tbody>
            </table>
        </div>

        <div class="hs-pager">
            <span id="pagerInfo">Memuat data...</span>
            <div class="pager-btns">
                <button type="button" class="pg-btn" id="btnPrev" onclick="changePage(-1)">◀ Prev</button>
                <span id="pageNum" style="font-weight:700;padding:0 6px;">1 / 1</span>
                <button type="button" class="pg-btn" id="btnNext" onclick="changePage(1)">Next ▶</button>
            </div>
        </div>
    </section>
</div>

<div class="modal fade" id="modalDetail" tabindex="-1" role="dialog" aria-hidden="true">
    <div class="modal-dialog modal-dialog-centered" role="document">
        <div class="modal-content">
            <div class="modal-header py-3">
                <h5 class="modal-title" style="font-weight:800;font-size:1rem;">
                    🎟️ <span id="dtCode" style="font-family:monospace;"></span>
                </h5>
                <button type="button" class="close" data-dismiss="modal" style="color:var(--hs-muted);"><span>&times;</span></button>
            </div>
            <div class="modal-body">
                <div class="d-flex justify-content-between align-items-center mb-3">
                    <span id="dtStatusBadge" class="st-pill Ready">Ready</span>
                    <button type="button" class="hs-pill" onclick="copyDetailCode()" id="btnCopyCode">📋 Salin Kode</button>
                </div>

                <div class="det-grid">
                    <div class="det-box"><div class="det-k">Profil</div><div class="det-v" id="dtProfile">-</div></div>
                    <div class="det-box"><div class="det-k">Seller / Sumber</div><div class="det-v" id="dtSeller">-</div></div>
                    <div class="det-box"><div class="det-k">Uptime</div><div class="det-v" id="dtUptime">-</div></div>
                    <div class="det-box"><div class="det-k">Masa Aktif / Exp</div><div class="det-v" id="dtExp">-</div></div>
                    <div class="det-box"><div class="det-k">IP Address</div><div class="det-v" id="dtIp" style="font-family:monospace;">-</div></div>
                    <div class="det-box"><div class="det-k">MAC Address</div><div class="det-v" id="dtMac" style="font-family:monospace;font-size:.76rem;">-</div></div>
                    <div class="det-box"><div class="det-k">Perangkat</div><div class="det-v" id="dtHost">-</div></div>
                    <div class="det-box"><div class="det-k">Kuota / Trafik</div><div class="det-v" id="dtSisa">-</div></div>
                </div>

                <div class="det-box mb-3">
                    <div class="det-k">Catatan / Comment</div>
                    <div class="det-v" id="dtComment" style="font-size:.78rem;font-weight:600;">-</div>
                </div>

                <div class="det-actions">
                    <button type="button" class="da-mac" onclick="runUserAction('unmac', 'Reset MAC Binding?', 'Kunci MAC perangkat voucher ini akan dihapus.')">🔓 Reset MAC</button>
                    <button type="button" class="da-reset" onclick="runUserAction('reset', 'Reset Counter?', 'Hitungan uptime dan kuota pemakaian akan di-nol-kan.')">🔄 Reset Counter</button>
                    <button type="button" class="da-tog" id="btnToggleDis" onclick="toggleSelectedUser()">⛔ Disable</button>
                    <button type="button" class="da-del" onclick="runUserAction('delete', 'Hapus Voucher?', 'Voucher akan dihapus permanen dari MikroTik.')">🗑️ Hapus</button>
                </div>
            </div>
        </div>
    </div>
</div>

<form method="post" id="userActionForm" style="display:none;">
    <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
    <input type="hidden" name="action" id="actName">
    <input type="hidden" name="user_id" id="actUid">
    <input type="hidden" name="active_id" id="actAid">
    <input type="hidden" name="username" id="actUname">
</form>

<div class="modal fade" id="modalAddUser" tabindex="-1" role="dialog" aria-hidden="true">
    <div class="modal-dialog modal-dialog-centered" role="document">
        <form method="post" class="modal-content">
            <div class="modal-header py-3">
                <h5 class="modal-title" style="font-weight:800;font-size:1rem;">➕ Buat User / Voucher Hotspot</h5>
                <button type="button" class="close" data-dismiss="modal" style="color:var(--hs-muted);"><span>&times;</span></button>
            </div>
            <div class="modal-body">
                <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                <input type="hidden" name="action" value="add_user">

                <div class="form-group">
                    <label>Mode Pembuatan</label>
                    <select name="create_mode" id="createMode" class="form-control" onchange="toggleCreateMode()">
                        <option value="manual">Manual (1 Username &amp; Password)</option>
                        <option value="auto">Acak Otomatis (1 – 20 Voucher)</option>
                    </select>
                </div>

                <div id="manualFields" class="form-row">
                    <div class="col-6 form-group">
                        <label>Username / Kode</label>
                        <input type="text" name="username" id="mUser" class="form-control" placeholder="Mis. tamu01">
                    </div>
                    <div class="col-6 form-group">
                        <label>Password <small>(kosong = sama)</small></label>
                        <input type="text" name="password" class="form-control" placeholder="Opsional">
                    </div>
                </div>

                <div id="autoFields" class="form-row" style="display:none;">
                    <div class="col-4 form-group">
                        <label>Jumlah (1-20)</label>
                        <input type="number" name="qty" class="form-control" min="1" max="20" value="5">
                    </div>
                    <div class="col-4 form-group">
                        <label>Panjang Kode</label>
                        <input type="number" name="code_len" class="form-control" min="4" max="12" value="6">
                    </div>
                    <div class="col-4 form-group">
                        <label>Prefix</label>
                        <input type="text" name="prefix" class="form-control" maxlength="3" placeholder="Mis. VIP">
                    </div>
                </div>

                <div class="form-row">
                    <div class="col-6 form-group">
                        <label>Profil Hotspot</label>
                        <select name="profile" class="form-control" required>
                            ${
                              profileList.length
                                ? profileList.map((pf) => `<option value="${e(pf)}">${e(pf)}</option>`).join('')
                                : '<option value="default">default</option>'
                            }
                        </select>
                    </div>
                    <div class="col-6 form-group">
                        <label>Limit Uptime <small>(opsional)</small></label>
                        <input type="text" name="limit_uptime" class="form-control" placeholder="Mis. 1d / 6h">
                    </div>
                    <div class="col-5 form-group mb-0">
                        <label>Limit Kuota (GB)</label>
                        <input type="number" name="limit_gb" class="form-control" min="0" value="0">
                    </div>
                    <div class="col-7 form-group mb-0">
                        <label>Catatan / Comment</label>
                        <input type="text" name="comment" class="form-control" placeholder="Opsional">
                    </div>
                </div>
            </div>
            <div class="modal-footer py-2">
                <button type="button" class="btn btn-sm btn-secondary" data-dismiss="modal">Batal</button>
                <button type="submit" class="btn btn-sm btn-success font-weight-bold px-3">✨ Buat Sekarang</button>
            </div>
        </form>
    </div>
</div>`;

  const extraScripts = `
<script>window.HS_USER_CFG = { users: ${safeJsonScript(rows)} };</script>
<script src="/assets/backend/js/hotspot-user.js"></script>`;

  res.html(
    renderLayout(req, {
      pageTitle: 'Hotspot User & Voucher',
      bodyClass: 'light',
      pageCss: ['css/hotspot-user.css'],
      content,
      extraScripts,
    })
  );
}

// ==================== 4. HOTSPOT HOSTS (/simple/admin/hotspot/hosts) ====================

async function handleHotspotHosts(req, res) {
  if (!requireAdmin(req, res)) return;
  const router = store.resolveActiveRouter(req);
  const csrfToken = req.ensureCsrf('hs_csrf');
  let successMessage = null;
  let errorMessage = null;

  let initialFilter = String(req.query.filter || 'all').trim().toLowerCase();
  if (!['all', 'authorized', 'bypassed', 'guest'].includes(initialFilter)) initialFilter = 'all';

  if (req.method === 'POST') {
    const postedToken = String(req.body.csrf_token || '');
    const action = String(req.body.action || '').trim();

    if (!req.verifyCsrf(postedToken, 'hs_csrf')) {
      errorMessage = 'Token keamanan tidak valid. Muat ulang halaman lalu coba lagi.';
    } else if (action === 'remove_host') {
      const hostId = String(req.body.host_id || '').trim();
      const label = String(req.body.label || 'Host').trim();
      if (!hostId) {
        errorMessage = 'ID host tidak valid.';
      } else {
        const api = await store.connectRouter(router, 5000);
        if (!api) {
          errorMessage = `Tidak dapat terhubung ke router MikroTik (${router.host || '-'}:${router.port || 8728}).`;
        } else {
          try {
            await api.comm('/ip/hotspot/host/remove', { '.id': hostId });
            successMessage = `Host ${label} berhasil dihapus dari daftar Hotspot Host.`;
          } catch (err) {
            errorMessage = err.message;
          } finally {
            api.disconnect();
          }
        }
      }
    } else if (action === 'make_binding') {
      const mac = String(req.body.mac_address || '').trim().toUpperCase();
      const addr = String(req.body.address || '').trim();
      const toAddr = String(req.body.to_address || '').trim();
      const server = String(req.body.server || 'all').trim() || 'all';
      let type = String(req.body.type || 'bypassed').trim().toLowerCase();
      if (!['bypassed', 'blocked', 'regular'].includes(type)) type = 'bypassed';
      const comment = String(req.body.comment || '').trim();

      if (!mac && !addr) {
        errorMessage = 'MAC Address atau IP Address wajib diisi.';
      } else {
        const api = await store.connectRouter(router, 5000);
        if (!api) {
          errorMessage = `Tidak dapat terhubung ke router MikroTik (${router.host || '-'}:${router.port || 8728}).`;
        } else {
          try {
            const params = { type, server };
            if (mac) params['mac-address'] = mac;
            if (addr) params.address = addr;
            if (toAddr) params['to-address'] = toAddr;
            if (comment) params.comment = comment;
            await api.comm('/ip/hotspot/ip-binding/add', params);
            successMessage = `IP Binding (${type.toUpperCase()}) untuk ${mac || addr} berhasil ditambahkan.`;
          } catch (err) {
            errorMessage = err.message;
          } finally {
            api.disconnect();
          }
        }
      }
    }
  }

  const rows = [];
  const serverSet = new Set();
  let totalHosts = 0;
  let totalAuthorized = 0;
  let totalBypassed = 0;
  let totalGuest = 0;

  const api = await store.connectRouter(router, 5000);
  if (!api) {
    if (!errorMessage) {
      errorMessage = `Tidak dapat terhubung ke router MikroTik (${router.host || '-'}:${router.port || 8728}).`;
    }
  } else {
    try {
      const rawHosts = await api.comm('/ip/hotspot/host/print', {
        '.proplist': '.id,mac-address,address,to-address,server,uptime,idle-time,bytes-in,bytes-out,authorized,bypassed,comment',
      });
      const rawLeases = await api.comm('/ip/dhcp-server/lease/print', {
        '.proplist': 'mac-address,active-mac-address,host-name',
      });
      const rawActive = await api.comm('/ip/hotspot/active/print', { '.proplist': 'mac-address,user' });
      const rawBindings = await api.comm('/ip/hotspot/ip-binding/print', { '.proplist': 'mac-address,type,disabled' });

      const leaseMap = new Map();
      for (const l of rawLeases) {
        const hn = String(l['host-name'] || '').trim();
        if (!hn) continue;
        for (const k of ['active-mac-address', 'mac-address']) {
          const m = String(l[k] || '').trim().toUpperCase();
          if (m) leaseMap.set(m, hn);
        }
      }

      const activeByMac = new Map();
      for (const a of rawActive) {
        const m = String(a['mac-address'] || '').trim().toUpperCase();
        const u = String(a.user || '').trim();
        if (m && u) activeByMac.set(m, u);
      }

      const bindingByMac = new Map();
      for (const b of rawBindings) {
        const m = String(b['mac-address'] || '').trim().toUpperCase();
        if (m && String(b.disabled || 'false').toLowerCase() !== 'true') {
          bindingByMac.set(m, String(b.type || 'regular').toLowerCase());
        }
      }

      for (const h of rawHosts) {
        const mac = String(h['mac-address'] || '').trim().toUpperCase();
        const addr = String(h.address || '-').trim() || '-';
        const toAddr = String(h['to-address'] || addr).trim() || addr;
        const server = String(h.server || 'hotspot').trim() || 'hotspot';
        const isAuth = String(h.authorized || 'false').toLowerCase() === 'true';
        const isByp = String(h.bypassed || 'false').toLowerCase() === 'true';

        let status = 'guest';
        if (isByp) {
          status = 'bypassed';
          totalBypassed++;
        } else if (isAuth) {
          status = 'authorized';
          totalAuthorized++;
        } else {
          totalGuest++;
        }
        totalHosts++;
        serverSet.add(server);

        rows.push({
          id: String(h['.id'] || ''),
          mac: mac || '-',
          address: addr,
          to_address: toAddr,
          server,
          hostname: leaseMap.get(mac) || 'Unknown Device',
          active_user: activeByMac.get(mac) || '',
          binding_type: bindingByMac.get(mac) || '',
          status,
          uptime: String(h.uptime || '-').trim() || '-',
          idle: String(h['idle-time'] || '-').trim() || '-',
          down: Number(h['bytes-out'] || 0) || 0,
          up: Number(h['bytes-in'] || 0) || 0,
          comment: String(h.comment || '').trim(),
        });
      }
    } catch (err) {
      if (!errorMessage) errorMessage = err.message;
    } finally {
      api.disconnect();
    }
  }

  const order = { bypassed: 0, authorized: 1, guest: 2 };
  rows.sort((a, b) => {
    const wa = order[a.status] ?? 9;
    const wb = order[b.status] ?? 9;
    if (wa !== wb) return wa - wb;
    return b.down + b.up - (a.down + a.up);
  });

  const serverList = [...serverSet].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  const routerName = getRouterDisplayName(router);

  const trs = rows
    .map((row) => {
      const searchStr = `${row.hostname} ${row.mac} ${row.address} ${row.to_address} ${row.active_user} ${row.comment}`.toLowerCase();
      const bindData = {
        mac: row.mac !== '-' ? row.mac : '',
        address: row.address !== '-' ? row.address : '',
        to_address: row.to_address !== '-' ? row.to_address : '',
        server: row.server,
        comment: row.comment || (row.hostname !== 'Unknown Device' ? row.hostname : ''),
      };
      return `<tr class="host-row"
          data-status="${e(row.status)}"
          data-server="${e(row.server)}"
          data-search="${e(searchStr)}">
          <td>
              <span class="u-name">
                  ${e(row.hostname)}
                  ${row.active_user ? `<span style="font-size:.74rem;color:#0284c7;font-weight:700;">(${e(row.active_user)})</span>` : ''}
              </span>
              <span class="mac-chip">${e(row.mac)}</span>
              ${row.comment ? `<span class="u-meta">💬 ${e(row.comment)}</span>` : ''}
          </td>
          <td>
              <span class="ip-chip">${e(row.address)}</span>
              ${row.to_address && row.to_address !== row.address ? `<span class="u-meta">→ ${e(row.to_address)}</span>` : ''}
          </td>
          <td>
              ${
                row.status === 'bypassed'
                  ? '<span class="st-pill bypassed">⚡ Bypassed</span>'
                  : row.status === 'authorized'
                  ? '<span class="st-pill authorized">✔ Authorized</span>'
                  : '<span class="st-pill guest">⏳ Belum Login</span>'
              }
          </td>
          <td style="white-space:nowrap;">
              <span style="font-weight:700;display:block;">${e(row.server)}</span>
              <span class="u-meta">Up: ${e(row.uptime)} · Idle: ${e(row.idle)}</span>
          </td>
          <td>
              <div class="trf-row">
                  <span class="trf-dl">↓ ${e(hsFmtBytes(row.down))}</span>
                  <span class="trf-ul">↑ ${e(hsFmtBytes(row.up))}</span>
              </div>
          </td>
          <td>
              <div class="act-row">
                  <button type="button" class="btn-act btn-bind" onclick='openBindModal(${safeJsonAttr(bindData)})'>
                      🔗 ${row.binding_type ? 'Bound' : 'Binding'}
                  </button>
                  ${
                    row.id
                      ? `<form method="post" class="rm-form" data-label="${e(`${row.hostname} (${row.address})`)}">
                          <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                          <input type="hidden" name="action" value="remove_host">
                          <input type="hidden" name="host_id" value="${e(row.id)}">
                          <input type="hidden" name="label" value="${e(row.hostname)}">
                          <button type="submit" class="btn-act btn-del" title="Hapus dari daftar host">🗑️</button>
                      </form>`
                      : ''
                  }
              </div>
          </td>
      </tr>`;
    })
    .join('');

  const content = `
<header class="hs-topbar">
    <div class="hs-title-group">
        <h1>🖥️ Hotspot Host</h1>
        <span class="hs-chip">📡 ${e(routerName)}</span>
    </div>
    <div class="hs-nav">
        <a href="/simple/admin/hotspot/active" class="hs-pill">⚡ User Aktif</a>
        <a href="/simple/admin/hotspot/users" class="hs-pill">🎟️ User</a>
        <a href="/simple/admin/hotspot/profiles" class="hs-pill">🎛️ Profil</a>
        <a href="/simple/admin/hotspot/hosts" class="hs-pill active">🖥️ Host</a>
        <a href="/simple/admin/hotspot/bindings" class="hs-pill">🔗 Binding</a>
        <button type="button" class="hs-pill" id="btn-auto" onclick="toggleAutoRefresh()">⏱ Auto 30s</button>
        <button type="button" class="hs-pill" onclick="location.reload()">🔄</button>
    </div>
</header>

<div class="hs-wrap">
    ${successMessage ? `<div class="hs-alert success" role="alert"><span>✅ ${e(successMessage)}</span></div>` : ''}
    ${
      errorMessage
        ? `<div class="hs-alert error" role="alert">
            <span>⚠️ ${e(errorMessage)}</span>
            <a href="/simple/admin/settings" class="hs-pill">⚙️ Cek Router</a>
        </div>`
        : ''
    }

    <section class="kpi-grid">
        <button type="button" class="kpi-card c-all" onclick="setStatusFilter('all')">
            <div class="kpi-lbl">Total Host</div>
            <div class="kpi-val">${totalHosts}</div>
            <div class="kpi-sub">Perangkat terdeteksi di hotspot</div>
        </button>
        <button type="button" class="kpi-card c-auth" onclick="setStatusFilter('authorized')">
            <div class="kpi-lbl">Authorized</div>
            <div class="kpi-val">${totalAuthorized}</div>
            <div class="kpi-sub">Sudah login voucher/user</div>
        </button>
        <button type="button" class="kpi-card c-byp" onclick="setStatusFilter('bypassed')">
            <div class="kpi-lbl">Bypassed</div>
            <div class="kpi-val">${totalBypassed}</div>
            <div class="kpi-sub">Bebas login via IP Binding</div>
        </button>
        <button type="button" class="kpi-card c-guest" onclick="setStatusFilter('guest')">
            <div class="kpi-lbl">Belum Login</div>
            <div class="kpi-val">${totalGuest}</div>
            <div class="kpi-sub">Terkoneksi Wi-Fi, belum auth</div>
        </button>
    </section>

    <section class="hs-panel">
        <div class="hs-toolbar">
            <div class="hs-search-group">
                <input type="search" id="q" class="hs-input" placeholder="🔍 Cari nama perangkat, MAC, IP, user aktif, atau catatan..." autocomplete="off">
                ${
                  serverList.length > 1
                    ? `<select id="serverFilter" class="hs-select" aria-label="Filter Server">
                        <option value="">Semua Server</option>
                        ${serverList.map((sv) => `<option value="${e(sv)}">${e(sv)}</option>`).join('')}
                    </select>`
                    : ''
                }
            </div>

            <div class="hs-nav">
                <button type="button" class="hs-pill ${initialFilter === 'all' ? 'active' : ''}" data-st="all">Semua (${totalHosts})</button>
                <button type="button" class="hs-pill ${initialFilter === 'authorized' ? 'active' : ''}" data-st="authorized">Authorized (${totalAuthorized})</button>
                <button type="button" class="hs-pill ${initialFilter === 'bypassed' ? 'active' : ''}" data-st="bypassed">Bypassed (${totalBypassed})</button>
                <button type="button" class="hs-pill ${initialFilter === 'guest' ? 'active' : ''}" data-st="guest">Belum Login (${totalGuest})</button>
            </div>
        </div>

        <div class="hs-table-wrap">
            <table class="hs-table">
                <thead>
                    <tr>
                        <th>Perangkat &amp; MAC</th>
                        <th>IP Address</th>
                        <th>Status</th>
                        <th>Server &amp; Uptime</th>
                        <th>Traffic</th>
                        <th>Aksi</th>
                    </tr>
                </thead>
                <tbody>
                    ${trs}
                    <tr id="emptyRow" style="${rows.length > 0 ? 'display:none;' : ''}">
                        <td colspan="6" class="empty-cell">Tidak ada host hotspot yang sesuai filter.</td>
                    </tr>
                </tbody>
            </table>
        </div>

        <div class="hs-foot">
            <span id="visibleInfo">Menampilkan ${rows.length} dari ${totalHosts} host</span>
            <span>Terakhir dimuat: ${e(nowTime())} WIB</span>
        </div>
    </section>
</div>

<div class="modal fade" id="bindModal" tabindex="-1" role="dialog" aria-hidden="true">
    <div class="modal-dialog modal-dialog-centered" role="document">
        <form method="post" class="modal-content">
            <div class="modal-header py-3">
                <h5 class="modal-title" style="font-weight:800;font-size:1rem;">🔗 Buat IP Binding dari Host</h5>
                <button type="button" class="close" data-dismiss="modal" style="color:var(--hs-muted);"><span>&times;</span></button>
            </div>
            <div class="modal-body">
                <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                <input type="hidden" name="action" value="make_binding">

                <div class="form-row">
                    <div class="col-12 form-group">
                        <label for="bmMac">MAC Address</label>
                        <input type="text" name="mac_address" id="bmMac" class="form-control" style="font-family:monospace;" placeholder="AA:BB:CC:DD:EE:FF">
                    </div>
                    <div class="col-6 form-group">
                        <label for="bmAddr">IP Address</label>
                        <input type="text" name="address" id="bmAddr" class="form-control" style="font-family:monospace;" placeholder="Opsional">
                    </div>
                    <div class="col-6 form-group">
                        <label for="bmToAddr">To Address</label>
                        <input type="text" name="to_address" id="bmToAddr" class="form-control" style="font-family:monospace;" placeholder="Opsional">
                    </div>
                    <div class="col-6 form-group">
                        <label for="bmType">Tipe Binding</label>
                        <select name="type" id="bmType" class="form-control">
                            <option value="bypassed">Bypassed (Bebas Login)</option>
                            <option value="blocked">Blocked (Blokir Akses)</option>
                            <option value="regular">Regular (Normal)</option>
                        </select>
                    </div>
                    <div class="col-6 form-group">
                        <label for="bmServer">Server Hotspot</label>
                        <input type="text" name="server" id="bmServer" class="form-control" value="all">
                    </div>
                    <div class="col-12 form-group mb-0">
                        <label for="bmComment">Catatan / Nama Perangkat</label>
                        <input type="text" name="comment" id="bmComment" class="form-control" placeholder="Contoh: AP-Lantai2 / HP Owner">
                    </div>
                </div>
            </div>
            <div class="modal-footer py-2">
                <button type="button" class="btn btn-sm btn-secondary" data-dismiss="modal">Batal</button>
                <button type="submit" class="btn btn-sm btn-primary font-weight-bold px-3">💾 Simpan Binding</button>
            </div>
        </form>
    </div>
</div>`;

  const extraScripts = `
<script>window.HS_HOST_CFG = { initialFilter: ${JSON.stringify(initialFilter)} };</script>
<script src="/assets/backend/js/hotspot-host.js"></script>`;

  res.html(
    renderLayout(req, {
      pageTitle: 'Hotspot Host',
      bodyClass: 'light',
      pageCss: ['css/hotspot-host.css'],
      content,
      extraScripts,
    })
  );
}

// ==================== 5. HOTSPOT IP BINDINGS (/simple/admin/hotspot/bindings) ====================

async function handleHotspotBindings(req, res) {
  if (!requireAdmin(req, res)) return;
  const router = store.resolveActiveRouter(req);
  const csrfToken = req.ensureCsrf('hs_csrf');
  let successMessage = null;
  let errorMessage = null;

  let initialFilter = String(req.query.filter || 'all').trim().toLowerCase();
  if (!['all', 'bypassed', 'blocked', 'regular', 'disabled'].includes(initialFilter)) initialFilter = 'all';

  if (req.method === 'POST') {
    const postedToken = String(req.body.csrf_token || '');
    const action = String(req.body.action || '').trim();

    if (!req.verifyCsrf(postedToken, 'hs_csrf')) {
      errorMessage = 'Token keamanan tidak valid. Muat ulang halaman lalu coba lagi.';
    } else if (['save_binding', 'enable', 'disable', 'delete'].includes(action)) {
      const api = await store.connectRouter(router, 5000);
      if (!api) {
        errorMessage = `Tidak dapat terhubung ke router MikroTik (${router.host || '-'}:${router.port || 8728}).`;
      } else {
        try {
          if (action === 'save_binding') {
            const bindId = String(req.body.bind_id || '').trim();
            const mac = String(req.body.mac_address || '').trim().toUpperCase();
            const addr = String(req.body.address || '').trim();
            const toAddr = String(req.body.to_address || '').trim();
            const server = String(req.body.server || 'all').trim() || 'all';
            let type = String(req.body.type || 'bypassed').trim().toLowerCase();
            if (!['bypassed', 'blocked', 'regular'].includes(type)) type = 'bypassed';
            const comment = String(req.body.comment || '').trim();

            if (!mac && !addr) throw new Error('Isi minimal MAC Address atau IP Address.');

            const params = { type, server, comment };
            if (mac) params['mac-address'] = mac;
            if (addr) params.address = addr;
            if (toAddr) params['to-address'] = toAddr;

            if (bindId) {
              params['.id'] = bindId;
              await api.comm('/ip/hotspot/ip-binding/set', params);
              successMessage = 'IP Binding berhasil diperbarui.';
            } else {
              await api.comm('/ip/hotspot/ip-binding/add', params);
              successMessage = `IP Binding baru (${type.toUpperCase()}) berhasil ditambahkan.`;
            }
          } else {
            const bindId = String(req.body.bind_id || '').trim();
            const label = String(req.body.label || 'Binding').trim();
            if (!bindId) throw new Error('ID IP Binding tidak valid.');

            if (action === 'disable' || action === 'enable') {
              await api.comm('/ip/hotspot/ip-binding/set', {
                '.id': bindId,
                disabled: action === 'disable' ? 'yes' : 'no',
              });
              successMessage =
                action === 'disable'
                  ? `IP Binding ${label} dinonaktifkan.`
                  : `IP Binding ${label} diaktifkan kembali.`;
            } else if (action === 'delete') {
              await api.comm('/ip/hotspot/ip-binding/remove', { '.id': bindId });
              successMessage = `IP Binding ${label} berhasil dihapus.`;
            }
          }
        } catch (err) {
          errorMessage = err.message;
        } finally {
          api.disconnect();
        }
      }
    }
  }

  const rows = [];
  const hsServers = [];
  let totalAll = 0;
  let totalBypassed = 0;
  let totalBlocked = 0;
  let totalRegular = 0;
  let totalDisabled = 0;

  const api = await store.connectRouter(router, 5000);
  if (!api) {
    if (!errorMessage) {
      errorMessage = `Tidak dapat terhubung ke router MikroTik (${router.host || '-'}:${router.port || 8728}).`;
    }
  } else {
    try {
      const rawBindings = await api.comm('/ip/hotspot/ip-binding/print', {
        '.proplist': '.id,mac-address,address,to-address,server,type,disabled,comment',
      });
      const rawServers = await api.comm('/ip/hotspot/print', { '.proplist': 'name' });
      const rawLeases = await api.comm('/ip/dhcp-server/lease/print', {
        '.proplist': 'mac-address,active-mac-address,host-name',
      });

      for (const s of rawServers) {
        const sn = String(s.name || '').trim();
        if (sn) hsServers.push(sn);
      }
      hsServers.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

      const leaseMap = new Map();
      for (const l of rawLeases) {
        const hn = String(l['host-name'] || '').trim();
        if (!hn) continue;
        for (const k of ['active-mac-address', 'mac-address']) {
          const m = String(l[k] || '').trim().toUpperCase();
          if (m) leaseMap.set(m, hn);
        }
      }

      for (const b of rawBindings) {
        const mac = String(b['mac-address'] || '').trim().toUpperCase();
        const addr = String(b.address || '').trim();
        const toAddr = String(b['to-address'] || '').trim();
        const server = String(b.server || 'all').trim() || 'all';
        const type = String(b.type || 'regular').trim().toLowerCase() || 'regular';
        const disabled = String(b.disabled || 'false').toLowerCase() === 'true';
        const comment = String(b.comment || '').trim();
        const hostHint = mac ? leaseMap.get(mac) || '' : '';

        totalAll++;
        if (disabled) totalDisabled++;
        else if (type === 'bypassed') totalBypassed++;
        else if (type === 'blocked') totalBlocked++;
        else totalRegular++;

        rows.push({
          id: String(b['.id'] || ''),
          mac,
          address: addr,
          to_address: toAddr,
          server,
          type,
          disabled,
          comment,
          hostname: hostHint,
          label: comment || hostHint || mac || addr || 'Binding',
        });
      }
    } catch (err) {
      if (!errorMessage) errorMessage = err.message;
    } finally {
      api.disconnect();
    }
  }

  const wMap = { bypassed: 0, blocked: 1, regular: 2 };
  rows.sort((a, b) => {
    if (a.disabled !== b.disabled) return a.disabled ? 1 : -1;
    const wa = wMap[a.type] ?? 9;
    const wb = wMap[b.type] ?? 9;
    if (wa !== wb) return wa - wb;
    return a.label.localeCompare(b.label, undefined, { sensitivity: 'base' });
  });

  const routerName = getRouterDisplayName(router);

  const trs = rows
    .map((row) => {
      const searchStr = `${row.label} ${row.comment} ${row.hostname} ${row.mac} ${row.address} ${row.to_address} ${row.server}`.toLowerCase();
      return `<tr class="bind-row ${row.disabled ? 'is-dis' : ''}"
          data-type="${e(row.type)}"
          data-disabled="${row.disabled ? 'yes' : 'no'}"
          data-search="${e(searchStr)}">
          <td>
              <span class="u-name">${e(row.label)}</span>
              <span class="mac-chip">${e(row.mac || 'Semua MAC')}</span>
          </td>
          <td>
              ${row.address ? `<span class="ip-chip">${e(row.address)}</span>` : '<span style="color:var(--hs-muted);font-size:.8rem;">-</span>'}
              ${row.to_address && row.to_address !== row.address ? `<span class="mac-chip d-block mt-1">→ ${e(row.to_address)}</span>` : ''}
          </td>
          <td>
              ${
                row.type === 'bypassed'
                  ? '<span class="tp-pill bypassed">⚡ Bypassed</span>'
                  : row.type === 'blocked'
                  ? '<span class="tp-pill blocked">🚫 Blocked</span>'
                  : '<span class="tp-pill regular">🔹 Regular</span>'
              }
          </td>
          <td style="font-weight:700;">${e(row.server)}</td>
          <td>${row.disabled ? '<span class="tp-pill off">Nonaktif</span>' : '<span class="tp-pill on">✔ Aktif</span>'}</td>
          <td>
              <div class="act-row">
                  <button type="button" class="btn-act btn-ed" onclick='openEditBinding(${safeJsonAttr(row)})'>✏️ Edit</button>
                  ${
                    row.id
                      ? `<form method="post" class="act-form"
                              data-title="${row.disabled ? 'Aktifkan Binding?' : 'Nonaktifkan Binding?'}"
                              data-text="${row.disabled ? 'Aktifkan kembali aturan ' : 'Nonaktifkan sementara aturan '}${e(row.label)}?"
                              data-confirm="Ya, Lanjutkan"
                              data-color="${row.disabled ? '#16a34a' : '#d97706'}">
                          <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                          <input type="hidden" name="action" value="${row.disabled ? 'enable' : 'disable'}">
                          <input type="hidden" name="bind_id" value="${e(row.id)}">
                          <input type="hidden" name="label" value="${e(row.label)}">
                          <button type="submit" class="btn-act ${row.disabled ? 'btn-en' : 'btn-dis'}">
                              ${row.disabled ? 'Enable' : 'Disable'}
                          </button>
                      </form>
                      <form method="post" class="act-form"
                              data-title="Hapus IP Binding?"
                              data-text="Aturan IP Binding ${e(row.label)} akan dihapus permanen dari MikroTik."
                              data-confirm="Ya, Hapus"
                              data-color="#e11d48">
                          <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                          <input type="hidden" name="action" value="delete">
                          <input type="hidden" name="bind_id" value="${e(row.id)}">
                          <input type="hidden" name="label" value="${e(row.label)}">
                          <button type="submit" class="btn-act btn-del" title="Hapus binding">🗑️</button>
                      </form>`
                      : ''
                  }
              </div>
          </td>
      </tr>`;
    })
    .join('');

  const content = `
<header class="hs-topbar">
    <div class="hs-title-group">
        <h1>🔗 Hotspot IP Binding</h1>
        <span class="hs-chip">📡 ${e(routerName)}</span>
    </div>
    <div class="hs-nav">
        <a href="/simple/admin/hotspot/active" class="hs-pill">⚡ User Aktif</a>
        <a href="/simple/admin/hotspot/users" class="hs-pill">🎟️ User</a>
        <a href="/simple/admin/hotspot/profiles" class="hs-pill">🎛️ Profil</a>
        <a href="/simple/admin/hotspot/hosts" class="hs-pill">🖥️ Host</a>
        <a href="/simple/admin/hotspot/bindings" class="hs-pill active">🔗 Binding</a>
        <button type="button" class="hs-pill primary" onclick="openAddBinding()">＋ Tambah Binding</button>
    </div>
</header>

<div class="hs-wrap">
    ${successMessage ? `<div class="hs-alert success" role="alert"><span>✅ ${e(successMessage)}</span></div>` : ''}
    ${
      errorMessage
        ? `<div class="hs-alert error" role="alert">
            <span>⚠️ ${e(errorMessage)}</span>
            <a href="/simple/admin/settings" class="hs-pill">⚙️ Cek Router</a>
        </div>`
        : ''
    }

    <section class="kpi-grid">
        <button type="button" class="kpi-card c-all" onclick="setBindFilter('all')">
            <div class="kpi-lbl">Total Binding</div>
            <div class="kpi-val">${totalAll}</div>
            <div class="kpi-sub">Aturan IP/MAC Binding</div>
        </button>
        <button type="button" class="kpi-card c-byp" onclick="setBindFilter('bypassed')">
            <div class="kpi-lbl">Bypassed</div>
            <div class="kpi-val">${totalBypassed}</div>
            <div class="kpi-sub">Bebas login (AP, CCTV, VIP)</div>
        </button>
        <button type="button" class="kpi-card c-blk" onclick="setBindFilter('blocked')">
            <div class="kpi-lbl">Blocked</div>
            <div class="kpi-val">${totalBlocked}</div>
            <div class="kpi-sub">Perangkat diblokir hotspot</div>
        </button>
        <button type="button" class="kpi-card c-dis" onclick="setBindFilter('disabled')">
            <div class="kpi-lbl">Nonaktif / Regular</div>
            <div class="kpi-val">${totalDisabled} <small style="font-size:.9rem;opacity:.85;">/ ${totalRegular}</small></div>
            <div class="kpi-sub">${totalDisabled} nonaktif · ${totalRegular} regular</div>
        </button>
    </section>

    <section class="hs-panel">
        <div class="hs-toolbar">
            <input type="search" id="q" class="hs-input" placeholder="🔍 Cari nama/comment, MAC Address, IP, atau server..." autocomplete="off">
            <div class="hs-nav">
                <button type="button" class="hs-pill ${initialFilter === 'all' ? 'active' : ''}" data-bf="all">Semua (${totalAll})</button>
                <button type="button" class="hs-pill ${initialFilter === 'bypassed' ? 'active' : ''}" data-bf="bypassed">Bypassed (${totalBypassed})</button>
                <button type="button" class="hs-pill ${initialFilter === 'blocked' ? 'active' : ''}" data-bf="blocked">Blocked (${totalBlocked})</button>
                <button type="button" class="hs-pill ${initialFilter === 'regular' ? 'active' : ''}" data-bf="regular">Regular (${totalRegular})</button>
                <button type="button" class="hs-pill ${initialFilter === 'disabled' ? 'active' : ''}" data-bf="disabled">Nonaktif (${totalDisabled})</button>
            </div>
        </div>

        <div class="hs-table-wrap">
            <table class="hs-table">
                <thead>
                    <tr>
                        <th>Perangkat &amp; MAC</th>
                        <th>IP / To-Address</th>
                        <th>Tipe</th>
                        <th>Server</th>
                        <th>Status</th>
                        <th>Aksi</th>
                    </tr>
                </thead>
                <tbody>
                    ${trs}
                    <tr id="emptyRow" style="${rows.length > 0 ? 'display:none;' : ''}">
                        <td colspan="6" class="empty-cell">Belum ada data IP Binding yang sesuai filter.</td>
                    </tr>
                </tbody>
            </table>
        </div>

        <div class="hs-foot">
            <span id="visibleInfo">Menampilkan ${rows.length} dari ${totalAll} aturan</span>
            <span>Terakhir dimuat: ${e(nowTime())} WIB</span>
        </div>
    </section>
</div>

<div class="modal fade" id="modalBinding" tabindex="-1" role="dialog" aria-hidden="true">
    <div class="modal-dialog modal-dialog-centered" role="document">
        <form method="post" class="modal-content">
            <div class="modal-header py-3">
                <h5 class="modal-title" id="bindModalTitle" style="font-weight:800;font-size:1rem;">🔗 Tambah IP Binding</h5>
                <button type="button" class="close" data-dismiss="modal" style="color:var(--hs-muted);"><span>&times;</span></button>
            </div>
            <div class="modal-body">
                <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                <input type="hidden" name="action" value="save_binding">
                <input type="hidden" name="bind_id" id="b_id" value="">

                <div class="form-row">
                    <div class="col-12 form-group">
                        <label for="b_mac">MAC Address</label>
                        <input type="text" name="mac_address" id="b_mac" class="form-control" style="font-family:monospace;" placeholder="AA:BB:CC:DD:EE:FF (opsional jika IP diisi)">
                    </div>
                    <div class="col-6 form-group">
                        <label for="b_addr">IP Address</label>
                        <input type="text" name="address" id="b_addr" class="form-control" style="font-family:monospace;" placeholder="Contoh: 10.10.10.50">
                    </div>
                    <div class="col-6 form-group">
                        <label for="b_to">To Address <small>(opsional)</small></label>
                        <input type="text" name="to_address" id="b_to" class="form-control" style="font-family:monospace;" placeholder="Contoh: 10.10.10.50">
                    </div>
                    <div class="col-6 form-group">
                        <label for="b_type">Tipe Akses</label>
                        <select name="type" id="b_type" class="form-control">
                            <option value="bypassed">⚡ Bypassed (Bebas Login)</option>
                            <option value="blocked">🚫 Blocked (Blokir Total)</option>
                            <option value="regular">🔹 Regular (Normal)</option>
                        </select>
                    </div>
                    <div class="col-6 form-group">
                        <label for="b_server">Server Hotspot</label>
                        <select name="server" id="b_server" class="form-control">
                            <option value="all">all (Semua Server)</option>
                            ${hsServers.map((sv) => `<option value="${e(sv)}">${e(sv)}</option>`).join('')}
                        </select>
                    </div>
                    <div class="col-12 form-group mb-0">
                        <label for="b_comment">Nama Perangkat / Comment</label>
                        <input type="text" name="comment" id="b_comment" class="form-control" placeholder="Contoh: AP-Outdoor, CCTV-Depan, HP Admin">
                    </div>
                </div>
            </div>
            <div class="modal-footer py-2">
                <button type="button" class="btn btn-sm btn-secondary" data-dismiss="modal">Batal</button>
                <button type="submit" class="btn btn-sm btn-primary font-weight-bold px-3">💾 Simpan Binding</button>
            </div>
        </form>
    </div>
</div>`;

  const extraScripts = `
<script>window.HS_BIND_CFG = { initialFilter: ${JSON.stringify(initialFilter)} };</script>
<script src="/assets/backend/js/hotspot-binding.js"></script>`;

  res.html(
    renderLayout(req, {
      pageTitle: 'Hotspot IP Binding',
      bodyClass: 'light',
      pageCss: ['css/hotspot-binding.css'],
      content,
      extraScripts,
    })
  );
}

function registerAdminHotspotRoutes(router) {
  router.all('/simple/admin/hotspot/active', handleHotspotActive);
  router.all('/simple/admin/hotspot/profiles', handleHotspotProfiles);
  router.all('/simple/admin/hotspot/users', handleHotspotUsers);
  router.all('/simple/admin/hotspot/hosts', handleHotspotHosts);
  router.all('/simple/admin/hotspot/bindings', handleHotspotBindings);
}

module.exports = { registerAdminHotspotRoutes };
