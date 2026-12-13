'use strict';

/**
 * Phase 2 Admin Modules:
 *  - /simple/admin/media    (Media & Banner Editor — persistent upload to STORAGE_DIR/media)
 *  - /simple/admin/routers  (Full Multi-Router & Tenant Admin CRUD + Super Admin Switcher)
 *  - /simple/admin/backup   (SQLite Backup Download, Auto-Snapshot & Safe Restore)
 *  - /simple/admin/update   (Container Runtime Info & Version Status)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const store = require('../lib/db');
const { STORAGE_DIR, MEDIA_DIR } = require('../lib/http');
const renderLayout = require('../views/layout');
const { requireAdmin } = require('./auth');
const {
  e,
  APP_VERSION,
  formatBytes,
  formatDateTime,
  nowDate,
  nowDateTime,
  hashPassword,
  isValidHost,
  makeSlug,
} = require('../lib/utils');

const BACKUP_DIR = path.join(STORAGE_DIR, 'backups');
const ALLOWED_IMG_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.svg']);

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function isSuperAdminReq(req) {
  return Number(req.session?.is_superadmin || 0) === 1;
}

// ==================== 1. MEDIA & BANNER EDITOR (/simple/admin/media) ====================

function loadMediaConfig() {
  let banners = [];
  try {
    const parsed = JSON.parse(store.getSetting('media_portal_banners', '[]'));
    if (Array.isArray(parsed)) banners = parsed;
  } catch {}
  return {
    favicon: store.getSetting('media_favicon', ''),
    logo: store.getSetting('media_logo', ''),
    login_bg: store.getSetting('media_login_bg', ''),
    hero_mode: store.getSetting('media_portal_hero_mode', 'both'),
    autoplay: Number(store.getSetting('media_banner_autoplay', '5')) || 5,
    banners,
  };
}

function listUploadedMedia() {
  ensureDir(MEDIA_DIR);
  try {
    return fs
      .readdirSync(MEDIA_DIR)
      .filter((f) => ALLOWED_IMG_EXT.has(path.extname(f).toLowerCase()))
      .map((f) => {
        const st = fs.statSync(path.join(MEDIA_DIR, f));
        return { name: f, url: `/uploads/media/${f}`, size: st.size, mtime: st.mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
  } catch {
    return [];
  }
}

function handleAdminMedia(req, res) {
  if (!requireAdmin(req, res, req.method === 'POST')) return;

  if (req.method === 'POST') {
    const act = String(req.body.act || req.body.action || '').trim();

    if (act === 'upload') {
      const file = req.files?.file || Object.values(req.files || {})[0];
      if (!file || !file.buffer || file.buffer.length === 0) {
        return res.json({ ok: false, error: 'File gambar belum dipilih.' }, 400);
      }
      const ext = path.extname(file.filename || '.png').toLowerCase();
      if (!ALLOWED_IMG_EXT.has(ext)) {
        return res.json({ ok: false, error: 'Format file tidak didukung (hanya png/jpg/webp/gif/ico/svg).' }, 400);
      }
      if (file.buffer.length > 5 * 1024 * 1024) {
        return res.json({ ok: false, error: 'Ukuran gambar maksimal 5 MB.' }, 400);
      }
      ensureDir(MEDIA_DIR);
      const slot = String(req.body.slot || 'media').replace(/[^a-z0-9_-]/gi, '').slice(0, 16) || 'media';
      const fname = `${slot}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}${ext}`;
      fs.writeFileSync(path.join(MEDIA_DIR, fname), file.buffer);
      const url = `/uploads/media/${fname}`;

      if (['favicon', 'logo', 'login_bg'].includes(slot)) {
        store.setSetting(`media_${slot}`, url);
      } else if (slot === 'banner') {
        const cfg = loadMediaConfig();
        cfg.banners.push({
          id: `bnr_${crypto.randomBytes(4).toString('hex')}`,
          image: url,
          title: String(req.body.title || '').trim(),
          subtitle: String(req.body.subtitle || '').trim(),
          link: String(req.body.link || '').trim(),
          active: true,
        });
        store.setSetting('media_portal_banners', JSON.stringify(cfg.banners));
      }
      return res.json({ ok: true, url, filename: fname });
    }

    if (act === 'set_slot') {
      const slot = String(req.body.slot || '');
      if (!['favicon', 'logo', 'login_bg'].includes(slot)) return res.json({ ok: false, error: 'Slot tidak valid.' }, 400);
      store.setSetting(`media_${slot}`, String(req.body.url || '').trim());
      return res.json({ ok: true });
    }

    if (act === 'save_banner_opts') {
      const mode = ['both', 'replace', 'overlay'].includes(req.body.hero_mode) ? req.body.hero_mode : 'both';
      const autoplay = Math.max(0, Math.min(30, Number(req.body.autoplay || 5)));
      store.setSetting('media_portal_hero_mode', mode);
      store.setSetting('media_banner_autoplay', String(autoplay));
      return res.json({ ok: true });
    }

    if (act === 'delete_banner') {
      const bid = String(req.body.id || '');
      const cfg = loadMediaConfig();
      cfg.banners = cfg.banners.filter((b) => String(b.id) !== bid);
      store.setSetting('media_portal_banners', JSON.stringify(cfg.banners));
      return res.json({ ok: true });
    }

    if (act === 'delete_file') {
      const fname = path.basename(String(req.body.filename || ''));
      const full = path.join(MEDIA_DIR, fname);
      if (fname && fs.existsSync(full)) fs.unlinkSync(full);
      return res.json({ ok: true });
    }

    return res.json({ ok: false, error: 'Aksi tidak dikenali.' }, 400);
  }

  const cfg = loadMediaConfig();
  const files = listUploadedMedia();

  const bannerCards = cfg.banners.length
    ? cfg.banners
        .map(
          (b) => `<div class="col-md-4 mb-2"><div class="card h-100 shadow-sm">
          <img src="${e(b.image)}" style="height:120px;object-fit:cover;border-radius:4px 4px 0 0;">
          <div class="card-body p-2 small">
            <div class="font-weight-bold">${e(b.title || 'Banner')}</div>
            <div class="text-muted text-truncate">${e(b.subtitle || b.link || '-')}</div>
            <button class="btn btn-xs btn-danger mt-2 py-0 px-2" onclick="mediaAct('delete_banner',{id:'${e(b.id)}'})">🗑 Hapus</button>
          </div>
        </div></div>`
        )
        .join('')
    : '<div class="col-12 text-muted small">Belum ada banner portal.</div>';

  const galleryHtml = files.length
    ? files
        .map(
          (f) => `<div class="col-6 col-md-3 col-lg-2 mb-2"><div class="card h-100">
          <img src="${e(f.url)}" style="height:76px;object-fit:contain;background:#f8fafc;padding:4px;">
          <div class="card-body p-1 text-center small">
            <div class="text-truncate" title="${e(f.name)}">${e(f.name)}</div>
            <div class="text-muted" style="font-size:10px;">${formatBytes(f.size)}</div>
            <button class="btn btn-xs btn-outline-danger py-0 px-1 mt-1" onclick="mediaAct('delete_file',{filename:'${e(f.name)}'})">🗑</button>
          </div>
        </div></div>`
        )
        .join('')
    : '<div class="col-12 text-muted small">Galeri media kosong.</div>';

  const content = `
<header class="pro-topbar">
  <div><h2>🖼️ Media, Logo &amp; Banner Portal</h2><div class="pro-sub">Kelola favicon, logo brand, background login &amp; slider banner promo portal pelanggan</div></div>
</header>
<div class="pro-wrap">
  <div class="row mb-3">
    ${[
      ['favicon', 'Favicon', cfg.favicon],
      ['logo', 'Logo Brand', cfg.logo],
      ['login_bg', 'Background Login', cfg.login_bg],
    ]
      .map(
        ([slot, label, cur]) => `<div class="col-md-4 mb-2"><div class="card shadow-sm h-100"><div class="card-body">
      <div class="d-flex justify-content-between align-items-center mb-2">
        <strong>${label}</strong>
        ${cur ? `<button class="btn btn-xs btn-outline-danger py-0 px-2" onclick="mediaAct('set_slot',{slot:'${slot}',url:''})">Reset</button>` : ''}
      </div>
      <div class="text-center mb-2 p-2 border rounded bg-light" style="min-height:74px;display:flex;align-items:center;justify-content:center;">
        ${cur ? `<img src="${e(cur)}" style="max-height:64px;max-width:100%;">` : '<span class="text-muted small">Default</span>'}
      </div>
      <input type="file" accept="image/*" class="form-control-file form-control-sm" onchange="uploadSlot('${slot}', this)">
    </div></div></div>`
      )
      .join('')}
  </div>

  <div class="card shadow-sm mb-3">
    <div class="card-header d-flex flex-wrap justify-content-between align-items-center" style="gap:8px;">
      <strong>🎞️ Banner Slider Portal Tagihan</strong>
      <div class="d-flex align-items-center" style="gap:6px;">
        <select id="heroMode" class="form-control form-control-sm" style="width:auto;">
          <option value="both" ${cfg.hero_mode === 'both' ? 'selected' : ''}>Hero + Banner</option>
          <option value="replace" ${cfg.hero_mode === 'replace' ? 'selected' : ''}>Ganti Hero</option>
          <option value="overlay" ${cfg.hero_mode === 'overlay' ? 'selected' : ''}>Overlay</option>
        </select>
        <input type="number" id="heroAuto" class="form-control form-control-sm" style="width:72px;" value="${cfg.autoplay}" min="0" max="30" title="Detik autoplay">
        <button class="btn btn-sm btn-outline-primary" onclick="saveBannerOpts()">Simpan</button>
      </div>
    </div>
    <div class="card-body">
      <div class="form-row align-items-end mb-3">
        <div class="col-md-3 mb-1"><input id="bnrTitle" class="form-control form-control-sm" placeholder="Judul Banner (opsional)"></div>
        <div class="col-md-3 mb-1"><input id="bnrSub" class="form-control form-control-sm" placeholder="Subjudul / Promo"></div>
        <div class="col-md-4 mb-1"><input type="file" id="bnrFile" accept="image/*" class="form-control-file form-control-sm"></div>
        <div class="col-md-2 mb-1"><button class="btn btn-sm btn-success btn-block" onclick="uploadBanner()">➕ Upload</button></div>
      </div>
      <div class="row">${bannerCards}</div>
    </div>
  </div>

  <div class="card shadow-sm">
    <div class="card-header py-2"><strong>📂 Galeri File Media (${files.length})</strong></div>
    <div class="card-body"><div class="row">${galleryHtml}</div></div>
  </div>
</div>
<script>
function uploadSlot(slot, inp) {
  if (!inp.files || !inp.files[0]) return;
  var fd = new FormData(); fd.append('act', 'upload'); fd.append('slot', slot); fd.append('file', inp.files[0]);
  fetch('/simple/admin/media', { method: 'POST', body: fd }).then(r => r.json()).then(d => d.ok ? location.reload() : Swal.fire('Gagal', d.error, 'error'));
}
function uploadBanner() {
  var f = document.getElementById('bnrFile').files[0];
  if (!f) return Swal.fire('Info', 'Pilih gambar banner dulu.', 'info');
  var fd = new FormData();
  fd.append('act', 'upload'); fd.append('slot', 'banner'); fd.append('file', f);
  fd.append('title', document.getElementById('bnrTitle').value);
  fd.append('subtitle', document.getElementById('bnrSub').value);
  fetch('/simple/admin/media', { method: 'POST', body: fd }).then(r => r.json()).then(d => d.ok ? location.reload() : Swal.fire('Gagal', d.error, 'error'));
}
function saveBannerOpts() {
  mediaAct('save_banner_opts', { hero_mode: document.getElementById('heroMode').value, autoplay: document.getElementById('heroAuto').value }, true);
}
function mediaAct(act, extra, toastOnly) {
  fetch('/simple/admin/media', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ act: act }, extra || {})) })
    .then(r => r.json()).then(d => {
      if (!d.ok) return Swal.fire('Gagal', d.error, 'error');
      if (toastOnly) Swal.fire('Tersimpan', 'Pengaturan banner diperbarui.', 'success');
      else location.reload();
    });
}
</script>`;

  res.html(renderLayout(req, { pageTitle: 'Media & Banner', content }));
}

// ==================== 2. FULL MULTI-ROUTER & ADMIN TENANT CRUD (/simple/admin/routers) ====================

function handleAdminRoutersFull(req, res) {
  if (!requireAdmin(req, res, req.method === 'POST')) return;
  const db = store.app();

  if (req.method === 'POST') {
    const ajax = String(req.body.ajax || req.body.act || req.body.action || '').trim();

    if (ajax === 'switch') {
      if (!isSuperAdminReq(req)) return res.json({ ok: false, message: 'Hanya Super Admin yang dapat mengganti router.' }, 403);
      const found = store.findRouterById(req.body.router_id);
      if (!found) return res.json({ ok: false, message: 'Router tidak ditemukan.' }, 404);
      req.session.active_router_id = Number(found.id);
      return res.json({ ok: true, router_id: found.id });
    }

    if (!isSuperAdminReq(req)) return res.json({ ok: false, error: 'Akses Super Admin diperlukan.' }, 403);

    if (ajax === 'save_router') {
      const id = Number(req.body.id || 0);
      const name = String(req.body.name || '').trim();
      const host = String(req.body.host || '').trim();
      const port = Number(req.body.port || 8728);
      const username = String(req.body.username || '').trim();
      const password = String(req.body.password || '');
      const hotspotDns = String(req.body.hotspot_dns || '').trim();
      const mtDns = String(req.body.mt_dns || '').trim();
      const queueParent = String(req.body.queue_parent || '3.PPPOE-STATIC').trim();
      const waAdmin = String(req.body.wa_admin || '').trim();
      const slug = makeSlug(req.body.slug || hotspotDns || name, id);
      if (!name || !isValidHost(host)) return res.json({ ok: false, error: 'Nama dan Host/IP MikroTik valid wajib diisi.' }, 400);

      if (id > 0) {
        const cur = store.findRouterById(id);
        if (!cur) return res.json({ ok: false, error: 'Router tidak ditemukan.' }, 404);
        const passFinal = password !== '' ? password : cur.password;
        db.prepare(
          `UPDATE mikrotik_devices SET name=?, slug=?, host=?, port=?, username=?, password=?, hotspot_dns=?, mt_dns=?, queue_parent=?, wa_admin=? WHERE id=?`
        ).run(name, slug, host, port, username, passFinal, hotspotDns, mtDns, queueParent, waAdmin, id);
      } else {
        db.prepare(
          `INSERT INTO mikrotik_devices (name, slug, host, port, username, password, hotspot_dns, mt_dns, queue_parent, wa_admin, is_active)
           VALUES (?,?,?,?,?,?,?,?,?,?,1)`
        ).run(name, slug, host, port, username, password, hotspotDns, mtDns, queueParent, waAdmin);
      }
      return res.json({ ok: true });
    }

    if (ajax === 'delete_router') {
      const id = Number(req.body.id || 0);
      const total = Number(db.prepare('SELECT COUNT(*) AS c FROM mikrotik_devices').get().c);
      if (total <= 1) return res.json({ ok: false, error: 'Minimal 1 router harus dipertahankan.' }, 400);
      db.prepare('DELETE FROM mikrotik_devices WHERE id=?').run(id);
      return res.json({ ok: true });
    }

    if (ajax === 'save_admin') {
      const username = String(req.body.username || '').trim();
      const password = String(req.body.password || '').trim();
      const routerId = Number(req.body.router_id || 0) || null;
      const isSuper = routerId === null ? 1 : Number(req.body.is_superadmin || 0);
      if (!username || password.length < 4) return res.json({ ok: false, error: 'Username & password min 4 karakter wajib diisi.' }, 400);
      try {
        db.prepare(
          "INSERT INTO users (username, password_hash, role, phone, balance, is_active, router_id, is_superadmin) VALUES (?, ?, 'admin', '-', 0, 1, ?, ?)"
        ).run(username, hashPassword(password), routerId, isSuper);
        return res.json({ ok: true });
      } catch {
        return res.json({ ok: false, error: 'Username sudah ada.' }, 400);
      }
    }

    if (ajax === 'delete_admin') {
      const id = Number(req.body.id || 0);
      if (id === Number(req.session.user_id)) return res.json({ ok: false, error: 'Tidak bisa menghapus akun sendiri.' }, 400);
      db.prepare("DELETE FROM users WHERE id=? AND role='admin'").run(id);
      return res.json({ ok: true });
    }

    return res.json({ ok: false, error: 'Aksi tidak dikenal.' }, 400);
  }

  if (!isSuperAdminReq(req)) {
    return res.html(renderLayout(req, { pageTitle: 'Router & Admin', content: '<div class="container-fluid py-3"><div class="alert alert-danger">Hanya Super Admin yang dapat mengakses halaman Multi-Router.</div></div>' }));
  }

  const routers = store.listRouters();
  const admins = db.prepare("SELECT * FROM users WHERE role='admin' ORDER BY is_superadmin DESC, id ASC").all();
  const activeId = Number(store.resolveActiveRouter(req).id || 0);
  const rMap = new Map(routers.map((r) => [Number(r.id), r.name || r.host]));

  const rRows = routers
    .map(
      (r) => `<tr>
      <td>${r.id}</td>
      <td><strong>${e(r.name)}</strong> ${Number(r.id) === activeId ? '<span class="badge badge-success">Aktif</span>' : ''}</td>
      <td><code>${e(r.slug)}</code><br><small><a href="/Tagihan/index.php?r=${encodeURIComponent(r.slug)}" target="_blank">Portal ↗</a> · <a href="/hotspot/login.php?r=${encodeURIComponent(r.slug)}&dl=1">⬇️ login.html</a> · <a href="/hotspot/download.zip?r=${encodeURIComponent(r.slug)}">📦 hotspot.zip</a> · <a href="/error.php?r=${encodeURIComponent(r.slug)}&dl=1">⬇️ error.html</a></small></td>
      <td><code>${e(r.host)}:${Number(r.port || 8728)}</code><br><small>${e(r.username)}</small></td>
      <td>${e(r.hotspot_dns || '-')}<br><small class="text-muted">${e(r.mt_dns || '-')}</small></td>
      <td class="text-nowrap">
        <button class="btn btn-xs btn-primary py-0 px-2" onclick="switchRouter(${r.id})">Aktifkan</button>
        <button class="btn btn-xs btn-info py-0 px-2" onclick='editRouter(${JSON.stringify({ id: r.id, name: r.name, slug: r.slug, host: r.host, port: r.port, username: r.username, hotspot_dns: r.hotspot_dns, mt_dns: r.mt_dns, queue_parent: r.queue_parent, wa_admin: r.wa_admin })})'>✏️</button>
        <button class="btn btn-xs btn-danger py-0 px-2" onclick="delRouter(${r.id})">🗑</button>
      </td>
    </tr>`
    )
    .join('');

  const aRows = admins
    .map(
      (a) => `<tr>
      <td>${a.id}</td>
      <td><strong>${e(a.username)}</strong></td>
      <td>${Number(a.is_superadmin) === 1 ? '<span class="badge badge-danger">Super Admin</span>' : '<span class="badge badge-info">Admin Router</span>'}</td>
      <td>${a.router_id ? e(rMap.get(Number(a.router_id)) || `#${a.router_id}`) : 'Semua Router'}</td>
      <td>${Number(a.id) !== Number(req.session.user_id) ? `<button class="btn btn-xs btn-danger py-0 px-2" onclick="delAdmin(${a.id})">🗑</button>` : '<small class="text-muted">Anda</small>'}</td>
    </tr>`
    )
    .join('');

  const rOpts = '<option value="0">Semua Router (Super Admin)</option>' + routers.map((r) => `<option value="${r.id}">${e(r.name)}</option>`).join('');

  const content = `
<header class="pro-topbar">
  <div><h2>🛰️ Multi-Router &amp; Admin Tenant</h2><div class="pro-sub">Kelola seluruh router MikroTik, slug portal per cabang &amp; akun admin</div></div>
  <div class="pro-actions">
    <button class="btn btn-sm btn-primary" onclick="editRouter(null)">➕ Tambah Router</button>
    <button class="btn btn-sm btn-outline-success" onclick="addAdmin()">👤 Tambah Admin</button>
  </div>
</header>
<div class="pro-wrap">
  <div class="pro-kpis">
    <div class="pro-kpi accent-blue"><div class="pro-kpi-lbl">Total Router</div><div class="pro-kpi-val">${routers.length}</div><div class="pro-kpi-sub">Multi-tenant aktif</div></div>
    <div class="pro-kpi accent-violet"><div class="pro-kpi-lbl">Akun Admin</div><div class="pro-kpi-val">${admins.length}</div><div class="pro-kpi-sub">Super Admin &amp; Tenant</div></div>
  </div>
  <div class="card shadow-sm mb-3">
    <div class="card-header py-2"><strong>Daftar Router MikroTik (${routers.length})</strong></div>
    <div class="table-responsive"><table class="table table-sm table-hover mb-0">
      <thead><tr><th>ID</th><th>Nama</th><th>Slug Portal</th><th>Host / User</th><th>DNS</th><th>Aksi</th></tr></thead>
      <tbody>${rRows}</tbody>
    </table></div>
  </div>
  <div class="card shadow-sm">
    <div class="card-header py-2"><strong>Akun Admin (${admins.length})</strong></div>
    <div class="table-responsive"><table class="table table-sm table-hover mb-0">
      <thead><tr><th>ID</th><th>Username</th><th>Level</th><th>Penugasan Router</th><th>Aksi</th></tr></thead>
      <tbody>${aRows}</tbody>
    </table></div>
  </div>
</div>
<script>
const ROUTER_OPTS = ${JSON.stringify(rOpts)};
function postR(payload) {
  return fetch('/simple/admin/routers', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
    .then(r => r.json()).then(d => d.ok ? location.reload() : Swal.fire('Gagal', d.error || d.message, 'error'));
}
function switchRouter(id) { postR({ ajax: 'switch', router_id: id }); }
function delRouter(id) { if (confirm('Hapus router ini?')) postR({ ajax: 'delete_router', id: id }); }
function delAdmin(id) { if (confirm('Hapus akun admin ini?')) postR({ ajax: 'delete_admin', id: id }); }
function editRouter(r) {
  r = r || { id: 0, name: '', slug: '', host: '', port: 8728, username: 'admin', hotspot_dns: '', mt_dns: '', queue_parent: '3.PPPOE-STATIC', wa_admin: '' };
  const esc = v => String(v || '').replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;');
  const inp = (id, label, val, ph, type='text') =>
    `<div style="text-align:left;">` +
      `<label style="display:block;font-size:11.5px;font-weight:700;color:var(--th-muted,#64748b);margin-bottom:4px;">${label}</label>` +
      `<input id="${id}" type="${type}" value="${esc(val)}" placeholder="${esc(ph)}" ` +
      `style="width:100%;box-sizing:border-box;padding:9px 11px;border-radius:9px;border:1px solid var(--th-border,#cbd5e1);background:var(--th-card2,#f8fafc);color:var(--th-text,#0f172a);font-size:13px;outline:none;">` +
    `</div>`;
  Swal.fire({
    title: r.id ? '✏️ Edit Router' : '➕ Tambah Router Baru',
    width: 560,
    html:
      `<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px 12px;margin-top:6px;">` +
        `<div style="grid-column:1/-1;">${inp('r-name', 'Nama Router', r.name, 'Contoh: Router Pusat')}</div>` +
        inp('r-host', 'Host / IP MikroTik', r.host, '192.168.88.1') +
        inp('r-port', 'Port API', r.port || 8728, '8728', 'number') +
        inp('r-user', 'Username API', r.username, 'admin') +
        inp('r-pass', 'Password API', '', r.id ? '(kosongkan jika tetap)' : 'Password API', 'password') +
        inp('r-dns', 'Brand DNS (pakai @ utk 2 warna)', r.hotspot_dns, 'DOiT@WiFi') +
        inp('r-mtdns', 'DNS Login Hotspot', r.mt_dns, 'hotspot.local') +
        inp('r-qp', 'Queue Parent', r.queue_parent, '3.PPPOE-STATIC') +
        inp('r-wa', 'WhatsApp Admin', r.wa_admin, '628xxxxxxxxxx') +
      `</div>`,
    showCancelButton: true,
    confirmButtonText: '💾 Simpan Router',
    cancelButtonText: 'Batal',
    preConfirm: () => ({
      ajax: 'save_router', id: r.id,
      name: document.getElementById('r-name').value, host: document.getElementById('r-host').value,
      port: document.getElementById('r-port').value, username: document.getElementById('r-user').value,
      password: document.getElementById('r-pass').value, hotspot_dns: document.getElementById('r-dns').value,
      mt_dns: document.getElementById('r-mtdns').value, queue_parent: document.getElementById('r-qp').value,
      wa_admin: document.getElementById('r-wa').value
    })
  }).then(res => { if (res.isConfirmed) postR(res.value); });
}
function addAdmin() {
  Swal.fire({
    title: 'Tambah Admin Tenant',
    html: '<input id="a-u" class="swal2-input" placeholder="Username">' +
          '<input id="a-p" type="password" class="swal2-input" placeholder="Password (min 4)">' +
          '<select id="a-r" class="swal2-input">' + ROUTER_OPTS + '</select>',
    showCancelButton: true,
    preConfirm: () => ({ ajax: 'save_admin', username: document.getElementById('a-u').value, password: document.getElementById('a-p').value, router_id: document.getElementById('a-r').value })
  }).then(res => { if (res.isConfirmed) postR(res.value); });
}
</script>`;

  res.html(renderLayout(req, { pageTitle: 'Router & Admin', content }));
}

// ==================== 3. BACKUP & RESTORE SQLITE (/simple/admin/backup) ====================

function listBackups() {
  ensureDir(BACKUP_DIR);
  try {
    return fs
      .readdirSync(BACKUP_DIR)
      .filter((f) => f.endsWith('.sqlite') || f.endsWith('.json'))
      .map((f) => {
        const st = fs.statSync(path.join(BACKUP_DIR, f));
        return { name: f, size: st.size, mtime: st.mtimeMs, date: formatDateTime(nowDateTime(new Date(st.mtimeMs))) };
      })
      .sort((a, b) => b.mtime - a.mtime);
  } catch {
    return [];
  }
}

function makeCleanSqliteCopy(dbObj, targetPath) {
  try { dbObj.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch {}
  if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
  dbObj.exec(`VACUUM INTO '${targetPath.replace(/'/g, "''")}'`);
}

function handleAdminBackup(req, res) {
  if (!requireAdmin(req, res, req.method === 'POST' || Boolean(req.query.ajax))) return;
  if (req.query.ajax === 'auto_tick') return res.json({ ok: true, ran: false, reason: 'manual_node' });
  if (!isSuperAdminReq(req)) {
    return res.html(renderLayout(req, { pageTitle: 'Backup & Restore', content: '<div class="container-fluid py-3"><div class="alert alert-danger">Hanya Super Admin yang dapat mengakses Backup &amp; Restore.</div></div>' }));
  }

  ensureDir(BACKUP_DIR);
  const dl = String(req.query.download || '');
  if (dl === 'app' || dl === 'order') {
    const tmpName = `${dl}_${nowDate().replace(/-/g, '')}_${Date.now()}.sqlite`;
    const tmpPath = path.join(BACKUP_DIR, tmpName);
    makeCleanSqliteCopy(dl === 'app' ? store.app() : store.orders(), tmpPath);
    return res.download(tmpPath, tmpName, 'application/x-sqlite3');
  }
  if (dl === 'saved' && req.query.file) {
    const fname = path.basename(String(req.query.file));
    const full = path.join(BACKUP_DIR, fname);
    if (fs.existsSync(full)) return res.download(full, fname);
    return res.text('File tidak ditemukan', 404);
  }

  if (req.method === 'POST') {
    const act = String(req.body.act || '').trim();
    if (act === 'snapshot') {
      const stamp = nowDateTime().replace(/[- :]/g, '').slice(0, 14);
      makeCleanSqliteCopy(store.app(), path.join(BACKUP_DIR, `app_${stamp}.sqlite`));
      makeCleanSqliteCopy(store.orders(), path.join(BACKUP_DIR, `order_${stamp}.sqlite`));
      return res.json({ ok: true, message: 'Snapshot app.sqlite & order.sqlite berhasil dibuat.' });
    }
    if (act === 'delete_saved') {
      const fname = path.basename(String(req.body.file || ''));
      const full = path.join(BACKUP_DIR, fname);
      if (fname && fs.existsSync(full)) fs.unlinkSync(full);
      return res.json({ ok: true });
    }
    if (act === 'restore') {
      const target = String(req.body.target || 'app') === 'order' ? 'order' : 'app';
      const file = req.files?.file || Object.values(req.files || {})[0];
      if (!file || !file.buffer || file.buffer.length < 100) {
        return res.json({ ok: false, error: 'File SQLite tidak valid.' }, 400);
      }
      const magic = file.buffer.subarray(0, 16).toString('utf8');
      if (!magic.startsWith('SQLite format 3')) {
        return res.json({ ok: false, error: 'Header file bukan database SQLite3 yang sah.' }, 400);
      }
      // Auto-backup before overwriting
      const stamp = nowDateTime().replace(/[- :]/g, '').slice(0, 14);
      makeCleanSqliteCopy(target === 'app' ? store.app() : store.orders(), path.join(BACKUP_DIR, `pre_restore_${target}_${stamp}.sqlite`));

      const destPath = path.join(STORAGE_DIR, `${target}.sqlite`);
      store.close();
      for (const suf of ['-wal', '-shm']) {
        try { if (fs.existsSync(destPath + suf)) fs.unlinkSync(destPath + suf); } catch {}
      }
      fs.writeFileSync(destPath, file.buffer);
      store.init();
      return res.json({ ok: true, message: `Database ${target}.sqlite berhasil direstore (backup otomatis disimpan).` });
    }
    return res.json({ ok: false, error: 'Aksi tidak dikenal.' }, 400);
  }

  const appSize = fs.existsSync(path.join(STORAGE_DIR, 'app.sqlite')) ? fs.statSync(path.join(STORAGE_DIR, 'app.sqlite')).size : 0;
  const ordSize = fs.existsSync(path.join(STORAGE_DIR, 'order.sqlite')) ? fs.statSync(path.join(STORAGE_DIR, 'order.sqlite')).size : 0;
  const saved = listBackups();

  const sRows = saved.length
    ? saved
        .map(
          (b) => `<tr>
        <td><code>${e(b.name)}</code></td>
        <td>${formatBytes(b.size)}</td>
        <td class="small">${e(b.date)}</td>
        <td class="text-nowrap">
          <a href="/simple/admin/backup?download=saved&file=${encodeURIComponent(b.name)}" class="btn btn-xs btn-outline-primary py-0 px-2">⬇ Unduh</a>
          <button class="btn btn-xs btn-outline-danger py-0 px-2" onclick="delBkp('${e(b.name)}')">🗑</button>
        </td>
      </tr>`
        )
        .join('')
    : '<tr><td colspan="4" class="text-center text-muted py-3">Belum ada snapshot tersimpan di server.</td></tr>';

  const content = `
<header class="pro-topbar">
  <div><h2>💾 Backup &amp; Restore Database SQLite</h2><div class="pro-sub">Unduh database bersih (VACUUM INTO), buat snapshot server &amp; restore aman dengan auto-backup</div></div>
</header>
<div class="pro-wrap">
  <div class="row mb-3">
    <div class="col-md-6 mb-2"><div class="card shadow-sm h-100"><div class="card-body">
      <h6>⬇️ Unduh &amp; Snapshot</h6>
      <p class="small text-muted mb-2"><code>app.sqlite</code>: <b>${formatBytes(appSize)}</b> · <code>order.sqlite</code>: <b>${formatBytes(ordSize)}</b></p>
      <div class="d-flex flex-wrap" style="gap:6px;">
        <a href="/simple/admin/backup?download=app" class="btn btn-sm btn-primary">⬇ Unduh app.sqlite</a>
        <a href="/simple/admin/backup?download=order" class="btn btn-sm btn-info">⬇ Unduh order.sqlite</a>
        <button class="btn btn-sm btn-success" onclick="makeSnap()">📸 Buat Snapshot Server</button>
      </div>
    </div></div></div>
    <div class="col-md-6 mb-2"><div class="card shadow-sm h-100"><div class="card-body">
      <h6>⬆️ Restore Database</h6>
      <div class="form-row align-items-center">
        <div class="col-4"><select id="resTarget" class="form-control form-control-sm"><option value="app">app.sqlite</option><option value="order">order.sqlite</option></select></div>
        <div class="col-5"><input type="file" id="resFile" accept=".sqlite,.db" class="form-control-file form-control-sm"></div>
        <div class="col-3"><button class="btn btn-sm btn-warning btn-block" onclick="doRestore()">Restore</button></div>
      </div>
      <small class="text-muted d-block mt-2">Sistem otomatis membuat backup cadangan sebelum menimpa database.</small>
    </div></div></div>
  </div>
  <div class="card shadow-sm">
    <div class="card-header py-2"><strong>📁 Snapshot Tersimpan (${saved.length})</strong></div>
    <div class="table-responsive"><table class="table table-sm table-hover mb-0">
      <thead><tr><th>File</th><th>Ukuran</th><th>Tanggal</th><th>Aksi</th></tr></thead>
      <tbody>${sRows}</tbody>
    </table></div>
  </div>
</div>
<script>
function makeSnap() {
  fetch('/simple/admin/backup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ act: 'snapshot' }) })
    .then(r => r.json()).then(d => d.ok ? Swal.fire('Berhasil', d.message, 'success').then(() => location.reload()) : Swal.fire('Gagal', d.error, 'error'));
}
function delBkp(file) {
  if (!confirm('Hapus snapshot ' + file + '?')) return;
  fetch('/simple/admin/backup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ act: 'delete_saved', file: file }) })
    .then(() => location.reload());
}
function doRestore() {
  var f = document.getElementById('resFile').files[0];
  var t = document.getElementById('resTarget').value;
  if (!f) return Swal.fire('Info', 'Pilih file .sqlite terlebih dahulu.', 'info');
  Swal.fire({ title: 'Konfirmasi Restore', text: 'Timpa ' + t + '.sqlite dengan ' + f.name + '?', icon: 'warning', showCancelButton: true })
    .then(r => {
      if (!r.isConfirmed) return;
      var fd = new FormData(); fd.append('act', 'restore'); fd.append('target', t); fd.append('file', f);
      fetch('/simple/admin/backup', { method: 'POST', body: fd })
        .then(x => x.json()).then(d => d.ok ? Swal.fire('Berhasil', d.message, 'success').then(() => location.reload()) : Swal.fire('Gagal', d.error, 'error'));
    });
}
</script>`;

  res.html(renderLayout(req, { pageTitle: 'Backup & Restore', content }));
}

// ==================== 4. UPDATE & RUNTIME STATUS (/simple/admin/update) ====================

function handleAdminUpdate(req, res) {
  if (!requireAdmin(req, res, Boolean(req.query.ajax))) return;
  if (req.query.ajax === 'auto_check') {
    return res.json({ ok: true, has_update: false, local_version: APP_VERSION, remote_version: APP_VERSION, changed_count: 0 });
  }
  const mem = process.memoryUsage();
  const content = `
<header class="pro-topbar">
  <div><h2>🔄 Status Sistem &amp; Versi Container</h2><div class="pro-sub">Pantau versi DOiTWiFi Node.js &amp; kesehatan runtime container</div></div>
</header>
<div class="pro-wrap">
  <div class="card" style="max-width:720px;"><div class="card-body">
    <table class="table table-sm mb-0">
      <tr><th>Versi Aktif</th><td><span class="badge badge-success">v${e(APP_VERSION)} (Phase 1 + Phase 2 Lengkap)</span></td></tr>
      <tr><th>Node.js Runtime</th><td><code>${e(process.version)}</code></td></tr>
      <tr><th>Memori RSS / Heap</th><td>${formatBytes(mem.rss)} / ${formatBytes(mem.heapUsed)}</td></tr>
      <tr><th>Direktori Storage</th><td><code>${e(STORAGE_DIR)}</code></td></tr>
      <tr><th>Uptime</th><td>${Math.floor(process.uptime())} detik</td></tr>
    </table>
  </div></div>
</div>`;
  res.html(renderLayout(req, { pageTitle: 'Pembaruan Sistem', content }));
}

function registerAdminPhase2Routes(router) {
  router.all('/simple/admin/media', handleAdminMedia);
  router.all('/simple/admin/routers', handleAdminRoutersFull);
}

module.exports = { registerAdminPhase2Routes, loadMediaConfig };
