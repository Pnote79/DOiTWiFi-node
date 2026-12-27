'use strict';

/**
 * GitHub Auto-Update & Live Notification Engine for DOiTWiFi-node
 * Default Repo: https://github.com/Pnote79/DOiTWiFi-node.git
 *
 * Features:
 *  - Zero-quota fast background check (/simple/admin/update?ajax=auto_check) via GitHub Atom feed + raw version.json
 *  - Automatically triggers panel.js sidebar badge + floating toast "Pembaruan GitHub Tersedia"
 *  - 1-Click Apply Update from GitHub (protects storage/, *.sqlite*, .env, node_modules/)
 */

const fs = require('node:fs');
const path = require('node:path');
const store = require('../lib/db');
const renderLayout = require('../views/layout');
const { requireAdmin } = require('./auth');
const { e, formatBytes, nowDateTime } = require('../lib/utils');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_REPO = 'https://github.com/Pnote79/DOiTWiFi-node.git';
const AUTO_CHECK_TTL_SEC = 60;

function isSuperAdminReq(req) {
  return Number(req.session?.is_superadmin || 0) === 1;
}

function readLocalVersion() {
  const def = { version: '2.4.1', tag: 'v2.4.1', codename: 'Node Alpine Pro', released_at: '', changelog: '' };
  try {
    const raw = fs.readFileSync(path.join(PROJECT_ROOT, 'version.json'), 'utf8');
    const parsed = JSON.parse(raw);
    const v = String(parsed.version || '').replace(/^v/i, '').trim() || def.version;
    return {
      version: v,
      tag: `v${v}`,
      codename: String(parsed.codename || def.codename),
      released_at: String(parsed.released_at || ''),
      changelog: String(parsed.changelog || ''),
    };
  } catch {
    return def;
  }
}

function parseGitHubRepo(rawUrl) {
  const s = String(rawUrl || '').trim();
  let m = s.match(/github\.com[:/]+([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i);
  if (m) return { owner: m[1], repo: m[2] };
  m = s.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/);
  if (m) return { owner: m[1], repo: m[2] };
  return { owner: 'Pnote79', repo: 'DOiTWiFi-node' };
}

function loadGhConfig() {
  const repoUrl = String(store.getSetting('gh_node_repo_url', '') || DEFAULT_REPO).trim() || DEFAULT_REPO;
  const branch = String(store.getSetting('gh_node_branch', 'main') || 'main').trim() || 'main';
  const token = String(store.getSetting('gh_node_token', '') || '').trim();
  return {
    repoUrl,
    branch,
    token,
    lastSha: String(store.getSetting('gh_node_last_sha', '') || '').trim(),
    lastMsg: String(store.getSetting('gh_node_last_msg', '') || '').trim(),
    lastUpdated: String(store.getSetting('gh_node_last_updated', '') || '').trim(),
    autoTs: Number(store.getSetting('gh_node_auto_ts', '0') || 0),
    autoSha: String(store.getSetting('gh_node_auto_sha', '') || '').trim(),
    autoVer: String(store.getSetting('gh_node_auto_ver', '') || '').trim(),
    autoMsg: String(store.getSetting('gh_node_auto_msg', '') || '').trim(),
    autoDate: String(store.getSetting('gh_node_auto_date', '') || '').trim(),
  };
}

function saveGhSettings(pairs) {
  for (const [k, v] of Object.entries(pairs)) {
    store.setSetting(k, String(v ?? ''));
  }
}

function isProtectedPath(relPath) {
  const low = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  if (!low || low.includes('..')) return true;
  if (
    low.startsWith('storage/') ||
    low === 'storage' ||
    low.startsWith('node_modules/') ||
    low.startsWith('.git/') ||
    low.startsWith('uploads/') ||
    low.startsWith('backups/') ||
    low === '.env' ||
    low.endsWith('.sqlite') ||
    low.endsWith('.sqlite3') ||
    low.endsWith('.sqlite-wal') ||
    low.endsWith('.sqlite-shm') ||
    low.endsWith('.db') ||
    low.endsWith('.log')
  ) {
    return true;
  }
  return false;
}

function decodeXmlEntities(s) {
  return String(s || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

async function fetchLatestFromGitHub(cfg) {
  const { owner, repo } = parseGitHubRepo(cfg.repoUrl);
  const branch = cfg.branch || 'main';
  const headers = { 'User-Agent': 'DOiTWiFi-Node-Updater/2.4' };
  if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;

  let sha = '';
  let msg = '';
  let date = '';
  let remoteVer = '';

  // 1. Zero-quota Atom feed check (works without API rate limit on public repos)
  try {
    const atomUrl = `https://github.com/${owner}/${repo}/commits/${encodeURIComponent(branch)}.atom`;
    const r = await fetch(atomUrl, { headers, signal: AbortSignal.timeout(7000) });
    if (r.ok) {
      const xml = await r.text();
      const entry = xml.match(/<entry>([\s\S]*?)<\/entry>/i);
      if (entry) {
        const block = entry[1];
        const mSha = block.match(/Commit\/([0-9a-f]{40})/i);
        const mTitle = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
        const mUpd = block.match(/<updated>([\s\S]*?)<\/updated>/i);
        if (mSha) sha = mSha[1];
        if (mTitle) msg = decodeXmlEntities(mTitle[1]).trim();
        if (mUpd) date = mUpd[1].trim();
      }
    }
  } catch {}

  // 2. Fallback to GitHub REST API (needed for private repos with token)
  if (!sha) {
    try {
      const apiUrl = `https://api.github.com/repos/${owner}/${repo}/commits/${encodeURIComponent(branch)}`;
      const r = await fetch(apiUrl, { headers: { ...headers, Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(7000) });
      if (r.ok) {
        const j = await r.json();
        sha = String(j?.sha || '');
        msg = String(j?.commit?.message || '').split('\n')[0].trim();
        date = String(j?.commit?.committer?.date || j?.commit?.author?.date || '');
      }
    } catch {}
  }

  // 3. Fetch remote version.json (0 API quota via raw.githubusercontent.com)
  try {
    const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${encodeURIComponent(branch)}/version.json?t=${Date.now()}`;
    const r = await fetch(rawUrl, { headers, signal: AbortSignal.timeout(5000) });
    if (r.ok) {
      const j = await r.json();
      if (j && j.version) remoteVer = `v${String(j.version).replace(/^v/i, '').trim()}`;
    }
  } catch {}

  if (!remoteVer && msg) {
    const mv = msg.match(/\bv?(\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?)\b/);
    if (mv) remoteVer = `v${mv[1]}`;
  }

  return { owner, repo, branch, sha, shortSha: sha ? sha.slice(0, 7) : '', msg, date, remoteVer };
}

async function checkForUpdate(force = false) {
  const cfg = loadGhConfig();
  const local = readLocalVersion();
  const nowSec = Math.floor(Date.now() / 1000);

  let latest = null;
  if (!force && cfg.autoTs > 0 && nowSec - cfg.autoTs < AUTO_CHECK_TTL_SEC && cfg.autoSha) {
    latest = {
      ...parseGitHubRepo(cfg.repoUrl),
      branch: cfg.branch,
      sha: cfg.autoSha,
      shortSha: cfg.autoSha.slice(0, 7),
      msg: cfg.autoMsg,
      date: cfg.autoDate,
      remoteVer: cfg.autoVer,
    };
  } else {
    latest = await fetchLatestFromGitHub(cfg);
    if (latest.sha) {
      saveGhSettings({
        gh_node_auto_ts: String(nowSec),
        gh_node_auto_sha: latest.sha,
        gh_node_auto_ver: latest.remoteVer || local.tag,
        gh_node_auto_msg: latest.msg,
        gh_node_auto_date: latest.date,
      });
    }
  }

  // Auto-seed baseline SHA on first run when local version already matches remote version
  let lastSha = cfg.lastSha;
  if (!lastSha && latest.sha && (!latest.remoteVer || latest.remoteVer === local.tag)) {
    lastSha = latest.sha;
    saveGhSettings({ gh_node_last_sha: lastSha, gh_node_last_msg: latest.msg });
  }

  const verChanged = Boolean(latest.remoteVer && latest.remoteVer !== local.tag);
  const shaChanged = Boolean(latest.sha && lastSha && latest.sha !== lastSha);
  const hasUpdate = verChanged || shaChanged;

  return {
    ok: true,
    has_update: hasUpdate,
    local_version: local.tag,
    remote_version: latest.remoteVer || local.tag,
    local_sha: lastSha ? lastSha.slice(0, 7) : '',
    latest_sha: latest.sha,
    latest_short: latest.shortSha,
    latest_msg: latest.msg || (hasUpdate ? 'Pembaruan terbaru tersedia di GitHub.' : 'Sistem sudah versi terbaru.'),
    latest_date: latest.date,
    changed_count: hasUpdate ? 1 : 0,
    repo_url: cfg.repoUrl,
    branch: cfg.branch,
  };
}

async function downloadBlobsParallel(owner, repo, sha, paths, headers, concurrency = 8) {
  let updatedCount = 0;
  let skippedCount = 0;
  let needsRestart = false;
  const queue = [...paths];

  async function worker() {
    while (queue.length > 0) {
      const rel = String(queue.shift() || '').replace(/^\/+/, '');
      if (!rel || isProtectedPath(rel)) {
        skippedCount++;
        continue;
      }
      const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${encodeURIComponent(sha)}/${rel.split('/').map(encodeURIComponent).join('/')}`;
      try {
        const r = await fetch(rawUrl, { headers, signal: AbortSignal.timeout(12000) });
        if (!r.ok) continue;
        const buf = Buffer.from(await r.arrayBuffer());
        const dest = path.resolve(PROJECT_ROOT, rel);
        if (!dest.startsWith(PROJECT_ROOT)) continue;

        if (fs.existsSync(dest)) {
          try {
            const cur = fs.readFileSync(dest);
            if (cur.equals(buf)) {
              skippedCount++;
              continue;
            }
          } catch {}
        }

        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, buf);
        updatedCount++;
        if (/^(src\/.+\.js|package\.json)$/i.test(rel)) {
          needsRestart = true;
        }
      } catch {}
    }
  }

  const workers = [];
  for (let i = 0; i < Math.min(concurrency, queue.length); i++) {
    workers.push(worker());
  }
  await Promise.all(workers);

  return { updatedCount, skippedCount, needsRestart };
}

async function applyGitHubUpdate() {
  const cfg = loadGhConfig();
  const { owner, repo } = parseGitHubRepo(cfg.repoUrl);
  const headers = {
    'User-Agent': 'DOiTWiFi-Node-Updater/2.4',
    Accept: 'application/vnd.github+json',
  };
  if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;

  const startedAt = Date.now();
  const latest = await fetchLatestFromGitHub(cfg);
  if (!latest.sha) throw new Error('Tidak dapat mengambil commit terbaru dari GitHub. Cek koneksi internet atau URL repo.');

  let targetPaths = null;
  let mode = 'full-parallel';

  // Fast incremental path: Compare API (hanya unduh file yang berubah)
  if (cfg.lastSha && cfg.lastSha !== latest.sha) {
    try {
      const cmpUrl = `https://api.github.com/repos/${owner}/${repo}/compare/${encodeURIComponent(cfg.lastSha)}...${encodeURIComponent(latest.sha)}`;
      const cmpResp = await fetch(cmpUrl, { headers, signal: AbortSignal.timeout(12000) });
      if (cmpResp.ok) {
        const cmpData = await cmpResp.json();
        const files = Array.isArray(cmpData.files) ? cmpData.files : [];
        if (files.length > 0 && files.length < 300) {
          targetPaths = files
            .filter((f) => f.status !== 'removed' && f.filename && !isProtectedPath(f.filename))
            .map((f) => String(f.filename).replace(/^\/+/, ''));
          mode = 'incremental';
        }
      }
    } catch {}
  }

  let skippedCount = 0;
  if (targetPaths === null) {
    const treeUrl = `https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(latest.sha)}?recursive=1`;
    const treeResp = await fetch(treeUrl, { headers, signal: AbortSignal.timeout(15000) });
    if (!treeResp.ok) throw new Error(`Gagal membaca tree GitHub (HTTP ${treeResp.status}).`);
    const treeData = await treeResp.json();
    targetPaths = (treeData.tree || [])
      .filter((item) => item.type === 'blob' && item.path && !isProtectedPath(item.path))
      .map((item) => String(item.path).replace(/^\/+/, ''));
  }

  const dl = await downloadBlobsParallel(owner, repo, latest.sha, targetPaths, headers, 8);
  const updatedCount = dl.updatedCount;
  skippedCount += dl.skippedCount;
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);

  saveGhSettings({
    gh_node_last_sha: latest.sha,
    gh_node_last_msg: latest.msg,
    gh_node_last_updated: nowDateTime(),
    gh_node_auto_sha: latest.sha,
    gh_node_auto_ver: latest.remoteVer || readLocalVersion().tag,
    gh_node_auto_msg: latest.msg,
    gh_node_auto_date: latest.date,
    gh_node_auto_ts: String(Math.floor(Date.now() / 1000)),
  });

  return {
    ok: true,
    mode,
    elapsed_sec: Number(elapsedSec),
    needs_restart: dl.needsRestart,
    updated_count: updatedCount,
    skipped_count: skippedCount,
    sha: latest.shortSha,
    version: readLocalVersion().tag,
    message: `Update ${mode === 'incremental' ? 'cepat' : 'penuh'} (${latest.shortSha}) selesai dalam ${elapsedSec} dtk: ${updatedCount} file diperbarui, ${skippedCount} dilewati. Database storage/ tetap aman.`,
  };
}

async function handleAdminUpdate(req, res) {
  const isAjax = Boolean(req.query.ajax || req.body?.ajax);
  if (!requireAdmin(req, res, isAjax || req.method === 'POST')) return;

  if (req.query.ajax === 'auto_check') {
    if (!isSuperAdminReq(req)) {
      return res.json({ ok: true, has_update: false, local_version: readLocalVersion().tag, remote_version: readLocalVersion().tag, changed_count: 0 });
    }
    const force = req.query.force === '1';
    const info = await checkForUpdate(force);
    return res.json(info);
  }

  if (!isSuperAdminReq(req)) {
    return res.html(
      renderLayout(req, {
        pageTitle: 'Pembaruan Sistem',
        content: '<div class="container-fluid py-3"><div class="alert alert-danger">Hanya Super Admin yang dapat mengelola pembaruan sistem.</div></div>',
      })
    );
  }

  const csrfToken = req.ensureCsrf('gh_upd_csrf');

  if (req.method === 'POST') {
    const act = String(req.body.action || req.body.act || '').trim();
    if (!req.verifyCsrf(String(req.body.csrf || ''), 'gh_upd_csrf')) {
      return res.json({ ok: false, message: 'Token keamanan tidak valid. Muat ulang halaman.' }, 403);
    }

    if (act === 'save_config') {
      const repoUrl = String(req.body.repo_url || DEFAULT_REPO).trim() || DEFAULT_REPO;
      const branch = String(req.body.branch || 'main').trim() || 'main';
      const token = String(req.body.token || '').trim();
      saveGhSettings({
        gh_node_repo_url: repoUrl,
        gh_node_branch: branch,
        gh_node_token: token,
        gh_node_auto_ts: '0',
      });
      return res.json({ ok: true, message: 'Konfigurasi repository GitHub disimpan.' });
    }

    if (act === 'apply_update') {
      try {
        const result = await applyGitHubUpdate();
        const autoRestart = Boolean(req.body.auto_restart) && Boolean(result.needs_restart);
        result.auto_restarting = autoRestart;
        res.json(result);
        if (autoRestart) {
          setTimeout(() => process.exit(0), 700);
        }
        return;
      } catch (err) {
        return res.json({ ok: false, message: err.message }, 500);
      }
    }

    if (act === 'restart_server') {
      res.json({ ok: true, message: 'Server sedang restart otomatis...' });
      setTimeout(() => process.exit(0), 600);
      return;
    }

    return res.json({ ok: false, message: 'Aksi tidak dikenal.' }, 400);
  }

  const cfg = loadGhConfig();
  const local = readLocalVersion();
  const mem = process.memoryUsage();
  const check = await checkForUpdate(false);

  const content = `
<header class="pro-topbar">
  <div>
    <h2>🔄 Pembaruan Sistem &amp; Sinkron GitHub</h2>
    <div class="pro-sub">Pantau rilis terbaru di GitHub secara otomatis (notifikasi realtime) &amp; pasang update aman tanpa menimpa database</div>
  </div>
  <div class="pro-actions">
    <button type="button" class="btn btn-sm btn-outline-primary" id="btnCheckNow" onclick="checkNow()">🔍 Cek Update Sekarang</button>
    <button type="button" class="btn btn-sm btn-outline-warning" id="btnRestartSrv" onclick="restartServer()">🔄 Restart Server</button>
    <button type="button" class="btn btn-sm btn-success" id="btnApplyUpd" onclick="applyUpdate()">⬇️ Pasang Update GitHub</button>
  </div>
</header>

<div class="pro-wrap">
  <div id="updBanner" class="alert ${check.has_update ? 'alert-warning' : 'alert-success'} d-flex flex-wrap align-items-center justify-content-between mb-3" style="border-radius:12px;gap:10px;">
    <div>
      <strong id="updHeadline">${check.has_update ? `🔔 Pembaruan Tersedia (${e(check.local_version)} → ${e(check.remote_version)} · ${e(check.latest_short)})` : `✅ Sistem Sudah Versi Terbaru (${e(check.local_version)})`}</strong>
      <div class="small mt-1" id="updSub">${e(check.latest_msg)}${check.latest_date ? ` · ${e(check.latest_date)}` : ''}</div>
    </div>
    ${check.has_update ? '<button type="button" class="btn btn-sm btn-primary font-weight-bold" onclick="applyUpdate()">🚀 Update Sekarang</button>' : ''}
  </div>

  <div class="row">
    <div class="col-lg-6 mb-3">
      <div class="card shadow-sm h-100">
        <div class="card-header py-2"><strong>📦 Status Versi &amp; Runtime Container</strong></div>
        <div class="card-body p-0">
          <table class="table table-sm mb-0">
            <tr><th style="width:42%">Versi Terpasang</th><td><span class="badge badge-success">${e(local.tag)}</span> <small class="text-muted">${e(local.codename)}</small></td></tr>
            <tr><th>Versi GitHub</th><td><span class="badge badge-info" id="remVerBadge">${e(check.remote_version)}</span> <code id="remShaCode">${e(check.latest_short || '-')}</code></td></tr>
            <tr><th>Commit Terpasang</th><td><code>${e(check.local_sha || '-')}</code>${cfg.lastUpdated ? ` <small class="text-muted">(${e(cfg.lastUpdated)})</small>` : ''}</td></tr>
            <tr><th>Node.js Runtime</th><td><code>${e(process.version)}</code></td></tr>
            <tr><th>Memori RSS / Heap</th><td>${formatBytes(mem.rss)} / ${formatBytes(mem.heapUsed)}</td></tr>
            <tr><th>Uptime Proses</th><td>${Math.floor(process.uptime())} detik</td></tr>
            <tr><th>Proteksi Database</th><td><span class="badge badge-success">✔ storage/*.sqlite &amp; .env Dilindungi</span></td></tr>
          </table>
        </div>
      </div>
    </div>

    <div class="col-lg-6 mb-3">
      <div class="card shadow-sm h-100">
        <div class="card-header py-2"><strong>⚙️ Pengaturan Repository GitHub</strong></div>
        <div class="card-body">
          <form id="ghCfgForm" onsubmit="saveGhCfg(event)">
            <div class="form-group mb-2">
              <label class="small font-weight-bold">URL Repository GitHub</label>
              <input type="text" class="form-control form-control-sm" id="ghRepo" value="${e(cfg.repoUrl)}" required>
            </div>
            <div class="form-row">
              <div class="form-group col-md-5 mb-2">
                <label class="small font-weight-bold">Branch</label>
                <input type="text" class="form-control form-control-sm" id="ghBranch" value="${e(cfg.branch)}" required>
              </div>
              <div class="form-group col-md-7 mb-2">
                <label class="small font-weight-bold">GitHub Token <small class="text-muted">(opsional, utk repo privat)</small></label>
                <input type="password" class="form-control form-control-sm" id="ghToken" value="${e(cfg.token)}" placeholder="ghp_... (kosongkan jika publik)">
              </div>
            </div>
            <div class="d-flex justify-content-between align-items-center mt-2">
              <small class="text-muted">Auto-check aktif tiap 60 detik di semua halaman admin.</small>
              <button type="submit" class="btn btn-sm btn-primary font-weight-bold">💾 Simpan Repo</button>
            </div>
          </form>
        </div>
      </div>
    </div>
  </div>
</div>`;

  const extraScripts = `
<script>
const GH_CSRF = ${JSON.stringify(csrfToken)};
function checkNow() {
  var btn = document.getElementById('btnCheckNow');
  btn.disabled = true; btn.textContent = '⏳ Mengecek...';
  fetch('/simple/admin/update?ajax=auto_check&force=1', { cache: 'no-store' })
    .then(r => r.json())
    .then(d => {
      btn.disabled = false; btn.textContent = '🔍 Cek Update Sekarang';
      if (!d || !d.ok) return Swal.fire('Gagal', 'Tidak dapat mengecek GitHub.', 'error');
      document.getElementById('remVerBadge').textContent = d.remote_version || '-';
      document.getElementById('remShaCode').textContent = d.latest_short || '-';
      var b = document.getElementById('updBanner');
      b.className = 'alert ' + (d.has_update ? 'alert-warning' : 'alert-success') + ' d-flex flex-wrap align-items-center justify-content-between mb-3';
      document.getElementById('updHeadline').textContent = d.has_update
        ? ('🔔 Pembaruan Tersedia (' + d.local_version + ' → ' + d.remote_version + ' · ' + d.latest_short + ')')
        : ('✅ Sistem Sudah Versi Terbaru (' + d.local_version + ')');
      document.getElementById('updSub').textContent = (d.latest_msg || '') + (d.latest_date ? ' · ' + d.latest_date : '');
      Swal.fire({
        toast: true, position: 'top-end', timer: 3000, showConfirmButton: false,
        icon: d.has_update ? 'info' : 'success',
        title: d.has_update ? ('Update baru ditemukan: ' + d.latest_short) : 'Sudah versi terbaru'
      });
    })
    .catch(() => { btn.disabled = false; btn.textContent = '🔍 Cek Update Sekarang'; });
}
function saveGhCfg(ev) {
  ev.preventDefault();
  fetch('/simple/admin/update', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'save_config', csrf: GH_CSRF,
      repo_url: document.getElementById('ghRepo').value,
      branch: document.getElementById('ghBranch').value,
      token: document.getElementById('ghToken').value
    })
  }).then(r => r.json()).then(d => {
    if (d.ok) Swal.fire('Tersimpan', d.message, 'success').then(() => checkNow());
    else Swal.fire('Gagal', d.message, 'error');
  });
}
function applyUpdate() {
  Swal.fire({
    title: 'Pasang Update dari GitHub?',
    text: 'File aplikasi terbaru akan diunduh dari GitHub. Folder database (storage/) dan .env tidak akan diubah.',
    icon: 'question', showCancelButton: true, confirmButtonColor: '#16a34a',
    confirmButtonText: 'Ya, Update Sekarang', cancelButtonText: 'Batal'
  }).then(res => {
    if (!res.isConfirmed) return;
    Swal.fire({ title: 'Mengunduh & Memasang Update...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
    fetch('/simple/admin/update', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'apply_update', csrf: GH_CSRF })
    }).then(r => r.json()).then(d => {
      if (!d.ok) return Swal.fire('Gagal', d.message || 'Gagal update.', 'error');
      Swal.fire({
        icon: 'success',
        title: 'Update Berhasil!',
        text: d.message + ' Klik Restart Server agar perubahan backend Node.js langsung aktif.',
        showCancelButton: true,
        confirmButtonColor: '#2563eb',
        confirmButtonText: '🔄 Restart Server Sekarang',
        cancelButtonText: 'Muat Ulang Saja'
      }).then(r => {
        if (r.isConfirmed) {
          doRestartServer();
        } else {
          location.reload();
        }
      });
    }).catch(() => Swal.fire('Gagal', 'Koneksi terputus saat mengunduh update.', 'error'));
  });
}
function doRestartServer() {
  Swal.fire({ title: 'Merestart Server...', text: 'Tunggu beberapa detik hingga container aktif kembali.', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
  fetch('/simple/admin/update', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'restart_server', csrf: GH_CSRF })
  }).catch(() => {}).finally(() => {
    setTimeout(() => location.reload(), 4500);
  });
}
function restartServer() {
  Swal.fire({
    title: 'Restart Proses Node.js?',
    text: 'Proses Node.js akan dimulai ulang agar semua perubahan file src/*.js aktif. Pastikan container/PM2 memiliki auto-restart.',
    icon: 'warning', showCancelButton: true, confirmButtonColor: '#d97706',
    confirmButtonText: 'Ya, Restart', cancelButtonText: 'Batal'
  }).then(r => {
    if (r.isConfirmed) doRestartServer();
  });
}
</script>`;

  res.html(renderLayout(req, { pageTitle: 'Pembaruan Sistem', content, extraScripts }));
}

function registerAdminUpdateRoutes(router) {
  router.all('/simple/admin/update', handleAdminUpdate);
}

module.exports = { registerAdminUpdateRoutes, checkForUpdate, readLocalVersion };
