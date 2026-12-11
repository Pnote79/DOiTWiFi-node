'use strict';

/**
 * Exact Node.js port of all 3 PHP Client / MikroTik Admin pages:
 *  - /simple/admin/pppoe  (simple/app/admin/mikrotik/pppoe.php)
 *  - /simple/admin/static (simple/app/admin/mikrotik/static.php)
 *  - /simple/admin/acs    (simple/app/admin/mikrotik/acs.php + db/acs_servers.php)
 *
 * Uses 100% of original public/assets/backend/css/mikrotik-*.css & js/mikrotik-*.js
 * so all 5 global themes (light, dark, ocean, emerald, royal) & interactions match PHP identically.
 */

const net = require('node:net');
const store = require('../lib/db');
const renderLayout = require('../views/layout');
const { requireAdmin } = require('./auth');
const { e, nowDateTime, nowTime } = require('../lib/utils');

function isValidIp(s) {
  return net.isIP(String(s || '').trim()) !== 0;
}

function getRouterDisplayName(router) {
  return String(router?.name || router?.host || 'MikroTik').trim() || 'MikroTik';
}

// ==================== 1. PPPOE MONITOR (/simple/admin/pppoe) ====================

async function handlePppoe(req, res) {
  if (!requireAdmin(req, res)) return;
  const router = store.resolveActiveRouter(req);
  const csrfToken = req.ensureCsrf('mk_csrf');
  let successMessage = null;
  let errorMessage = null;

  let initialFilter = String(req.query.filter || 'all').trim().toLowerCase();
  if (!['all', 'online', 'offline', 'disabled'].includes(initialFilter)) initialFilter = 'all';

  if (req.method === 'POST') {
    const postedToken = String(req.body.csrf_token || '');
    const action = String(req.body.action || '').trim();

    if (!req.verifyCsrf(postedToken, 'mk_csrf')) {
      errorMessage = 'Token keamanan tidak valid. Muat ulang halaman lalu coba lagi.';
    } else if (['kick', 'disable', 'enable'].includes(action)) {
      const api = await store.connectRouter(router, 5000);
      if (!api) {
        errorMessage = `Tidak dapat terhubung ke router MikroTik (${router.host || '-'}:${router.port || 8728}).`;
      } else {
        try {
          if (action === 'kick') {
            const activeId = String(req.body.active_id || '').trim();
            const uname = String(req.body.username || '').trim();
            if (!activeId) throw new Error('ID sesi aktif PPPoE tidak valid.');
            await api.comm('/ppp/active/remove', { '.id': activeId });
            successMessage = `Sesi aktif PPPoE ${uname || activeId} berhasil diputus (re-dial).`;
          } else {
            const secretId = String(req.body.secret_id || '').trim();
            const activeId = String(req.body.active_id || '').trim();
            const uname = String(req.body.username || '').trim();
            if (!secretId) throw new Error('ID secret PPPoE tidak valid.');
            await api.comm('/ppp/secret/set', {
              '.id': secretId,
              disabled: action === 'disable' ? 'yes' : 'no',
            });
            if (action === 'disable' && activeId) {
              await api.comm('/ppp/active/remove', { '.id': activeId });
            }
            successMessage =
              action === 'disable'
                ? `Akun PPPoE ${uname || secretId} berhasil dinonaktifkan.`
                : `Akun PPPoE ${uname || secretId} berhasil diaktifkan kembali.`;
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
  const profileSet = new Set();
  let totalSecrets = 0;
  let totalOnline = 0;
  let totalOffline = 0;
  let totalDisabled = 0;

  const api = await store.connectRouter(router, 5000);
  if (!api) {
    if (!errorMessage) {
      errorMessage = `Tidak dapat terhubung ke router MikroTik (${router.host || '-'}:${router.port || 8728}).`;
    }
  } else {
    try {
      const secretResult = await api.comm('/ppp/secret/print', {
        '.proplist': '.id,name,service,profile,local-address,remote-address,disabled,last-logged-out,comment',
      });
      const activeResult = await api.comm('/ppp/active/print', {
        '.proplist': '.id,name,service,caller-id,address,uptime',
      });

      const activeMap = new Map();
      for (const sess of activeResult) {
        const sName = String(sess.name || '').trim();
        if (sName) {
          activeMap.set(sName, {
            active_id: String(sess['.id'] || ''),
            address: String(sess.address || '').trim(),
            caller_id: String(sess['caller-id'] || '').trim(),
            uptime: String(sess.uptime || '').trim(),
            service: String(sess.service || '').trim(),
          });
        }
      }

      for (const secret of secretResult) {
        const name = String(secret.name || '').trim();
        if (!name) continue;
        const disabled = String(secret.disabled || 'false').toLowerCase() === 'true';
        const act = activeMap.get(name) || null;
        const online = Boolean(act) && !disabled;

        totalSecrets++;
        let statusKey = 'offline';
        if (disabled) {
          totalDisabled++;
          statusKey = 'disabled';
        } else if (online) {
          totalOnline++;
          statusKey = 'online';
        } else {
          totalOffline++;
        }

        const profile = String(secret.profile || 'default').trim();
        if (profile) profileSet.add(profile);

        const remoteAddr = String(secret['remote-address'] || '').trim();
        const liveIp = act?.address || '';
        const displayIp = liveIp || remoteAddr || '-';
        const lastLogout = String(secret['last-logged-out'] || '').trim();

        rows.push({
          id: String(secret['.id'] || ''),
          active_id: act?.active_id || '',
          name,
          service: String(secret.service || 'pppoe').trim() || 'pppoe',
          profile: profile || '-',
          local_address: String(secret['local-address'] || '').trim() || '-',
          remote_address: remoteAddr || '-',
          ip: displayIp,
          caller_id: act?.caller_id || '',
          uptime: act?.uptime || '',
          last_logout: lastLogout && lastLogout !== 'jan/01/1970 00:00:00' ? lastLogout : '-',
          comment: String(secret.comment || '').trim(),
          disabled,
          online,
          status: statusKey,
        });
      }
    } catch (err) {
      if (!errorMessage) errorMessage = err.message;
    } finally {
      api.disconnect();
    }
  }

  const orderWeight = { online: 0, offline: 1, disabled: 2 };
  rows.sort((a, b) => {
    const wa = orderWeight[a.status] ?? 9;
    const wb = orderWeight[b.status] ?? 9;
    if (wa !== wb) return wa - wb;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });

  const profileList = [...profileSet].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  const onlinePct = totalSecrets > 0 ? Math.round((totalOnline / totalSecrets) * 100) : 0;
  const routerName = getRouterDisplayName(router);

  const trs = rows
    .map((row) => {
      const hasLiveIp = row.ip !== '-' && isValidIp(row.ip);
      const searchStr = `${row.name} ${row.ip} ${row.remote_address} ${row.caller_id} ${row.profile} ${row.comment}`.toLowerCase();
      return `<tr class="pppoe-row"
          data-status="${e(row.status)}"
          data-profile="${e(row.profile)}"
          data-search="${e(searchStr)}">
          <td>
              <span class="u-name">${e(row.name)}</span>
              <span class="u-meta">
                  ${e(row.service)}${row.caller_id ? ' · ' + e(row.caller_id) : ''}${row.comment ? ' · ' + e(row.comment) : ''}
              </span>
          </td>
          <td>
              ${
                row.status === 'online'
                  ? '<span class="st-pill online"><span class="dot-live"></span> Online</span>'
                  : row.status === 'disabled'
                  ? '<span class="st-pill disabled"><span class="dot-live"></span> Nonaktif</span>'
                  : '<span class="st-pill offline"><span class="dot-live"></span> Offline</span>'
              }
          </td>
          <td><span class="prof-tag">${e(row.profile)}</span></td>
          <td>
              ${
                hasLiveIp
                  ? `<a class="ip-chip" href="http://${e(row.ip)}" target="_blank" rel="noopener noreferrer" title="Buka IP perangkat">${e(row.ip)} ↗</a>`
                  : `<span style="color:var(--mk-muted);">${e(row.ip)}</span>`
              }
          </td>
          <td style="white-space:nowrap;">
              ${
                row.online
                  ? `<span style="font-weight:700;color:#16a34a;">⏱ ${e(row.uptime || 'Aktif')}</span>`
                  : `<span style="font-size:.8rem;color:var(--mk-muted);">${e(row.last_logout)}</span>`
              }
          </td>
          <td>
              <div class="act-row">
                  ${
                    row.online && row.active_id
                      ? `<form method="post" class="act-form"
                              data-title="Putus Sesi PPPoE?"
                              data-text="User ${e(row.name)} akan diputus sementara agar re-dial ulang."
                              data-confirm="Ya, Kick"
                              data-color="#f59e0b">
                          <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                          <input type="hidden" name="action" value="kick">
                          <input type="hidden" name="active_id" value="${e(row.active_id)}">
                          <input type="hidden" name="username" value="${e(row.name)}">
                          <button type="submit" class="btn-act btn-kick" title="Putus sesi aktif">⚡ Kick</button>
                      </form>`
                      : ''
                  }
                  ${
                    row.id
                      ? !row.disabled
                        ? `<form method="post" class="act-form"
                                data-title="Nonaktifkan Akun?"
                                data-text="Akun PPPoE ${e(row.name)} akan di-disable dan sesi aktifnya diputus."
                                data-confirm="Ya, Disable"
                                data-color="#e11d48">
                            <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                            <input type="hidden" name="action" value="disable">
                            <input type="hidden" name="secret_id" value="${e(row.id)}">
                            <input type="hidden" name="active_id" value="${e(row.active_id)}">
                            <input type="hidden" name="username" value="${e(row.name)}">
                            <button type="submit" class="btn-act btn-dis">Disable</button>
                        </form>`
                        : `<form method="post" class="act-form"
                                data-title="Aktifkan Akun?"
                                data-text="Akun PPPoE ${e(row.name)} akan diaktifkan kembali."
                                data-confirm="Ya, Enable"
                                data-color="#16a34a">
                            <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                            <input type="hidden" name="action" value="enable">
                            <input type="hidden" name="secret_id" value="${e(row.id)}">
                            <input type="hidden" name="username" value="${e(row.name)}">
                            <button type="submit" class="btn-act btn-en">Enable</button>
                        </form>`
                      : ''
                  }
              </div>
          </td>
      </tr>`;
    })
    .join('');

  const content = `
<header class="mk-topbar">
    <div class="mk-title-group">
        <h1>🌐 PPPoE Monitor</h1>
        <span class="mk-router-chip">📡 ${e(routerName)}</span>
    </div>
    <div class="mk-nav-pills">
        <a href="/simple/admin/pppoe" class="mk-pill active">🌐 PPPoE</a>
        <a href="/simple/admin/static" class="mk-pill">📡 Static / AP</a>
        <a href="/simple/admin/acs" class="mk-pill">🛰️ ACS</a>
        <button type="button" class="mk-pill" onclick="location.reload()" title="Muat ulang data">🔄 Refresh</button>
    </div>
</header>

<div class="mk-wrap">
    ${successMessage ? `<div class="mk-alert success" role="alert"><span>✅ ${e(successMessage)}</span></div>` : ''}
    ${
      errorMessage
        ? `<div class="mk-alert error" role="alert">
            <span>⚠️ ${e(errorMessage)}</span>
            <a href="/simple/admin/settings" class="mk-pill">⚙️ Cek Pengaturan Router</a>
        </div>`
        : ''
    }

    <section class="kpi-grid">
        <button type="button" class="kpi-card c-all" onclick="setStatusFilter('all')">
            <div class="kpi-lbl">Total Secret</div>
            <div class="kpi-val">${totalSecrets}</div>
            <div class="kpi-sub">${profileList.length} profil aktif</div>
        </button>

        <button type="button" class="kpi-card c-online" onclick="setStatusFilter('online')">
            <div class="kpi-lbl">Online</div>
            <div class="kpi-val">${totalOnline}</div>
            <div class="kpi-sub">${onlinePct}% terhubung</div>
            <div class="health-bar"><div class="health-fill" style="width:${onlinePct}%"></div></div>
        </button>

        <button type="button" class="kpi-card c-offline" onclick="setStatusFilter('offline')">
            <div class="kpi-lbl">Offline</div>
            <div class="kpi-val">${totalOffline}</div>
            <div class="kpi-sub">Secret aktif belum dial</div>
        </button>

        <button type="button" class="kpi-card c-disabled" onclick="setStatusFilter('disabled')">
            <div class="kpi-lbl">Nonaktif</div>
            <div class="kpi-val">${totalDisabled}</div>
            <div class="kpi-sub">Secret di-disable</div>
        </button>
    </section>

    <section class="mk-panel">
        <div class="mk-toolbar">
            <div class="mk-search-group">
                <input type="search" id="q" class="mk-input" placeholder="🔍 Cari username, IP, MAC, profil, atau catatan..." autocomplete="off">
                ${
                  profileList.length
                    ? `<select id="profileFilter" class="mk-select" aria-label="Filter Profil">
                        <option value="">Semua Profil</option>
                        ${profileList.map((pf) => `<option value="${e(pf)}">${e(pf)}</option>`).join('')}
                    </select>`
                    : ''
                }
            </div>

            <div class="mk-nav-pills">
                <button type="button" class="mk-pill ${initialFilter === 'all' ? 'active' : ''}" data-st="all">Semua (${totalSecrets})</button>
                <button type="button" class="mk-pill ${initialFilter === 'online' ? 'active' : ''}" data-st="online">Online (${totalOnline})</button>
                <button type="button" class="mk-pill ${initialFilter === 'offline' ? 'active' : ''}" data-st="offline">Offline (${totalOffline})</button>
                <button type="button" class="mk-pill ${initialFilter === 'disabled' ? 'active' : ''}" data-st="disabled">Nonaktif (${totalDisabled})</button>
            </div>
        </div>

        <div class="mk-table-wrap">
            <table class="mk-table">
                <thead>
                    <tr>
                        <th>Akun PPPoE</th>
                        <th>Status</th>
                        <th>Profil</th>
                        <th>IP Address</th>
                        <th>Uptime / Logout</th>
                        <th>Aksi</th>
                    </tr>
                </thead>
                <tbody>
                    ${trs}
                    <tr id="emptyRow" style="${rows.length > 0 ? 'display:none;' : ''}">
                        <td colspan="6" class="empty-cell">Tidak ada akun PPPoE yang sesuai filter.</td>
                    </tr>
                </tbody>
            </table>
        </div>

        <div class="mk-foot">
            <span id="visibleInfo">Menampilkan ${rows.length} dari ${totalSecrets} akun</span>
            <span>Terakhir dimuat: ${e(nowTime())} WIB</span>
        </div>
    </section>
</div>`;

  const extraScripts = `
<script>window.MK_PPPOE_CFG = { initialFilter: ${JSON.stringify(initialFilter)} };</script>
<script src="/assets/backend/js/mikrotik-pppoe.js"></script>`;

  res.html(
    renderLayout(req, {
      pageTitle: 'PPPoE Secrets',
      bodyClass: 'light',
      pageCss: ['css/mikrotik-pppoe.css'],
      content,
      extraScripts,
    })
  );
}

// ==================== 2. STATIC / NETWATCH MONITOR (/simple/admin/static) ====================

function parseNetwatchComment(comment, host) {
  const raw = String(comment || '').trim();
  let nama = raw || host;
  let ap = '';
  let flagIsolir = false;

  if (raw) {
    if (raw.includes('|')) {
      const parts = raw.split('|').map((s) => s.trim());
      nama = parts[0] || host;
      ap = parts[1] || '';
      for (const p of parts) {
        const pl = p.toLowerCase();
        if (pl === 'i' || pl.includes('isolir')) flagIsolir = true;
      }
    } else if (raw.includes('/')) {
      const idx = raw.indexOf('/');
      nama = raw.slice(0, idx).trim() || host;
      ap = raw.slice(idx + 1).trim();
    }
    if (/\b(isolir|\(i\))\b/i.test(raw)) flagIsolir = true;
  }

  return { nama, ap, flag_isolir: flagIsolir };
}

async function handleStatic(req, res) {
  if (!requireAdmin(req, res)) return;
  const router = store.resolveActiveRouter(req);
  const csrfToken = req.ensureCsrf('mk_csrf');
  let successMessage = null;
  let errorMessage = null;

  const isolationList = String(router.isolation_list || store.getSetting('isolation_list', 'isolir')).trim() || 'isolir';

  let initialFilter = String(req.query.filter || 'all').trim().toLowerCase();
  if (!['all', 'up', 'down', 'isolir'].includes(initialFilter)) initialFilter = 'all';

  if (req.method === 'POST') {
    const postedToken = String(req.body.csrf_token || '');
    const action = String(req.body.action || '').trim();

    if (!req.verifyCsrf(postedToken, 'mk_csrf')) {
      errorMessage = 'Token keamanan tidak valid. Muat ulang halaman lalu coba lagi.';
    } else if (['isolir', 'auto', 'disable_nw', 'enable_nw'].includes(action)) {
      const api = await store.connectRouter(router, 5000);
      if (!api) {
        errorMessage = `Tidak dapat terhubung ke router MikroTik (${router.host || '-'}:${router.port || 8728}).`;
      } else {
        try {
          if (action === 'isolir') {
            const host = String(req.body.host || '').trim();
            const name = String(req.body.name || host).trim();
            if (!host || !isValidIp(host)) throw new Error('IP Host tidak valid untuk diisolir.');

            const existing = await api.comm('/ip/firewall/address-list/print', {
              '?list': isolationList,
              '?address': host,
            });
            if (!Array.isArray(existing) || existing.length === 0) {
              await api.comm('/ip/firewall/address-list/add', {
                list: isolationList,
                address: host,
                comment: name,
              });
            }
            successMessage = `Host ${name} (${host}) berhasil dimasukkan ke daftar isolir [${isolationList}].`;
          } else if (action === 'auto') {
            const host = String(req.body.host || '').trim();
            const name = String(req.body.name || host).trim();
            if (!host) throw new Error('IP Host tidak valid.');

            const allLists = await api.comm('/ip/firewall/address-list/print', {
              '.proplist': '.id,list,address',
            });
            let removed = 0;
            for (const item of allLists) {
              const addr = String(item.address || '').trim();
              const list = String(item.list || '').trim().toLowerCase();
              const isTargetList = list === isolationList.toLowerCase() || list.includes('isolir');
              if (addr === host && isTargetList && item['.id']) {
                await api.comm('/ip/firewall/address-list/remove', { '.id': String(item['.id']) });
                removed++;
              }
            }
            successMessage = `Isolir untuk ${name} (${host}) dibuka (${removed} entri firewall dihapus).`;
          } else if (action === 'disable_nw' || action === 'enable_nw') {
            const nwId = String(req.body.nw_id || '').trim();
            const name = String(req.body.name || 'Host').trim();
            if (!nwId) throw new Error('ID Netwatch tidak valid.');
            await api.comm('/tool/netwatch/set', {
              '.id': nwId,
              disabled: action === 'disable_nw' ? 'yes' : 'no',
            });
            successMessage =
              action === 'disable_nw'
                ? `Monitoring Netwatch ${name} dijeda (disabled).`
                : `Monitoring Netwatch ${name} diaktifkan kembali.`;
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
  let totalAll = 0;
  let totalUp = 0;
  let totalDown = 0;
  let totalIsolir = 0;

  const api = await store.connectRouter(router, 5000);
  if (!api) {
    if (!errorMessage) {
      errorMessage = `Tidak dapat terhubung ke router MikroTik (${router.host || '-'}:${router.port || 8728}).`;
    }
  } else {
    try {
      const nwResult = await api.comm('/tool/netwatch/print');
      const addrResult = await api.comm('/ip/firewall/address-list/print', {
        '.proplist': 'list,address,disabled',
      });

      const isolatedIps = new Map();
      for (const item of addrResult) {
        if (String(item.disabled || 'false').toLowerCase() === 'true') continue;
        const list = String(item.list || '').trim().toLowerCase();
        const addr = String(item.address || '').trim();
        if (addr && (list === isolationList.toLowerCase() || list.includes('isolir'))) {
          isolatedIps.set(addr, String(item.list || isolationList));
        }
      }

      for (const nw of nwResult) {
        const host = String(nw.host || '').trim();
        if (!host) continue;
        const disabled = String(nw.disabled || 'false').toLowerCase() === 'true';
        const status = String(nw.status || 'unknown').trim().toLowerCase();
        const parsed = parseNetwatchComment(nw.comment || '', host);
        const isIsolir = isolatedIps.has(host) || parsed.flag_isolir;
        const isUp = !disabled && status === 'up';
        const isDown = !disabled && status !== 'up';

        totalAll++;
        if (isUp) totalUp++;
        else if (isDown) totalDown++;
        if (isIsolir) totalIsolir++;

        rows.push({
          id: String(nw['.id'] || ''),
          host,
          nama: parsed.nama,
          ap: parsed.ap,
          comment: String(nw.comment || '').trim(),
          status: disabled ? 'disabled' : isUp ? 'up' : 'down',
          since: String(nw.since || '').trim() || '-',
          interval: String(nw.interval || '').trim(),
          disabled,
          is_isolir: isIsolir,
          iso_list: isolatedIps.get(host) || (parsed.flag_isolir ? 'comment' : ''),
        });
      }
    } catch (err) {
      if (!errorMessage) errorMessage = err.message;
    } finally {
      api.disconnect();
    }
  }

  const weight = { down: 0, up: 1, disabled: 2 };
  rows.sort((a, b) => {
    const wa = weight[a.status] ?? 9;
    const wb = weight[b.status] ?? 9;
    if (wa !== wb) return wa - wb;
    return a.nama.localeCompare(b.nama, undefined, { sensitivity: 'base' });
  });

  const upPct = totalAll > 0 ? Math.round((totalUp / totalAll) * 100) : 0;
  const routerName = getRouterDisplayName(router);

  const trs = rows
    .map((row) => {
      const searchStr = `${row.nama} ${row.ap} ${row.host} ${row.comment}`.toLowerCase();
      return `<tr class="nw-row ${row.status === 'down' ? 'row-down' : ''}"
          data-status="${e(row.status)}"
          data-isolir="${row.is_isolir ? 'yes' : 'no'}"
          data-search="${e(searchStr)}">
          <td>
              <span class="u-name">${e(row.nama)}</span>
              <span class="u-meta">
                  ${row.ap ? 'AP/Info: ' + e(row.ap) : row.interval ? 'Interval: ' + e(row.interval) : 'Netwatch Host'}
              </span>
          </td>
          <td>
              <div class="ip-group">
                  <a class="ip-chip" href="http://${e(row.host)}" target="_blank" rel="noopener noreferrer" title="Buka Web UI perangkat">
                      ${e(row.host)} ↗
                  </a>
                  <button type="button" class="btn-copy" onclick="copyText('${e(row.host)}', this)" title="Salin IP">📋</button>
              </div>
          </td>
          <td>
              ${
                row.status === 'up'
                  ? '<span class="st-pill up"><span class="dot-live"></span> UP</span>'
                  : row.status === 'down'
                  ? '<span class="st-pill down"><span class="dot-live"></span> DOWN</span>'
                  : '<span class="st-pill disabled"><span class="dot-live"></span> Dijeda</span>'
              }
          </td>
          <td>
              ${row.is_isolir ? '<span class="st-pill isolir">🚫 Terisolir</span>' : '<span class="st-pill normal">✔ Aktif</span>'}
          </td>
          <td style="white-space:nowrap;font-size:.8rem;color:var(--mk-muted);">${e(row.since)}</td>
          <td>
              <div class="act-row">
                  ${
                    !row.is_isolir
                      ? `<form method="post" class="act-form"
                              data-title="Isolir Host Static?"
                              data-text="IP ${e(row.host)} (${e(row.nama)}) akan dimasukkan ke address-list ${e(isolationList)}."
                              data-confirm="Ya, Isolir"
                              data-color="#d97706">
                          <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                          <input type="hidden" name="action" value="isolir">
                          <input type="hidden" name="host" value="${e(row.host)}">
                          <input type="hidden" name="name" value="${e(row.nama)}">
                          <button type="submit" class="btn-act btn-iso">🚫 Isolir</button>
                      </form>`
                      : `<form method="post" class="act-form"
                              data-title="Buka Isolir?"
                              data-text="Hapus ${e(row.host)} (${e(row.nama)}) dari daftar isolir firewall?"
                              data-confirm="Ya, Buka"
                              data-color="#16a34a">
                          <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                          <input type="hidden" name="action" value="auto">
                          <input type="hidden" name="host" value="${e(row.host)}">
                          <input type="hidden" name="name" value="${e(row.nama)}">
                          <button type="submit" class="btn-act btn-open">✔ Buka</button>
                      </form>`
                  }
                  ${
                    row.id
                      ? `<form method="post" class="act-form"
                              data-title="${row.disabled ? 'Aktifkan Netwatch?' : 'Jeda Netwatch?'}"
                              data-text="${row.disabled ? 'Aktifkan kembali pemantauan ' : 'Jeda sementara pemantauan '}${e(row.nama)}?"
                              data-confirm="Lanjutkan"
                              data-color="#2563eb">
                          <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                          <input type="hidden" name="action" value="${row.disabled ? 'enable_nw' : 'disable_nw'}">
                          <input type="hidden" name="nw_id" value="${e(row.id)}">
                          <input type="hidden" name="name" value="${e(row.nama)}">
                          <button type="submit" class="btn-act btn-mute" title="${row.disabled ? 'Aktifkan monitoring' : 'Jeda monitoring'}">
                              ${row.disabled ? '▶' : '⏸'}
                          </button>
                      </form>`
                      : ''
                  }
              </div>
          </td>
      </tr>`;
    })
    .join('');

  const content = `
<header class="mk-topbar">
    <div class="mk-title-group">
        <h1>📡 Static &amp; Netwatch</h1>
        <span class="mk-router-chip">📡 ${e(routerName)}</span>
    </div>
    <div class="mk-nav-pills">
        <a href="/simple/admin/pppoe" class="mk-pill">🌐 PPPoE</a>
        <a href="/simple/admin/static" class="mk-pill active">📡 Static / AP</a>
        <a href="/simple/admin/acs" class="mk-pill">🛰️ ACS</a>
        <button type="button" class="mk-pill" id="btn-auto" onclick="toggleAutoRefresh()">⏱ Auto 30s</button>
        <button type="button" class="mk-pill" onclick="location.reload()">🔄 Refresh</button>
    </div>
</header>

<div class="mk-wrap">
    ${successMessage ? `<div class="mk-alert success" role="alert"><span>✅ ${e(successMessage)}</span></div>` : ''}
    ${
      errorMessage
        ? `<div class="mk-alert error" role="alert">
            <span>⚠️ ${e(errorMessage)}</span>
            <a href="/simple/admin/settings" class="mk-pill">⚙️ Cek Pengaturan Router</a>
        </div>`
        : ''
    }

    <section class="kpi-grid">
        <button type="button" class="kpi-card c-all" onclick="setStatusFilter('all')">
            <div class="kpi-lbl">Total Host</div>
            <div class="kpi-val">${totalAll}</div>
            <div class="kpi-sub">List Isolir: ${e(isolationList)}</div>
        </button>

        <button type="button" class="kpi-card c-up" onclick="setStatusFilter('up')">
            <div class="kpi-lbl">UP / Normal</div>
            <div class="kpi-val">${totalUp}</div>
            <div class="kpi-sub">${upPct}% online</div>
            <div class="health-bar"><div class="health-fill" style="width:${upPct}%"></div></div>
        </button>

        <button type="button" class="kpi-card c-down" onclick="setStatusFilter('down')">
            <div class="kpi-lbl">DOWN / Gangguan</div>
            <div class="kpi-val">${totalDown}</div>
            <div class="kpi-sub">${totalDown > 0 ? 'Perlu pengecekan segera' : 'Semua host normal'}</div>
        </button>

        <button type="button" class="kpi-card c-isolir" onclick="setStatusFilter('isolir')">
            <div class="kpi-lbl">Terisolir</div>
            <div class="kpi-val">${totalIsolir}</div>
            <div class="kpi-sub">Akses dibatasi firewall</div>
        </button>
    </section>

    <section class="mk-panel">
        <div class="mk-toolbar">
            <input type="search" id="q" class="mk-input" placeholder="🔍 Cari nama client, AP, IP host, atau comment..." autocomplete="off">

            <div class="mk-nav-pills">
                <button type="button" class="mk-pill ${initialFilter === 'all' ? 'active' : ''}" data-st="all">Semua (${totalAll})</button>
                <button type="button" class="mk-pill ${initialFilter === 'down' ? 'active' : ''}" data-st="down">DOWN (${totalDown})</button>
                <button type="button" class="mk-pill ${initialFilter === 'up' ? 'active' : ''}" data-st="up">UP (${totalUp})</button>
                <button type="button" class="mk-pill ${initialFilter === 'isolir' ? 'active' : ''}" data-st="isolir">Terisolir (${totalIsolir})</button>
            </div>
        </div>

        <div class="mk-table-wrap">
            <table class="mk-table">
                <thead>
                    <tr>
                        <th>Host / Perangkat</th>
                        <th>IP Host</th>
                        <th>Status Real</th>
                        <th>Akses</th>
                        <th>Sejak (Since)</th>
                        <th>Aksi</th>
                    </tr>
                </thead>
                <tbody>
                    ${trs}
                    <tr id="emptyRow" style="${rows.length > 0 ? 'display:none;' : ''}">
                        <td colspan="6" class="empty-cell">Tidak ada host Netwatch yang sesuai filter.</td>
                    </tr>
                </tbody>
            </table>
        </div>

        <div class="mk-foot">
            <span id="visibleInfo">Menampilkan ${rows.length} dari ${totalAll} host</span>
            <span>Terakhir dimuat: ${e(nowTime())} WIB</span>
        </div>
    </section>
</div>`;

  const extraScripts = `
<script>window.MK_STATIC_CFG = { initialFilter: ${JSON.stringify(initialFilter)} };</script>
<script src="/assets/backend/js/mikrotik-static.js"></script>`;

  res.html(
    renderLayout(req, {
      pageTitle: 'Static / Netwatch Monitor',
      bodyClass: 'light',
      pageCss: ['css/mikrotik-static.css'],
      content,
      extraScripts,
    })
  );
}

// ==================== 3. ACS / CPE MANAGEMENT (/simple/admin/acs) ====================

let acsTableReady = false;
function acsServersEnsureTable(rid = 1) {
  const db = store.app();
  if (acsTableReady) return db;
  db.exec(`
    CREATE TABLE IF NOT EXISTS acs_servers (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id  INTEGER NOT NULL DEFAULT 0,
      name       TEXT NOT NULL,
      url        TEXT NOT NULL,
      username   TEXT NOT NULL DEFAULT '',
      password   TEXT NOT NULL DEFAULT '',
      api_token  TEXT NOT NULL DEFAULT '',
      notes      TEXT NOT NULL DEFAULT '',
      is_active  INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT (datetime('now', '+7 hours')),
      updated_at DATETIME NOT NULL DEFAULT (datetime('now', '+7 hours'))
    )
  `);
  try {
    const cols = db.prepare('PRAGMA table_info(acs_servers)').all().map((c) => c.name);
    if (!cols.includes('router_id')) {
      db.exec('ALTER TABLE acs_servers ADD COLUMN router_id INTEGER NOT NULL DEFAULT 0');
    }
    const firstRid = Number(db.prepare('SELECT id FROM mikrotik_devices ORDER BY is_active DESC, id ASC LIMIT 1').get()?.id || rid || 1);
    db.prepare('UPDATE acs_servers SET router_id = ? WHERE router_id IS NULL OR router_id <= 0').run(firstRid);
  } catch {}
  db.exec('CREATE INDEX IF NOT EXISTS idx_acs_servers_active ON acs_servers(router_id, is_active, id)');

  const cnt = Number(db.prepare('SELECT COUNT(*) AS c FROM acs_servers').get()?.c || 0);
  if (cnt === 0) {
    let seedUrl = '';
    try {
      const row = db.prepare("SELECT acs_url FROM mikrotik_devices WHERE is_active = 1 AND TRIM(COALESCE(acs_url,'')) != '' ORDER BY id LIMIT 1").get();
      if (row?.acs_url) seedUrl = String(row.acs_url).trim();
    } catch {}
    if (!seedUrl) seedUrl = String(store.getSetting('acs_url', '') || '').trim();
    if (seedUrl) {
      const now = nowDateTime();
      db.prepare(
        'INSERT INTO acs_servers (router_id, name, url, notes, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)'
      ).run(rid || 1, 'Server ACS Utama', seedUrl, 'Impor otomatis dari konfigurasi sebelumnya', now, now);
    }
  }
  acsTableReady = true;
  return db;
}

function acsSyncLegacyUrl(url, rid) {
  const db = store.app();
  const clean = String(url || '').trim();
  try {
    db.prepare('UPDATE mikrotik_devices SET acs_url = ? WHERE id = ?').run(clean, rid);
  } catch {}
  try {
    store.setSetting('acs_url', clean);
  } catch {}
}

function acsList(rid) {
  const db = acsServersEnsureTable(rid);
  return db.prepare('SELECT * FROM acs_servers WHERE router_id = ? ORDER BY is_active DESC, id ASC').all(rid);
}

function acsFind(id, rid) {
  const db = acsServersEnsureTable(rid);
  return db.prepare('SELECT * FROM acs_servers WHERE id = ? AND router_id = ? LIMIT 1').get(id, rid) || null;
}

function acsGetActive(rid) {
  const db = acsServersEnsureTable(rid);
  return (
    db.prepare('SELECT * FROM acs_servers WHERE router_id = ? AND is_active = 1 ORDER BY id ASC LIMIT 1').get(rid) ||
    db.prepare('SELECT * FROM acs_servers WHERE router_id = ? ORDER BY id ASC LIMIT 1').get(rid) ||
    null
  );
}

function acsSave(input, rid) {
  const db = acsServersEnsureTable(rid);
  const id = Math.max(0, Number(input.id || 0) || 0);
  const name = String(input.name || '').trim();
  let url = String(input.url || '').trim();
  const user = String(input.username || '').trim();
  let pass = String(input.password || '');
  let token = String(input.api_token || '').trim();
  const notes = String(input.notes || '').trim();
  let makeActive = Boolean(input.is_active);

  if (!name) throw new Error('Nama Server ACS wajib diisi.');
  if (!url) throw new Error('URL Server ACS wajib diisi (contoh: http://192.168.88.2:7557).');
  if (!/^https?:\/\//i.test(url)) url = 'http://' + url;
  url = url.replace(/\/+$/, '');
  try {
    new URL(url);
  } catch {
    throw new Error('Format URL Server ACS tidak valid.');
  }

  const now = nowDateTime();
  const cnt = Number(db.prepare('SELECT COUNT(*) AS c FROM acs_servers WHERE router_id = ?').get(rid)?.c || 0);
  if (cnt === 0) makeActive = true;

  if (makeActive) {
    db.prepare('UPDATE acs_servers SET is_active = 0 WHERE router_id = ?').run(rid);
  }

  if (id > 0) {
    const existing = acsFind(id, rid);
    if (!existing) throw new Error('Server ACS tidak ditemukan pada router ini.');
    if (!pass && !input.clear_auth) pass = String(existing.password || '');
    if (!token && !input.clear_auth) token = String(existing.api_token || '');
    const isActVal = makeActive ? 1 : Number(existing.is_active || 0);
    db.prepare(
      `UPDATE acs_servers
       SET name = ?, url = ?, username = ?, password = ?, api_token = ?, notes = ?, is_active = ?, updated_at = ?
       WHERE id = ? AND router_id = ?`
    ).run(name.slice(0, 80), url, user.slice(0, 80), pass, token, notes.slice(0, 200), isActVal, now, id, rid);
    if (isActVal === 1) acsSyncLegacyUrl(url, rid);
    return id;
  }

  const info = db
    .prepare(
      `INSERT INTO acs_servers (router_id, name, url, username, password, api_token, notes, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(rid, name.slice(0, 80), url, user.slice(0, 80), pass, token, notes.slice(0, 200), makeActive ? 1 : 0, now, now);
  if (makeActive) acsSyncLegacyUrl(url, rid);
  return Number(info.lastInsertRowid);
}

function acsSetActive(id, rid) {
  const db = acsServersEnsureTable(rid);
  const row = acsFind(id, rid);
  if (!row) throw new Error('Server ACS tidak ditemukan pada router ini.');
  db.prepare('UPDATE acs_servers SET is_active = 0 WHERE router_id = ?').run(rid);
  db.prepare('UPDATE acs_servers SET is_active = 1, updated_at = ? WHERE id = ? AND router_id = ?').run(nowDateTime(), id, rid);
  acsSyncLegacyUrl(row.url, rid);
  return { ...row, is_active: 1 };
}

function acsDelete(id, rid) {
  const db = acsServersEnsureTable(rid);
  const row = acsFind(id, rid);
  if (!row) return;
  const wasActive = Number(row.is_active || 0) === 1;
  db.prepare('DELETE FROM acs_servers WHERE id = ? AND router_id = ?').run(id, rid);
  if (wasActive) {
    const next = db.prepare('SELECT * FROM acs_servers WHERE router_id = ? ORDER BY id ASC LIMIT 1').get(rid);
    if (next) {
      db.prepare('UPDATE acs_servers SET is_active = 1 WHERE id = ? AND router_id = ?').run(next.id, rid);
      acsSyncLegacyUrl(next.url, rid);
    } else {
      acsSyncLegacyUrl('', rid);
    }
  }
}

function normalizeAcsUrl(raw) {
  let url = String(raw || '').trim();
  if (!url) return { base: '', devices: '' };
  if (!/^https?:\/\//i.test(url)) url = 'http://' + url;
  url = url.replace(/\/+$/, '');
  if (/\/devices$/i.test(url)) {
    return { base: url.replace(/\/devices$/i, '').replace(/\/+$/, ''), devices: url };
  }
  return { base: url, devices: `${url}/devices` };
}

async function acsHttpRequest(url, method = 'GET', jsonBody = null, timeoutMs = 8000, auth = {}) {
  const headers = { Accept: 'application/json' };
  const tok = String(auth.api_token || '').trim();
  const usr = String(auth.username || '').trim();
  const pwd = String(auth.password || '');
  if (tok) headers.Authorization = `Bearer ${tok}`;
  else if (usr) headers.Authorization = `Basic ${Buffer.from(`${usr}:${pwd}`).toString('base64')}`;

  const opts = { method, headers, signal: AbortSignal.timeout(timeoutMs) };
  if (method === 'POST') {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(jsonBody || {});
  }

  try {
    const resp = await fetch(url, opts);
    const body = await resp.text();
    const code = resp.status;
    return { ok: code >= 200 && code < 300, code, body, error: code >= 400 ? `HTTP ${code}` : '' };
  } catch (err) {
    return { ok: false, code: 0, body: '', error: err?.name === 'TimeoutError' ? 'timeout' : err?.message || 'Koneksi ACS gagal' };
  }
}

function acsGet(obj, pathArr, def = null) {
  let cur = obj;
  for (const seg of pathArr) {
    if (!cur || typeof cur !== 'object' || !(seg in cur)) return def;
    cur = cur[seg];
  }
  return cur;
}

function formatAgo(tsSec, nowSec) {
  if (!tsSec || tsSec <= 0) return 'Belum pernah';
  const diff = Math.max(0, nowSec - tsSec);
  if (diff < 60) return `${diff} dtk lalu`;
  if (diff < 3600) return `${Math.floor(diff / 60)} mnt lalu`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} jam lalu`;
  return `${Math.floor(diff / 86400)} hari lalu`;
}

function parseRxPower(raw) {
  if (raw === null || raw === undefined || raw === '' || raw === '-') return null;
  const m = String(raw).trim().match(/-?\d+(?:[.,]\d+)?/);
  if (!m) return null;
  let val = Number(m[0].replace(',', '.'));
  if (!Number.isFinite(val) || val === 0) return null;
  if (val < -100) val = Math.round(val) / 100;
  return Math.round(val * 100) / 100;
}

function formatShortWib(tsSec) {
  if (!tsSec || tsSec <= 0) return '-';
  const d = new Date(tsSec * 1000 + 7 * 3600 * 1000);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mm = months[d.getUTCMonth()] || '';
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  return `${dd} ${mm} ${hh}:${mi}`;
}

async function handleAcs(req, res) {
  const isAjax = req.method === 'POST' && String(req.body.ajax || '') === 'test_acs_server';
  if (!requireAdmin(req, res, isAjax)) return;

  const router = store.resolveActiveRouter(req);
  const rid = Number(router.id || 1) || 1;
  const csrfToken = req.ensureCsrf('mk_csrf');
  let successMessage = null;
  let errorMessage = null;

  // AJAX test ACS server
  if (isAjax) {
    const postedToken = String(req.body.csrf_token || '');
    if (!req.verifyCsrf(postedToken, 'mk_csrf')) {
      return res.json({ ok: false, message: 'Token keamanan tidak valid.' }, 403);
    }
    const srvId = Math.max(0, Number(req.body.server_id || 0) || 0);
    let urlIn = String(req.body.url || '').trim();
    const auth = {
      username: String(req.body.username || '').trim(),
      password: String(req.body.password || ''),
      api_token: String(req.body.api_token || '').trim(),
    };
    if (srvId > 0) {
      const srvRow = acsFind(srvId, rid);
      if (srvRow) {
        if (!urlIn) urlIn = String(srvRow.url || '');
        if (!auth.username) auth.username = String(srvRow.username || '');
        if (!auth.password) auth.password = String(srvRow.password || '');
        if (!auth.api_token) auth.api_token = String(srvRow.api_token || '');
      }
    }
    const ep = normalizeAcsUrl(urlIn);
    if (!ep.devices) {
      return res.json({ ok: false, message: 'URL Server ACS belum diisi.' });
    }
    const t0 = Date.now();
    const result = await acsHttpRequest(`${ep.devices}?limit=1&projection=_id`, 'GET', null, 6000, auth);
    const ms = Date.now() - t0;
    if (result.ok) {
      try {
        const arr = JSON.parse(result.body);
        if (Array.isArray(arr)) {
          return res.json({ ok: true, message: `Terhubung ke GenieACS (${ms} ms · HTTP ${result.code})` });
        }
      } catch {}
      return res.json({
        ok: false,
        message: `Server merespons HTTP ${result.code} (${ms} ms) tetapi bukan JSON GenieACS NBI (cek port 7557).`,
      });
    }
    return res.json({ ok: false, message: `Gagal terhubung (${result.error || 'timeout'}, ${ms} ms).` });
  }

  // POST server CRUD
  if (req.method === 'POST') {
    const postedToken = String(req.body.csrf_token || '');
    const action = String(req.body.action || '').trim();

    if (['save_acs_server', 'activate_acs_server', 'delete_acs_server'].includes(action)) {
      if (!req.verifyCsrf(postedToken, 'mk_csrf')) {
        errorMessage = 'Token keamanan tidak valid. Muat ulang halaman lalu coba lagi.';
      } else {
        try {
          if (action === 'save_acs_server') {
            const srvId = Number(req.body.server_id || 0) || 0;
            acsSave(
              {
                id: srvId,
                name: req.body.server_name,
                url: req.body.server_url,
                username: req.body.server_user,
                password: req.body.server_pass,
                api_token: req.body.server_token,
                notes: req.body.server_notes,
                is_active: Boolean(req.body.server_active),
                clear_auth: Boolean(req.body.clear_auth),
              },
              rid
            );
            successMessage = srvId > 0 ? 'Server ACS berhasil diperbarui.' : 'Server ACS baru berhasil ditambahkan.';
          } else if (action === 'activate_acs_server') {
            const srv = acsSetActive(Number(req.body.server_id || 0), rid);
            successMessage = `Server ACS aktif diganti ke "${srv.name}".`;
          } else if (action === 'delete_acs_server') {
            acsDelete(Number(req.body.server_id || 0), rid);
            successMessage = 'Server ACS berhasil dihapus.';
          }
        } catch (err) {
          errorMessage = err.message;
        }
      }
    }
  }

  const acsServers = acsList(rid);
  const activeAcs = acsGetActive(rid);
  const acsAuth = activeAcs
    ? {
        username: String(activeAcs.username || ''),
        password: String(activeAcs.password || ''),
        api_token: String(activeAcs.api_token || ''),
      }
    : {};

  let rawAcsUrl = String(activeAcs?.url || '').trim();
  if (!rawAcsUrl) rawAcsUrl = String(router.acs_url || store.getSetting('acs_url', '') || '').trim();
  const acsEndpoints = normalizeAcsUrl(rawAcsUrl);

  let initialFilter = String(req.query.filter || 'all').trim().toLowerCase();
  if (!['all', 'online', 'offline', 'lowrx'].includes(initialFilter)) initialFilter = 'all';

  // POST CPE tasks (summon / reboot / set_wifi)
  if (req.method === 'POST') {
    const postedToken = String(req.body.csrf_token || '');
    const action = String(req.body.action || '').trim();
    if (['summon', 'reboot', 'set_wifi'].includes(action)) {
      if (!req.verifyCsrf(postedToken, 'mk_csrf')) {
        errorMessage = 'Token keamanan tidak valid. Muat ulang halaman lalu coba lagi.';
      } else if (!acsEndpoints.base) {
        errorMessage = 'URL Server ACS belum dikonfigurasi. Klik "+ Server ACS" untuk menambahkan.';
      } else {
        const deviceId = String(req.body.device_id || '').trim();
        if (!deviceId) {
          errorMessage = 'ID perangkat CPE tidak valid.';
        } else {
          const taskUrl = `${acsEndpoints.base}/devices/${encodeURIComponent(deviceId)}/tasks?connection_request`;
          let payload = null;
          let okLabel = '';

          if (action === 'summon') {
            payload = { name: 'refreshObject', objectName: '' };
            okLabel = `Perintah Summon/Refresh dikirim ke ${deviceId}.`;
          } else if (action === 'reboot') {
            payload = { name: 'reboot' };
            okLabel = `Perintah Reboot dikirim ke ${deviceId}.`;
          } else if (action === 'set_wifi') {
            const newSsid = String(req.body.ssid || '').trim();
            const newPass = String(req.body.wifi_pass || '').trim();
            if (!newSsid) {
              errorMessage = 'Nama SSID Wi-Fi tidak boleh kosong.';
            } else if (newPass && newPass.length < 8) {
              errorMessage = 'Password Wi-Fi minimal 8 karakter (atau kosongkan jika tidak diubah).';
            } else {
              const params = [['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID', newSsid, 'xsd:string']];
              if (newPass) {
                params.push(['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.KeyPassphrase', newPass, 'xsd:string']);
                params.push(['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.KeyPassphrase', newPass, 'xsd:string']);
              }
              payload = { name: 'setParameterValues', parameterValues: params };
              okLabel = `Pembaruan Wi-Fi (${newSsid}) dikirim ke ${deviceId}.`;
            }
          }

          if (payload) {
            const resp = await acsHttpRequest(taskUrl, 'POST', payload, 8000, acsAuth);
            if (resp.ok || resp.code === 202) {
              successMessage = okLabel + (resp.code === 202 ? ' (Antrean: CPE sedang offline/sibuk)' : '');
            } else {
              errorMessage = `Gagal mengirim perintah ke ACS: ${resp.error || 'HTTP ' + resp.code}`;
            }
          }
        }
      }
    }
  }

  // Fetch devices from GenieACS
  const devices = [];
  const stats = { total: 0, online: 0, offline: 0, low_rx: 0 };

  if (!acsEndpoints.devices) {
    if (!errorMessage) {
      errorMessage = 'Server GenieACS belum ditambahkan. Klik tombol "➕ Server ACS" di kanan atas untuk menambahkan server.';
    }
  } else {
    const projection = [
      '_id',
      '_deviceId',
      '_productClass',
      '_lastInform',
      'VirtualParameters.get_active_ip',
      'VirtualParameters.rx_power',
      'VirtualParameters.temp',
      'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID',
      'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.ExternalIPAddress',
      'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.ExternalIPAddress',
      'InternetGatewayDevice.WANDevice.1.X_GponInterafceConfig.RXPower',
      'Device.WiFi.SSID.1.SSID',
    ].join(',');

    const queryUrl = `${acsEndpoints.devices}?projection=${encodeURIComponent(projection)}`;
    const result = await acsHttpRequest(queryUrl, 'GET', null, 8000, acsAuth);
    if (!result.ok) {
      if (!errorMessage) {
        errorMessage = `Koneksi ke GenieACS gagal (${result.error || 'timeout'}). URL: ${acsEndpoints.devices}`;
      }
    } else {
      let decoded = null;
      try {
        decoded = JSON.parse(result.body);
      } catch {}
      if (!Array.isArray(decoded)) {
        if (!errorMessage) errorMessage = 'Respon GenieACS tidak berupa JSON valid.';
      } else {
        const nowSec = Math.floor(Date.now() / 1000);
        for (const d of decoded) {
          if (!d || typeof d !== 'object') continue;
          const id = String(d._id || '').trim();
          const serial = String(acsGet(d, ['_deviceId', '_SerialNumber'], id) || id).trim();
          const vendor = String(acsGet(d, ['_deviceId', '_Manufacturer'], '') || '').trim();
          const model = String(acsGet(d, ['_deviceId', '_ProductClass']) ?? d._productClass ?? '-').trim() || '-';

          const ip =
            String(
              acsGet(d, ['VirtualParameters', 'get_active_ip', '_value']) ??
                acsGet(d, ['InternetGatewayDevice', 'WANDevice', '1', 'WANConnectionDevice', '1', 'WANPPPConnection', '1', 'ExternalIPAddress', '_value']) ??
                acsGet(d, ['InternetGatewayDevice', 'WANDevice', '1', 'WANConnectionDevice', '1', 'WANIPConnection', '1', 'ExternalIPAddress', '_value']) ??
                '-'
            ).trim() || '-';

          const ssid =
            String(
              acsGet(d, ['InternetGatewayDevice', 'LANDevice', '1', 'WLANConfiguration', '1', 'SSID', '_value']) ??
                acsGet(d, ['Device', 'WiFi', 'SSID', '1', 'SSID', '_value']) ??
                '-'
            ).trim() || '-';

          const rxRaw =
            acsGet(d, ['VirtualParameters', 'rx_power', '_value']) ??
            acsGet(d, ['InternetGatewayDevice', 'WANDevice', '1', 'X_GponInterafceConfig', 'RXPower', '_value']);
          const rxVal = parseRxPower(rxRaw);

          const tempRaw = acsGet(d, ['VirtualParameters', 'temp', '_value']);
          const temp = tempRaw !== null && tempRaw !== undefined && String(tempRaw).trim() !== '' ? String(tempRaw).trim() : '';

          const lastInformRaw = String(d._lastInform || '').trim();
          const lastInformTs = lastInformRaw ? Math.floor(Date.parse(lastInformRaw) / 1000) || 0 : 0;
          const isOnline = lastInformTs > 0 && nowSec - lastInformTs < 300;
          const isBadRx = rxVal !== null && rxVal <= -27.0;
          const isWarnRx = rxVal !== null && rxVal > -27.0 && rxVal <= -24.0;

          let rxPct = 0;
          if (rxVal !== null) {
            const clamped = Math.max(-30, Math.min(-14, rxVal));
            rxPct = Math.round(((clamped + 30) / 16) * 92 + 8);
          }

          stats.total++;
          if (isOnline) stats.online++;
          else stats.offline++;
          if (isBadRx) stats.low_rx++;

          devices.push({
            id: id || serial,
            serial: serial || '-',
            vendor,
            model,
            ip,
            ssid,
            rx: rxVal,
            rx_pct: rxPct,
            is_bad_rx: isBadRx,
            is_warn_rx: isWarnRx,
            temp,
            is_online: isOnline,
            last_ts: lastInformTs,
            last_ago: formatAgo(lastInformTs, nowSec),
            last_fmt: formatShortWib(lastInformTs),
          });
        }
      }
    }
  }

  devices.sort((a, b) => {
    const sa = a.is_bad_rx ? 0 : !a.is_online ? 1 : 2;
    const sb = b.is_bad_rx ? 0 : !b.is_online ? 1 : 2;
    if (sa !== sb) return sa - sb;
    return a.serial.localeCompare(b.serial, undefined, { sensitivity: 'base' });
  });

  const onlinePct = stats.total > 0 ? Math.round((stats.online / stats.total) * 100) : 0;

  const trs = devices
    .map((d) => {
      const hasIp = d.ip !== '-' && isValidIp(d.ip);
      const rxClass = d.rx === null ? 'na' : d.is_bad_rx ? 'bad' : d.is_warn_rx ? 'warn' : 'good';
      const searchStr = `${d.id} ${d.serial} ${d.vendor} ${d.model} ${d.ip} ${d.ssid}`.toLowerCase();
      return `<tr class="acs-row ${d.is_bad_rx ? 'row-badrx' : ''}"
          data-online="${d.is_online ? 'yes' : 'no'}"
          data-lowrx="${d.is_bad_rx ? 'yes' : 'no'}"
          data-search="${e(searchStr)}">
          <td>
              <span class="sn-code">${e(d.serial)}</span>
              <span class="u-meta">
                  ${e(`${d.vendor} ${d.model}`.trim())}${d.temp ? ' · 🌡 ' + e(d.temp) + '°C' : ''}
              </span>
          </td>
          <td>
              ${
                d.is_online
                  ? '<span class="st-pill online"><span class="dot-live"></span> Online</span>'
                  : '<span class="st-pill offline"><span class="dot-live"></span> Offline</span>'
              }
          </td>
          <td>
              ${
                hasIp
                  ? `<a class="ip-chip" href="http://${e(d.ip)}" target="_blank" rel="noopener noreferrer" title="Buka Web ONT">${e(d.ip)} ↗</a>`
                  : `<span style="color:var(--mk-muted);">${e(d.ip)}</span>`
              }
          </td>
          <td><span class="ssid-chip">📶 ${e(d.ssid)}</span></td>
          <td>
              <div class="rx-box">
                  ${
                    d.rx !== null
                      ? `<span class="rx-val ${rxClass}">${d.rx.toFixed(2)} dBm</span>
                         <div class="rx-track"><div class="rx-bar ${rxClass}" style="width:${d.rx_pct}%"></div></div>`
                      : '<span class="rx-val na">-</span>'
                  }
              </div>
          </td>
          <td style="white-space:nowrap;">
              <span style="font-weight:700;font-size:.8rem;display:block;">${e(d.last_ago)}</span>
              <span class="u-meta">${e(d.last_fmt)}</span>
          </td>
          <td>
              <div class="act-row">
                  <form method="post" class="act-form"
                        data-title="Summon / Refresh CPE?"
                        data-text="Kirim permintaan refresh data terbaru ke ${e(d.serial)}?"
                        data-confirm="Ya, Refresh"
                        data-color="#2563eb">
                      <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                      <input type="hidden" name="action" value="summon">
                      <input type="hidden" name="device_id" value="${e(d.id)}">
                      <button type="submit" class="btn-act btn-sum" title="Refresh parameter CPE">🔄</button>
                  </form>

                  <button type="button" class="btn-act btn-wifi"
                          onclick="openWifiModal('${e(d.id)}', '${e(d.serial)}', '${e(d.ssid !== '-' ? d.ssid : '')}')"
                          title="Ubah SSID / Password Wi-Fi">
                      📶 Wi-Fi
                  </button>

                  <form method="post" class="act-form"
                        data-title="Reboot ONT / CPE?"
                        data-text="Perangkat ${e(d.serial)} akan restart dan koneksi pelanggan terputus ~1-2 menit."
                        data-confirm="Ya, Reboot"
                        data-color="#e11d48">
                      <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                      <input type="hidden" name="action" value="reboot">
                      <input type="hidden" name="device_id" value="${e(d.id)}">
                      <button type="submit" class="btn-act btn-reb" title="Reboot CPE">⏻</button>
                  </form>
              </div>
          </td>
      </tr>`;
    })
    .join('');

  const serverListHtml =
    acsServers.length === 0
      ? `<div class="p-3 text-center rounded" style="border:1px dashed #cbd5e1;font-size:.82rem;color:var(--mk-muted);">
          Belum ada Server ACS tersimpan. Tambahkan server GenieACS pertama Anda di form bawah.
        </div>`
      : `<div class="list-group">
          ${acsServers
            .map((srv) => {
              const isAct = Number(srv.is_active || 0) === 1;
              const hasAuth = Boolean(String(srv.username || '').trim() || String(srv.api_token || '').trim());
              return `<div class="list-group-item d-flex flex-wrap align-items-center justify-content-between" style="gap:8px;background:transparent;border-color:rgba(148,163,184,.25);">
                <div>
                    <div style="font-weight:800;font-size:.88rem;">
                        ${e(srv.name)}
                        ${isAct ? '<span class="badge badge-success ml-1">AKTIF</span>' : ''}
                        ${hasAuth ? '<span class="badge badge-info ml-1">🔒 Auth</span>' : ''}
                    </div>
                    <div style="font-family:monospace;font-size:.76rem;color:var(--mk-muted);">${e(srv.url)}</div>
                    ${String(srv.notes || '').trim() ? `<div style="font-size:.74rem;color:var(--mk-muted);">${e(srv.notes)}</div>` : ''}
                </div>
                <div class="d-flex flex-wrap" style="gap:5px;">
                    ${
                      !isAct
                        ? `<form method="post" class="d-inline">
                            <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                            <input type="hidden" name="action" value="activate_acs_server">
                            <input type="hidden" name="server_id" value="${Number(srv.id)}">
                            <button type="submit" class="btn btn-sm btn-success" style="font-size:11.5px;font-weight:700;">⚡ Pakai</button>
                        </form>`
                        : ''
                    }
                    <button type="button" class="btn btn-sm btn-outline-info" style="font-size:11.5px;font-weight:700;"
                            onclick="testAcsServer(${Number(srv.id)}, this)">🔌 Tes</button>
                    <button type="button" class="btn btn-sm btn-outline-primary" style="font-size:11.5px;font-weight:700;"
                            onclick="editAcsServer(${Number(srv.id)}, '${e(srv.name)}', '${e(srv.url)}', '${e(srv.username || '')}', '${e(srv.notes || '')}', ${isAct ? 'true' : 'false'})">✏️ Edit</button>
                    <form method="post" class="d-inline" onsubmit="return confirm('Hapus Server ACS ini?')">
                        <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                        <input type="hidden" name="action" value="delete_acs_server">
                        <input type="hidden" name="server_id" value="${Number(srv.id)}">
                        <button type="submit" class="btn btn-sm btn-outline-danger" style="font-size:11.5px;font-weight:700;">🗑️</button>
                    </form>
                </div>
              </div>`;
            })
            .join('')}
        </div>`;

  const switcherBar =
    acsServers.length > 1
      ? `<div class="d-flex flex-wrap align-items-center mb-3" style="gap:6px;">
          <span style="font-size:12px;font-weight:800;color:var(--mk-muted);">🛰️ Server ACS:</span>
          ${acsServers
            .map((srv) => {
              const isAct = Number(srv.is_active || 0) === 1;
              return `<form method="post" class="d-inline">
                  <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                  <input type="hidden" name="action" value="activate_acs_server">
                  <input type="hidden" name="server_id" value="${Number(srv.id)}">
                  <button type="submit" class="mk-pill ${isAct ? 'active' : ''}" title="${e(srv.url)}">
                      ${isAct ? '● ' : ''}${e(srv.name)}
                  </button>
              </form>`;
            })
            .join('')}
        </div>`
      : '';

  const chipLabel = activeAcs
    ? `${activeAcs.name} · ${acsEndpoints.base}`
    : acsEndpoints.base || 'Belum Ada Server ACS';

  const content = `
<header class="mk-topbar">
    <div class="mk-title-group">
        <h1>🛰️ ACS / CPE Manager</h1>
        <button type="button" class="mk-router-chip" onclick="openAcsServersModal()" title="Klik untuk ganti / tambah Server ACS" style="cursor:pointer;border:1px solid rgba(59,130,246,.35);">
            🔗 ${e(chipLabel)} ▾
        </button>
    </div>
    <div class="mk-nav-pills">
        <button type="button" class="mk-pill" onclick="openAcsServersModal(true)" style="background:#2563eb;color:#fff;border-color:#2563eb;">➕ Server ACS (${acsServers.length})</button>
        <a href="/simple/admin/pppoe" class="mk-pill">🌐 PPPoE</a>
        <a href="/simple/admin/static" class="mk-pill">📡 Static / AP</a>
        <a href="/simple/admin/acs" class="mk-pill active">🛰️ ACS</a>
        <button type="button" class="mk-pill" onclick="location.reload()">🔄 Refresh</button>
    </div>
</header>

<div class="mk-wrap">
    ${switcherBar}
    ${successMessage ? `<div class="mk-alert success" role="alert"><span>✅ ${e(successMessage)}</span></div>` : ''}
    ${
      errorMessage
        ? `<div class="mk-alert error" role="alert">
            <span>⚠️ ${e(errorMessage)}</span>
            <button type="button" class="mk-pill" onclick="openAcsServersModal(true)">➕ Kelola Server ACS</button>
        </div>`
        : ''
    }

    <section class="kpi-grid">
        <button type="button" class="kpi-card c-all" onclick="setAcsFilter('all')">
            <div class="kpi-lbl">Total CPE</div>
            <div class="kpi-val">${stats.total}</div>
            <div class="kpi-sub">Perangkat terdaftar di ACS</div>
        </button>

        <button type="button" class="kpi-card c-online" onclick="setAcsFilter('online')">
            <div class="kpi-lbl">Online</div>
            <div class="kpi-val">${stats.online}</div>
            <div class="kpi-sub">${onlinePct}% inform &lt; 5 mnt</div>
            <div class="health-bar"><div class="health-fill" style="width:${onlinePct}%"></div></div>
        </button>

        <button type="button" class="kpi-card c-off" onclick="setAcsFilter('offline')">
            <div class="kpi-lbl">Offline</div>
            <div class="kpi-val">${stats.offline}</div>
            <div class="kpi-sub">Tidak ada inform terbaru</div>
        </button>

        <button type="button" class="kpi-card c-rx" onclick="setAcsFilter('lowrx')">
            <div class="kpi-lbl">Bad RX (&le; -27 dBm)</div>
            <div class="kpi-val">${stats.low_rx}</div>
            <div class="kpi-sub">${stats.low_rx > 0 ? 'Redaman tinggi, cek FO' : 'Semua redaman aman'}</div>
        </button>
    </section>

    <section class="mk-panel">
        <div class="mk-toolbar">
            <input type="search" id="q" class="mk-input" placeholder="🔍 Cari Serial Number, model ONT, SSID Wi-Fi, atau IP..." autocomplete="off">

            <div class="mk-nav-pills">
                <button type="button" class="mk-pill ${initialFilter === 'all' ? 'active' : ''}" data-st="all">Semua (${stats.total})</button>
                <button type="button" class="mk-pill ${initialFilter === 'online' ? 'active' : ''}" data-st="online">Online (${stats.online})</button>
                <button type="button" class="mk-pill ${initialFilter === 'offline' ? 'active' : ''}" data-st="offline">Offline (${stats.offline})</button>
                <button type="button" class="mk-pill ${initialFilter === 'lowrx' ? 'active' : ''}" data-st="lowrx">Bad RX (${stats.low_rx})</button>
            </div>
        </div>

        <div class="mk-table-wrap">
            <table class="mk-table">
                <thead>
                    <tr>
                        <th>Perangkat / SN</th>
                        <th>Status</th>
                        <th>IP Address</th>
                        <th>Wi-Fi SSID</th>
                        <th>Optical RX</th>
                        <th>Last Inform</th>
                        <th>Aksi</th>
                    </tr>
                </thead>
                <tbody>
                    ${trs}
                    <tr id="emptyRow" style="${devices.length > 0 ? 'display:none;' : ''}">
                        <td colspan="7" class="empty-cell">
                            ${errorMessage ? 'Data CPE belum tersedia. Periksa koneksi server ACS.' : 'Tidak ada perangkat CPE yang sesuai filter.'}
                        </td>
                    </tr>
                </tbody>
            </table>
        </div>

        <div class="mk-foot">
            <span id="visibleInfo">Menampilkan ${devices.length} dari ${stats.total} perangkat</span>
            <span>Terakhir dimuat: ${e(nowTime())} WIB</span>
        </div>
    </section>
</div>

<div class="modal fade" id="wifiModal" tabindex="-1" role="dialog" aria-hidden="true">
    <div class="modal-dialog modal-dialog-centered" role="document">
        <form method="post" class="modal-content">
            <div class="modal-header">
                <h5 class="modal-title" style="font-weight:800;font-size:1rem;">📶 Ubah Wi-Fi CPE</h5>
                <button type="button" class="close" data-dismiss="modal" aria-label="Tutup" style="color:var(--mk-muted);">
                    <span aria-hidden="true">&times;</span>
                </button>
            </div>
            <div class="modal-body">
                <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                <input type="hidden" name="action" value="set_wifi">
                <input type="hidden" name="device_id" id="wfDeviceId">

                <div class="form-group">
                    <label style="font-size:.78rem;font-weight:700;color:var(--mk-muted);">PERANGKAT</label>
                    <div id="wfDeviceLabel" style="font-family:monospace;font-weight:800;font-size:.9rem;"></div>
                </div>
                <div class="form-group">
                    <label for="wfSsid" style="font-size:.82rem;font-weight:700;">Nama SSID Baru</label>
                    <input type="text" class="form-control" name="ssid" id="wfSsid" required maxlength="32" placeholder="Contoh: DOiTWiFi-Rumah">
                </div>
                <div class="form-group mb-0">
                    <label for="wfPass" style="font-size:.82rem;font-weight:700;">Password Wi-Fi Baru <small style="color:var(--mk-muted);">(opsional, min 8 karakter)</small></label>
                    <input type="text" class="form-control" name="wifi_pass" id="wfPass" minlength="8" maxlength="63" placeholder="Kosongkan jika tidak mengubah password">
                </div>
            </div>
            <div class="modal-footer">
                <button type="button" class="btn btn-sm btn-secondary" data-dismiss="modal">Batal</button>
                <button type="submit" class="btn btn-sm btn-primary" style="font-weight:700;">💾 Kirim ke CPE</button>
            </div>
        </form>
    </div>
</div>

<div class="modal fade" id="acsServersModal" tabindex="-1" role="dialog" aria-hidden="true">
    <div class="modal-dialog modal-lg modal-dialog-centered" role="document">
        <div class="modal-content">
            <div class="modal-header">
                <h5 class="modal-title" style="font-weight:800;font-size:1rem;">🛰️ Kelola Server ACS (GenieACS / TR-069)</h5>
                <button type="button" class="close" data-dismiss="modal" aria-label="Tutup" style="color:var(--mk-muted);">
                    <span aria-hidden="true">&times;</span>
                </button>
            </div>
            <div class="modal-body">
                <div class="mb-3">
                    <div class="d-flex align-items-center justify-content-between mb-2">
                        <strong style="font-size:.82rem;text-transform:uppercase;color:var(--mk-muted);">Daftar Server Tersimpan (${acsServers.length})</strong>
                        <button type="button" class="btn btn-xs btn-outline-primary" style="font-size:12px;font-weight:700;padding:3px 10px;" onclick="resetAcsServerForm()">➕ Form Tambah Baru</button>
                    </div>
                    ${serverListHtml}
                </div>

                <form method="post" id="acsServerForm" class="p-3 rounded" style="border:1px solid rgba(148,163,184,.3);">
                    <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                    <input type="hidden" name="action" value="save_acs_server">
                    <input type="hidden" name="server_id" id="acsSrvId" value="0">

                    <div class="d-flex align-items-center justify-content-between mb-2">
                        <strong id="acsFormHeading" style="font-size:.88rem;">➕ Tambah Server ACS Baru</strong>
                        <span id="acsTestResult" style="font-size:.76rem;font-weight:700;"></span>
                    </div>

                    <div class="form-row">
                        <div class="form-group col-md-5 mb-2">
                            <label for="acsSrvName" style="font-size:.78rem;font-weight:700;">Nama Server</label>
                            <input type="text" class="form-control form-control-sm" name="server_name" id="acsSrvName" required placeholder="Contoh: GenieACS Pusat / POP Barat">
                        </div>
                        <div class="form-group col-md-7 mb-2">
                            <label for="acsSrvUrl" style="font-size:.78rem;font-weight:700;">URL NBI GenieACS</label>
                            <input type="text" class="form-control form-control-sm" name="server_url" id="acsSrvUrl" required placeholder="Contoh: http://192.168.88.2:7557">
                        </div>
                    </div>

                    <div class="form-row">
                        <div class="form-group col-md-4 mb-2">
                            <label for="acsSrvUser" style="font-size:.76rem;font-weight:700;">Username Basic Auth <small class="text-muted">(opsional)</small></label>
                            <input type="text" class="form-control form-control-sm" name="server_user" id="acsSrvUser" placeholder="Kosongkan jika tanpa auth">
                        </div>
                        <div class="form-group col-md-4 mb-2">
                            <label for="acsSrvPass" style="font-size:.76rem;font-weight:700;">Password Auth <small class="text-muted">(opsional)</small></label>
                            <input type="password" class="form-control form-control-sm" name="server_pass" id="acsSrvPass" placeholder="Kosongkan jika tetap/tanpa">
                        </div>
                        <div class="form-group col-md-4 mb-2">
                            <label for="acsSrvToken" style="font-size:.76rem;font-weight:700;">Bearer Token <small class="text-muted">(opsional)</small></label>
                            <input type="password" class="form-control form-control-sm" name="server_token" id="acsSrvToken" placeholder="Opsional jika pakai proxy token">
                        </div>
                    </div>

                    <div class="form-group mb-2">
                        <label for="acsSrvNotes" style="font-size:.76rem;font-weight:700;">Catatan / Lokasi POP <small class="text-muted">(opsional)</small></label>
                        <input type="text" class="form-control form-control-sm" name="server_notes" id="acsSrvNotes" placeholder="Contoh: Server OLT ZTE C320 · Port NBI 7557">
                    </div>

                    <div class="d-flex flex-wrap align-items-center justify-content-between mt-3" style="gap:8px;">
                        <div class="custom-control custom-checkbox">
                            <input type="checkbox" class="custom-control-input" id="acsSrvActive" name="server_active" value="1" checked>
                            <label class="custom-control-label" for="acsSrvActive" style="font-size:.8rem;font-weight:700;">Jadikan server ACS aktif sekarang</label>
                        </div>
                        <div class="d-flex" style="gap:6px;">
                            <button type="button" class="btn btn-sm btn-outline-info" style="font-weight:700;" onclick="testAcsForm(this)">🔌 Tes Koneksi</button>
                            <button type="submit" class="btn btn-sm btn-primary" style="font-weight:700;">💾 Simpan Server ACS</button>
                        </div>
                    </div>
                </form>
            </div>
        </div>
    </div>
</div>`;

  const extraScripts = `
<script>window.MK_ACS_CFG = { initialFilter: ${JSON.stringify(initialFilter)}, csrfToken: ${JSON.stringify(csrfToken)}, acsUrl: "/simple/admin/acs" };</script>
<script src="/assets/backend/js/mikrotik-acs.js"></script>`;

  res.html(
    renderLayout(req, {
      pageTitle: 'ACS / CPE Management',
      bodyClass: 'light',
      pageCss: ['css/mikrotik-acs.css'],
      content,
      extraScripts,
    })
  );
}

function registerAdminClientRoutes(router) {
  router.all('/simple/admin/pppoe', handlePppoe);
  router.all('/simple/admin/static', handleStatic);
  router.all('/simple/admin/acs', handleAcs);
}

module.exports = { registerAdminClientRoutes };
