'use strict';

/**
 * Backup & Restore Database + MikroTik TXT (mikrotik.sqlite) + Private GitHub Storage Sync UI
 * Full parity with simple/app/admin/dashboard/backup.php + cron_backup.php + sync_storage.php.
 *
 * Routes:
 *  - ALL /simple/admin/backup
 *  - ALL /cron_backup.php
 *  - ALL /sync_storage.php
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const store = require('../lib/db');
const renderLayout = require('../views/layout');
const { requireAdmin } = require('./auth');
const bkp = require('../lib/backupEngine');
const { e, formatBytes, nowDateTime } = require('../lib/utils');

function isSuperAdminReq(req) {
  return Number(req.session.is_superadmin || 0) === 1;
}

function isSyncOwnerAllowed(req, syncCfg) {
  if (!isSuperAdminReq(req)) return false;
  const ownerUid = Number(syncCfg.sync_owner_uid || 0);
  const ownerUser = String(syncCfg.sync_owner_user || '').trim().toLowerCase();
  const curUid = Number(req.session.user_id || 0);
  const curUser = String(req.session.username || '').trim().toLowerCase();
  if (ownerUid > 0 && curUid > 0 && ownerUid !== curUid) return false;
  if (ownerUser && curUser && ownerUser !== curUser) return false;
  return true;
}

function timingSafeStrEq(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || sa.length !== sb.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(sa), Buffer.from(sb));
  } catch {
    return false;
  }
}

/* ==================== HTTP CRON ENDPOINTS ==================== */

async function handleCronBackup(req, res) {
  const cfg = bkp.backupGetConfig();
  const sentKey = String(req.query.key || req.body?.key || req.headers['x-backup-key'] || '').trim();
  if (!timingSafeStrEq(sentKey, cfg.backup_cron_key)) {
    return res.json({ ok: false, message: 'Akses ditolak: kunci cron tidak valid.' }, 403);
  }
  const force = String(req.query.force || req.body?.force || '0') === '1';
  const source = String(req.query.src || 'mikrotik_scheduler').trim() || 'mikrotik_scheduler';
  try {
    const out = await bkp.backupRunScheduledIfDue(source, force);
    return res.json({
      ok: true,
      ran: Boolean(out.ran),
      reason: out.reason || '',
      time: `${nowDateTime()} WIB`,
      filename: out.result?.archive?.filename || '',
      size: out.result?.archive?.size || 0,
      mt_txt: out.result?.mt_txt || {},
      mikrotik: out.result?.mikrotik || {},
      github: out.result?.github || {},
    });
  } catch (err) {
    return res.json({ ok: false, message: err.message }, 500);
  }
}

async function handleSyncStorage(req, res) {
  const syncCfg = bkp.storageSyncGetConfig();
  const sentKey = String(req.query.key || req.body?.key || req.headers['x-sync-key'] || '').trim();
  if (!timingSafeStrEq(sentKey, syncCfg.sync_cron_key)) {
    return res.text('Not Found', 404);
  }
  const force = String(req.query.force || req.body?.force || '0') === '1';
  const source = String(req.query.src || 'server_http').trim() || 'server_http';
  try {
    const out = await bkp.storageSyncRunIfChanged(source, force);
    return res.json(out);
  } catch (err) {
    return res.json({ ok: false, message: err.message }, 500);
  }
}

/* ==================== MAIN ADMIN BACKUP PAGE ==================== */

async function handleAdminBackup(req, res) {
  const ajax = String(req.query.ajax || req.body?.ajax || '').trim();
  if (!requireAdmin(req, res, Boolean(ajax) || req.method === 'POST')) return;

  if (!isSuperAdminReq(req)) {
    if (ajax) return res.json({ ok: false, message: 'Hanya Super Admin yang dapat mengelola Backup & Restore Database.' }, 403);
    return res.html(
      renderLayout(req, {
        pageTitle: 'Backup & Restore',
        content: '<div class="container-fluid py-3"><div class="alert alert-danger">Hanya Super Admin yang dapat mengelola Backup &amp; Restore Database.</div></div>',
      })
    );
  }

  // AJAX ticks & modal loader
  if (ajax === 'auto_tick') {
    try {
      const r = await bkp.backupRunScheduledIfDue('auto_web', false);
      return res.json(r);
    } catch (err) {
      return res.json({ ok: false, ran: false, error: err.message });
    }
  }
  if (ajax === 'sync_tick') {
    try {
      const r = await bkp.storageSyncRunIfChanged('server_web', false);
      return res.json(r);
    } catch (err) {
      return res.json({ ok: false, changed: false, error: err.message });
    }
  }
  if (ajax === 'mt_txt_get') {
    const row = bkp.mtBackupFindById(Number(req.query.id || 0));
    if (!row) return res.json({ ok: false, message: 'Backup TXT tidak ditemukan.' }, 404);
    return res.json({ ok: true, item: row });
  }

  // Individual SQLite file download (app.sqlite / order.sqlite / mikrotik.sqlite)
  if (req.query.download_storage) {
    try {
      const base = path.basename(String(req.query.download_storage).trim());
      if (!/^[A-Za-z0-9._\-]+\.sqlite$/.test(base)) throw new Error('Nama file database tidak valid.');
      const full = path.join(bkp.STORAGE_DIR, base);
      if (!fs.existsSync(full)) throw new Error(`File database ${base} tidak ditemukan.`);
      const bin = bkp.snapshotSqliteBinary(full);
      return res.download(bin, base, 'application/x-sqlite3');
    } catch (err) {
      req.session.backup_flash = { type: 'danger', msg: err.message };
      return res.redirect('/simple/admin/backup');
    }
  }

  // Download MikroTik TXT from storage/mikrotik.sqlite
  if (req.query.download_mt_txt) {
    try {
      const row = bkp.mtBackupFindById(Number(req.query.download_mt_txt));
      if (!row) throw new Error('Backup MikroTik TXT tidak ditemukan.');
      const fname = String(row.filename || 'mikrotik.txt').replace(/[^A-Za-z0-9._\-]/g, '_') || 'mikrotik.txt';
      return res.download(Buffer.from(String(row.content || ''), 'utf8'), fname, 'text/plain; charset=utf-8');
    } catch (err) {
      req.session.backup_flash = { type: 'danger', msg: err.message };
      return res.redirect('/simple/admin/backup');
    }
  }

  // Download ZIP archive (live or saved)
  if (req.query.download) {
    const target = String(req.query.download).trim();
    try {
      let fullPath = '';
      let dlName = '';
      if (target === 'live') {
        const cfg = bkp.backupGetConfig();
        const arc = bkp.createBackupArchive('doitwifi-backup', cfg.backup_mt_folder);
        bkp.pruneLocalArchives(Number(cfg.backup_retain_local || 14));
        fullPath = arc.path;
        dlName = arc.filename;
      } else {
        const base = path.basename(target);
        if (!/^[A-Za-z0-9._\-]+\.(zip|sqlite)$/.test(base)) throw new Error('Nama file backup tidak valid.');
        fullPath = path.join(bkp.BACKUP_DIR, base);
        dlName = base;
      }
      if (!fs.existsSync(fullPath)) throw new Error('File backup tidak ditemukan.');
      return res.download(fullPath, dlName, dlName.endsWith('.zip') ? 'application/zip' : 'application/x-sqlite3');
    } catch (err) {
      req.session.backup_flash = { type: 'danger', msg: err.message };
      return res.redirect('/simple/admin/backup');
    }
  }

  const csrfToken = req.ensureCsrf('csrf_backup');

  // POST actions
  if (req.method === 'POST') {
    const act = String(req.body.action || req.body.act || '').trim();
    const sentCsrf = String(req.body.csrf || '');
    try {
      if (!req.verifyCsrf(sentCsrf, 'csrf_backup')) {
        throw new Error('Token keamanan tidak valid. Muat ulang halaman lalu coba lagi.');
      }

      const cfg = bkp.backupGetConfig();

      if (act === 'save_settings') {
        const pairs = {
          backup_auto_enabled: req.body.backup_auto_enabled ? '1' : '0',
          backup_schedule_time: /^\d{2}:\d{2}$/.test(String(req.body.backup_schedule_time || ''))
            ? String(req.body.backup_schedule_time)
            : '00:00',
          backup_retain_local: String(Math.max(1, Math.min(180, Number(req.body.backup_retain_local || 14)))),
          backup_retain_mikrotik: String(Math.max(1, Math.min(60, Number(req.body.backup_retain_mikrotik || 7)))),
          backup_mt_enabled: req.body.backup_mt_enabled ? '1' : '0',
          backup_mt_folder: bkp.sanitizeFolder(req.body.backup_mt_folder, 'doitwifi.backups'),
          backup_mt_ftp_host: String(req.body.backup_mt_ftp_host || '').trim(),
          backup_mt_ftp_port: String(Math.max(1, Math.min(65535, Number(req.body.backup_mt_ftp_port || 21)))),
          backup_mt_ftp_user: String(req.body.backup_mt_ftp_user || '').trim(),
          backup_tg_notify: req.body.backup_tg_notify ? '1' : '0',
        };
        if (String(req.body.backup_mt_ftp_pass || '') !== '') {
          pairs.backup_mt_ftp_pass = String(req.body.backup_mt_ftp_pass);
        }
        bkp.backupSaveSettings(pairs);
        req.session.backup_flash = { type: 'success', msg: 'Pengaturan Auto-Backup Harian (00:00 WIB) berhasil disimpan.' };
      } else if (act === 'run_backup') {
        const r = await bkp.backupExecuteFull('manual');
        const parts = [`Arsip lokal: ${r.archive.filename} (${formatBytes(r.archive.size)})`];
        parts.push(`MikroTik DB: ${r.mt_txt.ok ? '✅' : '⚠️'} ${r.mt_txt.msg}`);
        if (cfg.backup_mt_enabled === '1') parts.push(`FTP MT: ${r.mikrotik.ok ? '✅' : '❌'} ${r.mikrotik.msg}`);
        parts.push(`GitHub Private: ${r.github.ok ? '✅' : '—'} ${r.github.msg}`);
        req.session.backup_flash = { type: 'success', msg: parts.join(' · ') };
      } else if (act === 'restore_upload') {
        const f = req.files?.backup_file || Object.values(req.files || {})[0];
        if (!f || !f.buffer || f.buffer.length < 100) throw new Error('Pilih file .zip, .dwenc, atau .sqlite yang valid.');
        const r = bkp.restoreFromBuffer(f.buffer, f.filename || 'backup.zip');
        req.session.backup_flash = {
          type: 'success',
          msg: `Restore berhasil! Database dipulihkan: ${r.restored.join(', ')} · Pengaman: ${r.safety_backup}`,
        };
      } else if (act === 'restore_local') {
        const base = path.basename(String(req.body.filename || ''));
        if (!/^[A-Za-z0-9._\-]+\.(zip|sqlite)$/.test(base)) throw new Error('Nama arsip tidak valid.');
        const full = path.join(bkp.BACKUP_DIR, base);
        if (!fs.existsSync(full)) throw new Error('File arsip lokal tidak ditemukan.');
        const r = bkp.restoreFromBuffer(fs.readFileSync(full), base);
        req.session.backup_flash = {
          type: 'success',
          msg: `Restore dari ${base} berhasil! (${r.restored.join(', ')}) · Pengaman: ${r.safety_backup}`,
        };
      } else if (act === 'upload_mt_local') {
        const base = path.basename(String(req.body.filename || ''));
        if (!/^[A-Za-z0-9._\-]+\.(zip|sqlite)$/.test(base)) throw new Error('Nama arsip tidak valid.');
        const r = await bkp.uploadArchiveToMikrotik(path.join(bkp.BACKUP_DIR, base), cfg);
        req.session.backup_flash = { type: r.ok ? 'success' : 'danger', msg: r.msg };
      } else if (act === 'delete_local') {
        const base = path.basename(String(req.body.filename || ''));
        if (!/^[A-Za-z0-9._\-]+\.(zip|sqlite)$/.test(base)) throw new Error('Nama arsip tidak valid.');
        const full = path.join(bkp.BACKUP_DIR, base);
        if (fs.existsSync(full)) fs.unlinkSync(full);
        req.session.backup_flash = { type: 'success', msg: `Arsip lokal ${base} dihapus.` };
      } else if (act === 'test_mt') {
        const r = await bkp.testMikrotikFtp(cfg);
        req.session.backup_flash = { type: r.ok ? 'success' : 'danger', msg: r.msg };
      } else if (act === 'install_mt_scheduler') {
        const cronUrl = `${req.origin}/cron_backup.php?key=${encodeURIComponent(cfg.backup_cron_key)}&force=1`;
        const r = await bkp.installMikrotikBackupScheduler(cronUrl, cfg.backup_schedule_time);
        req.session.backup_flash = { type: r.ok ? 'success' : 'danger', msg: r.msg };
      } else if (act === 'mt_txt_capture') {
        const router = store.resolveActiveRouter(req);
        const r = await bkp.mtBackupCaptureFromRouter('manual', cfg, router);
        // Also trigger private GitHub sync automatically after capturing mikrotik.sqlite
        bkp.storageSyncRunIfChanged('mt_txt_capture', false).catch(() => {});
        req.session.backup_flash = { type: r.ok ? 'success' : 'danger', msg: r.msg };
      } else if (act === 'mt_txt_upload') {
        const f = req.files?.mt_txt_file || Object.values(req.files || {})[0];
        if (!f || !f.buffer || !f.buffer.length) throw new Error('Pilih file .txt atau .rsc yang valid.');
        const orig = String(f.filename || 'mikrotik.txt');
        const ext = path.extname(orig).slice(1).toLowerCase();
        if (!['txt', 'rsc', 'cfg'].includes(ext)) throw new Error('Format file harus .txt, .rsc, atau .cfg.');
        const txt = f.buffer.toString('utf8');
        if (!txt.trim()) throw new Error('Isi file backup MikroTik kosong.');
        const router = store.resolveActiveRouter(req);
        const saved = bkp.mtBackupSaveRecord({
          router_id: Number(router.id || 1),
          router_name: String(router.name || router.hotspot_dns || 'MikroTik').replace(/@/g, ''),
          router_host: String(router.host || ''),
          filename: orig,
          content: txt,
          source: 'upload',
          notes: String(req.body.mt_txt_notes || 'Upload manual').trim(),
        });
        req.session.backup_flash = {
          type: 'success',
          msg: `File ${saved.filename} (${formatBytes(saved.size_bytes)}) tersimpan ke storage/mikrotik.sqlite.`,
        };
      } else if (act === 'mt_txt_save') {
        const id = Number(req.body.mt_txt_id || 0);
        const fname = String(req.body.mt_txt_filename || 'mikrotik.txt').trim();
        const cnt = String(req.body.mt_txt_content || '');
        const notes = String(req.body.mt_txt_notes || '').trim();
        if (id <= 0 || !cnt.trim()) throw new Error('ID atau isi teks backup tidak boleh kosong.');
        bkp.mtBackupUpdateContent(id, fname, cnt, notes);
        req.session.backup_flash = { type: 'success', msg: `Perubahan ${fname} disimpan ke storage/mikrotik.sqlite.` };
      } else if (act === 'mt_txt_delete') {
        const id = Number(req.body.mt_txt_id || 0);
        bkp.mtBackupDelete(id);
        req.session.backup_flash = { type: 'success', msg: `Entri backup MikroTik #${id} dihapus.` };
      } else if (act === 'save_sync') {
        const syncCfg = bkp.storageSyncGetConfig();
        if (!isSyncOwnerAllowed(req, syncCfg)) {
          throw new Error('Hanya Super Admin pemilik yang dapat mengubah konfigurasi Private Storage Sync.');
        }
        const repoNorm = bkp.normalizeRepo(req.body.sync_gh_repo) || bkp.DEFAULT_PRIVATE_REPO;
        const pairs = {
          sync_enabled: req.body.sync_enabled ? '1' : '0',
          sync_gh_repo: repoNorm,
          sync_gh_branch: String(req.body.sync_gh_branch || 'main').replace(/[^A-Za-z0-9._\-/]/g, '') || 'main',
          sync_gh_path: bkp.sanitizeFolder(req.body.sync_gh_path, 'doitwifi.backups'),
          sync_encrypt: req.body.sync_encrypt ? '1' : '0',
          sync_mt_on_change: req.body.sync_mt_on_change ? '1' : '0',
          sync_daily_only: req.body.sync_daily_only ? '1' : '0',
          sync_min_interval: String(Math.max(15, Math.min(3600, Number(req.body.sync_min_interval || 60)))),
          sync_owner_uid: String(Number(req.session.user_id || 0)),
          sync_owner_user: String(req.session.username || ''),
        };
        const newTok = String(req.body.sync_gh_token || '').trim();
        if (newTok) pairs.sync_gh_token = newTok;
        const newKey = String(req.body.sync_enc_key || '').trim();
        if (newKey.length >= 16) pairs.sync_enc_key = newKey;
        bkp.backupSaveSettings(pairs);
        req.session.backup_flash = {
          type: 'success',
          msg: `Pengaturan Auto-Upload Privat ke ${repoNorm} berhasil disimpan (pemilik: ${pairs.sync_owner_user}).`,
        };
      } else if (act === 'sync_check_repo') {
        const r = await bkp.ensurePrivateRepo(bkp.storageSyncGetConfig(), true);
        req.session.backup_flash = { type: r.ok ? 'success' : 'danger', msg: r.msg };
      } else if (act === 'sync_now') {
        const r = await bkp.storageSyncRunIfChanged('manual', true);
        req.session.backup_flash = { type: r.ok ? 'success' : 'danger', msg: r.message || r.reason || 'Selesai.' };
      } else if (act === 'sync_download_private') {
        const syncCfg = bkp.storageSyncGetConfig();
        if (!isSyncOwnerAllowed(req, syncCfg)) throw new Error('Akses ditolak: hanya pengupload pemilik.');
        const dl = await bkp.downloadFromPrivateGithub(syncCfg);
        const stamp = nowDateTime().replace(/[- :]/g, '').slice(0, 14);
        return res.download(dl.buffer, `doitwifi-private-storage-${stamp}.zip`, 'application/zip');
      } else if (act === 'sync_pull_restore') {
        const syncCfg = bkp.storageSyncGetConfig();
        if (!isSyncOwnerAllowed(req, syncCfg)) throw new Error('Akses ditolak: hanya pengupload pemilik.');
        const dl = await bkp.downloadFromPrivateGithub(syncCfg);
        const r = bkp.restoreFromBuffer(dl.buffer, 'private-storage.zip');
        req.session.backup_flash = {
          type: 'success',
          msg: `Restore dari Private Cloud (${syncCfg.sync_gh_repo}) berhasil! (${r.restored.join(', ')}) · Pengaman: ${r.safety_backup}`,
        };
      } else if (act === 'sync_install_mt_scheduler') {
        const syncCfg = bkp.storageSyncGetConfig();
        const syncUrl = `${req.origin}/sync_storage.php?key=${encodeURIComponent(syncCfg.sync_cron_key)}`;
        const r = await bkp.installMikrotikBackupScheduler(
          syncUrl,
          '00:05',
          'doitwifi-storage-sync',
          'DOiTWiFi Auto-Upload Privat storage/ ke GitHub'
        );
        req.session.backup_flash = { type: r.ok ? 'success' : 'danger', msg: r.msg };
      } else {
        throw new Error('Aksi tidak dikenal.');
      }
    } catch (err) {
      req.session.backup_flash = { type: 'danger', msg: err.message };
    }
    return res.redirect('/simple/admin/backup');
  }

  // Render full PHP-parity Backup & Restore page
  const flash = req.popFlash('backup_flash');
  const cfg = bkp.backupGetConfig();
  const syncCfg = bkp.storageSyncGetConfig();
  const syncIsOwner = isSyncOwnerAllowed(req, syncCfg);
  const dbs = bkp.listDatabases();
  const mtTxtList = bkp.mtBackupList(20);
  const localArcs = bkp.listLocalArchives();
  const logs = bkp.backupListLogs(12);
  const mtCreds = bkp.resolveMikrotikFtpCreds(cfg);
  const mtFiles = await bkp.listMikrotikBackupFiles(cfg);
  const totalDbBytes = dbs.reduce((s, d) => s + Number(d.size || 0), 0);
  const cronUrl = `${req.origin}/cron_backup.php?key=${encodeURIComponent(cfg.backup_cron_key)}&force=1`;
  const syncUrl = `${req.origin}/sync_storage.php?key=${encodeURIComponent(syncCfg.sync_cron_key)}`;

  const dbRows = dbs
    .map(
      (d) => `<tr>
      <td><b style="font-family:monospace;">${e(d.name)}</b><small class="d-block text-muted">${e(d.modified)} WIB</small></td>
      <td class="text-nowrap">${formatBytes(d.size)}</td>
      <td class="text-right text-nowrap">
        <a href="/simple/admin/backup?download_storage=${encodeURIComponent(d.name)}" class="btn btn-outline-primary btn-sm py-0 px-2 font-weight-bold">⬇️ Download</a>
      </td>
    </tr>`
    )
    .join('');

  const mtTxtRows = mtTxtList.length
    ? mtTxtList
        .map(
          (mtb) => `<tr>
        <td><b style="word-break:break-all;">${e(mtb.filename)}</b><small class="d-block text-muted">${e(mtb.router_name)} · ${e(mtb.created_at)} WIB (${e(mtb.source)})</small></td>
        <td class="text-nowrap">${formatBytes(mtb.size_bytes)}</td>
        <td class="text-right text-nowrap">
          <a href="/simple/admin/backup?download_mt_txt=${mtb.id}" class="btn btn-outline-primary btn-sm py-0 px-2" title="Download .txt">⬇️</a>
          <button type="button" class="btn btn-outline-info btn-sm py-0 px-2" onclick="openMtTxtEditor(${mtb.id})" title="Lihat / Edit">✏️</button>
          <form method="post" class="d-inline" onsubmit="return confirm('Hapus backup TXT ${e(mtb.filename)}?');">
            <input type="hidden" name="csrf" value="${e(csrfToken)}"><input type="hidden" name="action" value="mt_txt_delete"><input type="hidden" name="mt_txt_id" value="${mtb.id}">
            <button type="submit" class="btn btn-outline-danger btn-sm py-0 px-2" title="Hapus">🗑️</button>
          </form>
        </td>
      </tr>`
        )
        .join('')
    : '<tr><td colspan="3" class="text-center text-muted py-3">Belum ada backup MikroTik .txt di <code>mikrotik.sqlite</code>. Klik tombol <b>🛰️ Backup MikroTik (.txt)</b> di atas.</td></tr>';

  const localArcRows = localArcs.length
    ? localArcs
        .slice(0, 12)
        .map(
          (arc) => `<tr>
        <td><div class="font-weight-bold" style="word-break:break-all;">${e(arc.filename)}</div><small class="text-muted">${e(arc.modified)} WIB</small></td>
        <td class="text-nowrap">${formatBytes(arc.size)}</td>
        <td class="text-right text-nowrap">
          <a href="/simple/admin/backup?download=${encodeURIComponent(arc.filename)}" class="btn btn-outline-primary btn-sm py-0 px-2" title="Download">⬇️</a>
          <form method="post" class="d-inline">
            <input type="hidden" name="csrf" value="${e(csrfToken)}"><input type="hidden" name="action" value="upload_mt_local"><input type="hidden" name="filename" value="${e(arc.filename)}">
            <button type="submit" class="btn btn-outline-info btn-sm py-0 px-2" title="Upload ke MikroTik">🛰️</button>
          </form>
          <form method="post" class="d-inline" onsubmit="return confirm('Restore database dari ${e(arc.filename)}?');">
            <input type="hidden" name="csrf" value="${e(csrfToken)}"><input type="hidden" name="action" value="restore_local"><input type="hidden" name="filename" value="${e(arc.filename)}">
            <button type="submit" class="btn btn-outline-warning btn-sm py-0 px-2" title="Restore">♻️</button>
          </form>
          <form method="post" class="d-inline" onsubmit="return confirm('Hapus arsip lokal ${e(arc.filename)}?');">
            <input type="hidden" name="csrf" value="${e(csrfToken)}"><input type="hidden" name="action" value="delete_local"><input type="hidden" name="filename" value="${e(arc.filename)}">
            <button type="submit" class="btn btn-outline-danger btn-sm py-0 px-2" title="Hapus">🗑️</button>
          </form>
        </td>
      </tr>`
        )
        .join('')
    : '<tr><td colspan="3" class="text-center text-muted py-3">Belum ada arsip backup lokal.</td></tr>';

  const mtFileRows = mtFiles.length
    ? mtFiles
        .slice(0, 10)
        .map(
          (mf) => `<tr><td style="font-family:monospace;font-size:11.5px;">${e(mf.name)}</td><td class="text-nowrap">${formatBytes(mf.size)}</td><td class="text-nowrap text-muted">${e(mf.time || '-')}</td></tr>`
        )
        .join('')
    : `<tr><td colspan="3" class="text-center text-muted py-3">Belum ada file backup di folder <code>${e(cfg.backup_mt_folder)}/</code> MikroTik.</td></tr>`;

  const logRows = logs.length
    ? logs
        .map(
          (lg) => `<tr>
        <td class="text-nowrap">${e(lg.created_at)}</td>
        <td><span class="badge badge-secondary">${e(String(lg.trigger_source || '').toUpperCase())}</span></td>
        <td class="text-nowrap"><b>${e(lg.filename)}</b><small class="text-muted d-block">${formatBytes(lg.size_bytes)}</small></td>
        <td><span class="badge badge-${Number(lg.mikrotik_ok) === 1 ? 'success' : 'light'}">${Number(lg.mikrotik_ok) === 1 ? '✅ Sukses' : '—'}</span><small class="d-block text-muted">${e(lg.mikrotik_msg || '')}</small></td>
        <td><span class="badge badge-${Number(lg.email_ok) === 1 ? 'success' : 'light'}">${Number(lg.email_ok) === 1 ? '✅ Sukses' : '—'}</span><small class="d-block text-muted">${e(lg.email_msg || '')}</small></td>
      </tr>`
        )
        .join('')
    : '<tr><td colspan="5" class="text-center text-muted py-3">Belum ada riwayat backup.</td></tr>';

  const extraHead = `
.bkp-wrap { max-width: 1180px; margin: 0 auto; padding: 14px; }
.bkp-hero { background: linear-gradient(130deg, #0f172a 0%, #1d4ed8 58%, #0284c7 100%); color: #fff; border-radius: 16px; padding: 20px 22px; margin-bottom: 18px; box-shadow: 0 12px 26px rgba(15, 23, 42, .22); display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 14px; }
.bkp-hero h4 { margin: 0; font-weight: 800; font-size: 20px; }
.bkp-hero p { margin: 4px 0 0; font-size: 13px; color: rgba(255,255,255,.88); }
.bkp-hero-btns { display: flex; flex-wrap: wrap; gap: 8px; }
.bkp-kpi { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin-bottom: 18px; }
@media (max-width: 900px) { .bkp-kpi { grid-template-columns: repeat(2, 1fr); } }
.bkp-kpi-card { background: var(--th-card, #fff); border: 1px solid var(--th-border, #e2e8f0); border-radius: 14px; padding: 14px 16px; box-shadow: var(--th-shadow, 0 4px 14px rgba(15,23,42,.05)); }
.bkp-kpi-lbl { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .4px; color: var(--th-muted, #64748b); }
.bkp-kpi-val { font-size: 16.5px; font-weight: 800; margin-top: 4px; color: var(--th-text, #0f172a); }
.bkp-kpi-sub { font-size: 11.5px; color: var(--th-muted, #64748b); margin-top: 2px; word-break: break-word; }
.bkp-card { background: var(--th-card, #fff); border: 1px solid var(--th-border, #e2e8f0); border-radius: 16px; padding: 18px 20px; margin-bottom: 16px; box-shadow: var(--th-shadow, 0 4px 14px rgba(15,23,42,.05)); }
.bkp-card h6 { font-weight: 800; margin: 0 0 12px; font-size: 15px; color: var(--th-text, #0f172a); }
.bkp-drop { border: 2px dashed var(--th-border, #cbd5e1); border-radius: 13px; padding: 16px; background: var(--th-card2, #f8fafc); }
.bkp-code { font-family: ui-monospace, Consolas, monospace; font-size: 12px; background: var(--th-card2, #f8fafc); color: var(--th-text, #0f172a); border: 1px solid var(--th-border, #e2e8f0); border-radius: 9px; padding: 8px 10px; word-break: break-all; }
.bkp-sec-title { font-size: 12px; font-weight: 800; text-transform: uppercase; letter-spacing: .5px; color: var(--th-accent, #2563eb); margin: 14px 0 8px; padding-bottom: 5px; border-bottom: 1px dashed var(--th-border, #e2e8f0); }`;

  const content = `
<div class="bkp-wrap">
  <div class="bkp-hero">
    <div>
      <h4>💾 Backup &amp; Restore Database + MikroTik</h4>
      <p>Auto-backup setiap ada perubahan database ke <code>${e(syncCfg.sync_gh_repo)}</code> + backup konfigurasi MikroTik (<code>mikrotik.sqlite</code>) tiap pukul <b>${e(cfg.backup_schedule_time)} WIB</b>.</p>
    </div>
    <div class="bkp-hero-btns">
      <a href="/simple/admin/backup?download=live" class="btn btn-light btn-sm font-weight-bold" style="border-radius:10px;padding:8px 13px;">⬇️ Backup &amp; Download (.zip)</a>
      <form method="post" class="d-inline" onsubmit="return confirm('Jalankan backup penuh sekarang (mikrotik.sqlite + ZIP + FTP MikroTik + Upload GitHub Private)?');">
        <input type="hidden" name="csrf" value="${e(csrfToken)}"><input type="hidden" name="action" value="run_backup">
        <button type="submit" class="btn btn-success btn-sm font-weight-bold" style="border-radius:10px;padding:8px 13px;">🚀 Backup &amp; Upload Sekarang</button>
      </form>
    </div>
  </div>

  ${
    flash && flash.msg
      ? `<div class="alert alert-${e(flash.type || 'info')} alert-dismissible fade show" style="border-radius:12px;">${e(flash.msg)}<button type="button" class="close" data-dismiss="alert">&times;</button></div>`
      : ''
  }

  <div class="bkp-kpi">
    <div class="bkp-kpi-card">
      <div class="bkp-kpi-lbl">Database Aktif</div>
      <div class="bkp-kpi-val">${dbs.length} file · ${formatBytes(totalDbBytes)}</div>
      <div class="bkp-kpi-sub">${e(dbs.map((d) => d.name).join(', ') || '-')}</div>
    </div>
    <div class="bkp-kpi-card">
      <div class="bkp-kpi-lbl">Backup MikroTik (00:00)</div>
      <div class="bkp-kpi-val">${cfg.backup_auto_enabled === '1' ? `🟢 ${e(cfg.backup_schedule_time)} WIB` : '⚪ Nonaktif'}</div>
      <div class="bkp-kpi-sub">${mtTxtList.length} arsip di mikrotik.sqlite · Terakhir: ${e(cfg.backup_last_run_at || 'Belum pernah')}</div>
    </div>
    <div class="bkp-kpi-card">
      <div class="bkp-kpi-lbl">GitHub Private Sync</div>
      <div class="bkp-kpi-val">${syncCfg.sync_enabled === '1' && syncCfg.sync_gh_token ? '🟢 Auto-Perubahan' : '🟡 Isi PAT GitHub'}</div>
      <div class="bkp-kpi-sub">${e(syncCfg.sync_gh_repo)}</div>
    </div>
    <div class="bkp-kpi-card">
      <div class="bkp-kpi-lbl">MikroTik FTP Folder</div>
      <div class="bkp-kpi-val">${cfg.backup_mt_enabled === '1' ? `🛰️ ${e(cfg.backup_mt_folder)}` : '⚪ Nonaktif'}</div>
      <div class="bkp-kpi-sub">${e(mtCreds.host || '-')}:${mtCreds.port} · ${mtFiles.length} file</div>
    </div>
  </div>

  <div class="row">
    <!-- KOLOM KIRI -->
    <div class="col-lg-6">
      <div class="bkp-card">
        <div class="d-flex align-items-center justify-content-between mb-2">
          <h6 class="m-0">🗄️ File Database <code>storage/</code></h6>
          <small class="text-muted">${dbs.length} file</small>
        </div>
        <div class="table-responsive">
          <table class="table table-sm mb-0" style="font-size:12.5px;">
            <thead><tr><th>File SQLite</th><th>Ukuran</th><th class="text-right">Aksi</th></tr></thead>
            <tbody>${dbRows}</tbody>
          </table>
        </div>
      </div>

      <div class="bkp-card" style="border-left:4px solid #0ea5e9;">
        <div class="d-flex flex-wrap align-items-center justify-content-between mb-2" style="gap:8px;">
          <div>
            <h6 class="m-0">📄 Backup MikroTik (.txt) → <code>storage/mikrotik.sqlite</code></h6>
            <small class="text-muted">Otomatis tiap jam <b>${e(cfg.backup_schedule_time)} WIB</b> &amp; ikut ter-upload ke GitHub Private.</small>
          </div>
          <form method="post" class="d-inline">
            <input type="hidden" name="csrf" value="${e(csrfToken)}"><input type="hidden" name="action" value="mt_txt_capture">
            <button type="submit" class="btn btn-info btn-sm font-weight-bold" style="border-radius:9px;">🛰️ Backup MikroTik (.txt)</button>
          </form>
        </div>

        <form method="post" enctype="multipart/form-data" class="d-flex flex-wrap align-items-center mb-3 p-2" style="gap:6px;background:var(--th-card2,#f8fafc);border:1px dashed var(--th-border,#cbd5e1);border-radius:10px;">
          <input type="hidden" name="csrf" value="${e(csrfToken)}"><input type="hidden" name="action" value="mt_txt_upload">
          <input type="file" name="mt_txt_file" accept=".txt,.rsc,.cfg" class="form-control-file form-control-sm" style="flex:1;min-width:160px;font-size:12px;" required>
          <button type="submit" class="btn btn-outline-secondary btn-sm py-1 px-2 font-weight-bold">⬆️ Simpan .txt ke DB</button>
        </form>

        <div class="table-responsive">
          <table class="table table-sm mb-0" style="font-size:12.5px;">
            <thead><tr><th>File TXT / Router</th><th>Ukuran</th><th class="text-right">Aksi</th></tr></thead>
            <tbody>${mtTxtRows}</tbody>
          </table>
        </div>
      </div>

      <div class="bkp-card">
        <h6>⬆️ Restore / Upload Database</h6>
        <form method="post" enctype="multipart/form-data" class="bkp-drop" onsubmit="return confirm('Yakin me-restore database dari file ini? Snapshot pengaman (pre-restore) akan dibuat otomatis.');">
          <input type="hidden" name="csrf" value="${e(csrfToken)}"><input type="hidden" name="action" value="restore_upload">
          <div class="form-group mb-2">
            <label class="small font-weight-bold mb-1">Pilih File Backup (<code>.zip</code>, <code>.dwenc</code>, atau <code>.sqlite</code>)</label>
            <input type="file" name="backup_file" accept=".zip,.dwenc,.sqlite,.db,.sqlite3" class="form-control-file" required>
          </div>
          <small class="text-muted d-block mb-3">Validasi <code>PRAGMA integrity_check</code> + salinan pengaman otomatis sebelum menimpa database.</small>
          <button type="submit" class="btn btn-warning btn-sm font-weight-bold" style="border-radius:9px;">♻️ Upload &amp; Restore Database</button>
        </form>
      </div>

      <div class="bkp-card">
        <div class="d-flex align-items-center justify-content-between mb-2">
          <h6 class="m-0">📦 Arsip Backup Lokal (${localArcs.length})</h6>
          <small class="text-muted">Simpan maks. ${Number(cfg.backup_retain_local || 14)} file</small>
        </div>
        <div class="table-responsive">
          <table class="table table-sm mb-0" style="font-size:12.5px;">
            <thead><tr><th>File Arsip</th><th>Ukuran</th><th class="text-right">Aksi</th></tr></thead>
            <tbody>${localArcRows}</tbody>
          </table>
        </div>
      </div>

      <div class="bkp-card">
        <h6>🛰️ File Backup di MikroTik (<code>${e(cfg.backup_mt_folder)}</code>)</h6>
        <div class="table-responsive">
          <table class="table table-sm mb-0" style="font-size:12.5px;">
            <thead><tr><th>Path MikroTik</th><th>Ukuran</th><th>Waktu</th></tr></thead>
            <tbody>${mtFileRows}</tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- KOLOM KANAN -->
    <div class="col-lg-6">
      <div class="bkp-card">
        <h6>⚙️ Pengaturan Auto-Backup Harian (00:00 WIB)</h6>
        <form method="post">
          <input type="hidden" name="csrf" value="${e(csrfToken)}"><input type="hidden" name="action" value="save_settings">
          <div class="form-row">
            <div class="form-group col-md-4"><label class="small font-weight-bold">Jadwal (WIB)</label><input type="time" name="backup_schedule_time" class="form-control form-control-sm" value="${e(cfg.backup_schedule_time)}"></div>
            <div class="form-group col-md-4"><label class="small font-weight-bold">Simpan Lokal</label><input type="number" name="backup_retain_local" class="form-control form-control-sm" min="1" max="180" value="${Number(cfg.backup_retain_local || 14)}"></div>
            <div class="form-group col-md-4"><label class="small font-weight-bold">Simpan MikroTik</label><input type="number" name="backup_retain_mikrotik" class="form-control form-control-sm" min="1" max="60" value="${Number(cfg.backup_retain_mikrotik || 7)}"></div>
          </div>
          <div class="custom-control custom-switch mb-2">
            <input type="checkbox" class="custom-control-input" id="sw-auto" name="backup_auto_enabled" value="1"${cfg.backup_auto_enabled === '1' ? ' checked' : ''}>
            <label class="custom-control-label small font-weight-bold" for="sw-auto">Aktifkan Auto-Backup Harian 00:00 WIB (mikrotik.sqlite + semua DB)</label>
          </div>
          <div class="custom-control custom-switch mb-2">
            <input type="checkbox" class="custom-control-input" id="sw-tg" name="backup_tg_notify" value="1"${cfg.backup_tg_notify === '1' ? ' checked' : ''}>
            <label class="custom-control-label small" for="sw-tg">Kirim laporan status backup ke Telegram Admin</label>
          </div>
          <div class="bkp-sec-title">🛰️ Upload ke MikroTik (FTP)</div>
          <div class="custom-control custom-switch mb-2">
            <input type="checkbox" class="custom-control-input" id="sw-mt" name="backup_mt_enabled" value="1"${cfg.backup_mt_enabled === '1' ? ' checked' : ''}>
            <label class="custom-control-label small font-weight-bold" for="sw-mt">Upload otomatis ke folder MikroTik</label>
          </div>
          <div class="form-row">
            <div class="form-group col-md-8"><label class="small font-weight-bold">Folder MikroTik</label><input type="text" name="backup_mt_folder" class="form-control form-control-sm" value="${e(cfg.backup_mt_folder)}"></div>
            <div class="form-group col-md-4"><label class="small font-weight-bold">Port FTP</label><input type="number" name="backup_mt_ftp_port" class="form-control form-control-sm" value="${Number(cfg.backup_mt_ftp_port || 21)}"></div>
          </div>
          <div class="form-row">
            <div class="form-group col-md-4"><label class="small">Host FTP</label><input type="text" name="backup_mt_ftp_host" class="form-control form-control-sm" value="${e(cfg.backup_mt_ftp_host)}" placeholder="${e(mtCreds.host || 'Auto Router')}"></div>
            <div class="form-group col-md-4"><label class="small">User FTP</label><input type="text" name="backup_mt_ftp_user" class="form-control form-control-sm" value="${e(cfg.backup_mt_ftp_user)}" placeholder="${e(mtCreds.user || 'Auto Router')}"></div>
            <div class="form-group col-md-4"><label class="small">Pass FTP</label><input type="password" name="backup_mt_ftp_pass" class="form-control form-control-sm" placeholder="${cfg.backup_mt_ftp_pass ? '••••••••' : 'Auto Router'}"></div>
          </div>
          <button type="submit" class="btn btn-primary btn-sm font-weight-bold" style="border-radius:9px;">💾 Simpan Pengaturan</button>
        </form>
        <hr class="my-3">
        <div class="d-flex flex-wrap" style="gap:8px;">
          <form method="post" class="d-inline"><input type="hidden" name="csrf" value="${e(csrfToken)}"><input type="hidden" name="action" value="test_mt"><button type="submit" class="btn btn-outline-info btn-sm" style="border-radius:9px;">🧪 Tes FTP MikroTik</button></form>
          <form method="post" class="d-inline" onsubmit="return confirm('Pasang /system/scheduler di MikroTik pukul ${e(cfg.backup_schedule_time)} WIB?');"><input type="hidden" name="csrf" value="${e(csrfToken)}"><input type="hidden" name="action" value="install_mt_scheduler"><button type="submit" class="btn btn-outline-warning btn-sm font-weight-bold" style="border-radius:9px;">⏰ Pasang Scheduler ${e(cfg.backup_schedule_time)} di MikroTik</button></form>
        </div>
      </div>

      <div class="bkp-card">
        <h6>⏰ Daemon &amp; URL Pemicu Harian (00:00 WIB)</h6>
        <p class="small text-muted mb-2">Container Node.js sudah memiliki <b>scheduler internal otomatis</b> (cek perubahan DB tiap 30 detik &amp; backup penuh <code>mikrotik.sqlite</code> tiap jam 00:00 WIB). URL di bawah opsional untuk cadangan MikroTik Scheduler:</p>
        <div class="small font-weight-bold mb-1">URL Cron Backup Penuh (00:00 WIB):</div>
        <div class="bkp-code mb-2">${e(cronUrl)}</div>
        <div class="small font-weight-bold mb-1">URL Sync Privat storage/ (404 tanpa kunci):</div>
        <div class="bkp-code">${e(syncUrl)}</div>
      </div>
    </div>
  </div>

  <!-- AUTO-UPLOAD PRIVAT STORAGE KE GITHUB (Pnote79/doitwifi-storage-private) -->
  <div class="bkp-card" style="border-left:4px solid #7c3aed;">
    <div class="d-flex flex-wrap align-items-center justify-content-between mb-2" style="gap:8px;">
      <div>
        <h6 class="m-0">🔒 Server Auto-Upload Privat <code>storage/</code> → GitHub Private (Deteksi Perubahan Otomatis)</h6>
        <small class="text-muted">Otomatis unggah <code>app.sqlite</code>, <code>order.sqlite</code> &amp; <code>mikrotik.sqlite</code> setiap ada perubahan · Enkripsi <b>AES-256-GCM</b> (<code>DWENC1</code>) · Wajib Repo Private.</small>
      </div>
      <span class="badge badge-${syncCfg.sync_enabled === '1' ? 'success' : 'secondary'}" style="font-size:11.5px;padding:6px 10px;">
        ${syncCfg.sync_enabled === '1' ? '🟢 Auto-Sync Aktif' : '⚪ Nonaktif'}
      </span>
    </div>

    ${
      syncCfg.sync_last_at
        ? `<div class="alert alert-light border py-2 px-3 mb-3" style="font-size:12px;border-radius:10px;">
             <b>Sync Terakhir:</b> ${e(syncCfg.sync_last_at)} WIB · <b>Hash:</b> <code>${e(syncCfg.sync_last_hash.slice(0, 12) || '-')}</code> · <b>Ukuran:</b> ${formatBytes(syncCfg.sync_last_size)}
             <div class="text-muted mt-1">${e(syncCfg.sync_last_status)}</div>
           </div>`
        : ''
    }

    <form method="post">
      <input type="hidden" name="csrf" value="${e(csrfToken)}"><input type="hidden" name="action" value="save_sync">
      <div class="custom-control custom-switch mb-2">
        <input type="checkbox" class="custom-control-input" id="sw-sync-en" name="sync_enabled" value="1"${syncCfg.sync_enabled === '1' ? ' checked' : ''}>
        <label class="custom-control-label small font-weight-bold" for="sw-sync-en">Aktifkan Upload Otomatis ke GitHub Private setiap ada perubahan database</label>
      </div>

      <div class="form-row">
        <div class="form-group col-md-5"><label class="small font-weight-bold">GitHub Private Repo (<code>owner/repo</code>)</label><input type="text" name="sync_gh_repo" class="form-control form-control-sm" value="${e(syncCfg.sync_gh_repo)}" placeholder="Pnote79/doitwifi-storage-private"></div>
        <div class="form-group col-md-2"><label class="small font-weight-bold">Branch</label><input type="text" name="sync_gh_branch" class="form-control form-control-sm" value="${e(syncCfg.sync_gh_branch)}"></div>
        <div class="form-group col-md-3"><label class="small font-weight-bold">GitHub Token (PAT)</label><input type="password" name="sync_gh_token" class="form-control form-control-sm" placeholder="${syncCfg.sync_gh_token ? '•••••••• (PAT tersimpan)' : 'ghp_xxxx / github_pat_xxxx'}"></div>
        <div class="form-group col-md-2"><label class="small font-weight-bold">Folder Arsip</label><input type="text" name="sync_gh_path" class="form-control form-control-sm" value="${e(syncCfg.sync_gh_path)}"></div>
      </div>

      <div class="form-row">
        <div class="form-group col-md-8"><label class="small font-weight-bold">Kunci Enkripsi Privat AES-256-GCM</label><input type="text" name="sync_enc_key" class="form-control form-control-sm" style="font-family:monospace;font-size:11.5px;" value="${e(syncIsOwner ? syncCfg.sync_enc_key : '•••••••• (khusus pemilik)')}"${syncIsOwner ? '' : ' readonly'}></div>
        <div class="form-group col-md-4"><label class="small font-weight-bold">Jeda Minimal Cek (detik)</label><input type="number" name="sync_min_interval" class="form-control form-control-sm" min="15" max="3600" value="${Number(syncCfg.sync_min_interval || 60)}"></div>
      </div>

      <div class="custom-control custom-switch mb-1">
        <input type="checkbox" class="custom-control-input" id="sw-sync-daily" name="sync_daily_only" value="1"${syncCfg.sync_daily_only === '1' ? ' checked' : ''}>
        <label class="custom-control-label small" for="sw-sync-daily">Batasi hanya 1× sehari (matikan agar otomatis upload <b>setiap ada perubahan database</b>)</label>
      </div>
      <div class="custom-control custom-switch mb-1">
        <input type="checkbox" class="custom-control-input" id="sw-sync-enc" name="sync_encrypt" value="1"${syncCfg.sync_encrypt === '1' ? ' checked' : ''}>
        <label class="custom-control-label small" for="sw-sync-enc">Enkripsi isi <code>storage/</code> dengan AES-256-GCM (<code>.dwenc</code> — kompatibel PHP &amp; Node)</label>
      </div>
      <div class="custom-control custom-switch mb-3">
        <input type="checkbox" class="custom-control-input" id="sw-sync-mt" name="sync_mt_on_change" value="1"${syncCfg.sync_mt_on_change === '1' ? ' checked' : ''}>
        <label class="custom-control-label small" for="sw-sync-mt">Ikut upload ke folder MikroTik setiap ada perubahan</label>
      </div>

      <button type="submit" class="btn btn-primary btn-sm font-weight-bold" style="border-radius:9px;">💾 Simpan Pengaturan Sync Privat</button>
    </form>

    <hr class="my-3">
    <div class="d-flex flex-wrap" style="gap:7px;">
      <form method="post" class="d-inline"><input type="hidden" name="csrf" value="${e(csrfToken)}"><input type="hidden" name="action" value="sync_check_repo"><button type="submit" class="btn btn-outline-primary btn-sm" style="border-radius:9px;">🔒 Verifikasi / Buat Repo Private</button></form>
      <form method="post" class="d-inline"><input type="hidden" name="csrf" value="${e(csrfToken)}"><input type="hidden" name="action" value="sync_now"><button type="submit" class="btn btn-success btn-sm font-weight-bold" style="border-radius:9px;">🚀 Upload Privat Sekarang</button></form>
      ${
        syncIsOwner && syncCfg.sync_gh_repo
          ? `<form method="post" class="d-inline"><input type="hidden" name="csrf" value="${e(csrfToken)}"><input type="hidden" name="action" value="sync_download_private"><button type="submit" class="btn btn-outline-info btn-sm" style="border-radius:9px;">⬇️ Unduh Arsip Privat</button></form>
             <form method="post" class="d-inline" onsubmit="return confirm('Unduh, dekripsi, dan restore seluruh database terbaru dari ${e(syncCfg.sync_gh_repo)}?');"><input type="hidden" name="csrf" value="${e(csrfToken)}"><input type="hidden" name="action" value="sync_pull_restore"><button type="submit" class="btn btn-outline-warning btn-sm font-weight-bold" style="border-radius:9px;">♻️ Restore dari Cloud Privat</button></form>`
          : ''
      }
      <form method="post" class="d-inline" onsubmit="return confirm('Pasang scheduler MikroTik untuk sync GitHub Private?');"><input type="hidden" name="csrf" value="${e(csrfToken)}"><input type="hidden" name="action" value="sync_install_mt_scheduler"><button type="submit" class="btn btn-outline-dark btn-sm" style="border-radius:9px;">⏰ Pasang Scheduler Sync di MikroTik</button></form>
    </div>
  </div>

  <!-- RIWAYAT LOG BACKUP -->
  <div class="bkp-card">
    <h6>📜 Riwayat Backup Terakhir</h6>
    <div class="table-responsive">
      <table class="table table-sm mb-0" style="font-size:12.5px;">
        <thead><tr><th>Waktu (WIB)</th><th>Pemicu</th><th>File</th><th>MikroTik / TXT</th><th>GitHub Private</th></tr></thead>
        <tbody>${logRows}</tbody>
      </table>
    </div>
  </div>
</div>

<!-- MODAL EDITOR BACKUP MIKROTIK (.txt) -->
<div class="modal fade" id="mtTxtModal" tabindex="-1" role="dialog" aria-hidden="true">
  <div class="modal-dialog modal-lg modal-dialog-centered" role="document">
    <form method="post" class="modal-content">
      <input type="hidden" name="csrf" value="${e(csrfToken)}">
      <input type="hidden" name="action" value="mt_txt_save">
      <input type="hidden" name="mt_txt_id" id="mtTxtId" value="0">
      <div class="modal-header py-2">
        <h6 class="modal-title font-weight-bold">📄 Lihat / Edit Backup MikroTik (.txt)</h6>
        <button type="button" class="close" data-dismiss="modal">&times;</button>
      </div>
      <div class="modal-body">
        <div class="form-row">
          <div class="form-group col-md-7"><label class="small font-weight-bold">Nama File</label><input type="text" name="mt_txt_filename" id="mtTxtFilename" class="form-control form-control-sm" required></div>
          <div class="form-group col-md-5"><label class="small font-weight-bold">Catatan</label><input type="text" name="mt_txt_notes" id="mtTxtNotes" class="form-control form-control-sm"></div>
        </div>
        <div class="form-group mb-0">
          <label class="small font-weight-bold">Isi Script / Konfigurasi MikroTik (.txt)</label>
          <textarea name="mt_txt_content" id="mtTxtContent" rows="15" class="form-control form-control-sm" style="font-family:ui-monospace,Consolas,monospace;font-size:12px;" required></textarea>
        </div>
      </div>
      <div class="modal-footer py-2">
        <button type="button" class="btn btn-light btn-sm" data-dismiss="modal">Tutup</button>
        <button type="submit" class="btn btn-primary btn-sm font-weight-bold">💾 Simpan ke mikrotik.sqlite</button>
      </div>
    </form>
  </div>
</div>`;

  const extraScripts = `
<script>
function openMtTxtEditor(id) {
  fetch('/simple/admin/backup?ajax=mt_txt_get&id=' + encodeURIComponent(id), { cache: 'no-store' })
    .then(function (r) { return r.json(); })
    .then(function (d) {
      if (!d || !d.ok || !d.item) { alert((d && d.message) || 'Gagal memuat file.'); return; }
      document.getElementById('mtTxtId').value = d.item.id || 0;
      document.getElementById('mtTxtFilename').value = d.item.filename || 'mikrotik.txt';
      document.getElementById('mtTxtNotes').value = d.item.notes || '';
      document.getElementById('mtTxtContent').value = d.item.content || '';
      $('#mtTxtModal').modal('show');
    })
    .catch(function () { alert('Gagal memuat data backup TXT.'); });
}
</script>`;

  res.html(renderLayout(req, { pageTitle: 'Backup & Restore Database', extraHead, content, extraScripts }));
}

function registerAdminBackupRoutes(router) {
  router.all('/simple/admin/backup', handleAdminBackup);
  router.all('/cron_backup.php', handleCronBackup);
  router.all('/sync_storage.php', handleSyncStorage);
}

module.exports = { registerAdminBackupRoutes };
