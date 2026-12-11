'use strict';

/**
 * Phase 2 — NetMap / Peta Jaringan & ODP + Teknisi Dashboard + Teknisi API + Admin Teknisi CRUD
 *
 * Routes:
 *  - GET  /simple/admin/map      (Leaflet NetMap using public/assets/backend/js/netmap.js)
 *  - ALL  /simple/rpc/map        (NetMap & Teknisi JSON API)
 *  - ALL  /simple/teknisi/api    (Same JSON API for Teknisi Dashboard)
 *  - GET  /simple/teknisi        (Teknisi Field Dashboard: PSB/Trouble Tickets + NetMap + MikroTik Client Checker)
 *  - ALL  /simple/admin/teknisi  (Admin CRUD akun Teknisi)
 */

const store = require('../lib/db');
const renderLayout = require('../views/layout');
const { isLoggedIn, requireAdmin } = require('./auth');
const {
  e,
  nowDate,
  nowTime,
  nowDateTime,
  splitDnsBrand,
  hashPassword,
  ip4,
  cleanQueueName,
} = require('../lib/utils');

function requireTeknisiOrAdmin(req, res, isJson = false) {
  const role = String(req.session?.role || '').toLowerCase();
  if (!isLoggedIn(req) || (role !== 'teknisi' && role !== 'admin')) {
    if (isJson) res.json({ ok: false, message: 'Akses ditolak. Login sebagai Teknisi atau Admin.' }, 401);
    else res.redirect('/simple/login');
    return false;
  }
  return true;
}

// ==================== NETMAP SQLITE HELPERS ====================

let netmapSchemaReady = false;
function ensureNetmapSchema() {
  if (netmapSchemaReady) return;
  const db = store.app();
  db.exec(`
    CREATE TABLE IF NOT EXISTS netmap_nodes (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id   INTEGER NOT NULL DEFAULT 0,
      code        TEXT NOT NULL DEFAULT '',
      name        TEXT NOT NULL,
      type        TEXT NOT NULL DEFAULT 'pelanggan',
      parent_id   INTEGER DEFAULT NULL,
      lat         REAL NOT NULL,
      lng         REAL NOT NULL,
      capacity    INTEGER NOT NULL DEFAULT 0,
      port_no     INTEGER NOT NULL DEFAULT 0,
      splitter    TEXT NOT NULL DEFAULT '',
      status      TEXT NOT NULL DEFAULT 'aktif',
      address     TEXT NOT NULL DEFAULT '',
      phone       TEXT NOT NULL DEFAULT '',
      ip_address  TEXT NOT NULL DEFAULT '',
      pppoe_user  TEXT NOT NULL DEFAULT '',
      optical_rx  TEXT NOT NULL DEFAULT '',
      notes       TEXT NOT NULL DEFAULT '',
      updated_by  TEXT NOT NULL DEFAULT '',
      created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS netmap_links (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id    INTEGER NOT NULL DEFAULT 0,
      name         TEXT NOT NULL DEFAULT '',
      link_type    TEXT NOT NULL DEFAULT 'distribusi',
      from_node_id INTEGER DEFAULT NULL,
      to_node_id   INTEGER DEFAULT NULL,
      points_json  TEXT NOT NULL DEFAULT '[]',
      length_m     REAL NOT NULL DEFAULT 0,
      core_info    TEXT NOT NULL DEFAULT '',
      color        TEXT NOT NULL DEFAULT '',
      status       TEXT NOT NULL DEFAULT 'aktif',
      notes        TEXT NOT NULL DEFAULT '',
      updated_by   TEXT NOT NULL DEFAULT '',
      created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  try { db.exec('ALTER TABLE netmap_nodes ADD COLUMN router_id INTEGER NOT NULL DEFAULT 0'); } catch {}
  try { db.exec('ALTER TABLE netmap_links ADD COLUMN router_id INTEGER NOT NULL DEFAULT 0'); } catch {}
  netmapSchemaReady = true;
}

function haversineMeters(points) {
  if (!Array.isArray(points) || points.length < 2) return 0;
  const R = 6371000;
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const lat1 = (Number(points[i - 1][0]) * Math.PI) / 180;
    const lon1 = (Number(points[i - 1][1]) * Math.PI) / 180;
    const lat2 = (Number(points[i][0]) * Math.PI) / 180;
    const lon2 = (Number(points[i][1]) * Math.PI) / 180;
    const dLat = lat2 - lat1;
    const dLon = lon2 - lon1;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
    total += R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  }
  return Math.round(total * 10) / 10;
}

function normalizePoints(raw) {
  let arr = raw;
  if (typeof arr === 'string') {
    try { arr = JSON.parse(arr); } catch { arr = []; }
  }
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const pt of arr) {
    const lat = Number(Array.isArray(pt) ? pt[0] : pt?.lat);
    const lng = Number(Array.isArray(pt) ? pt[1] : pt?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) continue;
    out.push([Number(lat.toFixed(7)), Number(lng.toFixed(7))]);
  }
  return out;
}

function defaultLinkColor(linkType) {
  const m = { backbone: '#dc2626', distribusi: '#2563eb', dropcore: '#16a34a', wireless: '#f59e0b' };
  return m[linkType] || '#2563eb';
}

function autoNodeCode(type, rid) {
  const pref = { server: 'SRV', odc: 'ODC', odp: 'ODP', tiang: 'TNG', ap: 'AP', pelanggan: 'PLG' }[type] || 'NOD';
  const c = store.app().prepare('SELECT COUNT(*) AS c FROM netmap_nodes WHERE (router_id=? OR router_id=0) AND type=?').get(rid, type);
  return `${pref}-${String(Number(c?.c || 0) + 1).padStart(2, '0')}`;
}

function netmapListAll(rid) {
  ensureNetmapSchema();
  const db = store.app();
  const where = rid > 0 ? 'WHERE router_id = ? OR router_id = 0' : '';
  const params = rid > 0 ? [rid] : [];

  const nodes = db
    .prepare(
      `SELECT * FROM netmap_nodes ${where}
       ORDER BY CASE type WHEN 'server' THEN 0 WHEN 'odc' THEN 1 WHEN 'odp' THEN 2 WHEN 'tiang' THEN 3 WHEN 'ap' THEN 4 ELSE 5 END, id ASC`
    )
    .all(...params);
  const links = db.prepare(`SELECT * FROM netmap_links ${where} ORDER BY id ASC`).all(...params);

  const byId = new Map();
  const usedCount = new Map();
  for (const n of nodes) {
    byId.set(Number(n.id), n);
    const pid = Number(n.parent_id || 0);
    if (pid > 0) usedCount.set(pid, (usedCount.get(pid) || 0) + 1);
  }

  const summary = {
    server: 0, odc: 0, odp: 0, tiang: 0, ap: 0, pelanggan: 0,
    gangguan: 0, odp_ports_total: 0, odp_ports_used: 0,
    links_count: links.length, total_length_m: 0,
  };

  const outNodes = nodes.map((n) => {
    const nid = Number(n.id);
    const pid = n.parent_id && Number(n.parent_id) > 0 ? Number(n.parent_id) : null;
    const type = String(n.type || 'pelanggan');
    const cap = Math.max(0, Number(n.capacity || 0));
    const used = usedCount.get(nid) || 0;
    if (summary[type] !== undefined) summary[type]++;
    if (n.status === 'gangguan') summary.gangguan++;
    if (type === 'odp') { summary.odp_ports_total += cap; summary.odp_ports_used += used; }
    return {
      id: nid,
      code: n.code || '',
      name: n.name || '',
      type,
      parent_id: pid,
      parent_name: pid && byId.has(pid) ? byId.get(pid).name : '',
      lat: Number(n.lat),
      lng: Number(n.lng),
      capacity: cap,
      used_ports: used,
      port_no: Math.max(0, Number(n.port_no || 0)),
      splitter: n.splitter || '',
      status: n.status || 'aktif',
      address: n.address || '',
      phone: n.phone || '',
      ip_address: n.ip_address || '',
      pppoe_user: n.pppoe_user || '',
      optical_rx: n.optical_rx || '',
      notes: n.notes || '',
      updated_by: n.updated_by || '',
      updated_at: n.updated_at || '',
    };
  });

  const outLinks = links.map((l) => {
    const pts = normalizePoints(l.points_json);
    const len = Number(l.length_m || 0) || haversineMeters(pts);
    summary.total_length_m = Math.round((summary.total_length_m + len) * 10) / 10;
    return {
      id: Number(l.id),
      name: l.name || '',
      link_type: l.link_type || 'distribusi',
      from_node_id: l.from_node_id ? Number(l.from_node_id) : null,
      to_node_id: l.to_node_id ? Number(l.to_node_id) : null,
      points: pts,
      length_m: len,
      core_info: l.core_info || '',
      color: l.color || defaultLinkColor(l.link_type),
      status: l.status || 'aktif',
      notes: l.notes || '',
      updated_by: l.updated_by || '',
      updated_at: l.updated_at || '',
    };
  });

  return { nodes: outNodes, links: outLinks, summary };
}

function netmapSaveNode(input, actor, rid) {
  ensureNetmapSchema();
  const db = store.app();
  const id = Number(input.id || 0);
  const name = String(input.name || '').trim();
  const lat = Number(input.lat);
  const lng = Number(input.lng);
  if (!name) throw new Error('Nama titik wajib diisi.');
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new Error('Koordinat lat/lng tidak valid.');

  const validTypes = new Set(['server', 'odc', 'odp', 'tiang', 'ap', 'pelanggan']);
  const type = validTypes.has(String(input.type || '')) ? String(input.type) : 'pelanggan';
  const validStatus = new Set(['aktif', 'gangguan', 'maintenance', 'nonaktif']);
  const status = validStatus.has(String(input.status || '')) ? String(input.status) : 'aktif';
  const code = String(input.code || '').trim() || autoNodeCode(type, rid);
  const parentId = Number(input.parent_id || 0) > 0 ? Number(input.parent_id) : null;
  const now = nowDateTime();

  if (id > 0) {
    db.prepare(
      `UPDATE netmap_nodes
       SET code=?, name=?, type=?, parent_id=?, lat=?, lng=?, capacity=?, port_no=?, splitter=?, status=?,
           address=?, phone=?, ip_address=?, pppoe_user=?, optical_rx=?, notes=?, updated_by=?, updated_at=?
       WHERE id=?`
    ).run(
      code, name, type, parentId, lat, lng,
      Number(input.capacity || 0), Number(input.port_no || 0), String(input.splitter || '').trim(), status,
      String(input.address || '').trim(), String(input.phone || '').trim(), String(input.ip_address || '').trim(),
      String(input.pppoe_user || '').trim(), String(input.optical_rx || '').trim(), String(input.notes || '').trim(),
      actor, now, id
    );
    return db.prepare('SELECT * FROM netmap_nodes WHERE id=?').get(id);
  }

  const info = db
    .prepare(
      `INSERT INTO netmap_nodes
       (router_id, code, name, type, parent_id, lat, lng, capacity, port_no, splitter, status, address, phone, ip_address, pppoe_user, optical_rx, notes, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      rid, code, name, type, parentId, lat, lng,
      Number(input.capacity || 0), Number(input.port_no || 0), String(input.splitter || '').trim(), status,
      String(input.address || '').trim(), String(input.phone || '').trim(), String(input.ip_address || '').trim(),
      String(input.pppoe_user || '').trim(), String(input.optical_rx || '').trim(), String(input.notes || '').trim(),
      actor, now, now
    );
  return db.prepare('SELECT * FROM netmap_nodes WHERE id=?').get(Number(info.lastInsertRowid));
}

function netmapSaveLink(input, actor, rid) {
  ensureNetmapSchema();
  const db = store.app();
  const id = Number(input.id || 0);
  const pts = normalizePoints(input.points || input.points_json);
  if (pts.length < 2) throw new Error('Jalur kabel minimal memiliki 2 titik koordinat.');
  const validTypes = new Set(['backbone', 'distribusi', 'dropcore', 'wireless']);
  const linkType = validTypes.has(String(input.link_type || '')) ? String(input.link_type) : 'distribusi';
  const validStatus = new Set(['aktif', 'gangguan', 'maintenance']);
  const status = validStatus.has(String(input.status || '')) ? String(input.status) : 'aktif';
  const name = String(input.name || '').trim() || `Jalur ${linkType}`;
  const color = String(input.color || '').trim() || defaultLinkColor(linkType);
  const len = haversineMeters(pts);
  const fromId = Number(input.from_node_id || 0) > 0 ? Number(input.from_node_id) : null;
  const toId = Number(input.to_node_id || 0) > 0 ? Number(input.to_node_id) : null;
  const now = nowDateTime();

  if (id > 0) {
    db.prepare(
      `UPDATE netmap_links
       SET name=?, link_type=?, from_node_id=?, to_node_id=?, points_json=?, length_m=?, core_info=?, color=?, status=?, notes=?, updated_by=?, updated_at=?
       WHERE id=?`
    ).run(name, linkType, fromId, toId, JSON.stringify(pts), len, String(input.core_info || '').trim(), color, status, String(input.notes || '').trim(), actor, now, id);
    return db.prepare('SELECT * FROM netmap_links WHERE id=?').get(id);
  }

  const info = db
    .prepare(
      `INSERT INTO netmap_links
       (router_id, name, link_type, from_node_id, to_node_id, points_json, length_m, core_info, color, status, notes, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(rid, name, linkType, fromId, toId, JSON.stringify(pts), len, String(input.core_info || '').trim(), color, status, String(input.notes || '').trim(), actor, now, now);
  return db.prepare('SELECT * FROM netmap_links WHERE id=?').get(Number(info.lastInsertRowid));
}

// ==================== MIKROTIK SNAPSHOT FOR NETMAP LIVE STATUS ====================

function guessNodeType(text) {
  const t = String(text || '').toLowerCase();
  if (/\b(server|olt|pop|core|mikrotik|router|ccr|rb\d)\b/.test(t)) return 'server';
  if (t.includes('odc')) return 'odc';
  if (t.includes('odp')) return 'odp';
  if (/\b(ap|hotspot|sector|bts|tower|rocket|omni|nanostation|litebeam|unifi)\b/.test(t)) return 'ap';
  return 'pelanggan';
}

function extractPhone(text) {
  const m = String(text || '').match(/(?:\+?62|0)8[0-9\-\s]{7,13}/);
  return m ? m[0].replace(/[^\d+]/g, '') : '';
}

async function fetchMikrotikSnapshot(router) {
  const api = await store.connectRouter(router, 5000);
  if (!api) return { online: false, error: 'Router MikroTik tidak terhubung.', pppSecrets: [], pppActive: new Map(), netwatch: [], netwatchByIp: new Map(), queues: [] };
  try {
    const [pppSecrets, pppActiveRows, netwatchRows, queues] = await Promise.all([
      api.comm('/ppp/secret/print'),
      api.comm('/ppp/active/print'),
      api.comm('/tool/netwatch/print'),
      api.comm('/queue/simple/print'),
    ]);
    const pppActive = new Map();
    for (const a of pppActiveRows) {
      const k = String(a.name || '').trim().toLowerCase();
      if (k) pppActive.set(k, { ip: ip4(a.address) || a.address || '', uptime: a.uptime || '', caller_id: a['caller-id'] || '' });
    }
    const netwatchByIp = new Map();
    const netwatch = netwatchRows.map((nw) => {
      const host = String(nw.host || '').trim();
      const dis = nw.disabled === 'true';
      const st = String(nw.status || '').toLowerCase();
      const item = {
        host,
        name: String(nw.comment || host).trim(),
        status: dis ? 'disabled' : (st || 'unknown'),
        is_up: !dis && st === 'up',
        disabled: dis,
        nw_type: nw.type || 'icmp',
        interval: nw.interval || '',
        since: nw.since || '',
        comment: nw.comment || '',
      };
      if (host) netwatchByIp.set(host, item);
      return item;
    });
    return { online: true, error: '', pppSecrets, pppActive, netwatch, netwatchByIp, queues };
  } finally {
    api.disconnect();
  }
}

function loadTeknisiTickets(rid, { type = '', status = '', q = '' } = {}) {
  const db = store.app();
  const where = ["type IN ('psb','trouble')"];
  const params = [];
  if (rid > 0) { where.push('(router_id = ? OR router_id = 0)'); params.push(rid); }
  if (type === 'psb' || type === 'trouble') { where.push('type = ?'); params.push(type); }
  if (['baru', 'proses', 'selesai', 'batal'].includes(status)) { where.push('status = ?'); params.push(status); }
  else if (status === 'aktif') where.push("status IN ('baru','proses')");
  if (q) {
    where.push('(ticket_no LIKE ? OR customer_name LIKE ? OR phone LIKE ? OR address LIKE ? OR description LIKE ?)');
    const like = `%${q}%`;
    params.push(like, like, like, like, like);
  }
  const items = db
    .prepare(`SELECT * FROM agenda_tickets WHERE ${where.join(' AND ')} ORDER BY CASE status WHEN 'baru' THEN 0 WHEN 'proses' THEN 1 WHEN 'selesai' THEN 2 ELSE 3 END, id DESC LIMIT 120`)
    .all(...params);
  const c = store.agendaSummaryCounts(rid);
  const doneToday = Number(
    db.prepare("SELECT COUNT(*) AS c FROM agenda_tickets WHERE type IN ('psb','trouble') AND status='selesai' AND substr(updated_at,1,10)=?").get(nowDate())?.c || 0
  );
  return {
    items,
    counts: {
      psb_baru: c.psb_baru, psb_open: c.psb_open,
      trouble_baru: c.trouble_baru, trouble_open: c.trouble_open,
      open_total: c.psb_open + c.trouble_open,
      done_today: doneToday,
    },
  };
}

// ==================== API HANDLER (/simple/rpc/map & /simple/teknisi/api) ====================

async function handleNetmapTeknisiApi(req, res) {
  if (!requireTeknisiOrAdmin(req, res, true)) return;

  const router = store.resolveActiveRouter(req);
  const rid = Number(router.id || 0);
  const actor = String(req.session.username || req.session.role || 'user');
  const role = String(req.session.role || 'teknisi');
  const action = String(req.query.action || req.body.action || 'map_data').trim().toLowerCase();

  const verifyCsrf = () => {
    const sent = String(req.headers['x-csrf-token'] || req.body.csrf || '');
    if (!req.verifyCsrf(sent, 'teknisi_csrf')) {
      res.json({ ok: false, message: 'Token keamanan tidak valid. Muat ulang halaman.' }, 403);
      return false;
    }
    return true;
  };

  if (action === 'map_data') {
    const map = netmapListAll(rid);
    return res.json({ ok: true, role, actor, router_id: rid, router_name: router.name || '', ...map });
  }

  if (action === 'save_node') {
    if (!verifyCsrf()) return;
    const node = netmapSaveNode(req.body, actor, rid);
    const map = netmapListAll(rid);
    return res.json({ ok: true, message: req.body.id ? 'Titik lokasi diperbarui.' : 'Titik lokasi ditambahkan.', node, ...map });
  }

  if (action === 'move_node') {
    if (!verifyCsrf()) return;
    ensureNetmapSchema();
    const id = Number(req.body.id || 0);
    const lat = Number(req.body.lat);
    const lng = Number(req.body.lng);
    if (id <= 0 || !Number.isFinite(lat) || !Number.isFinite(lng)) return res.json({ ok: false, message: 'Koordinat tidak valid.' }, 400);
    store.app().prepare('UPDATE netmap_nodes SET lat=?, lng=?, updated_by=?, updated_at=? WHERE id=?').run(lat, lng, actor, nowDateTime(), id);
    const map = netmapListAll(rid);
    return res.json({ ok: true, message: 'Koordinat diperbarui.', ...map });
  }

  if (action === 'delete_node') {
    if (!verifyCsrf()) return;
    ensureNetmapSchema();
    const id = Number(req.body.id || 0);
    const db = store.app();
    db.prepare('DELETE FROM netmap_links WHERE from_node_id=? OR to_node_id=?').run(id, id);
    db.prepare('UPDATE netmap_nodes SET parent_id=NULL WHERE parent_id=?').run(id);
    db.prepare('DELETE FROM netmap_nodes WHERE id=?').run(id);
    const map = netmapListAll(rid);
    return res.json({ ok: true, message: 'Titik lokasi dan jalur terkait dihapus.', ...map });
  }

  if (action === 'save_link') {
    if (!verifyCsrf()) return;
    const link = netmapSaveLink(req.body, actor, rid);
    const map = netmapListAll(rid);
    return res.json({ ok: true, message: req.body.id ? 'Jalur kabel diperbarui.' : 'Jalur kabel disimpan.', link, ...map });
  }

  if (action === 'delete_link') {
    if (!verifyCsrf()) return;
    ensureNetmapSchema();
    store.app().prepare('DELETE FROM netmap_links WHERE id=?').run(Number(req.body.id || 0));
    const map = netmapListAll(rid);
    return res.json({ ok: true, message: 'Jalur kabel dihapus.', ...map });
  }

  if (action === 'mikrotik_clients') {
    const snap = await fetchMikrotikSnapshot(router);
    const counts = { pppoe_total: 0, pppoe_online: 0, pppoe_offline: 0, netwatch_total: 0, netwatch_up: 0, netwatch_down: 0, queue_total: 0 };
    if (!snap.online) return res.json({ ok: true, online: false, clients: [], counts, error: snap.error });

    const mapData = netmapListAll(rid);
    const mappedUser = new Map();
    const mappedIp = new Map();
    for (const mn of mapData.nodes) {
      if (mn.pppoe_user) mappedUser.set(mn.pppoe_user.toLowerCase(), mn.id);
      if (mn.ip_address) mappedIp.set(mn.ip_address, mn.id);
    }

    let clients = [];
    for (const ps of snap.pppSecrets) {
      const u = String(ps.name || '').trim();
      if (!u) continue;
      const key = u.toLowerCase();
      const act = snap.pppActive.get(key);
      const dis = ps.disabled === 'true';
      const isOn = !dis && Boolean(act);
      const ip = act?.ip || ps['remote-address'] || '';
      counts.pppoe_total++;
      if (isOn) counts.pppoe_online++; else if (!dis) counts.pppoe_offline++;
      const mid = mappedUser.get(key) || (ip ? mappedIp.get(ip) || 0 : 0);
      clients.push({
        source: 'pppoe', name: u, username: u, ip, profile: ps.profile || '',
        phone: extractPhone(ps.comment), status: dis ? 'nonaktif' : isOn ? 'online' : 'offline',
        map_status: dis ? 'nonaktif' : isOn ? 'aktif' : 'gangguan', is_active: isOn,
        uptime: act?.uptime || '', caller_id: act?.caller_id || ps['caller-id'] || '',
        last_logout: ps['last-logged-out'] || '', since: '', comment: ps.comment || '',
        suggested_type: 'pelanggan', mapped: mid > 0, mapped_node_id: mid,
      });
    }

    for (const nw of snap.netwatch) {
      counts.netwatch_total++;
      if (nw.is_up) counts.netwatch_up++; else if (!nw.disabled) counts.netwatch_down++;
      const mid = mappedIp.get(nw.host) || 0;
      clients.push({
        source: 'netwatch', name: nw.name, username: '', ip: nw.host,
        profile: String(nw.nw_type || 'ICMP').toUpperCase(), phone: extractPhone(nw.comment),
        status: nw.status, map_status: nw.disabled ? 'nonaktif' : nw.is_up ? 'aktif' : 'gangguan',
        is_active: nw.is_up, uptime: '', caller_id: '', last_logout: '', since: nw.since,
        comment: nw.comment, suggested_type: guessNodeType(nw.name), mapped: mid > 0, mapped_node_id: mid,
      });
    }

    const parent = String(router.queue_parent || '').trim();
    for (const q of snap.queues) {
      if (parent && String(q.parent || '').trim() !== parent) continue;
      const rawName = String(q.name || '').trim();
      if (!rawName) continue;
      const ip = ip4(q.target) || '';
      const dis = q.disabled === 'true';
      counts.queue_total++;
      const nw = ip ? snap.netwatchByIp.get(ip) : null;
      const mid = mappedUser.get(rawName.toLowerCase()) || (ip ? mappedIp.get(ip) || 0 : 0);
      clients.push({
        source: 'queue', name: cleanQueueName(rawName), username: rawName, ip,
        profile: q['max-limit'] || '', phone: extractPhone(q.comment),
        status: dis ? 'nonaktif' : nw ? (nw.is_up ? 'up' : 'down') : 'aktif',
        map_status: dis ? 'nonaktif' : nw ? (nw.is_up ? 'aktif' : 'gangguan') : 'aktif',
        is_active: !dis && (nw ? nw.is_up : true), uptime: '', caller_id: '', last_logout: '',
        since: nw?.since || '', comment: q.comment || '', suggested_type: 'pelanggan',
        mapped: mid > 0, mapped_node_id: mid,
      });
    }

    const srcFilter = String(req.query.source || req.body.source || '').toLowerCase();
    const qFilter = String(req.query.q || req.body.q || '').trim().toLowerCase();
    if (['pppoe', 'netwatch', 'queue'].includes(srcFilter)) clients = clients.filter((c) => c.source === srcFilter);
    if (qFilter) clients = clients.filter((c) => `${c.name} ${c.username} ${c.ip} ${c.phone} ${c.comment}`.toLowerCase().includes(qFilter));

    return res.json({ ok: true, online: true, clients: clients.slice(0, 400), counts, error: '' });
  }

  if (action === 'live_status') {
    const snap = await fetchMikrotikSnapshot(router);
    if (!snap.online) {
      return res.json({ ok: true, online: false, checked_at: `${nowTime()} WIB`, error: snap.error, by_node_id: {}, summary: { tracked: 0, online: 0, offline: 0 } });
    }
    const secByUser = new Map(snap.pppSecrets.map((s) => [String(s.name || '').trim().toLowerCase(), s]));
    const actByIp = new Map();
    for (const a of snap.pppActive.values()) if (a.ip) actByIp.set(a.ip, a);

    const mapData = netmapListAll(rid);
    const byNode = {};
    const sum = { tracked: 0, online: 0, offline: 0, pppoe_online: 0, pppoe_offline: 0, netwatch_up: 0, netwatch_down: 0 };

    for (const n of mapData.nodes) {
      const pu = String(n.pppoe_user || '').trim().toLowerCase();
      const ip = String(n.ip_address || '').trim();
      let info = null;
      if (pu && (snap.pppActive.has(pu) || secByUser.has(pu))) {
        const act = snap.pppActive.get(pu);
        const sec = secByUser.get(pu);
        const dis = sec && sec.disabled === 'true';
        const isOn = !dis && Boolean(act);
        info = {
          source: 'pppoe', live_state: dis ? 'nonaktif' : isOn ? 'aktif' : 'gangguan',
          label: dis ? 'PPPoE Disabled' : isOn ? 'PPPoE ONLINE' : 'PPPoE OFFLINE',
          ip: act?.ip || sec?.['remote-address'] || ip, uptime: act?.uptime || '',
          caller_id: act?.caller_id || '', profile: sec?.profile || '', last_logout: sec?.['last-logged-out'] || '', since: '',
        };
        if (isOn) sum.pppoe_online++; else if (!dis) sum.pppoe_offline++;
      } else if (ip && snap.netwatchByIp.has(ip)) {
        const nw = snap.netwatchByIp.get(ip);
        info = {
          source: 'netwatch', live_state: nw.disabled ? 'nonaktif' : nw.is_up ? 'aktif' : 'gangguan',
          label: nw.disabled ? 'Netwatch Disabled' : nw.is_up ? 'Netwatch UP' : 'Netwatch DOWN',
          ip, uptime: '', caller_id: '', profile: String(nw.nw_type || 'ICMP').toUpperCase(), last_logout: '', since: nw.since,
        };
        if (nw.is_up) sum.netwatch_up++; else if (!nw.disabled) sum.netwatch_down++;
      } else if (ip && actByIp.has(ip)) {
        const act = actByIp.get(ip);
        info = { source: 'pppoe', live_state: 'aktif', label: 'PPPoE ONLINE', ip, uptime: act.uptime, caller_id: act.caller_id, profile: '', last_logout: '', since: '' };
        sum.pppoe_online++;
      }
      if (info) {
        byNode[String(n.id)] = info;
        sum.tracked++;
        if (info.live_state === 'aktif') sum.online++;
        else if (info.live_state === 'gangguan') sum.offline++;
      }
    }
    return res.json({ ok: true, online: true, checked_at: `${nowTime()} WIB`, error: '', by_node_id: byNode, summary: sum });
  }

  if (action === 'tickets') {
    const data = loadTeknisiTickets(rid, { type: req.query.type || '', status: req.query.status || '', q: req.query.q || '' });
    const map = netmapListAll(rid);
    return res.json({ ok: true, ...data, map_summary: map.summary });
  }

  if (action === 'ticket_update') {
    if (!verifyCsrf()) return;
    const tid = Number(req.body.id || 0);
    const db = store.app();
    const ticket = db.prepare("SELECT * FROM agenda_tickets WHERE id=? AND type IN ('psb','trouble')").get(tid);
    if (!ticket) return res.json({ ok: false, message: 'Tiket tidak ditemukan.' }, 404);
    const newSt = ['baru', 'proses', 'selesai', 'batal'].includes(String(req.body.status || '')) ? String(req.body.status) : ticket.status;
    const tech = String(req.body.technician || ticket.technician || actor).trim();
    const note = String(req.body.note || '').trim();
    const desc = note ? `${ticket.description ? ticket.description + '\n' : ''}[${nowDateTime().slice(5, 16)} ${actor}] ${note}` : ticket.description;
    db.prepare('UPDATE agenda_tickets SET status=?, technician=?, description=?, updated_at=? WHERE id=?').run(newSt, tech, desc, nowDateTime(), tid);
    const data = loadTeknisiTickets(rid);
    return res.json({ ok: true, message: `Tiket ${ticket.ticket_no} diperbarui.`, ...data });
  }

  if (action === 'ticket_create') {
    if (!verifyCsrf()) return;
    const tType = req.body.type === 'psb' ? 'psb' : 'trouble';
    const created = store.agendaCreateTicket({
      type: tType,
      customer_name: String(req.body.customer_name || '').trim(),
      phone: String(req.body.phone || '').trim(),
      address: String(req.body.address || '').trim(),
      package_name: String(req.body.package_name || '').trim(),
      description: String(req.body.description || '').trim(),
      source: 'teknisi',
      router_id: rid,
    });
    const data = loadTeknisiTickets(rid);
    return res.json({ ok: true, message: `Tiket ${created.ticket_no} berhasil dicatat.`, ticket: created, ...data });
  }

  return res.json({ ok: false, message: `Action tidak dikenali: ${action}` }, 400);
}

// ==================== PAGES ====================

function renderAdminMap(req, res) {
  if (!requireAdmin(req, res)) return;
  const router = store.resolveActiveRouter(req);
  const csrf = req.ensureCsrf('teknisi_csrf');
  const brand = String(router.hotspot_dns || router.name || 'Router Utama').replace(/@/g, '');
  const host = String(router.host || '');

  const content = `
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" crossorigin="">
<header class="pro-topbar">
  <div>
    <h2>🗺️ Peta Jaringan, ODP &amp; Pelanggan <span class="badge badge-primary ml-1">📡 ${e(brand)}${host ? ' · ' + e(host) : ''}</span></h2>
    <div class="pro-sub">Peta interaktif Server/OLT, ODC, ODP, Tiang, AP, Pelanggan &amp; jalur kabel untuk router aktif</div>
  </div>
  <div class="pro-actions">
    <a href="/simple/admin/teknisi" class="btn btn-sm btn-outline-primary">🛠️ Kelola Teknisi</a>
    <a href="/simple/teknisi" class="btn btn-sm btn-primary">👷 Dashboard Teknisi</a>
  </div>
</header>
<div class="pro-wrap"><div id="adminNetMapRoot"></div></div>`;

  const extraScripts = `
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js" crossorigin=""></script>
<script src="/assets/backend/js/netmap.js"></script>
<script>
document.addEventListener('DOMContentLoaded', function () {
  window.ADMIN_MAP = window.DoitNetMap.init({
    container: '#adminNetMapRoot',
    apiUrl: '/simple/rpc/map',
    csrf: ${JSON.stringify(csrf)}
  });
});
</script>`;

  res.html(renderLayout(req, { pageTitle: 'Peta Jaringan & ODP', pageCss: ['css/netmap.css'], content, extraScripts }));
}

function renderTeknisiDashboard(req, res) {
  if (!requireTeknisiOrAdmin(req, res)) return;
  const router = store.resolveActiveRouter(req);
  const brand = splitDnsBrand(router.hotspot_dns || router.name || 'DOiT@WiFi');
  const csrf = req.ensureCsrf('teknisi_csrf');
  const isAdmin = String(req.session.role || '').toLowerCase() === 'admin';
  const username = String(req.session.username || 'Teknisi');

  res.html(`<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
  <title>Dashboard Teknisi — ${e(brand.brandName)}</title>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/bootstrap@4.6.2/dist/css/bootstrap.min.css">
  <link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" crossorigin="">
  <link rel="stylesheet" href="/assets/backend/css/netmap.css">
  <link rel="stylesheet" href="/assets/backend/css/pro-ui.css">
  <link rel="stylesheet" href="/assets/backend/css/themes.css">
  <script src="/assets/backend/js/theme.js"></script>
  <script src="https://cdn.jsdelivr.net/npm/sweetalert2@11"></script>
  <style>
    body { margin:0; padding-bottom:40px; background:var(--th-bg); color:var(--th-text); font-family:'Inter',system-ui,-apple-system,sans-serif; }
    .tk-header { position:sticky; top:0; z-index:900; background:linear-gradient(135deg,#0f172a 0%,#1e293b 100%); color:#fff; padding:12px 18px; display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:10px; box-shadow:0 8px 24px rgba(15,23,42,.22); }
    .tk-brand { display:flex; align-items:center; gap:10px; }
    .tk-brand-logo { font-size:1.2rem; font-weight:900; letter-spacing:.2px; }
    .tk-brand-logo .a { color:#ef4444; }
    .tk-brand-logo .b { color:#facc15; }
    .tk-role-pill { font-size:11px; font-weight:800; padding:3px 9px; border-radius:999px; background:rgba(56,189,248,.2); color:#7dd3fc; border:1px solid rgba(56,189,248,.35); }
    .nav-pills .nav-link { color:var(--th-text); background:var(--th-card); border:1px solid var(--th-border); margin-right:8px; border-radius:10px; font-weight:700; font-size:13px; }
    .nav-pills .nav-link.active { background:var(--th-accent); border-color:var(--th-accent); color:#fff; }
  </style>
</head>
<body>
<header class="tk-header">
  <div class="tk-brand">
    <div class="tk-brand-logo"><span class="a">${e(brand.dn)}</span><span class="b">${e(brand.ns)}</span></div>
    <span class="tk-role-pill">👷 Teknisi · ${e(username)}</span>
  </div>
  <div class="d-flex align-items-center flex-wrap" style="gap:8px;">
    <div data-theme-mount></div>
    ${isAdmin ? '<a href="/simple/admin" class="btn btn-sm btn-outline-info">🏠 Admin</a>' : ''}
    <a href="/simple/logout" class="btn btn-sm btn-outline-warning">🚪 Keluar</a>
  </div>
</header>

<div class="container-fluid py-3" id="main-content" style="margin-left:0!important;">
  <ul class="nav nav-pills mb-3" id="tekTabs">
    <li class="nav-item"><a class="nav-link active" href="#t-tickets" onclick="tekTab(event,'t-tickets')">📋 Tugas PSB &amp; Gangguan</a></li>
    <li class="nav-item"><a class="nav-link" href="#t-map" onclick="tekTab(event,'t-map')">🗺️ Peta Jaringan &amp; ODP</a></li>
  </ul>

  <div id="t-tickets" class="tek-pane">
    <div class="d-flex flex-wrap justify-content-between align-items-center mb-2" style="gap:8px;">
      <div id="tekCounts" class="small text-muted">Memuat tiket...</div>
      <button class="btn btn-sm btn-primary" onclick="newTicket()">➕ Catat Tiket Lapangan</button>
    </div>
    <div class="card shadow-sm"><div class="table-responsive">
      <table class="table table-sm table-hover mb-0">
        <thead><tr><th>Tiket</th><th>Tipe</th><th>Pelanggan / WA</th><th>Alamat / Keterangan</th><th>Teknisi</th><th>Status</th><th>Aksi</th></tr></thead>
        <tbody id="tekTicketBody"><tr><td colspan="7" class="text-center text-muted py-4">Memuat...</td></tr></tbody>
      </table>
    </div></div>
  </div>

  <div id="t-map" class="tek-pane" style="display:none;">
    <div id="tekNetMapRoot"></div>
  </div>
</div>

<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js" crossorigin=""></script>
<script src="/assets/backend/js/netmap.js"></script>
<script>
const TEK_API = '/simple/teknisi/api';
const TEK_CSRF = ${JSON.stringify(csrf)};
let mapInitialized = false;

function tekTab(ev, id) {
  ev.preventDefault();
  document.querySelectorAll('#tekTabs .nav-link').forEach(a => a.classList.remove('active'));
  ev.target.classList.add('active');
  document.querySelectorAll('.tek-pane').forEach(p => p.style.display = p.id === id ? '' : 'none');
  if (id === 't-map' && !mapInitialized) {
    mapInitialized = true;
    window.TEK_MAP = window.DoitNetMap.init({ container: '#tekNetMapRoot', apiUrl: TEK_API, csrf: TEK_CSRF });
  }
}

function loadTickets() {
  fetch(TEK_API + '?action=tickets').then(r => r.json()).then(d => {
    if (!d.ok) return;
    const c = d.counts || {};
    document.getElementById('tekCounts').innerHTML =
      'PSB Aktif: <b>' + (c.psb_open||0) + '</b> · Trouble Aktif: <b>' + (c.trouble_open||0) + '</b> · Selesai Hari Ini: <b class="text-success">' + (c.done_today||0) + '</b>';
    const items = d.items || [];
    if (!items.length) {
      document.getElementById('tekTicketBody').innerHTML = '<tr><td colspan="7" class="text-center text-muted py-4">Belum ada tiket PSB/Trouble.</td></tr>';
      return;
    }
    document.getElementById('tekTicketBody').innerHTML = items.map(t => {
      const b = t.type === 'trouble' ? 'danger' : 'success';
      const sb = t.status === 'selesai' ? 'success' : t.status === 'proses' ? 'info' : t.status === 'batal' ? 'secondary' : 'primary';
      const btns = (t.status === 'baru' || t.status === 'proses')
        ? '<button class="btn btn-xs btn-info py-0 px-2 mr-1" onclick="updTicket(' + t.id + ',\\'proses\\')">Kerjakan</button>' +
          '<button class="btn btn-xs btn-success py-0 px-2" onclick="updTicket(' + t.id + ',\\'selesai\\')">Selesai</button>'
        : '-';
      return '<tr><td><code>' + t.ticket_no + '</code></td><td><span class="badge badge-' + b + '">' + t.type.toUpperCase() + '</span></td>' +
        '<td><strong>' + (t.customer_name||'-') + '</strong><br><small>' + (t.phone||'') + '</small></td>' +
        '<td class="small">' + (t.address||'') + (t.description ? '<br>' + t.description : '') + '</td>' +
        '<td>' + (t.technician||'-') + '</td><td><span class="badge badge-' + sb + '">' + t.status + '</span></td>' +
        '<td class="text-nowrap">' + btns + '</td></tr>';
    }).join('');
  });
}

function updTicket(id, st) {
  Swal.fire({ title: 'Catatan Pengerjaan (opsional)', input: 'text', showCancelButton: true })
    .then(r => {
      if (!r.isConfirmed) return;
      fetch(TEK_API, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': TEK_CSRF },
        body: JSON.stringify({ action: 'ticket_update', csrf: TEK_CSRF, id: id, status: st, note: r.value || '' })
      }).then(x => x.json()).then(d => { if (d.ok) loadTickets(); else Swal.fire('Gagal', d.message, 'error'); });
    });
}

function newTicket() {
  Swal.fire({
    title: 'Catat Tiket Lapangan',
    html: '<select id="tk-t" class="swal2-input"><option value="trouble">Trouble / Gangguan</option><option value="psb">PSB / Pasang Baru</option></select>' +
          '<input id="tk-n" class="swal2-input" placeholder="Nama Pelanggan">' +
          '<input id="tk-p" class="swal2-input" placeholder="No WA">' +
          '<input id="tk-a" class="swal2-input" placeholder="Alamat">' +
          '<input id="tk-d" class="swal2-input" placeholder="Keterangan">',
    showCancelButton: true,
    preConfirm: () => ({
      action: 'ticket_create', csrf: TEK_CSRF,
      type: document.getElementById('tk-t').value,
      customer_name: document.getElementById('tk-n').value,
      phone: document.getElementById('tk-p').value,
      address: document.getElementById('tk-a').value,
      description: document.getElementById('tk-d').value
    })
  }).then(r => {
    if (!r.isConfirmed) return;
    fetch(TEK_API, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': TEK_CSRF }, body: JSON.stringify(r.value) })
      .then(x => x.json()).then(d => d.ok ? loadTickets() : Swal.fire('Gagal', d.message, 'error'));
  });
}

loadTickets();
</script>
</body></html>`);
}

function handleAdminTeknisi(req, res) {
  if (!requireAdmin(req, res, req.method === 'POST')) return;
  const db = store.app();

  if (req.method === 'POST') {
    const act = String(req.body.act || '');
    if (act === 'add') {
      const username = String(req.body.username || '').trim();
      const password = String(req.body.password || '').trim();
      const phone = String(req.body.phone || '').trim();
      const chatId = String(req.body.chat_id || '').trim();
      const routerId = Number(req.body.router_id || 0) || null;
      if (!username || password.length < 4) return res.json({ ok: false, error: 'Username & password minimal 4 karakter.' }, 400);
      try {
        db.prepare(
          "INSERT INTO users (username, password_hash, role, phone, chat_id, balance, is_active, router_id) VALUES (?, ?, 'teknisi', ?, ?, 0, 1, ?)"
        ).run(username, hashPassword(password), phone, chatId, routerId);
        return res.json({ ok: true });
      } catch {
        return res.json({ ok: false, error: 'Username sudah dipakai atau gagal menyimpan.' }, 400);
      }
    }
    if (act === 'reset_pass') {
      const id = Number(req.body.id || 0);
      const pw = String(req.body.password || '').trim();
      if (id <= 0 || pw.length < 4) return res.json({ ok: false, error: 'Password minimal 4 karakter.' }, 400);
      db.prepare("UPDATE users SET password_hash=? WHERE id=? AND role='teknisi'").run(hashPassword(pw), id);
      return res.json({ ok: true });
    }
    if (act === 'toggle') {
      const u = store.findUserById(req.body.id);
      if (!u || u.role !== 'teknisi') return res.json({ ok: false, error: 'Teknisi tidak ditemukan.' }, 404);
      db.prepare('UPDATE users SET is_active=? WHERE id=?').run(Number(u.is_active) === 1 ? 0 : 1, u.id);
      return res.json({ ok: true });
    }
    if (act === 'delete') {
      db.prepare("DELETE FROM users WHERE id=? AND role='teknisi'").run(Number(req.body.id || 0));
      return res.json({ ok: true });
    }
    return res.json({ ok: false, error: 'Aksi tidak valid.' }, 400);
  }

  const list = db.prepare("SELECT * FROM users WHERE role='teknisi' ORDER BY id DESC").all();
  const routers = store.listRouters();
  const rMap = new Map(routers.map((r) => [Number(r.id), r.name || r.hotspot_dns || `Router #${r.id}`]));

  const rows = list.length
    ? list
        .map(
          (u) => `<tr>
        <td>${u.id}</td>
        <td><strong>${e(u.username)}</strong></td>
        <td>${e(u.phone || '-')}</td>
        <td><code>${e(u.chat_id || '-')}</code></td>
        <td>${u.router_id ? e(rMap.get(Number(u.router_id)) || `#${u.router_id}`) : '<span class="badge badge-info">Semua</span>'}</td>
        <td><span class="badge badge-${Number(u.is_active) === 1 ? 'success' : 'secondary'}">${Number(u.is_active) === 1 ? 'Aktif' : 'Nonaktif'}</span></td>
        <td class="text-nowrap">
          <button class="btn btn-xs btn-info py-0 px-2" onclick="resetTek(${u.id},'${e(u.username)}')">🔑 Reset</button>
          <button class="btn btn-xs btn-warning py-0 px-2" onclick="tekAct('toggle',${u.id})">⏯</button>
          <button class="btn btn-xs btn-danger py-0 px-2" onclick="tekAct('delete',${u.id})">🗑</button>
        </td>
      </tr>`
        )
        .join('')
    : '<tr><td colspan="7" class="text-center text-muted py-4">Belum ada akun teknisi.</td></tr>';

  const rOpts = '<option value="0">Semua Router</option>' + routers.map((r) => `<option value="${r.id}">${e(r.name || r.host)}</option>`).join('');

  const content = `
<header class="pro-topbar">
  <div><h2>🛠️ Manajemen Akun Teknisi</h2><div class="pro-sub">Kelola akses teknisi lapangan untuk tiket PSB, Trouble &amp; Peta ODP</div></div>
  <div class="pro-actions">
    <a href="/simple/teknisi" class="btn btn-sm btn-outline-primary">👷 Buka Dashboard Teknisi</a>
    <button class="btn btn-sm btn-primary" onclick="addTek()">➕ Tambah Teknisi</button>
  </div>
</header>
<div class="pro-wrap">
  <div class="card"><div class="table-responsive">
    <table class="table table-hover">
      <thead><tr><th>ID</th><th>Username</th><th>WA</th><th>Chat ID</th><th>Router</th><th>Status</th><th>Aksi</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div></div>
</div>
<script>
const R_OPTS = ${JSON.stringify(rOpts)};
function addTek() {
  Swal.fire({
    title: 'Tambah Akun Teknisi',
    html: '<input id="t-u" class="swal2-input" placeholder="Username">' +
          '<input id="t-p" type="password" class="swal2-input" placeholder="Password">' +
          '<input id="t-hp" class="swal2-input" placeholder="No WA">' +
          '<input id="t-cid" class="swal2-input" placeholder="Telegram Chat ID (opsional)">' +
          '<select id="t-rid" class="swal2-input">' + R_OPTS + '</select>',
    showCancelButton: true,
    preConfirm: () => ({ act: 'add', username: document.getElementById('t-u').value, password: document.getElementById('t-p').value, phone: document.getElementById('t-hp').value, chat_id: document.getElementById('t-cid').value, router_id: document.getElementById('t-rid').value })
  }).then(r => {
    if (!r.isConfirmed) return;
    fetch('/simple/admin/teknisi', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(r.value) })
      .then(x => x.json()).then(d => d.ok ? location.reload() : Swal.fire('Gagal', d.error, 'error'));
  });
}
function resetTek(id, name) {
  Swal.fire({ title: 'Reset Password: ' + name, input: 'password', inputPlaceholder: 'Password baru (min 4)', showCancelButton: true })
    .then(r => {
      if (!r.isConfirmed || !r.value) return;
      fetch('/simple/admin/teknisi', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ act: 'reset_pass', id: id, password: r.value }) })
        .then(x => x.json()).then(d => d.ok ? Swal.fire('Berhasil', 'Password diperbarui.', 'success') : Swal.fire('Gagal', d.error, 'error'));
    });
}
function tekAct(act, id) {
  if (act === 'delete' && !confirm('Hapus akun teknisi ini?')) return;
  fetch('/simple/admin/teknisi', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ act: act, id: id }) })
    .then(x => x.json()).then(d => d.ok ? location.reload() : Swal.fire('Gagal', d.error, 'error'));
}
</script>`;

  res.html(renderLayout(req, { pageTitle: 'Manajemen Teknisi', content }));
}

function registerNetmapTeknisiRoutes(router) {
  router.all('/simple/admin/map', renderAdminMap);
  router.all('/simple/rpc/map', handleNetmapTeknisiApi);
  router.all('/simple/teknisi/api', handleNetmapTeknisiApi);
  router.all('/simple/teknisi', renderTeknisiDashboard);
  router.all('/simple/admin/teknisi', handleAdminTeknisi);
}

module.exports = { registerNetmapTeknisiRoutes };
