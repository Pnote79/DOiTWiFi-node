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
const RouterOSAPI = require('../lib/routeros');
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
  splitDnsBrand,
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

async function handleAdminRoutersFull(req, res) {
  const ajax = String(req.body?.ajax || req.query?.ajax || '').trim();
  const isAjaxReq = ajax !== '';
  if (!requireAdmin(req, res, isAjaxReq)) return;

  const db = store.app();
  const isSuper = isSuperAdminReq(req);
  const currentUid = Number(req.session.user_id || 0);
  const csrfToken = req.ensureCsrf('routers_csrf');

  // Non-superadmin diarahkan ke Pengaturan (link Tagihan, Hotspot & Error menyatu di Settings)
  if (!isSuper && !isAjaxReq && req.method !== 'POST') {
    return res.redirect('/simple/admin/settings');
  }

  /* ==================== AJAX ENDPOINTS (SWITCH ROUTER / TEST KONEKSI) ==================== */
  if (isAjaxReq) {
    if (req.method !== 'POST') {
      return res.json({ ok: false, message: 'Gunakan metode POST.' }, 405);
    }
    try {
      if (ajax === 'switch') {
        if (!isSuper) return res.json({ ok: false, message: 'Hanya Super Admin yang dapat mengganti router.' }, 403);
        const found = store.findRouterById(req.body.router_id);
        if (!found) return res.json({ ok: false, message: 'Router tidak ditemukan.' }, 404);
        req.session.active_router_id = Number(found.id);
        const brandLabel = String(found.hotspot_dns || found.name || '').replace(/@/g, '');
        return res.json({
          ok: true,
          router_id: Number(found.id),
          message: `Berpindah ke ${brandLabel}`,
          router: { id: Number(found.id), name: String(found.name || ''), brand: brandLabel },
        });
      }

      if (ajax === 'test_router') {
        const rid = Number(req.body.router_id || 0);
        let host = String(req.body.host || '').trim();
        let port = Math.max(1, Math.min(65535, Number(req.body.port || 8728)));
        let user = String(req.body.username || '').trim();
        let pass = String(req.body.password || '');
        if (rid > 0) {
          const row = store.findRouterById(rid);
          if (row) {
            if (!host) host = String(row.host || '');
            if (!req.body.port) port = Number(row.port || 8728);
            if (!user) user = String(row.username || '');
            if (!pass) pass = String(row.password || '');
          }
        }
        if (!host) return res.json({ ok: false, message: 'Host / IP MikroTik belum diisi.' });
        const t0 = Date.now();
        const reachable = await RouterOSAPI.fastCheck(host, port, 3000);
        const ms = Date.now() - t0;
        if (!reachable) {
          return res.json({ ok: false, message: `Tidak terjangkau (${host}:${port})` });
        }
        if (user) {
          const api = new RouterOSAPI({ host, port, username: user, password: pass, timeout: 3500 });
          const connected = await api.connect().catch(() => false);
          if (connected) {
            let identity = '';
            try {
              const idRes = await api.comm('/system/identity/print');
              identity = String(idRes?.[0]?.name || '').trim();
            } catch {}
            api.disconnect();
            return res.json({
              ok: true,
              message: `API Terhubung (${ms} ms)${identity ? ` · Identity: ${identity}` : ''}`,
            });
          }
          return res.json({ ok: false, message: `Port ${port} terbuka (${ms} ms), tapi login API gagal (cek user/password MikroTik).` });
        }
        return res.json({ ok: true, message: `Port ${port} terbuka (${ms} ms).` });
      }

      return res.json({ ok: false, message: 'Aksi tidak dikenal.' }, 400);
    } catch (err) {
      return res.json({ ok: false, message: err.message }, 400);
    }
  }

  /* ==================== FORM POST ACTIONS ==================== */
  let flashOk = '';
  let flashErr = '';

  if (req.method === 'POST') {
    try {
      const sentCsrf = String(req.body.csrf || '');
      if (sentCsrf && !req.verifyCsrf(sentCsrf, 'routers_csrf')) {
        throw new Error('Token keamanan tidak valid. Muat ulang halaman.');
      }
      const act = String(req.body.action || '').trim();

      if (act === 'switch_router') {
        if (!isSuper) throw new Error('Hanya Super Admin yang dapat mengganti router.');
        const found = store.findRouterById(req.body.router_id);
        if (!found) throw new Error('Router tidak ditemukan.');
        req.session.active_router_id = Number(found.id);
        return res.redirect(`/simple/admin/routers?switched=${found.id}`);
      }

      if (act === 'save_router') {
        const rid = Number(req.body.router_id || req.body.id || 0);
        if (!isSuper) {
          const assignedRid = Number(req.session.assigned_router_id || 0);
          if (rid <= 0 || rid !== assignedRid) {
            throw new Error('Hanya Super Admin yang dapat menambah atau mengubah router lain.');
          }
        }
        const name = String(req.body.name || '').trim();
        const hotspotDns = String(req.body.hotspot_dns || '').trim();
        const host = String(req.body.host || '').trim();
        const port = Math.max(1, Math.min(65535, Number(req.body.port || 8728)));
        const username = String(req.body.username || '').trim();
        const password = String(req.body.password || '');
        const mtDns = String(req.body.mt_dns || '').trim() || 'hotspot.local';
        const queueParent = String(req.body.queue_parent || '').trim();
        const hotspotProfile = String(req.body.hotspot_profile || '').trim();
        const acsUrl = String(req.body.acs_url || '').trim();
        const waAdmin = String(req.body.wa_admin || '').trim();
        const qrisStatic = String(req.body.qris_static || '').trim();
        const notes = String(req.body.notes || '').trim();
        const isActive = req.body.is_active ? 1 : 0;
        let slug = makeSlug(req.body.slug || hotspotDns || name, rid);

        if (!name || !isValidHost(host)) {
          throw new Error('Nama Router dan Host / IP MikroTik yang valid wajib diisi.');
        }

        const dup = db.prepare('SELECT COUNT(*) AS c FROM mikrotik_devices WHERE LOWER(slug) = LOWER(?) AND id != ?').get(slug, rid);
        if (Number(dup?.c || 0) > 0) slug += `-${rid || crypto.randomInt(10, 99)}`;

        let savedId = rid;
        if (rid > 0) {
          const cur = store.findRouterById(rid);
          if (!cur) throw new Error('Router tidak ditemukan.');
          const passFinal = password !== '' ? password : String(cur.password || '');
          db.prepare(
            `UPDATE mikrotik_devices
             SET name=?, slug=?, host=?, port=?, username=?, password=?, hotspot_dns=?, mt_dns=?,
                 queue_parent=?, hotspot_profile=?, acs_url=?, wa_admin=?, qris_static=?, notes=?, is_active=?
             WHERE id=?`
          ).run(name, slug, host, port, username, passFinal, hotspotDns, mtDns, queueParent, hotspotProfile, acsUrl, waAdmin, qrisStatic, notes, isActive, rid);
        } else {
          const info = db
            .prepare(
              `INSERT INTO mikrotik_devices
               (name, slug, host, port, username, password, hotspot_dns, mt_dns, queue_parent, hotspot_profile, acs_url, wa_admin, qris_static, notes, is_active)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
            )
            .run(name, slug, host, port, username, password, hotspotDns, mtDns, queueParent, hotspotProfile, acsUrl, waAdmin, qrisStatic, notes, isActive);
          savedId = Number(info.lastInsertRowid);
        }

        if (rid === 0 && req.body.switch_now && isSuper) {
          req.session.active_router_id = savedId;
          return res.redirect(`/simple/admin/routers?switched=${savedId}`);
        }
        flashOk = rid > 0 ? 'Konfigurasi Router & Brand berhasil diperbarui.' : 'Router / Brand Wi-Fi baru berhasil ditambahkan.';
      } else if (act === 'delete_router') {
        if (!isSuper) throw new Error('Hanya Super Admin yang dapat menghapus router.');
        const rid = Number(req.body.router_id || req.body.id || 0);
        const total = Number(db.prepare('SELECT COUNT(*) AS c FROM mikrotik_devices').get().c);
        if (total <= 1) throw new Error('Minimal 1 router harus dipertahankan.');
        db.prepare('DELETE FROM mikrotik_devices WHERE id=?').run(rid);
        flashOk = 'Router berhasil dihapus.';
      } else if (act === 'save_admin') {
        if (!isSuper) throw new Error('Hanya Super Admin yang dapat mengelola akun admin lain.');
        const aid = Number(req.body.admin_id || 0);
        const username = String(req.body.admin_username || req.body.username || '').trim();
        const password = String(req.body.admin_password || req.body.password || '');
        const phone = String(req.body.admin_phone || '').trim();
        const isSa = String(req.body.admin_level || 'router') === 'super' ? 1 : 0;
        const routerId = isSa ? null : (Number(req.body.admin_router_id || 0) || null);
        const isActive = req.body.admin_active ? 1 : 0;

        if (!username) throw new Error('Username admin wajib diisi.');
        if (!isSa && !routerId) throw new Error('Pilih Router / Brand yang dikelola untuk Admin Router.');

        if (aid > 0) {
          if (password !== '') {
            if (password.length < 6) throw new Error('Password minimal 6 karakter.');
            db.prepare(
              "UPDATE users SET username=?, password_hash=?, phone=?, is_superadmin=?, router_id=?, is_active=? WHERE id=? AND role='admin'"
            ).run(username, hashPassword(password), phone, isSa, routerId, isActive, aid);
          } else {
            db.prepare(
              "UPDATE users SET username=?, phone=?, is_superadmin=?, router_id=?, is_active=? WHERE id=? AND role='admin'"
            ).run(username, phone, isSa, routerId, isActive, aid);
          }
          flashOk = 'Akun admin berhasil diperbarui.';
        } else {
          if (password.length < 6) throw new Error('Password minimal 6 karakter.');
          db.prepare(
            "INSERT INTO users (username, password_hash, role, phone, balance, is_active, router_id, is_superadmin, created_at) VALUES (?, ?, 'admin', ?, 0, ?, ?, ?, ?)"
          ).run(username, hashPassword(password), phone, isActive, routerId, isSa, nowDateTime());
          flashOk = 'Akun admin baru berhasil dibuat.';
        }
      } else if (act === 'delete_admin') {
        if (!isSuper) throw new Error('Hanya Super Admin yang dapat menghapus akun admin.');
        const aid = Number(req.body.admin_id || req.body.id || 0);
        if (aid === currentUid) throw new Error('Tidak bisa menghapus akun sendiri.');
        db.prepare("DELETE FROM users WHERE id=? AND role='admin'").run(aid);
        flashOk = 'Akun admin berhasil dihapus.';
      }
    } catch (err) {
      flashErr = err.message;
    }
  }

  if (req.query.switched && !flashOk) {
    flashOk = 'Router aktif berhasil diganti! Seluruh menu panel (Dashboard, Hotspot, PPPoE, Tagihan, ACS, Settings) kini terhubung ke router ini.';
  }

  let allRouters = store.listRouters();
  let allAdmins = db
    .prepare(
      `SELECT u.*, r.name AS router_name, r.hotspot_dns AS router_brand, r.host AS router_host
       FROM users u
       LEFT JOIN mikrotik_devices r ON r.id = u.router_id
       WHERE u.role='admin'
       ORDER BY u.is_superadmin DESC, u.id ASC`
    )
    .all();

  const activeRid = Number(store.resolveActiveRouter(req).id || 0);
  if (!isSuper) {
    const myRid = Number(req.session.assigned_router_id || activeRid);
    allRouters = allRouters.filter((r) => Number(r.id) === myRid);
    allAdmins = allAdmins.filter((a) => Number(a.id) === currentUid);
  }

  const adminCountByRouter = new Map();
  for (const a of allAdmins) {
    const rid = Number(a.router_id || 0);
    if (rid > 0) adminCountByRouter.set(rid, (adminCountByRouter.get(rid) || 0) + 1);
  }

  const rootOrigin = String(req.origin || '').replace(/\/+$/, '');
  const portalBase = `${rootOrigin}/Tagihan/index.php`;
  const loginBase = `${rootOrigin}/hotspot/login.php`;
  const bundleBase = `${rootOrigin}/hotspot/bundle.php`;
  const errorBase = `${rootOrigin}/error.php`;

  const routerCardsHtml = allRouters
    .map((r) => {
      const rid = Number(r.id);
      const isCur = rid === activeRid;
      const brandRaw = String(r.hotspot_dns || r.name || 'DOiT@WiFi').trim();
      let b1 = brandRaw;
      let b2 = '';
      if (brandRaw.includes('@')) {
        const parts = brandRaw.split('@');
        b1 = (parts[0] || '').trim();
        b2 = parts.slice(1).join('@').trim();
      }
      const slug = String(r.slug || '').trim() || `router-${rid}`;
      const qsSlug = `?r=${encodeURIComponent(slug)}`;
      const portalUrl = portalBase + qsSlug;
      const loginUrl = loginBase + qsSlug;
      const loginDl = `${loginUrl}&dl=1`;
      const bundleDl = bundleBase + qsSlug;
      const errorUrl = errorBase + qsSlug;
      const errorDl = `${errorUrl}&dl=1`;
      const admCnt = adminCountByRouter.get(rid) || 0;
      const editJson = JSON.stringify({
        id: rid,
        name: String(r.name || ''),
        hotspot_dns: String(r.hotspot_dns || ''),
        slug,
        host: String(r.host || ''),
        port: Number(r.port || 8728),
        username: String(r.username || ''),
        mt_dns: String(r.mt_dns || ''),
        queue_parent: String(r.queue_parent || ''),
        hotspot_profile: String(r.hotspot_profile || ''),
        acs_url: String(r.acs_url || ''),
        wa_admin: String(r.wa_admin || ''),
        qris_static: String(r.qris_static || ''),
        notes: String(r.notes || ''),
        is_active: Number(r.is_active ?? 1) === 1,
      }).replace(/'/g, '&#39;');

      return `<div class="mr-card ${isCur ? 'is-current' : ''}">
        <div class="d-flex align-items-start justify-content-between" style="gap:8px;">
          <div>
            <div class="mr-brand">
              <span style="color:#e11d48;">${e(b1)}</span><span style="color:#2563eb;">${e(b2)}</span>
            </div>
            <div class="small text-muted">${e(r.name || '')} · <code>${e(slug)}</code></div>
          </div>
          <div class="text-right">
            ${
              isCur
                ? '<span class="badge badge-primary">⚡ SEDANG DIPAKAI</span>'
                : Number(r.is_active ?? 1) === 1
                ? '<span class="badge badge-success">Aktif</span>'
                : '<span class="badge badge-secondary">Nonaktif</span>'
            }
          </div>
        </div>

        <div class="mr-meta-grid">
          <div><span>MikroTik API</span><strong>${e(`${r.host || '-'}:${Number(r.port || 8728)}`)}</strong></div>
          <div><span>DNS Hotspot</span><strong>${e(r.mt_dns || 'hotspot.local')}</strong></div>
          <div><span>Queue Parent</span><strong>${e(r.queue_parent || '-')}</strong></div>
          <div><span>Admin &amp; QRIS</span><strong>${admCnt} Admin · ${String(r.qris_static || '').trim() ? 'QRIS Kustom' : 'QRIS Global'}</strong></div>
        </div>

        <div class="mr-links-stack">
          <div class="mr-portal-box">
            <code title="Portal Tagihan: ${e(portalUrl)}">🧾 ${e(portalUrl)}</code>
            <div class="mr-portal-acts">
              <button type="button" class="btn btn-xs btn-primary py-0 px-2" style="font-size:10.5px;font-weight:700;" onclick="copyText(${JSON.stringify(portalUrl).replace(/"/g, '&quot;')}, 'Link Portal Tagihan disalin!')">Salin</button>
              <a class="btn btn-xs btn-outline-primary py-0 px-2" style="font-size:10.5px;font-weight:700;" href="${e(portalUrl)}" target="_blank" rel="noopener" title="Buka Portal Tagihan">↗</a>
            </div>
          </div>
          <div class="mr-portal-box is-hs">
            <code title="Hotspot login.html: ${e(loginUrl)}">📶 ${e(loginUrl)}</code>
            <div class="mr-portal-acts">
              <button type="button" class="btn btn-xs btn-success py-0 px-2" style="font-size:10.5px;font-weight:700;" onclick="copyText(${JSON.stringify(loginUrl).replace(/"/g, '&quot;')}, 'Link Hotspot login.html disalin!')">Salin</button>
              <a class="btn btn-xs btn-outline-success py-0 px-2" style="font-size:10.5px;font-weight:700;" href="${e(loginDl)}" title="Download 1 file login.html mandiri">⬇️ login.html</a>
              <a class="btn btn-xs btn-outline-primary py-0 px-2" style="font-size:10.5px;font-weight:700;" href="${e(bundleDl)}" title="Download 1 paket lengkap folder hotspot (.zip) siap upload ke MikroTik">📦 Paket ZIP</a>
            </div>
          </div>
          <div class="mr-portal-box is-err">
            <code title="Web Proxy error.html: ${e(errorUrl)}">🛡️ ${e(errorUrl)}</code>
            <div class="mr-portal-acts">
              <button type="button" class="btn btn-xs btn-warning py-0 px-2" style="font-size:10.5px;font-weight:700;" onclick="copyText(${JSON.stringify(errorUrl).replace(/"/g, '&quot;')}, 'Link Proxy error.html disalin!')">Salin</button>
              <a class="btn btn-xs btn-outline-dark py-0 px-2" style="font-size:10.5px;font-weight:700;" href="${e(errorDl)}" title="Download file error.html (<3 KB, bebas $) siap upload ke MikroTik Web Proxy">⬇️ error.html</a>
            </div>
          </div>
        </div>

        <div class="d-flex flex-wrap mt-auto" style="gap:6px;">
          ${
            isSuper && !isCur
              ? `<form method="post" class="d-inline">
                  <input type="hidden" name="csrf" value="${e(csrfToken)}">
                  <input type="hidden" name="action" value="switch_router">
                  <input type="hidden" name="router_id" value="${rid}">
                  <button type="submit" class="btn btn-sm btn-success font-weight-bold">⚡ Kelola Router Ini</button>
                </form>`
              : ''
          }
          <button type="button" class="btn btn-sm btn-outline-info font-weight-bold" onclick="testRouterConn(${rid}, this)">🔌 Tes</button>
          <button type="button" class="btn btn-sm btn-outline-primary font-weight-bold" onclick='editRouter(${editJson})'>✏️ Edit</button>
          ${
            isSuper && allRouters.length > 1
              ? `<form method="post" class="d-inline" onsubmit="return confirm('Hapus router ${e(r.name || '')}?')">
                  <input type="hidden" name="csrf" value="${e(csrfToken)}">
                  <input type="hidden" name="action" value="delete_router">
                  <input type="hidden" name="router_id" value="${rid}">
                  <button type="submit" class="btn btn-sm btn-outline-danger">🗑️</button>
                </form>`
              : ''
          }
        </div>
      </div>`;
    })
    .join('');

  const adminRowsHtml = allAdmins
    .map((a) => {
      const aid = Number(a.id);
      const isSa = Number(a.is_superadmin || 0) === 1 || Number(a.router_id || 0) === 0;
      const rBrand = String(a.router_brand || a.router_name || '').replace(/@/g, '');
      const editAdminJson = JSON.stringify({
        id: aid,
        username: String(a.username || ''),
        phone: String(a.phone || ''),
        is_superadmin: isSa,
        router_id: Number(a.router_id || 0),
        is_active: Number(a.is_active ?? 1) === 1,
      }).replace(/'/g, '&#39;');

      return `<tr>
        <td class="font-weight-bold">
          👤 ${e(a.username)}
          ${aid === currentUid ? '<span class="badge badge-info ml-1">Anda</span>' : ''}
        </td>
        <td>
          ${isSa ? '<span class="badge badge-warning">👑 Super Admin</span>' : '<span class="badge badge-primary">🛡️ Admin Router</span>'}
        </td>
        <td>
          ${
            isSa
              ? '<span class="text-muted font-weight-bold">Semua Router (Bisa Ganti 1-Klik)</span>'
              : rBrand
              ? `<b>${e(rBrand)}</b> <small class="text-muted">(${e(a.router_host || '-')})</small>`
              : '<span class="text-danger">Belum ditugaskan</span>'
          }
        </td>
        <td>${e(a.phone || '-')}</td>
        <td>${Number(a.is_active ?? 1) === 1 ? '<span class="badge badge-success">Aktif</span>' : '<span class="badge badge-secondary">Nonaktif</span>'}</td>
        <td class="text-right">
          ${
            isSuper
              ? `<button type="button" class="btn btn-sm btn-outline-primary font-weight-bold" onclick='editAdmin(${editAdminJson})'>✏️ Edit</button>
                 ${
                   aid !== currentUid
                     ? `<form method="post" class="d-inline" onsubmit="return confirm('Hapus akun admin ${e(a.username)}?')">
                          <input type="hidden" name="csrf" value="${e(csrfToken)}">
                          <input type="hidden" name="action" value="delete_admin">
                          <input type="hidden" name="admin_id" value="${aid}">
                          <button type="submit" class="btn btn-sm btn-outline-danger">🗑️</button>
                        </form>`
                     : ''
                 }`
              : '<span class="small text-muted">Terkelola Super Admin</span>'
          }
        </td>
      </tr>`;
    })
    .join('');

  const routerSelectOptions = allRouters
    .map(
      (r) =>
        `<option value="${Number(r.id)}">${e(`${String(r.hotspot_dns || r.name || '').replace(/@/g, '')} — ${r.host || '-'}`)}</option>`
    )
    .join('');

  const content = `
<style>
.mr-hero {
  background: linear-gradient(135deg, #0f172a 0%, #1e3a8a 58%, #0284c7 100%);
  color: #fff;
  border-radius: 16px;
  padding: 20px 22px;
  margin-bottom: 16px;
  box-shadow: 0 14px 32px -16px rgba(15, 23, 42, .45);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
}
.mr-hero h3 { margin: 0 0 4px; font-size: 1.3rem; font-weight: 800; }
.mr-hero p { margin: 0; font-size: .86rem; opacity: .88; }
.mr-pill {
  background: rgba(255,255,255,.15);
  border: 1px solid rgba(255,255,255,.25);
  border-radius: 999px;
  padding: 6px 13px;
  font-size: 12px;
  font-weight: 700;
  color: #fff;
}
.mr-tabs {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  background: var(--th-card, #fff);
  border: 1px solid var(--th-border, #e2e8f0);
  border-radius: 14px;
  padding: 8px;
  margin-bottom: 16px;
}
.mr-tab-btn {
  border: 0;
  background: transparent;
  color: var(--th-muted, #475569);
  font-weight: 700;
  font-size: 13px;
  padding: 9px 16px;
  border-radius: 10px;
  cursor: pointer;
}
.mr-tab-btn.active {
  background: linear-gradient(135deg, var(--th-accent, #2563eb), var(--th-accent2, #0ea5e9));
  color: #fff;
}
.mr-pane { display: none; }
.mr-pane.active { display: block; }
.mr-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(330px, 1fr));
  gap: 14px;
}
.mr-card {
  background: var(--th-card, #fff);
  border: 1px solid var(--th-border, #e2e8f0);
  border-radius: 16px;
  padding: 16px;
  color: var(--th-text, #0f172a);
  box-shadow: var(--th-shadow, 0 8px 22px -14px rgba(15, 23, 42, .14));
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.mr-card.is-current {
  border: 2px solid var(--th-accent, #2563eb);
  box-shadow: 0 12px 28px -14px rgba(37, 99, 235, .35);
}
.mr-brand { font-size: 1.08rem; font-weight: 900; line-height: 1.2; color: var(--th-text, #0f172a); }
.mr-meta-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
  background: var(--th-card2, #f8fafc);
  border: 1px solid var(--th-border, #e2e8f0);
  border-radius: 10px;
  padding: 9px 10px;
  font-size: 11.5px;
}
.mr-meta-grid span { color: var(--th-muted, #64748b); display: block; font-size: 10.5px; }
.mr-meta-grid strong { color: var(--th-text, #0f172a); word-break: break-all; }
.mr-links-stack { display: flex; flex-direction: column; gap: 5px; }
.mr-portal-box {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  background: #eff6ff;
  border: 1px solid #bfdbfe;
  border-radius: 9px;
  padding: 5px 8px;
  font-size: 11px;
  color: #1e40af;
}
.mr-portal-box.is-hs  { background: #ecfdf5; border-color: #a7f3d0; color: #065f46; }
.mr-portal-box.is-err { background: #fff7ed; border-color: #fed7aa; color: #9a3412; }
.mr-portal-box code { color: inherit; font-size: 10.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0; }
.mr-portal-acts { display: inline-flex; gap: 4px; flex-shrink: 0; }
</style>

<div class="container-fluid py-3">
  <section class="mr-hero">
    <div>
      <h3>🌐 Multi-Router &amp; Multi-Admin</h3>
      <p>Kelola banyak Router MikroTik &amp; banyak Brand Wi-Fi dengan Admin masing-masing (mis. <b>pnot → KWHotspot</b>, <b>bejo → Josjis WiFi</b>).</p>
    </div>
    <div class="d-flex flex-wrap" style="gap:8px;">
      <span class="mr-pill">🛰️ ${allRouters.length} Router</span>
      <span class="mr-pill">👥 ${allAdmins.length} Admin</span>
      <span class="mr-pill">${isSuper ? '👑 Super Admin' : '🛡️ Admin Router'}</span>
    </div>
  </section>

  ${flashOk ? `<div class="alert alert-success alert-dismissible fade show" style="border-radius:12px;">✅ ${e(flashOk)}<button type="button" class="close" data-dismiss="alert"><span>&times;</span></button></div>` : ''}
  ${flashErr ? `<div class="alert alert-danger alert-dismissible fade show" style="border-radius:12px;">⚠️ ${e(flashErr)}<button type="button" class="close" data-dismiss="alert"><span>&times;</span></button></div>` : ''}

  <div class="mr-tabs">
    <button type="button" class="mr-tab-btn active" data-mrtab="routers">🛰️ Daftar Router &amp; Brand Wi-Fi (${allRouters.length})</button>
    <button type="button" class="mr-tab-btn" data-mrtab="admins">👥 Akun Admin per Router (${allAdmins.length})</button>
  </div>

  <!-- TAB 1: ROUTER & BRAND -->
  <section class="mr-pane active" id="mrtab-routers">
    <div class="d-flex flex-wrap align-items-center justify-content-between mb-3" style="gap:8px;">
      <div class="small text-muted">Setiap router memiliki <b>Nama Brand, DNS Hotspot, IP MikroTik, ACS, WA Admin, QRIS, dan Link Portal Tagihan</b> sendiri.</div>
      ${isSuper ? '<button type="button" class="btn btn-primary btn-sm font-weight-bold" onclick="openRouterModal()">➕ Tambah Router / Brand Baru</button>' : ''}
    </div>
    <div class="mr-grid">${routerCardsHtml}</div>
  </section>

  <!-- TAB 2: MULTI-ADMIN -->
  <section class="mr-pane" id="mrtab-admins">
    <div class="card border-0 shadow-sm" style="border-radius:16px;overflow:hidden;">
      <div class="card-header d-flex flex-wrap align-items-center justify-content-between" style="gap:8px;">
        <div>
          <h6 class="mb-0 font-weight-bold">👥 Daftar Admin Panel (Multi-Admin per Router)</h6>
          <small class="text-muted">Saat <b>Admin Router</b> login (mis. <code>bejo</code>), panel otomatis terkunci ke Brand &amp; MikroTik miliknya (mis. <code>Josjis WiFi</code>).</small>
        </div>
        ${isSuper ? '<button type="button" class="btn btn-primary btn-sm font-weight-bold" onclick="openAdminModal()">➕ Tambah Admin Baru</button>' : ''}
      </div>
      <div class="table-responsive">
        <table class="table table-hover mb-0">
          <thead class="thead-light">
            <tr>
              <th>Username</th>
              <th>Level Akses</th>
              <th>Router / Brand Dikelola</th>
              <th>No. WhatsApp</th>
              <th>Status</th>
              <th class="text-right">Aksi</th>
            </tr>
          </thead>
          <tbody>${adminRowsHtml}</tbody>
        </table>
      </div>
    </div>
  </section>
</div>

<!-- MODAL TAMBAH / EDIT ROUTER -->
<div class="modal fade" id="modalRouter" tabindex="-1" role="dialog" aria-hidden="true">
  <div class="modal-dialog modal-lg modal-dialog-centered" role="document">
    <form method="post" class="modal-content" style="border-radius:16px;overflow:hidden;">
      <div class="modal-header bg-dark text-white">
        <h6 class="modal-title font-weight-bold" id="mrModalTitle">➕ Tambah Router &amp; Brand Wi-Fi</h6>
        <button type="button" class="close text-white" data-dismiss="modal"><span>&times;</span></button>
      </div>
      <div class="modal-body">
        <input type="hidden" name="csrf" value="${e(csrfToken)}">
        <input type="hidden" name="action" value="save_router">
        <input type="hidden" name="router_id" id="rtId" value="0">

        <div class="form-row">
          <div class="form-group col-md-4 mb-2">
            <label class="small font-weight-bold">Nama Brand (pakai @ untuk 2 warna)</label>
            <input type="text" class="form-control form-control-sm" name="hotspot_dns" id="rtBrand" required placeholder="Contoh: Josjis@WiFi">
          </div>
          <div class="form-group col-md-4 mb-2">
            <label class="small font-weight-bold">Nama Router / Lokasi</label>
            <input type="text" class="form-control form-control-sm" name="name" id="rtName" required placeholder="Contoh: Router Josjis Utama">
          </div>
          <div class="form-group col-md-4 mb-2">
            <label class="small font-weight-bold">Slug Link Portal <small class="text-muted">(opsional)</small></label>
            <input type="text" class="form-control form-control-sm" name="slug" id="rtSlug" placeholder="Contoh: josjiswifi">
          </div>
        </div>

        <div class="form-row">
          <div class="form-group col-md-4 mb-2">
            <label class="small font-weight-bold">IP / Host MikroTik</label>
            <input type="text" class="form-control form-control-sm" name="host" id="rtHost" required placeholder="Contoh: 192.168.88.1">
          </div>
          <div class="form-group col-md-2 mb-2">
            <label class="small font-weight-bold">Port API</label>
            <input type="number" class="form-control form-control-sm" name="port" id="rtPort" value="8728" required>
          </div>
          <div class="form-group col-md-3 mb-2">
            <label class="small font-weight-bold">User API MikroTik</label>
            <input type="text" class="form-control form-control-sm" name="username" id="rtUser" required placeholder="admin">
          </div>
          <div class="form-group col-md-3 mb-2">
            <label class="small font-weight-bold">Password API</label>
            <input type="password" class="form-control form-control-sm" name="password" id="rtPass" placeholder="Kosongkan jika tetap">
          </div>
        </div>

        <div class="form-row">
          <div class="form-group col-md-4 mb-2">
            <label class="small font-weight-bold">DNS Login Hotspot (MT DNS)</label>
            <input type="text" class="form-control form-control-sm" name="mt_dns" id="rtMtDns" placeholder="Contoh: login.josjiswifi.net">
          </div>
          <div class="form-group col-md-4 mb-2">
            <label class="small font-weight-bold">Queue Parent Pelanggan</label>
            <input type="text" class="form-control form-control-sm" name="queue_parent" id="rtQp" placeholder="Contoh: 3.PPPOE-STATIC">
          </div>
          <div class="form-group col-md-4 mb-2">
            <label class="small font-weight-bold">No. WhatsApp Admin Brand</label>
            <input type="text" class="form-control form-control-sm" name="wa_admin" id="rtWa" placeholder="Contoh: 6281234567890">
          </div>
        </div>

        <div class="form-row">
          <div class="form-group col-md-6 mb-2">
            <label class="small font-weight-bold">URL Server ACS / GenieACS <small class="text-muted">(opsional)</small></label>
            <input type="text" class="form-control form-control-sm" name="acs_url" id="rtAcs" placeholder="Contoh: http://192.168.88.2:7557">
          </div>
          <div class="form-group col-md-6 mb-2">
            <label class="small font-weight-bold">Catatan / Alamat POP</label>
            <input type="text" class="form-control form-control-sm" name="notes" id="rtNotes" placeholder="Opsional">
          </div>
        </div>

        <div class="form-group mb-2">
          <label class="small font-weight-bold">QRIS Statis Khusus Brand Ini <small class="text-muted">(opsional — kosongkan untuk pakai QRIS global)</small></label>
          <textarea class="form-control form-control-sm" name="qris_static" id="rtQris" rows="2" placeholder="000201010211..."></textarea>
        </div>

        <div class="d-flex flex-wrap align-items-center justify-content-between mt-2" style="gap:10px;">
          <div class="d-flex flex-wrap" style="gap:14px;">
            <div class="custom-control custom-checkbox">
              <input type="checkbox" class="custom-control-input" id="rtActive" name="is_active" value="1" checked>
              <label class="custom-control-label small font-weight-bold" for="rtActive">Router Aktif</label>
            </div>
            <div class="custom-control custom-checkbox" id="rtSwitchWrap">
              <input type="checkbox" class="custom-control-input" id="rtSwitchNow" name="switch_now" value="1" checked>
              <label class="custom-control-label small font-weight-bold" for="rtSwitchNow">Langsung kelola router ini setelah disimpan</label>
            </div>
          </div>
          <span id="rtTestMsg" class="small font-weight-bold"></span>
        </div>
      </div>
      <div class="modal-footer">
        <button type="button" class="btn btn-sm btn-outline-info font-weight-bold mr-auto" onclick="testRouterForm(this)">🔌 Tes Koneksi MikroTik</button>
        <button type="button" class="btn btn-sm btn-light" data-dismiss="modal">Batal</button>
        <button type="submit" class="btn btn-sm btn-primary font-weight-bold">💾 Simpan Router</button>
      </div>
    </form>
  </div>
</div>

<!-- MODAL TAMBAH / EDIT ADMIN -->
<div class="modal fade" id="modalAdmin" tabindex="-1" role="dialog" aria-hidden="true">
  <div class="modal-dialog modal-dialog-centered" role="document">
    <form method="post" class="modal-content" style="border-radius:16px;overflow:hidden;">
      <div class="modal-header bg-dark text-white">
        <h6 class="modal-title font-weight-bold" id="admModalTitle">➕ Tambah Akun Admin</h6>
        <button type="button" class="close text-white" data-dismiss="modal"><span>&times;</span></button>
      </div>
      <div class="modal-body">
        <input type="hidden" name="csrf" value="${e(csrfToken)}">
        <input type="hidden" name="action" value="save_admin">
        <input type="hidden" name="admin_id" id="admId" value="0">

        <div class="form-group mb-2">
          <label class="small font-weight-bold">Username Login</label>
          <input type="text" class="form-control form-control-sm" name="admin_username" id="admUser" required placeholder="Contoh: bejo / pnot">
        </div>
        <div class="form-group mb-2">
          <label class="small font-weight-bold">Password <small class="text-muted" id="admPassHint">(min. 6 karakter)</small></label>
          <input type="password" class="form-control form-control-sm" name="admin_password" id="admPass" placeholder="Password login admin">
        </div>
        <div class="form-group mb-2">
          <label class="small font-weight-bold">No. WhatsApp <small class="text-muted">(opsional)</small></label>
          <input type="text" class="form-control form-control-sm" name="admin_phone" id="admPhone" placeholder="08xxxxxxxxxx">
        </div>
        <div class="form-group mb-2">
          <label class="small font-weight-bold">Level Akses</label>
          <select class="form-control form-control-sm" name="admin_level" id="admLevel" onchange="toggleAdminRouterSelect()">
            <option value="router">🛡️ Admin Khusus 1 Router / Brand</option>
            <option value="super">👑 Super Admin (Akses Semua Router &amp; Admin)</option>
          </select>
        </div>
        <div class="form-group mb-2" id="admRouterWrap">
          <label class="small font-weight-bold">Router / Brand yang Dikelola</label>
          <select class="form-control form-control-sm" name="admin_router_id" id="admRouterId">
            <option value="0">-- Pilih Router / Brand --</option>
            ${routerSelectOptions}
          </select>
        </div>
        <div class="custom-control custom-switch mt-2">
          <input type="checkbox" class="custom-control-input" id="admActive" name="admin_active" value="1" checked>
          <label class="custom-control-label small font-weight-bold" for="admActive">Akun Aktif</label>
        </div>
      </div>
      <div class="modal-footer">
        <button type="button" class="btn btn-sm btn-light" data-dismiss="modal">Batal</button>
        <button type="submit" class="btn btn-sm btn-primary font-weight-bold">💾 Simpan Admin</button>
      </div>
    </form>
  </div>
</div>

<script>
(function () {
  const CSRF = ${JSON.stringify(csrfToken)};
  const API  = '/simple/admin/routers';

  document.querySelectorAll('[data-mrtab]').forEach(btn => {
    btn.addEventListener('click', () => {
      const t = btn.dataset.mrtab;
      document.querySelectorAll('[data-mrtab]').forEach(b => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.mr-pane').forEach(p => p.classList.toggle('active', p.id === 'mrtab-' + t));
    });
  });

  window.copyText = async function (txt, msg) {
    try {
      await navigator.clipboard.writeText(txt);
      if (window.Swal) Swal.fire({ toast: true, position: 'top-end', icon: 'success', title: msg || 'Link disalin!', showConfirmButton: false, timer: 2000 });
    } catch (e) { prompt('Salin link:', txt); }
  };

  window.openRouterModal = function () {
    document.getElementById('mrModalTitle').textContent = '➕ Tambah Router & Brand Wi-Fi Baru';
    ['rtId','rtBrand','rtName','rtSlug','rtHost','rtUser','rtPass','rtMtDns','rtQp','rtWa','rtAcs','rtNotes','rtQris'].forEach(id => {
      const el = document.getElementById(id); if (el) el.value = id === 'rtId' ? '0' : '';
    });
    document.getElementById('rtPort').value = '8728';
    document.getElementById('rtActive').checked = true;
    document.getElementById('rtSwitchWrap').style.display = '';
    document.getElementById('rtTestMsg').textContent = '';
    $('#modalRouter').modal('show');
  };

  window.editRouter = function (d) {
    document.getElementById('mrModalTitle').textContent = '✏️ Edit Router: ' + (d.name || '');
    document.getElementById('rtId').value      = String(d.id || 0);
    document.getElementById('rtBrand').value   = d.hotspot_dns || '';
    document.getElementById('rtName').value    = d.name || '';
    document.getElementById('rtSlug').value    = d.slug || '';
    document.getElementById('rtHost').value    = d.host || '';
    document.getElementById('rtPort').value    = String(d.port || 8728);
    document.getElementById('rtUser').value    = d.username || '';
    document.getElementById('rtPass').value    = '';
    document.getElementById('rtMtDns').value   = d.mt_dns || '';
    document.getElementById('rtQp').value      = d.queue_parent || '';
    document.getElementById('rtWa').value      = d.wa_admin || '';
    document.getElementById('rtAcs').value     = d.acs_url || '';
    document.getElementById('rtNotes').value   = d.notes || '';
    document.getElementById('rtQris').value    = d.qris_static || '';
    document.getElementById('rtActive').checked = !!d.is_active;
    document.getElementById('rtSwitchWrap').style.display = 'none';
    document.getElementById('rtTestMsg').textContent = '';
    $('#modalRouter').modal('show');
  };

  window.toggleAdminRouterSelect = function () {
    const isSuper = document.getElementById('admLevel').value === 'super';
    document.getElementById('admRouterWrap').style.display = isSuper ? 'none' : '';
  };

  window.openAdminModal = function () {
    document.getElementById('admModalTitle').textContent = '➕ Tambah Akun Admin Baru';
    document.getElementById('admId').value = '0';
    document.getElementById('admUser').value = '';
    document.getElementById('admPass').value = '';
    document.getElementById('admPass').required = true;
    document.getElementById('admPassHint').textContent = '(wajib, min. 6 karakter)';
    document.getElementById('admPhone').value = '';
    document.getElementById('admLevel').value = 'router';
    document.getElementById('admRouterId').value = '0';
    document.getElementById('admActive').checked = true;
    toggleAdminRouterSelect();
    $('#modalAdmin').modal('show');
  };

  window.editAdmin = function (a) {
    document.getElementById('admModalTitle').textContent = '✏️ Edit Admin: ' + (a.username || '');
    document.getElementById('admId').value = String(a.id || 0);
    document.getElementById('admUser').value = a.username || '';
    document.getElementById('admPass').value = '';
    document.getElementById('admPass').required = false;
    document.getElementById('admPassHint').textContent = '(kosongkan jika tidak ganti password)';
    document.getElementById('admPhone').value = a.phone || '';
    document.getElementById('admLevel').value = a.is_superadmin ? 'super' : 'router';
    document.getElementById('admRouterId').value = String(a.router_id || 0);
    document.getElementById('admActive').checked = !!a.is_active;
    toggleAdminRouterSelect();
    $('#modalAdmin').modal('show');
  };

  async function doTest(payload, btn, msgEl) {
    const old = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '⏳...'; }
    if (msgEl) { msgEl.style.color = '#64748b'; msgEl.textContent = 'Menguji koneksi MikroTik...'; }
    try {
      const fd = new URLSearchParams();
      fd.append('ajax', 'test_router');
      fd.append('csrf', CSRF);
      Object.entries(payload).forEach(([k, v]) => fd.append(k, String(v ?? '')));
      const res = await fetch(API, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: fd.toString(), cache: 'no-store' });
      const d   = await res.json();
      if (msgEl) {
        msgEl.style.color = d.ok ? '#16a34a' : '#dc2626';
        msgEl.textContent = (d.ok ? '✅ ' : '❌ ') + (d.message || '');
      }
      if (window.Swal) {
        Swal.fire({ toast: true, position: 'top-end', icon: d.ok ? 'success' : 'error', title: d.message || '', showConfirmButton: false, timer: 3200 });
      }
    } catch (e) {
      if (msgEl) { msgEl.style.color = '#dc2626'; msgEl.textContent = '❌ Gagal tes koneksi.'; }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = old; }
    }
  }

  window.testRouterConn = function (rid, btn) { doTest({ router_id: rid }, btn, null); };
  window.testRouterForm = function (btn) {
    doTest({
      router_id: document.getElementById('rtId').value,
      host:      document.getElementById('rtHost').value,
      port:      document.getElementById('rtPort').value,
      username:  document.getElementById('rtUser').value,
      password:  document.getElementById('rtPass').value
    }, btn, document.getElementById('rtTestMsg'));
  };
})();
</script>`;

  res.html(renderLayout(req, { pageTitle: 'Multi-Router & Admin', content }));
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
