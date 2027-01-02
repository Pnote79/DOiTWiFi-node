'use strict';

/**
 * Admin UI, REST API & Webhook for WA Gateway (/simple/admin/wa-gateway)
 */

const store = require('../lib/db');
const wa = require('../lib/waGateway');
const renderLayout = require('../views/layout');
const { requireAdmin } = require('./auth');
const { e, formatNumber } = require('../lib/utils');

async function handleWaGatewayPage(req, res) {
  if (!requireAdmin(req, res)) return;
  wa.ensureWaTables();
  const csrf = req.ensureCsrf('csrf_wa_gw');
  const router = store.resolveActiveRouter(req);
  const cfg = wa.loadWaConfig(router);
  const status = wa.getWaStatus();
  const secret = wa.ensureWaWebhookSecret();
  const webhookUrl = `${req.origin}/api/wa/webhook?secret=${encodeURIComponent(secret)}`;
  const sendApiUrl = `${req.origin}/api/wa/send`;

  const db = store.app();
  const templates = db.prepare('SELECT * FROM wa_templates ORDER BY id ASC').all();
  const autoreplies = db.prepare('SELECT * FROM wa_autoreplies ORDER BY id DESC').all();
  const logs = db.prepare('SELECT * FROM wa_logs ORDER BY id DESC LIMIT 120').all();
  const sellers = db
    .prepare("SELECT id, username, phone FROM users WHERE is_active = 1 AND phone != '' ORDER BY username ASC")
    .all();

  const content = `
<div class="main">
  <header class="topbar">
    <div class="topbar-left">
      <h2>💬 WA Gateway · Notifikasi &amp; Auto-Reply</h2>
    </div>
    <div class="right">
      <span class="status-pill">
        <span class="status-dot" style="background:${cfg.enabled ? '#22c55e' : '#ef4444'}"></span>
        <span>${cfg.enabled ? `Aktif (${e(cfg.provider.toUpperCase())})` : 'Nonaktif'}</span>
      </span>
      <span class="status-pill">✅ Hari ini: ${formatNumber(status.sentToday)}</span>
      <span class="status-pill">❌ Gagal: ${formatNumber(status.failedToday)}</span>
      <div data-theme-mount></div>
    </div>
  </header>

  <div class="content">
    <ul class="nav nav-tabs mb-3" role="tablist">
      <li class="nav-item"><a class="nav-link active" data-toggle="tab" href="#wa-config">⚙️ Konfigurasi &amp; Test</a></li>
      <li class="nav-item"><a class="nav-link" data-toggle="tab" href="#wa-send">📤 Kirim / Broadcast</a></li>
      <li class="nav-item"><a class="nav-link" data-toggle="tab" href="#wa-templates">📝 Template Pesan (${templates.length})</a></li>
      <li class="nav-item"><a class="nav-link" data-toggle="tab" href="#wa-autoreply">🤖 Auto-Reply (${autoreplies.length})</a></li>
      <li class="nav-item"><a class="nav-link" data-toggle="tab" href="#wa-logs">📜 Log Pengiriman (${logs.length})</a></li>
    </ul>

    <div class="tab-content">
      <!-- TAB CONFIG -->
      <div class="tab-pane fade show active" id="wa-config">
        <div class="row">
          <div class="col-lg-7">
            <div class="panel mb-3">
              <div class="panel-head"><span>🔌 Pengaturan Provider WA Gateway</span></div>
              <div class="panel-body">
                <form id="formWaConfig">
                  <div class="row">
                    <div class="col-md-6 form-group">
                      <label class="small font-weight-bold">Status WA Gateway</label>
                      <select name="wa_enabled" class="form-control form-control-sm">
                        <option value="1" ${cfg.enabled ? 'selected' : ''}>Aktif</option>
                        <option value="0" ${!cfg.enabled ? 'selected' : ''}>Nonaktif</option>
                      </select>
                    </div>
                    <div class="col-md-6 form-group">
                      <label class="small font-weight-bold">Provider / Engine</label>
                      <select name="wa_provider" id="waProviderSel" class="form-control form-control-sm">
                        <option value="custom" ${cfg.provider === 'custom' ? 'selected' : ''}>Custom / Baileys REST</option>
                        <option value="fonnte" ${cfg.provider === 'fonnte' ? 'selected' : ''}>Fonnte (api.fonnte.com)</option>
                        <option value="wablas" ${cfg.provider === 'wablas' ? 'selected' : ''}>Wablas</option>
                        <option value="waha" ${cfg.provider === 'waha' ? 'selected' : ''}>WAHA (Self-Hosted)</option>
                        <option value="evolution" ${cfg.provider === 'evolution' ? 'selected' : ''}>Evolution API</option>
                      </select>
                    </div>
                  </div>
                  <div class="form-group">
                    <label class="small font-weight-bold">Endpoint / Base URL</label>
                    <input type="text" name="wa_bot_url" id="waUrlInp" class="form-control form-control-sm"
                           value="${e(cfg.url)}" placeholder="https://api.fonnte.com/send atau http://localhost:3000">
                  </div>
                  <div class="row">
                    <div class="col-md-6 form-group">
                      <label class="small font-weight-bold">API Key / Token</label>
                      <input type="text" name="wa_bot_token" class="form-control form-control-sm"
                             value="${e(cfg.token)}" placeholder="Token API Gateway">
                    </div>
                    <div class="col-md-6 form-group">
                      <label class="small font-weight-bold">Session / Instance (WAHA/Evo)</label>
                      <input type="text" name="wa_session" class="form-control form-control-sm"
                             value="${e(cfg.session)}" placeholder="default">
                    </div>
                  </div>
                  <div class="form-group">
                    <label class="small font-weight-bold">No. WhatsApp Admin (Default Notif)</label>
                    <input type="text" name="wa_admin" class="form-control form-control-sm"
                           value="${e(cfg.adminWa)}" placeholder="6281234567890">
                  </div>

                  <div class="border rounded p-2 mb-3">
                    <div class="small font-weight-bold mb-2">🔔 Notifikasi Otomatis Event:</div>
                    <div class="row small">
                      <div class="col-6 mb-1"><label class="mb-0"><input type="checkbox" name="wa_notify_order" value="1" ${cfg.notifyOrder ? 'checked' : ''}> Order Voucher Lunas</label></div>
                      <div class="col-6 mb-1"><label class="mb-0"><input type="checkbox" name="wa_notify_billing" value="1" ${cfg.notifyBilling ? 'checked' : ''}> Tagihan &amp; Kwitansi</label></div>
                      <div class="col-6 mb-1"><label class="mb-0"><input type="checkbox" name="wa_notify_deposit" value="1" ${cfg.notifyDeposit ? 'checked' : ''}> Deposit / Topup Seller</label></div>
                      <div class="col-6 mb-1"><label class="mb-0"><input type="checkbox" name="wa_notify_agenda" value="1" ${cfg.notifyAgenda ? 'checked' : ''}> Tiket Agenda / PSB</label></div>
                    </div>
                  </div>

                  <button type="submit" class="btn btn-primary btn-sm btn-block">💾 Simpan Konfigurasi WA</button>
                </form>
              </div>
            </div>
          </div>

          <div class="col-lg-5">
            <div class="panel mb-3">
              <div class="panel-head"><span>🧪 Test Kirim Pesan</span></div>
              <div class="panel-body">
                <form id="formWaTest">
                  <div class="form-group">
                    <label class="small font-weight-bold">No. WhatsApp Tujuan</label>
                    <input type="text" name="target" class="form-control form-control-sm"
                           value="${e(cfg.adminWa)}" placeholder="0812xxxxxxxx" required>
                  </div>
                  <div class="form-group">
                    <label class="small font-weight-bold">Pesan Test</label>
                    <textarea name="message" rows="3" class="form-control form-control-sm" required>Halo, ini pesan test dari DOiTWiFi WA Gateway.</textarea>
                  </div>
                  <button type="submit" class="btn btn-success btn-sm btn-block">📨 Kirim Pesan Test</button>
                </form>
              </div>
            </div>

            <div class="panel">
              <div class="panel-head"><span>🔗 Webhook &amp; REST API</span></div>
              <div class="panel-body small">
                <div class="mb-2">
                  <div class="font-weight-bold">Incoming Webhook URL (Auto-Reply):</div>
                  <code class="d-block p-2 bg-dark text-light rounded" style="word-break:break-all;">${e(webhookUrl)}</code>
                </div>
                <div>
                  <div class="font-weight-bold">REST API Kirim WA (MikroTik / Eksternal):</div>
                  <code class="d-block p-2 bg-dark text-light rounded" style="word-break:break-all;">POST ${e(sendApiUrl)}
Header: X-API-Key: &lt;wa_bot_token&gt;
Body: {"target":"62812xxx","message":"Halo"}</code>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- TAB SEND / BROADCAST -->
      <div class="tab-pane fade" id="wa-send">
        <div class="panel">
          <div class="panel-head"><span>📤 Kirim Pesan Langsung / Broadcast Seller</span></div>
          <div class="panel-body">
            <form id="formWaBroadcast">
              <div class="row">
                <div class="col-md-5 form-group">
                  <label class="small font-weight-bold">Mode Tujuan</label>
                  <select name="mode" id="waBcastMode" class="form-control form-control-sm">
                    <option value="manual">Nomor Manual (pisah koma / baris baru)</option>
                    <option value="sellers">Semua Seller Aktif (${sellers.length} nomor)</option>
                  </select>
                </div>
                <div class="col-md-7 form-group" id="waManualTargetsWrap">
                  <label class="small font-weight-bold">Daftar Nomor Tujuan</label>
                  <input type="text" name="targets" class="form-control form-control-sm" placeholder="0812xxx, 6285xxx">
                </div>
              </div>
              <div class="form-group">
                <label class="small font-weight-bold">Isi Pesan</label>
                <textarea name="message" rows="4" class="form-control form-control-sm" required placeholder="Tulis pesan WhatsApp..."></textarea>
              </div>
              <button type="submit" class="btn btn-success btn-sm">🚀 Kirim Sekarang</button>
            </form>
          </div>
        </div>
      </div>

      <!-- TAB TEMPLATES -->
      <div class="tab-pane fade" id="wa-templates">
        <div class="row">
          ${templates
            .map(
              (t) => `<div class="col-md-6 mb-3">
            <div class="panel h-100">
              <div class="panel-head d-flex justify-content-between align-items-center">
                <span>📝 ${e(t.title)} (<code>${e(t.code)}</code>)</span>
                <span class="badge ${Number(t.is_active) ? 'badge-success' : 'badge-secondary'}">${Number(t.is_active) ? 'Aktif' : 'Nonaktif'}</span>
              </div>
              <div class="panel-body">
                <form class="form-wa-tpl">
                  <input type="hidden" name="code" value="${e(t.code)}">
                  <div class="form-group mb-2">
                    <textarea name="body" rows="5" class="form-control form-control-sm">${e(t.body)}</textarea>
                  </div>
                  <div class="d-flex justify-content-between align-items-center">
                    <label class="small mb-0"><input type="checkbox" name="is_active" value="1" ${Number(t.is_active) ? 'checked' : ''}> Aktifkan</label>
                    <button type="submit" class="btn btn-primary btn-xs">💾 Simpan Template</button>
                  </div>
                </form>
              </div>
            </div>
          </div>`
            )
            .join('')}
        </div>
      </div>

      <!-- TAB AUTOREPLY -->
      <div class="tab-pane fade" id="wa-autoreply">
        <div class="panel mb-3">
          <div class="panel-head"><span>➕ Tambah Rule Auto-Reply</span></div>
          <div class="panel-body">
            <form id="formWaAutoReply" class="row align-items-end">
              <div class="col-md-3 form-group mb-2">
                <label class="small">Kata Kunci (Keyword)</label>
                <input type="text" name="keyword" class="form-control form-control-sm" required placeholder="info">
              </div>
              <div class="col-md-2 form-group mb-2">
                <label class="small">Tipe Cocok</label>
                <select name="match_type" class="form-control form-control-sm">
                  <option value="contains">Contains</option>
                  <option value="exact">Exact</option>
                  <option value="prefix">Prefix</option>
                </select>
              </div>
              <div class="col-md-5 form-group mb-2">
                <label class="small">Balasan Otomatis</label>
                <input type="text" name="reply_text" class="form-control form-control-sm" required placeholder="Halo, ini info paket WiFi {brand}...">
              </div>
              <div class="col-md-2 form-group mb-2">
                <button type="submit" class="btn btn-success btn-sm btn-block">Tambah Rule</button>
              </div>
            </form>
          </div>
        </div>

        <div class="panel">
          <div class="panel-body table-responsive p-0">
            <table class="table table-sm table-hover mb-0">
              <thead><tr><th>Keyword</th><th>Match</th><th>Balasan</th><th>Hit</th><th class="text-right">Aksi</th></tr></thead>
              <tbody>
                ${
                  autoreplies.length
                    ? autoreplies
                        .map(
                          (r) => `<tr>
                      <td><code>${e(r.keyword)}</code></td>
                      <td><span class="badge badge-info">${e(r.match_type)}</span></td>
                      <td><small>${e(r.reply_text)}</small></td>
                      <td>${Number(r.hit_count || 0)}</td>
                      <td class="text-right">
                        <button type="button" class="btn btn-xs btn-danger" onclick="waAction('delete_autoreply', {id:${r.id}})">Hapus</button>
                      </td>
                    </tr>`
                        )
                        .join('')
                    : '<tr><td colspan="5" class="text-center text-muted py-3">Belum ada rule auto-reply.</td></tr>'
                }
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- TAB LOGS -->
      <div class="tab-pane fade" id="wa-logs">
        <div class="panel">
          <div class="panel-head d-flex justify-content-between align-items-center">
            <span>📜 Riwayat Pengiriman WhatsApp</span>
            <button type="button" class="btn btn-xs btn-outline-danger" onclick="waAction('clear_logs')">🗑️ Bersihkan Log</button>
          </div>
          <div class="panel-body table-responsive p-0">
            <table class="table table-sm table-hover mb-0">
              <thead><tr><th>Waktu</th><th>Tujuan</th><th>Provider</th><th>Status</th><th>Pesan</th><th>Respon</th></tr></thead>
              <tbody>
                ${
                  logs.length
                    ? logs
                        .map(
                          (l) => `<tr>
                      <td><small>${e(l.created_at)}</small></td>
                      <td><code>${e(l.target)}</code></td>
                      <td><span class="badge badge-secondary">${e(l.provider)}</span></td>
                      <td><span class="badge ${l.status === 'sent' ? 'badge-success' : 'badge-danger'}">${e(l.status)}</span></td>
                      <td><small>${e(String(l.message || '').slice(0, 90))}</small></td>
                      <td><small class="text-muted">${e(String(l.response_text || '').slice(0, 70))}</small></td>
                    </tr>`
                        )
                        .join('')
                    : '<tr><td colspan="6" class="text-center text-muted py-3">Belum ada log pengiriman.</td></tr>'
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
const WA_CSRF = ${JSON.stringify(csrf)};
async function waPost(payload) {
  const res = await fetch('/simple/admin/wa-gateway/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ csrf: WA_CSRF, ...payload })
  });
  return res.json();
}
async function waAction(action, extra = {}) {
  const d = await waPost({ action, ...extra });
  if (d && d.ok) {
    Swal.fire({ icon: 'success', title: 'Berhasil', text: d.msg || 'OK', timer: 1500, showConfirmButton: false })
      .then(() => location.reload());
  } else {
    Swal.fire('Gagal', (d && d.msg) || 'Terjadi kesalahan', 'error');
  }
}

document.getElementById('waProviderSel')?.addEventListener('change', (ev) => {
  const inp = document.getElementById('waUrlInp');
  if (ev.target.value === 'fonnte' && !inp.value) inp.value = 'https://api.fonnte.com/send';
});
document.getElementById('waBcastMode')?.addEventListener('change', (ev) => {
  document.getElementById('waManualTargetsWrap').style.display = ev.target.value === 'manual' ? '' : 'none';
});

document.getElementById('formWaConfig')?.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  await waAction('save_config', {
    wa_enabled: fd.get('wa_enabled'),
    wa_provider: fd.get('wa_provider'),
    wa_bot_url: fd.get('wa_bot_url'),
    wa_bot_token: fd.get('wa_bot_token'),
    wa_session: fd.get('wa_session'),
    wa_admin: fd.get('wa_admin'),
    wa_notify_order: fd.get('wa_notify_order') ? '1' : '0',
    wa_notify_billing: fd.get('wa_notify_billing') ? '1' : '0',
    wa_notify_deposit: fd.get('wa_notify_deposit') ? '1' : '0',
    wa_notify_agenda: fd.get('wa_notify_agenda') ? '1' : '0',
  });
});

document.getElementById('formWaTest')?.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const data = Object.fromEntries(new FormData(ev.target).entries());
  await waAction('test_send', data);
});

document.getElementById('formWaBroadcast')?.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const data = Object.fromEntries(new FormData(ev.target).entries());
  await waAction('broadcast', data);
});

document.querySelectorAll('.form-wa-tpl').forEach((f) => {
  f.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const fd = new FormData(f);
    await waAction('save_template', {
      code: fd.get('code'),
      body: fd.get('body'),
      is_active: fd.get('is_active') ? 1 : 0,
    });
  });
});

document.getElementById('formWaAutoReply')?.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const data = Object.fromEntries(new FormData(ev.target).entries());
  await waAction('save_autoreply', data);
});
</script>`;

  res.html(renderLayout(req, {
    pageTitle: 'WA Gateway',
    content,
    extraScripts,
  }));
}

async function handleWaGatewayApi(req, res) {
  if (!requireAdmin(req, res)) return;
  if (!req.verifyCsrf('csrf_wa_gw', req.body.csrf)) {
    return res.json({ ok: false, msg: 'CSRF token tidak valid.' }, 403);
  }

  wa.ensureWaTables();
  const action = String(req.body.action || '').trim();
  const router = store.resolveActiveRouter(req);
  const db = store.app();

  try {
    if (action === 'save_config') {
      const enabled = String(req.body.wa_enabled || '0') === '1' ? '1' : '0';
      const provider = String(req.body.wa_provider || 'custom').trim().toLowerCase();
      const url = String(req.body.wa_bot_url || '').trim();
      const token = String(req.body.wa_bot_token || '').trim();
      const session = String(req.body.wa_session || 'default').trim();
      const waAdmin = String(req.body.wa_admin || '').trim();

      store.setSetting('wa_enabled', enabled);
      store.setSetting('wa_provider', provider);
      store.setSetting('wa_bot_url', url);
      store.setSetting('wa_bot_token', token);
      store.setSetting('wa_session', session);
      store.setSetting('wa_admin', waAdmin);
      store.setSetting('wa_notify_order', String(req.body.wa_notify_order || '0'));
      store.setSetting('wa_notify_billing', String(req.body.wa_notify_billing || '0'));
      store.setSetting('wa_notify_deposit', String(req.body.wa_notify_deposit || '0'));
      store.setSetting('wa_notify_agenda', String(req.body.wa_notify_agenda || '0'));

      if (router && router.id) {
        db.prepare('UPDATE mikrotik_devices SET wa_bot_url=?, wa_bot_token=?, wa_admin=? WHERE id=?').run(
          url,
          token,
          waAdmin,
          router.id
        );
      }
      return res.json({ ok: true, msg: 'Konfigurasi WA Gateway disimpan.' });
    }

    if (action === 'test_send') {
      const target = String(req.body.target || '').trim();
      const message = String(req.body.message || '').trim();
      const r = await wa.waSendMessage(target, message, { force: true, router, refType: 'test' });
      return res.json(r, r.ok ? 200 : 400);
    }

    if (action === 'broadcast') {
      const mode = String(req.body.mode || 'manual');
      const message = String(req.body.message || '').trim();
      if (!message) return res.json({ ok: false, msg: 'Pesan wajib diisi.' }, 400);

      let list = [];
      if (mode === 'sellers') {
        list = db
          .prepare("SELECT phone FROM users WHERE is_active = 1 AND phone != ''")
          .all()
          .map((r) => r.phone);
      } else {
        list = String(req.body.targets || '')
          .split(/[\s,;]+/)
          .map((x) => x.trim())
          .filter(Boolean);
      }
      if (!list.length) return res.json({ ok: false, msg: 'Tidak ada nomor tujuan.' }, 400);

      let sent = 0;
      let failed = 0;
      for (const num of list.slice(0, 100)) {
        const r = await wa.waSendMessage(num, message, { force: true, router, refType: 'broadcast' });
        if (r.ok) sent++;
        else failed++;
      }
      return res.json({ ok: sent > 0, msg: `Broadcast selesai: ${sent} terkirim, ${failed} gagal.` });
    }

    if (action === 'save_template') {
      const code = String(req.body.code || '').trim();
      const body = String(req.body.body || '');
      const isActive = Number(req.body.is_active ? 1 : 0);
      db.prepare("UPDATE wa_templates SET body=?, is_active=?, updated_at=datetime('now','+7 hours') WHERE code=?").run(
        body,
        isActive,
        code
      );
      return res.json({ ok: true, msg: `Template '${code}' diperbarui.` });
    }

    if (action === 'save_autoreply') {
      const keyword = String(req.body.keyword || '').trim();
      const matchType = ['exact', 'contains', 'prefix'].includes(req.body.match_type) ? req.body.match_type : 'contains';
      const replyText = String(req.body.reply_text || '').trim();
      if (!keyword || !replyText) return res.json({ ok: false, msg: 'Keyword & balasan wajib diisi.' }, 400);
      db.prepare('INSERT INTO wa_autoreplies (keyword, match_type, reply_text, is_active) VALUES (?, ?, ?, 1)').run(
        keyword,
        matchType,
        replyText
      );
      return res.json({ ok: true, msg: `Auto-reply '${keyword}' ditambahkan.` });
    }

    if (action === 'delete_autoreply') {
      db.prepare('DELETE FROM wa_autoreplies WHERE id = ?').run(Number(req.body.id || 0));
      return res.json({ ok: true, msg: 'Rule auto-reply dihapus.' });
    }

    if (action === 'clear_logs') {
      db.exec('DELETE FROM wa_logs');
      return res.json({ ok: true, msg: 'Log WA Gateway dibersihkan.' });
    }

    return res.json({ ok: false, msg: `Aksi '${action}' tidak dikenal.` }, 400);
  } catch (err) {
    return res.json({ ok: false, msg: err.message || 'Server error' }, 500);
  }
}

async function handlePublicWaSendApi(req, res) {
  const cfg = wa.loadWaConfig();
  const authHeader = String(req.headers['x-api-key'] || req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  const tokenParam = String(req.query.token || req.body.token || '').trim();
  const supplied = authHeader || tokenParam;

  const isAdminSession = Boolean(req.session && req.session.role === 'admin');
  if (!isAdminSession) {
    if (!cfg.token || !supplied || supplied !== cfg.token) {
      return res.json({ ok: false, msg: 'Unauthorized: invalid API token' }, 401);
    }
  }

  const target = req.body.target || req.body.phone || req.query.target || '';
  const message = req.body.message || req.body.text || req.query.message || '';
  const r = await wa.waSendMessage(target, message, { force: true, refType: 'api' });
  return res.json(r, r.ok ? 200 : 400);
}

async function handleWaWebhook(req, res) {
  const expectedSecret = wa.ensureWaWebhookSecret();
  const supplied = String(req.query.secret || req.headers['x-webhook-secret'] || '').trim();
  if (expectedSecret && supplied && supplied !== expectedSecret) {
    return res.json({ ok: false, msg: 'Invalid webhook secret' }, 403);
  }
  const r = await wa.handleIncomingWebhook(req.body || {});
  return res.json(r);
}

function registerAdminWaGatewayRoutes(router) {
  router.get('/simple/admin/wa-gateway', handleWaGatewayPage);
  router.post('/simple/admin/wa-gateway/api', handleWaGatewayApi);
  router.all('/api/wa/send', handlePublicWaSendApi);
  router.post('/api/wa/webhook', handleWaWebhook);
}

module.exports = { registerAdminWaGatewayRoutes };
