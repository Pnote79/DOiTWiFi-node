'use strict';

/**
 * Exact Node.js port of all 3 PHP Payment Admin pages + Admin Seller Management:
 *  - /simple/admin/orders  (simple/app/admin/payment/order.php)
 *  - /simple/admin/gateway (simple/app/admin/payment/gateway.php)
 *  - /simple/admin/qris    (simple/app/admin/payment/qris.php)
 *  - /simple/admin/sellers (simple/app/admin/seller/seller.php)
 *
 * Uses 100% of original public/assets/backend/css/{payment-*,admin-seller}.css
 * and js/{payment-*,admin-seller}.js so all 5 global themes & interactions match PHP identically.
 */

const store = require('../lib/db');
const renderLayout = require('../views/layout');
const { requireAdmin } = require('./auth');
const { settlePaid } = require('./shop');
const {
  e,
  formatNumber,
  nowDate,
  nowDateTime,
  nowMonth,
  nowTime,
  hashPassword,
} = require('../lib/utils');

function safeJsonAttr(obj) {
  return e(JSON.stringify(obj));
}

function getActiveRouterId(req) {
  const router = store.resolveActiveRouter(req);
  const rid = Number(router?.id || req.session?.active_router_id || req.session?.assigned_router_id || 1);
  return rid > 0 ? rid : 1;
}

function getFirstRouterId() {
  try {
    const row = store.app().prepare('SELECT id FROM mikrotik_devices ORDER BY is_active DESC, id ASC LIMIT 1').get();
    return Number(row?.id || 1) || 1;
  } catch {
    return 1;
  }
}

// ==================== 1. ORDERS (/simple/admin/orders) ====================

function normalizeOrderStatus(status) {
  const s = String(status || '').trim().toLowerCase();
  if (['paid', 'ok', 'settlement', 'capture'].includes(s)) return 'paid';
  if (['expired', 'expire', 'cancel', 'cancelled', 'failed', 'deny'].includes(s)) return 'expired';
  return s || 'pending';
}

function extractOrderWa(nowa, orderId) {
  const digits = String(nowa || '').replace(/\D+/g, '');
  if (digits) return digits;
  const m = String(orderId || '').match(/^BUY-(\d+)-/);
  return m ? m[1] : '';
}

function makeOrderWaHref(phone, orderId, total, voucher) {
  let digits = String(phone || '').replace(/\D+/g, '');
  if (digits.length < 8) return '';
  if (digits.startsWith('0')) digits = '62' + digits.slice(1);
  else if (!digits.startsWith('62')) digits = '62' + digits;
  const msg =
    `Halo, terkait pesanan Wi-Fi Anda:\n` +
    `Order ID: ${orderId}\n` +
    `Nominal: Rp ${formatNumber(total)}\n` +
    (voucher ? `Kode Voucher: ${voucher}\n` : '') +
    `Terima kasih.`;
  return `https://wa.me/${digits}?text=${encodeURIComponent(msg)}`;
}

function parseSqliteDateToUnixSec(str) {
  const s = String(str || '').trim();
  if (!s) return 0;
  // SQLite timestamps are stored in WIB (+07:00)
  const iso = s.includes('T') ? s : s.replace(' ', 'T');
  const withTz = /[zZ]|[+-]\d{2}:?\d{2}$/.test(iso) ? iso : `${iso}+07:00`;
  const ms = Date.parse(withTz);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

async function handleAdminOrders(req, res) {
  if (!requireAdmin(req, res)) return;
  const csrfToken = req.ensureCsrf('csrf_orders');
  let message = '';
  let error = '';

  const counts = { all: 0, paid: 0, pending: 0, expired: 0 };
  const sums = { paid: 0, pending: 0, today_paid: 0, today_count: 0 };
  let orders = [];

  let selectedStatus = String(req.query.status || 'all').trim().toLowerCase();
  if (!['all', 'paid', 'pending', 'expired'].includes(selectedStatus)) selectedStatus = 'all';

  let searchDate = String(req.query.date || '').trim();
  const searchQuery = String(req.query.q ?? req.query.wa ?? '').trim();
  let limit = Number(req.query.limit || 30) || 30;
  if (![10, 30, 50, 100].includes(limit)) limit = 30;

  if (searchDate && !/^\d{4}-\d{2}-\d{2}$/.test(searchDate)) {
    error = 'Format tanggal tidak valid.';
    searchDate = '';
  }

  try {
    const db = store.orders();
    const colList = db.prepare('PRAGMA table_info(orders)').all().map((c) => String(c.name));
    const cols = new Set(colList);
    if (!cols.has('router_id')) {
      try {
        db.exec('ALTER TABLE orders ADD COLUMN router_id INTEGER NOT NULL DEFAULT 0');
        cols.add('router_id');
      } catch {}
    }

    try {
      store.orderSweepExpired(900);
    } catch {}

    const activeRouterId = getActiveRouterId(req);
    const firstRid = getFirstRouterId();
    if (cols.has('router_id')) {
      try {
        db.prepare('UPDATE orders SET router_id = ? WHERE router_id IS NULL OR router_id <= 0').run(firstRid);
      } catch {}
    }

    // POST actions: mark_paid / mark_expired
    if (req.method === 'POST') {
      const csrf = String(req.body.csrf || '');
      const action = String(req.body.action || 'mark_paid').trim();
      const orderId = String(req.body.order_id || '').trim();

      if (!req.verifyCsrf(csrf, 'csrf_orders')) {
        throw new Error('Token keamanan tidak valid. Muat ulang halaman lalu coba lagi.');
      }
      if (!orderId) throw new Error('ID order tidak valid.');

      if (action === 'mark_paid') {
        const pendingRow = db
          .prepare("SELECT * FROM orders WHERE order_id = ? AND router_id = ? AND LOWER(status) = 'pending' LIMIT 1")
          .get(orderId, activeRouterId);

        if (pendingRow && ['topup', 'voucher', 'bill'].includes(String(pendingRow.kind || '').toLowerCase())) {
          const resSettle = await settlePaid(orderId, Number(pendingRow.total || 0), 'admin_manual');
          if (resSettle?.ok) {
            message =
              String(pendingRow.kind || '').toLowerCase() === 'topup'
                ? `Top Up Seller ${orderId} berhasil ditandai PAID & saldo seller otomatis ditambahkan.`
                : `Order ${orderId} berhasil ditandai PAID & diproses.`;
          } else {
            throw new Error(resSettle?.error || resSettle?.message || 'Gagal memproses order.');
          }
        } else {
          const sets = ["status = 'paid'"];
          if (cols.has('paid_at')) sets.push("paid_at = datetime('now', '+7 hours')");
          if (cols.has('paid_amount')) sets.push('paid_amount = CASE WHEN paid_amount > 0 THEN paid_amount ELSE total END');
          if (cols.has('settle_source')) sets.push("settle_source = 'admin_manual'");
          if (cols.has('updated_at')) sets.push("updated_at = datetime('now', '+7 hours')");

          const info = db
            .prepare(`UPDATE orders SET ${sets.join(', ')} WHERE order_id = ? AND router_id = ? AND LOWER(status) = 'pending'`)
            .run(orderId, activeRouterId);
          message =
            info.changes > 0
              ? `Order ${orderId} berhasil ditandai PAID.`
              : `Order ${orderId} tidak ditemukan atau bukan berstatus pending.`;
        }
      } else if (action === 'mark_expired') {
        const sets = ["status = 'expired'"];
        if (cols.has('updated_at')) sets.push("updated_at = datetime('now', '+7 hours')");
        const info = db
          .prepare(`UPDATE orders SET ${sets.join(', ')} WHERE order_id = ? AND router_id = ? AND LOWER(status) = 'pending'`)
          .run(orderId, activeRouterId);
        message = info.changes > 0 ? `Order ${orderId} ditandai EXPIRED.` : `Order ${orderId} tidak dapat diubah.`;
      }
    }

    // Summary stats
    const amtExpr = cols.has('paid_amount') ? 'CASE WHEN paid_amount > 0 THEN paid_amount ELSE total END' : 'total';
    const summaryRows = db
      .prepare(
        `SELECT LOWER(status) AS st, COUNT(*) AS cnt, COALESCE(SUM(${amtExpr}), 0) AS amt
         FROM orders WHERE router_id = ? GROUP BY LOWER(status)`
      )
      .all(activeRouterId);

    for (const sr of summaryRows) {
      const st = normalizeOrderStatus(sr.st);
      const cnt = Number(sr.cnt || 0);
      const amt = Number(sr.amt || 0);
      counts.all += cnt;
      if (st in counts) counts[st] += cnt;
      if (st === 'paid') sums.paid += amt;
      else if (st === 'pending') sums.pending += amt;
    }

    const dateCol = cols.has('paid_at') ? 'COALESCE(paid_at, created_at)' : 'created_at';
    const tRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt, COALESCE(SUM(${amtExpr}), 0) AS amt
         FROM orders
         WHERE router_id = ?
           AND LOWER(status) IN ('paid', 'ok', 'settlement', 'capture')
           AND ${dateCol} LIKE ?`
      )
      .get(activeRouterId, `${nowDate()}%`);
    if (tRow) {
      sums.today_count = Number(tRow.cnt || 0);
      sums.today_paid = Number(tRow.amt || 0);
    }

    // Filtered order list
    const where = ['router_id = ?'];
    const params = [activeRouterId];

    if (searchDate) {
      where.push('DATE(created_at) = ?');
      params.push(searchDate);
    }
    if (searchQuery) {
      const likeParts = ['order_id LIKE ?'];
      params.push(`%${searchQuery}%`);
      if (cols.has('nowa')) {
        likeParts.push('nowa LIKE ?');
        params.push(`%${searchQuery}%`);
      }
      if (cols.has('client_name')) {
        likeParts.push('client_name LIKE ?');
        params.push(`%${searchQuery}%`);
      }
      if (cols.has('voucher')) {
        likeParts.push('voucher LIKE ?');
        params.push(`%${searchQuery}%`);
      }
      where.push(`(${likeParts.join(' OR ')})`);
    }
    if (selectedStatus === 'paid') {
      where.push("LOWER(status) IN ('paid', 'ok', 'settlement', 'capture')");
    } else if (selectedStatus === 'expired') {
      where.push("LOWER(status) IN ('expired', 'expire', 'cancel', 'cancelled', 'failed', 'deny')");
    } else if (selectedStatus === 'pending') {
      where.push("LOWER(status) = 'pending'");
    }

    const selectFields = ['order_id', 'status', 'total', 'created_at'];
    for (const optCol of ['kind', 'client_name', 'nowa', 'paid_amount', 'gateway', 'voucher', 'paid_at', 'expires_at', 'settle_source', 'error', 'jenis']) {
      if (cols.has(optCol)) selectFields.push(optCol);
    }

    const sql = `SELECT ${selectFields.join(', ')} FROM orders WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ${limit}`;
    orders = db.prepare(sql).all(...params);
  } catch (err) {
    error = error ? `${error} ${err.message}` : err.message;
  }

  const rowsHtml =
    orders.length === 0
      ? '<tr><td colspan="6" class="empty-cell">Tidak ada data transaksi yang sesuai filter.</td></tr>'
      : orders
          .map((order) => {
            const oid = String(order.order_id || '');
            const normStatus = normalizeOrderStatus(order.status || 'pending');
            const total = Number(order.total || 0);
            const paidAmt = Number(order.paid_amount || 0);
            const showAmt = paidAmt > 0 ? paidAmt : total;
            const waNum = extractOrderWa(order.nowa || '', oid);
            const voucher = String(order.voucher || '').trim();
            const clientName = String(order.client_name || '').trim();
            const gateway = String(order.gateway || '').trim();
            const kind = String(order.kind || '').trim();
            const waHref = makeOrderWaHref(waNum, oid, showAmt, voucher);

            const detailPayload = {
              order_id: oid,
              status: normStatus.toUpperCase(),
              total: `Rp ${formatNumber(showAmt)}`,
              wa: waNum || '-',
              client: clientName || '-',
              kind: (kind || 'order') + (order.jenis ? ` / ${order.jenis}` : ''),
              gateway: gateway || '-',
              voucher: voucher || '-',
              created_at: String(order.created_at || '-'),
              paid_at: String(order.paid_at || '-'),
              settle_source: String(order.settle_source || '-'),
              error: String(order.error || ''),
            };

            let statusCell = '';
            if (normStatus === 'paid') {
              statusCell = '<span class="st-pill paid">✔ Paid</span>';
            } else if (normStatus === 'pending') {
              const creTs = parseSqliteDateToUnixSec(order.created_at);
              const expTs = parseSqliteDateToUnixSec(order.expires_at);
              let dlTs = creTs > 0 ? creTs + 900 : 0;
              if (expTs > 0) dlTs = dlTs > 0 ? Math.min(dlTs, expTs) : expTs;
              statusCell = `<span class="st-pill pending">⏳ Pending</span>${
                dlTs > 0
                  ? `<span class="u-meta ord-cd" data-exp-ts="${dlTs}" style="font-size:.7rem;color:#d97706;font-weight:700;display:block;margin-top:2px;"></span>`
                  : ''
              }`;
            } else {
              statusCell = `<span class="st-pill expired">✕ ${e(normStatus.charAt(0).toUpperCase() + normStatus.slice(1))}</span>`;
            }

            return `<tr>
              <td>
                  <span class="ord-id">${e(oid)}</span>
                  <span class="u-meta">
                      ${clientName ? e(clientName) + ' · ' : ''}${gateway ? e(gateway.toUpperCase()) : 'QRIS'}${kind ? ' · ' + e(kind) : ''}
                  </span>
              </td>
              <td>
                  ${
                    waNum
                      ? `<span style="font-family:monospace;font-size:.81rem;display:block;">${e(waNum)}</span>
                         ${
                           waHref
                             ? `<a class="btn-act btn-wa" style="padding:2px 7px;font-size:.7rem;margin-top:3px;display:inline-block;" href="${e(waHref)}" target="_blank" rel="noopener noreferrer">💬 Chat WA</a>`
                             : ''
                         }`
                      : '<span style="color:var(--py-muted);">-</span>'
                  }
              </td>
              <td>${statusCell}</td>
              <td>
                  <span class="amt-val">Rp ${formatNumber(showAmt)}</span>
                  ${voucher ? `<span class="vc-chip">🎟️ ${e(voucher)}</span>` : ''}
              </td>
              <td style="white-space:nowrap;">
                  <span style="font-size:.8rem;font-weight:700;display:block;">${e(order.created_at || '-')}</span>
                  ${order.paid_at ? `<span class="u-meta" style="color:#16a34a;">Paid: ${e(order.paid_at)}</span>` : ''}
              </td>
              <td>
                  <div class="act-row">
                      ${
                        normStatus === 'pending'
                          ? `<form method="post" class="act-form"
                                  data-title="Tandai Order Paid?"
                                  data-text="Ubah status ${e(oid)} (Rp ${formatNumber(showAmt)}) menjadi PAID?"
                                  data-confirm="Ya, Tandai Paid"
                                  data-color="#16a34a">
                              <input type="hidden" name="csrf" value="${e(csrfToken)}">
                              <input type="hidden" name="action" value="mark_paid">
                              <input type="hidden" name="order_id" value="${e(oid)}">
                              <button type="submit" class="btn-act btn-paid">✔ Paid</button>
                          </form>
                          <form method="post" class="act-form"
                                  data-title="Batalkan / Expire Order?"
                                  data-text="Tandai order ${e(oid)} sebagai EXPIRED?"
                                  data-confirm="Ya, Expired"
                                  data-color="#e11d48">
                              <input type="hidden" name="csrf" value="${e(csrfToken)}">
                              <input type="hidden" name="action" value="mark_expired">
                              <input type="hidden" name="order_id" value="${e(oid)}">
                              <button type="submit" class="btn-act btn-exp" title="Tandai expired">✕</button>
                          </form>`
                          : ''
                      }
                      <button type="button" class="btn-act btn-det" onclick='openOrderDetail(${safeJsonAttr(detailPayload)})'>🔍 Detail</button>
                  </div>
              </td>
            </tr>`;
          })
          .join('');

  const content = `
<header class="py-topbar">
    <h1>🧾 Daftar Order &amp; QRIS</h1>
    <div class="py-nav">
        <a href="/simple/admin/orders" class="py-pill active">🧾 Order</a>
        <a href="/simple/admin/gateway" class="py-pill">💳 Payment Gateway</a>
        <a href="/simple/admin/qris" class="py-pill">📷 QRIS Converter</a>
        <button type="button" class="py-pill" onclick="location.reload()">🔄 Refresh</button>
    </div>
</header>

<div class="py-wrap">
    ${message ? `<div class="py-alert success" role="alert">✅ ${e(message)}</div>` : ''}
    ${error ? `<div class="py-alert error" role="alert">⚠️ ${e(error)}</div>` : ''}

    <section class="kpi-grid">
        <a class="kpi-card c-omset" href="?status=paid&amp;limit=${limit}">
            <div class="kpi-lbl">Total Omset Paid</div>
            <div class="kpi-val">Rp ${formatNumber(sums.paid)}</div>
            <div class="kpi-sub">Hari ini: Rp ${formatNumber(sums.today_paid)} (${sums.today_count})</div>
        </a>

        <a class="kpi-card c-paid" href="?status=paid&amp;limit=${limit}">
            <div class="kpi-lbl">Order Paid</div>
            <div class="kpi-val">${counts.paid}</div>
            <div class="kpi-sub">Dari total ${counts.all} transaksi</div>
        </a>

        <a class="kpi-card c-pend" href="?status=pending&amp;limit=${limit}">
            <div class="kpi-lbl">Menunggu (Pending)</div>
            <div class="kpi-val">${counts.pending}</div>
            <div class="kpi-sub">Senilai Rp ${formatNumber(sums.pending)}</div>
        </a>

        <a class="kpi-card c-exp" href="?status=expired&amp;limit=${limit}">
            <div class="kpi-lbl">Expired / Batal</div>
            <div class="kpi-val">${counts.expired}</div>
            <div class="kpi-sub">Klik untuk melihat daftar</div>
        </a>
    </section>

    <section class="py-panel">
        <div class="py-toolbar">
            <form method="get" class="filter-form">
                <input type="hidden" name="status" value="${e(selectedStatus)}">
                <input type="search" name="q" class="py-input" value="${e(searchQuery)}"
                       placeholder="🔍 Cari Order ID, No. WA, nama, atau kode voucher...">
                <input type="date" name="date" class="py-input" value="${e(searchDate)}" aria-label="Tanggal">
                <select name="limit" class="py-select" onchange="this.form.submit()" aria-label="Jumlah baris">
                    ${[10, 30, 50, 100].map((lim) => `<option value="${lim}" ${limit === lim ? 'selected' : ''}>${lim} baris</option>`).join('')}
                </select>
                <button type="submit" class="btn-go">Cari</button>
                ${
                  searchQuery || searchDate
                    ? `<a class="py-pill" href="?status=${e(selectedStatus)}&amp;limit=${limit}">Reset</a>`
                    : ''
                }
            </form>

            <div class="py-nav">
                <a class="py-pill ${selectedStatus === 'all' ? 'active' : ''}" href="?status=all&amp;limit=${limit}">Semua</a>
                <a class="py-pill ${selectedStatus === 'paid' ? 'active' : ''}" href="?status=paid&amp;limit=${limit}">Paid</a>
                <a class="py-pill ${selectedStatus === 'pending' ? 'active' : ''}" href="?status=pending&amp;limit=${limit}">Pending</a>
                <a class="py-pill ${selectedStatus === 'expired' ? 'active' : ''}" href="?status=expired&amp;limit=${limit}">Expired</a>
            </div>
        </div>

        <div class="py-table-wrap">
            <table class="py-table">
                <thead>
                    <tr>
                        <th>Order &amp; Info</th>
                        <th>WhatsApp</th>
                        <th>Status</th>
                        <th>Nominal &amp; Voucher</th>
                        <th>Waktu</th>
                        <th>Aksi</th>
                    </tr>
                </thead>
                <tbody>${rowsHtml}</tbody>
            </table>
        </div>

        <div class="py-foot">
            <span>Menampilkan ${orders.length} transaksi terbaru (Filter: ${e(selectedStatus.toUpperCase())})</span>
            <span>Diperbarui: ${e(nowTime())} WIB</span>
        </div>
    </section>
</div>

<div class="modal fade" id="orderModal" tabindex="-1" role="dialog" aria-hidden="true">
    <div class="modal-dialog modal-dialog-centered" role="document">
        <div class="modal-content">
            <div class="modal-header py-3">
                <h5 class="modal-title" style="font-weight:800;font-size:1rem;">🧾 Detail Transaksi</h5>
                <button type="button" class="close" data-dismiss="modal" style="color:var(--py-muted);"><span>&times;</span></button>
            </div>
            <div class="modal-body">
                <div class="det-grid">
                    <div class="det-box" style="grid-column:1 / -1;">
                        <div class="det-k">Order ID</div>
                        <div class="det-v" id="mdOid" style="font-family:monospace;">-</div>
                    </div>
                    <div class="det-box"><div class="det-k">Status</div><div class="det-v" id="mdSt">-</div></div>
                    <div class="det-box"><div class="det-k">Nominal</div><div class="det-v" id="mdAmt">-</div></div>
                    <div class="det-box"><div class="det-k">WhatsApp</div><div class="det-v" id="mdWa">-</div></div>
                    <div class="det-box"><div class="det-k">Pelanggan</div><div class="det-v" id="mdClient">-</div></div>
                    <div class="det-box"><div class="det-k">Gateway</div><div class="det-v" id="mdGw">-</div></div>
                    <div class="det-box"><div class="det-k">Voucher</div><div class="det-v" id="mdVc" style="font-family:monospace;color:#2563eb;">-</div></div>
                    <div class="det-box"><div class="det-k">Dibuat</div><div class="det-v" id="mdCre">-</div></div>
                    <div class="det-box"><div class="det-k">Dibayar</div><div class="det-v" id="mdPaid">-</div></div>
                    <div class="det-box"><div class="det-k">Jenis</div><div class="det-v" id="mdKind">-</div></div>
                    <div class="det-box"><div class="det-k">Settle Source</div><div class="det-v" id="mdSrc">-</div></div>
                </div>
                <div class="det-box mt-2" id="mdErrWrap" style="display:none;border-color:rgba(239,68,68,.4);">
                    <div class="det-k" style="color:#ef4444;">Catatan Error</div>
                    <div class="det-v" id="mdErr" style="color:#ef4444;font-weight:600;font-size:.78rem;"></div>
                </div>
            </div>
            <div class="modal-footer py-2">
                <button type="button" class="btn btn-sm btn-secondary" data-dismiss="modal">Tutup</button>
            </div>
        </div>
    </div>
</div>`;

  const extraScripts = `
<script src="/assets/backend/js/payment-order.js"></script>
<script>
(function () {
    var cds = document.querySelectorAll('.ord-cd[data-exp-ts]');
    if (!cds.length) return;
    var reloaded = false;
    function tick() {
        var now = Math.floor(Date.now() / 1000);
        var anyExpired = false;
        cds.forEach(function (el) {
            var dl = parseInt(el.getAttribute('data-exp-ts') || '0', 10);
            var left = dl - now;
            if (left <= 0) {
                el.textContent = '⌛ Kedaluwarsa';
                anyExpired = true;
            } else {
                var m = String(Math.floor(left / 60)).padStart(2, '0');
                var s = String(left % 60).padStart(2, '0');
                el.textContent = '⏱ ' + m + ':' + s;
            }
        });
        if (anyExpired && !reloaded) {
            reloaded = true;
            setTimeout(function () { location.reload(); }, 1200);
        }
    }
    tick();
    setInterval(tick, 1000);
})();
</script>`;

  res.html(
    renderLayout(req, {
      pageTitle: 'Daftar Order & Pembayaran',
      bodyClass: 'light',
      pageCss: ['css/payment-order.css'],
      content,
      extraScripts,
    })
  );
}

// ==================== 2. PAYMENT GATEWAY (/simple/admin/gateway) ====================

function isValidHttpUrl(str) {
  if (!str) return true;
  try {
    const u = new URL(str);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function handleAdminGateway(req, res) {
  if (!requireAdmin(req, res)) return;
  const router = store.resolveActiveRouter(req);
  const csrfToken = req.ensureCsrf('csrf_payment_gateway');

  const defaults = {
    pay_gateway: 'midtrans',
    qris_auto_enabled: '1',
    pay_qr_ttl: '900',
    pay_unique_enabled: '1',
    pay_unique_min_amount: '1000',
    pay_unique_voucher_mode: 'sub',
    pay_unique_voucher_min: '1',
    pay_unique_voucher_max: '299',
    pay_unique_invoice_mode: 'add',
    pay_unique_invoice_min: '1',
    pay_unique_invoice_max: '999',
    pay_unique_other_mode: 'add',
    pay_unique_other_min: '1',
    pay_unique_other_max: '999',
    midtrans_is_prod: '1',
    midtrans_base_url: 'https://api.midtrans.com',
    midtrans_server_key: '',
    tripay_base_url: 'https://tripay.co.id/api-sandbox',
    tripay_api_key: '',
    tripay_private_key: '',
    tripay_merchant_code: '',
    payhook_base_url: 'https://payhook.freehost.id',
    payhook_api_key: '',
    payhook_webhook_secret: '',
    qris_static_string: '',
  };

  const settings = { ...defaults };
  let message = '';
  let error = '';

  for (const key of Object.keys(defaults)) {
    const v = store.getSetting(key, null);
    if (v !== null && v !== undefined) settings[key] = String(v);
  }
  if (!settings.qris_static_string && router?.qris_static) {
    settings.qris_static_string = String(router.qris_static);
  }
  let selectedGateway = ['midtrans', 'tripay', 'qris_static'].includes(settings.pay_gateway)
    ? settings.pay_gateway
    : 'midtrans';

  if (req.method === 'POST') {
    try {
      const csrf = String(req.body.csrf || '');
      if (!req.verifyCsrf(csrf, 'csrf_payment_gateway')) {
        throw new Error('Token keamanan tidak valid. Muat ulang halaman lalu coba lagi.');
      }

      const gateway = String(req.body.pay_gateway || '').trim();
      if (!['midtrans', 'tripay', 'qris_static'].includes(gateway)) {
        throw new Error('Pilihan gateway tidak valid.');
      }
      selectedGateway = gateway;

      const ttlInput = String(req.body.pay_qr_ttl || '').trim();
      if (!/^\d+$/.test(ttlInput)) throw new Error('Masa berlaku QR harus berupa angka (detik).');
      const ttl = Number(ttlInput);
      if (ttl < 60 || ttl > 86400) throw new Error('Masa berlaku QR harus antara 60 sampai 86400 detik.');

      const values = {
        pay_gateway: gateway,
        qris_auto_enabled: req.body.qris_auto_enabled ? '1' : '0',
        pay_qr_ttl: String(ttl),
        pay_unique_enabled: req.body.pay_unique_enabled ? '1' : '0',
      };

      const floorRaw = String(req.body.pay_unique_min_amount ?? '1000').trim();
      if (!/^\d+$/.test(floorRaw)) throw new Error('Batas minimal nominal akhir harus berupa angka.');
      const floorAmt = Number(floorRaw);
      if (floorAmt < 100 || floorAmt > 1000000) {
        throw new Error('Batas minimal nominal akhir harus antara Rp 100 sampai Rp 1.000.000.');
      }
      values.pay_unique_min_amount = String(floorAmt);

      const uniqueGroups = [
        ['voucher', 'Harga Voucher'],
        ['invoice', 'Tagihan Bulanan'],
        ['other', 'Top Up Seller (QRIS) & Lainnya'],
      ];
      for (const [gKey, gLabel] of uniqueGroups) {
        const mode = String(req.body[`pay_unique_${gKey}_mode`] ?? settings[`pay_unique_${gKey}_mode`] ?? 'add').trim();
        if (!['add', 'sub', 'none'].includes(mode)) {
          throw new Error(`Mode nilai unik ${gLabel} tidak valid.`);
        }
        const minRaw = String(
          req.body[`pay_unique_${gKey}_min`] !== undefined
            ? req.body[`pay_unique_${gKey}_min`]
            : settings[`pay_unique_${gKey}_min`] ?? '1'
        ).trim();
        const maxRaw = String(
          req.body[`pay_unique_${gKey}_max`] !== undefined
            ? req.body[`pay_unique_${gKey}_max`]
            : settings[`pay_unique_${gKey}_max`] ?? '999'
        ).trim();
        if (!/^\d+$/.test(minRaw) || !/^\d+$/.test(maxRaw)) {
          throw new Error(`Rentang nilai unik ${gLabel} harus berupa angka.`);
        }
        const uMin = Number(minRaw);
        const uMax = Number(maxRaw);
        if (uMin < 1 || uMax < 1 || uMax > 9999) {
          throw new Error(`Rentang nilai unik ${gLabel} harus antara 1 sampai 9999.`);
        }
        if (uMin > uMax) {
          throw new Error(`Nilai unik minimal ${gLabel} tidak boleh lebih besar dari maksimal.`);
        }
        values[`pay_unique_${gKey}_mode`] = mode;
        values[`pay_unique_${gKey}_min`] = String(uMin);
        values[`pay_unique_${gKey}_max`] = String(uMax);
      }

      if (gateway === 'midtrans') {
        values.midtrans_is_prod = req.body.midtrans_is_prod ? '1' : '0';
        values.midtrans_base_url = String(req.body.midtrans_base_url || '').trim();
        values.midtrans_server_key = String(req.body.midtrans_server_key || '').trim();
        if (!isValidHttpUrl(values.midtrans_base_url)) throw new Error('Base URL Midtrans tidak valid.');
      } else if (gateway === 'tripay') {
        values.tripay_base_url = String(req.body.tripay_base_url || '').trim();
        values.tripay_api_key = String(req.body.tripay_api_key || '').trim();
        values.tripay_private_key = String(req.body.tripay_private_key || '').trim();
        values.tripay_merchant_code = String(req.body.tripay_merchant_code || '').trim();
        if (!isValidHttpUrl(values.tripay_base_url)) throw new Error('Base URL Tripay tidak valid.');
      } else if (gateway === 'qris_static') {
        values.qris_static_string = String(req.body.qris_static_string || '').trim();
        values.payhook_base_url = String(req.body.payhook_base_url || '').trim();
        values.payhook_api_key = String(req.body.payhook_api_key || '').trim();
        values.payhook_webhook_secret = String(req.body.payhook_webhook_secret || '').trim();
        if (!isValidHttpUrl(values.payhook_base_url)) throw new Error('Base URL Payhook tidak valid.');
      }

      for (const [k, v] of Object.entries(values)) {
        store.setSetting(k, v);
      }
      if (gateway === 'qris_static' && router?.id) {
        try {
          store.app().prepare('UPDATE mikrotik_devices SET qris_static = ? WHERE id = ?').run(values.qris_static_string, router.id);
        } catch {}
      }

      Object.assign(settings, values);
      const gwNames = { midtrans: 'Midtrans', tripay: 'Tripay', qris_static: 'QRIS Static / Payhook' };
      message = `Pengaturan gateway ${gwNames[gateway] || gateway} berhasil disimpan.`;
    } catch (err) {
      error = err.message;
      selectedGateway = String(req.body.pay_gateway || settings.pay_gateway);
      for (const key of Object.keys(defaults)) {
        if (key in req.body) settings[key] = String(req.body[key]);
      }
      settings.qris_auto_enabled = req.body.qris_auto_enabled ? '1' : '0';
      settings.pay_unique_enabled = req.body.pay_unique_enabled ? '1' : '0';
      settings.midtrans_is_prod = req.body.midtrans_is_prod ? '1' : '0';
    }
  }

  const content = `
<header class="py-topbar">
    <h1>💳 Payment Gateway &amp; QRIS</h1>
    <div class="py-nav">
        <a href="/simple/admin/orders" class="py-pill">🧾 Order</a>
        <a href="/simple/admin/gateway" class="py-pill active">💳 Payment Gateway</a>
        <a href="/simple/admin/qris" class="py-pill">📷 QRIS Converter</a>
    </div>
</header>

<div class="py-wrap">
    ${message ? `<div class="py-alert success" role="alert">✅ ${e(message)}</div>` : ''}
    ${error ? `<div class="py-alert error" role="alert">⚠️ ${e(error)}</div>` : ''}

    <form method="post" action="" autocomplete="off" id="gwForm">
        <input type="hidden" name="csrf" value="${e(csrfToken)}">
        <input type="hidden" name="pay_gateway" id="pay_gateway" value="${e(selectedGateway)}">

        <section class="gw-grid mb-3" role="radiogroup" aria-label="Pilih Payment Gateway">
            <button type="button" class="gw-card ${selectedGateway === 'midtrans' ? 'selected' : ''}" data-pick="midtrans">
                <div class="gw-top">
                    <span class="gw-icon mt">🏦</span>
                    <span class="gw-badge">${selectedGateway === 'midtrans' ? '✔ Aktif' : 'Pilih'}</span>
                </div>
                <span class="gw-name">Midtrans</span>
                <span class="gw-desc">Core API QRIS otomatis (Sandbox &amp; Produksi)</span>
            </button>

            <button type="button" class="gw-card ${selectedGateway === 'tripay' ? 'selected' : ''}" data-pick="tripay">
                <div class="gw-top">
                    <span class="gw-icon tp">⚡</span>
                    <span class="gw-badge">${selectedGateway === 'tripay' ? '✔ Aktif' : 'Pilih'}</span>
                </div>
                <span class="gw-name">Tripay</span>
                <span class="gw-desc">Payment Gateway Indonesia (QRIS &amp; Channel Lokal)</span>
            </button>

            <button type="button" class="gw-card ${selectedGateway === 'qris_static' ? 'selected' : ''}" data-pick="qris_static">
                <div class="gw-top">
                    <span class="gw-icon qr">📱</span>
                    <span class="gw-badge">${selectedGateway === 'qris_static' ? '✔ Aktif' : 'Pilih'}</span>
                </div>
                <span class="gw-name">QRIS Static / Payhook</span>
                <span class="gw-desc">QRIS statis dinamis + kode unik + webhook notifikasi</span>
            </button>
        </section>

        <section class="py-panel">
            <div class="py-panel-hd">
                <h2 id="panelHeading">⚙️ Konfigurasi Pembayaran</h2>
                <span style="font-size:.75rem;color:var(--py-muted);">Tersimpan aman di SQLite <code>app_settings</code></span>
            </div>

            <div class="py-panel-bd">
                <div class="row">
                    <div class="col-md-6 form-group">
                        <label class="form-lbl" for="pay_qr_ttl">Masa Berlaku QR (detik)</label>
                        <input class="py-ctrl" id="pay_qr_ttl" name="pay_qr_ttl" type="number" min="60" max="86400"
                               value="${e(settings.pay_qr_ttl)}" required>
                        <div class="preset-row">
                            <button type="button" class="preset-btn" onclick="setTtl(300)">5 mnt</button>
                            <button type="button" class="preset-btn" onclick="setTtl(900)">15 mnt</button>
                            <button type="button" class="preset-btn" onclick="setTtl(1800)">30 mnt</button>
                            <button type="button" class="preset-btn" onclick="setTtl(3600)">1 jam</button>
                        </div>
                    </div>

                    <div class="col-md-6 form-group">
                        <label class="form-lbl">Mode Pembayaran QRIS</label>
                        <label class="sw-box" for="qris_auto_enabled" style="cursor:pointer;">
                            <span>
                                <span class="sw-title">Aktifkan QR Otomatis</span>
                                <span class="sw-sub">Voucher/tagihan diproses otomatis saat pembayaran masuk</span>
                            </span>
                            <input class="sw-input" type="checkbox" id="qris_auto_enabled" name="qris_auto_enabled" value="1"
                                   ${settings.qris_auto_enabled === '1' ? 'checked' : ''}>
                        </label>
                    </div>
                </div>

                <hr style="border-color:var(--py-border);margin:14px 0 18px;">

                <div class="gw-section" data-gateway="midtrans">
                    <div class="form-group">
                        <label class="sw-box" for="midtrans_is_prod" style="cursor:pointer;">
                            <span>
                                <span class="sw-title">Mode Produksi Midtrans</span>
                                <span class="sw-sub">Aktifkan untuk transaksi live; matikan untuk Sandbox testing</span>
                            </span>
                            <input class="sw-input" type="checkbox" id="midtrans_is_prod" name="midtrans_is_prod" value="1"
                                   ${settings.midtrans_is_prod === '1' ? 'checked' : ''}
                                   onchange="syncMidtransUrl()">
                        </label>
                    </div>

                    <div class="form-group">
                        <label class="form-lbl" for="midtrans_base_url">Base URL Midtrans</label>
                        <input class="py-ctrl" id="midtrans_base_url" name="midtrans_base_url" type="url"
                               value="${e(settings.midtrans_base_url)}" placeholder="https://api.midtrans.com">
                    </div>

                    <div class="form-group mb-0">
                        <label class="form-lbl" for="midtrans_server_key">Midtrans Server Key</label>
                        <div class="secret-wrap">
                            <input class="py-ctrl" id="midtrans_server_key" name="midtrans_server_key" type="password"
                                   value="${e(settings.midtrans_server_key)}" placeholder="SB-Mid-server-... atau Mid-server-...">
                            <button type="button" class="btn-mini" onclick="toggleEye('midtrans_server_key', this)">👁</button>
                        </div>
                    </div>
                </div>

                <div class="gw-section" data-gateway="tripay">
                    <div class="row">
                        <div class="col-md-7 form-group">
                            <label class="form-lbl" for="tripay_base_url">Base URL Tripay</label>
                            <input class="py-ctrl" id="tripay_base_url" name="tripay_base_url" type="url"
                                   value="${e(settings.tripay_base_url)}" placeholder="https://tripay.co.id/api">
                            <div class="preset-row">
                                <button type="button" class="preset-btn" onclick="document.getElementById('tripay_base_url').value='https://tripay.co.id/api'">Produksi</button>
                                <button type="button" class="preset-btn" onclick="document.getElementById('tripay_base_url').value='https://tripay.co.id/api-sandbox'">Sandbox</button>
                            </div>
                        </div>

                        <div class="col-md-5 form-group">
                            <label class="form-lbl" for="tripay_merchant_code">Merchant Code</label>
                            <input class="py-ctrl" id="tripay_merchant_code" name="tripay_merchant_code" type="text"
                                   value="${e(settings.tripay_merchant_code)}" placeholder="Contoh: T12345">
                        </div>

                        <div class="col-md-6 form-group mb-md-0">
                            <label class="form-lbl" for="tripay_api_key">Tripay API Key</label>
                            <div class="secret-wrap">
                                <input class="py-ctrl" id="tripay_api_key" name="tripay_api_key" type="password"
                                       value="${e(settings.tripay_api_key)}">
                                <button type="button" class="btn-mini" onclick="toggleEye('tripay_api_key', this)">👁</button>
                            </div>
                        </div>

                        <div class="col-md-6 form-group mb-0">
                            <label class="form-lbl" for="tripay_private_key">Tripay Private Key</label>
                            <div class="secret-wrap">
                                <input class="py-ctrl" id="tripay_private_key" name="tripay_private_key" type="password"
                                       value="${e(settings.tripay_private_key)}">
                                <button type="button" class="btn-mini" onclick="toggleEye('tripay_private_key', this)">👁</button>
                            </div>
                        </div>
                    </div>
                </div>

                <div class="gw-section" data-gateway="qris_static">
                    <div class="form-group">
                        <label class="form-lbl" for="qris_static_string">QRIS Static String (EMVCo)</label>
                        <textarea class="py-ctrl" id="qris_static_string" name="qris_static_string"
                                  placeholder="Tempel payload QRIS statis (diawali 000201...)">${e(settings.qris_static_string)}</textarea>
                        <div id="qrisCheck"></div>
                    </div>

                    <div class="row">
                        <div class="col-md-6 form-group">
                            <label class="form-lbl" for="payhook_base_url">Payhook Base URL</label>
                            <input class="py-ctrl" id="payhook_base_url" name="payhook_base_url" type="url"
                                   value="${e(settings.payhook_base_url)}" placeholder="https://payhook.freehost.id">
                        </div>

                        <div class="col-md-6 form-group">
                            <label class="form-lbl" for="payhook_api_key">Payhook API Key</label>
                            <div class="secret-wrap">
                                <input class="py-ctrl" id="payhook_api_key" name="payhook_api_key" type="password"
                                       value="${e(settings.payhook_api_key)}">
                                <button type="button" class="btn-mini" onclick="toggleEye('payhook_api_key', this)">👁</button>
                            </div>
                        </div>

                        <div class="col-12 form-group mb-0">
                            <label class="form-lbl" for="payhook_webhook_secret">Payhook Webhook Secret (Opsional)</label>
                            <div class="secret-wrap">
                                <input class="py-ctrl" id="payhook_webhook_secret" name="payhook_webhook_secret" type="password"
                                       value="${e(settings.payhook_webhook_secret)}" placeholder="Rahasia validasi webhook">
                                <button type="button" class="btn-mini" onclick="toggleEye('payhook_webhook_secret', this)">👁</button>
                                <button type="button" class="btn-mini" onclick="genSecret()">🎲 Acak</button>
                            </div>
                        </div>
                    </div>
                </div>

            </div>
        </section>

        <section class="py-panel mt-3" id="uniquePanel">
            <div class="py-panel-hd">
                <h2>🔢 Pengaturan Nilai Unik (Kode Unik)</h2>
                <span style="font-size:.75rem;color:var(--py-muted);">Atur nominal unik untuk Voucher, Tagihan, &amp; Top Up QRIS</span>
            </div>

            <div class="py-panel-bd">
                <div class="row">
                    <div class="col-md-7 form-group">
                        <label class="sw-box" for="pay_unique_enabled" style="cursor:pointer;">
                            <span>
                                <span class="sw-title">Aktifkan Nilai Unik Otomatis</span>
                                <span class="sw-sub">Tambahkan/kurangi kode unik agar mutasi QRIS otomatis cocok tanpa bentrok</span>
                            </span>
                            <input class="sw-input" type="checkbox" id="pay_unique_enabled" name="pay_unique_enabled" value="1"
                                   ${settings.pay_unique_enabled === '1' ? 'checked' : ''}>
                        </label>
                    </div>

                    <div class="col-md-5 form-group">
                        <label class="form-lbl" for="pay_unique_min_amount">Batas Minimal Nominal Akhir (Rp)</label>
                        <input class="py-ctrl" id="pay_unique_min_amount" name="pay_unique_min_amount" type="number" min="100" max="1000000"
                               value="${e(settings.pay_unique_min_amount)}" required>
                        <div class="preset-row">
                            <button type="button" class="preset-btn" onclick="setFloorAmount(500)">Rp 500</button>
                            <button type="button" class="preset-btn" onclick="setFloorAmount(1000)">Rp 1.000</button>
                            <button type="button" class="preset-btn" onclick="setFloorAmount(2000)">Rp 2.000</button>
                        </div>
                    </div>
                </div>

                <div class="uniq-grid" id="uniqueRulesWrap">
                    ${[
                      { key: 'voucher', icon: '🎫', title: 'Harga Voucher (Hotspot)', desc: 'Berlaku untuk pembelian voucher hotspot di portal tagihan & login page.', sample: 5000 },
                      { key: 'invoice', icon: '🧾', title: 'Tagihan Bulanan (Member)', desc: 'Berlaku untuk pembayaran tagihan/invoice pelanggan bulanan.', sample: 100000 },
                      { key: 'other', icon: '💰', title: 'Top Up Seller (QRIS) & Lainnya', desc: 'Berlaku untuk top up saldo seller via QRIS otomatis dan transaksi lainnya. Top up manual admin tetap nominal pas.', sample: 25000 },
                    ]
                      .map((u) => {
                        const mode = settings[`pay_unique_${u.key}_mode`] || 'add';
                        const minV = settings[`pay_unique_${u.key}_min`] || '1';
                        const maxV = settings[`pay_unique_${u.key}_max`] || '999';
                        return `
                        <div class="uniq-card" data-unique-group="${u.key}" data-sample="${u.sample}">
                            <div class="uniq-head">
                                <div>
                                    <div class="uniq-title">${u.icon} ${e(u.title)}</div>
                                    <div class="uniq-desc">${e(u.desc)}</div>
                                </div>
                                <span class="uniq-preview" id="uniqPrev_${u.key}">-</span>
                            </div>

                            <div class="row mt-2">
                                <div class="col-md-5 form-group mb-md-0">
                                    <label class="form-lbl" for="pay_unique_${u.key}_mode">Mode Nominal Unik</label>
                                    <select class="py-ctrl" id="pay_unique_${u.key}_mode" name="pay_unique_${u.key}_mode">
                                        <option value="add" ${mode === 'add' ? 'selected' : ''}>➕ Tambah (+)</option>
                                        <option value="sub" ${mode === 'sub' ? 'selected' : ''}>➖ Kurang (-)</option>
                                        <option value="none" ${mode === 'none' ? 'selected' : ''}>⛔ Nonaktif (Harga Pas)</option>
                                    </select>
                                </div>

                                <div class="col-6 col-md-3 form-group mb-0">
                                    <label class="form-lbl" for="pay_unique_${u.key}_min">Min (Rp)</label>
                                    <input class="py-ctrl" id="pay_unique_${u.key}_min" name="pay_unique_${u.key}_min"
                                           type="number" min="1" max="9999" value="${e(minV)}" required>
                                </div>

                                <div class="col-6 col-md-4 form-group mb-0">
                                    <label class="form-lbl" for="pay_unique_${u.key}_max">Max (Rp)</label>
                                    <input class="py-ctrl" id="pay_unique_${u.key}_max" name="pay_unique_${u.key}_max"
                                           type="number" min="1" max="9999" value="${e(maxV)}" required>
                                </div>
                            </div>

                            <div class="preset-row mt-2">
                                <button type="button" class="preset-btn" onclick="setUniqueRange('${u.key}', 1, 99)">1–99</button>
                                <button type="button" class="preset-btn" onclick="setUniqueRange('${u.key}', 1, 299)">1–299</button>
                                <button type="button" class="preset-btn" onclick="setUniqueRange('${u.key}', 1, 499)">1–499</button>
                                <button type="button" class="preset-btn" onclick="setUniqueRange('${u.key}', 1, 999)">1–999</button>
                            </div>
                        </div>`;
                      })
                      .join('')}
                </div>

                <div class="save-bar">
                    <span style="font-size:.78rem;color:var(--py-muted);">Perubahan gateway &amp; nilai unik langsung aktif untuk portal QRIS &amp; pembayaran member.</span>
                    <button type="submit" class="btn-save">💾 Simpan Pengaturan</button>
                </div>
            </div>
        </section>
    </form>
</div>`;

  res.html(
    renderLayout(req, {
      pageTitle: 'Pengaturan Payment Gateway',
      bodyClass: 'light',
      pageCss: ['css/payment-gateway.css'],
      content,
      extraScripts: '<script src="/assets/backend/js/payment-gateway.js"></script>',
    })
  );
}

// ==================== 3. QRIS CONVERTER 2-ARAH (/simple/admin/qris) ====================

function handleAdminQris(req, res) {
  if (!requireAdmin(req, res)) return;
  const router = store.resolveActiveRouter(req);
  const csrfToken = req.ensureCsrf('csrf_qris_tool');
  let message = '';
  let error = '';

  if (req.method === 'POST' && String(req.body.action || '') === 'save_qris_static') {
    try {
      const csrf = String(req.body.csrf || '');
      if (!req.verifyCsrf(csrf, 'csrf_qris_tool')) {
        throw new Error('Token keamanan tidak valid. Muat ulang halaman lalu coba lagi.');
      }
      const qrisStr = String(req.body.qris_static_string || '').trim();
      if (!qrisStr) throw new Error('String QRIS tidak boleh kosong.');
      if (!qrisStr.startsWith('000201') || qrisStr.slice(-8, -4) !== '6304') {
        throw new Error('Format string QRIS EMVCo tidak valid (harus diawali 000201 dan berakhiran tag CRC 6304).');
      }
      store.setSetting('qris_static_string', qrisStr);
      if (router?.id) {
        try {
          store.app().prepare('UPDATE mikrotik_devices SET qris_static = ? WHERE id = ?').run(qrisStr, router.id);
        } catch {}
      }
      message = 'String QRIS Statis berhasil disimpan ke pengaturan Payment Gateway (app_settings).';
    } catch (err) {
      error = err.message;
    }
  }

  const savedQris = String(store.getSetting('qris_static_string', '') || router?.qris_static || '').trim();

  const content = `
<header class="py-topbar">
    <h1>📷 Penerjemah QRIS (Gambar ↔ String)</h1>
    <div class="py-nav">
        <a href="/simple/admin/orders" class="py-pill">🧾 Order</a>
        <a href="/simple/admin/gateway" class="py-pill">💳 Payment Gateway</a>
        <a href="/simple/admin/qris" class="py-pill active">📷 QRIS Converter</a>
    </div>
</header>

<div class="py-wrap qris-wrap">
    ${message ? `<div class="py-alert success" role="alert">✅ ${e(message)}</div>` : ''}
    ${error ? `<div class="py-alert error" role="alert">⚠️ ${e(error)}</div>` : ''}

    <section class="qris-banner">
        <div>
            <h2>Konverter QRIS EMVCo 2 Arah</h2>
            <p>Seret / unggah / tempel (<code>Ctrl+V</code>) gambar QRIS untuk membaca string secara otomatis, atau masukkan string QRIS untuk menghasilkan gambar QRIS siap unduh (mendukung nominal dinamis).</p>
        </div>
        ${
          savedQris
            ? `<button type="button" class="btn-qris-ghost" id="btnLoadSaved" title="Muat string QRIS statis yang tersimpan di Payment Gateway">
                📂 Muat QRIS Tersimpan
            </button>`
            : ''
        }
    </section>

    <div class="qris-grid">
        <section class="py-panel qris-card">
            <div class="py-panel-hd">
                <h2>🖼️ Gambar QRIS → String</h2>
                <span class="qris-badge-pill">Auto Decode</span>
            </div>
            <div class="py-panel-bd">
                <div class="qris-dropzone" id="dropzone" tabindex="0" role="button" aria-label="Seret atau pilih gambar QRIS">
                    <input type="file" id="qrisFileInput" accept="image/*" hidden>
                    <div class="dz-empty" id="dzEmpty">
                        <div class="dz-icon">📤</div>
                        <div class="dz-title">Seret &amp; Lepas Gambar QRIS di sini</div>
                        <div class="dz-sub">atau klik untuk pilih file (PNG, JPG, WEBP) · bisa juga <b>Ctrl+V</b></div>
                    </div>
                    <div class="dz-preview" id="dzPreview" hidden>
                        <img id="dzPreviewImg" alt="Preview gambar QRIS">
                        <div class="dz-preview-bar">
                            <span id="dzFileName" class="dz-filename">-</span>
                            <button type="button" class="btn-mini" id="btnResetUpload">✕ Ganti Gambar</button>
                        </div>
                    </div>
                </div>

                <div class="qris-status" id="decodeStatus" hidden></div>

                <div class="form-group mt-3 mb-2">
                    <div class="qris-lbl-row">
                        <label class="form-lbl mb-0" for="decodedString">Hasil String QRIS (EMVCo)</label>
                        <span class="qris-char-cnt" id="decodedLen">0 karakter</span>
                    </div>
                    <textarea class="py-ctrl qris-textarea" id="decodedString" rows="4"
                              placeholder="String QRIS hasil pembacaan gambar akan muncul otomatis di sini..." readonly></textarea>
                </div>

                <div class="qris-meta-grid" id="decodedMeta" hidden></div>

                <div class="qris-actions">
                    <button type="button" class="btn-qris primary" id="btnCopyDecoded" disabled>📋 Salin String</button>
                    <button type="button" class="btn-qris secondary" id="btnSendToEncoder" disabled>➡️ Buat Gambar QR</button>
                    <form method="post" action="" id="saveQrisForm" class="d-inline">
                        <input type="hidden" name="csrf" value="${e(csrfToken)}">
                        <input type="hidden" name="action" value="save_qris_static">
                        <input type="hidden" name="qris_static_string" id="saveQrisInput" value="">
                        <button type="submit" class="btn-qris success" id="btnSaveGateway" disabled
                                title="Simpan hasil string sebagai QRIS Static di Payment Gateway">
                            💾 Simpan ke Gateway
                        </button>
                    </form>
                </div>
            </div>
        </section>

        <section class="py-panel qris-card">
            <div class="py-panel-hd">
                <h2>🔤 String → Gambar QRIS</h2>
                <span class="qris-badge-pill purple">Live Render</span>
            </div>
            <div class="py-panel-bd">
                <div class="form-group mb-2">
                    <div class="qris-lbl-row">
                        <label class="form-lbl mb-0" for="encodeInput">String QRIS (EMVCo)</label>
                        <button type="button" class="qris-link-btn" id="btnClearEncode">Bersihkan</button>
                    </div>
                    <textarea class="py-ctrl qris-textarea" id="encodeInput" rows="4"
                              placeholder="Tempel string QRIS (diawali 000201...) untuk langsung dibuat gambar QR-nya...">${e(savedQris)}</textarea>
                </div>

                <div class="qris-opts-row">
                    <div class="form-group mb-2">
                        <label class="form-lbl" for="dynamicAmount">Nominal Dinamis (Opsional, Rp)</label>
                        <input class="py-ctrl" id="dynamicAmount" type="number" min="0" step="500" placeholder="Kosong = Statis asli">
                        <div class="preset-row">
                            <button type="button" class="preset-btn" data-amt="0">Statis</button>
                            <button type="button" class="preset-btn" data-amt="5000">5rb</button>
                            <button type="button" class="preset-btn" data-amt="10000">10rb</button>
                            <button type="button" class="preset-btn" data-amt="25000">25rb</button>
                            <button type="button" class="preset-btn" data-amt="50000">50rb</button>
                            <button type="button" class="preset-btn" data-amt="100000">100rb</button>
                        </div>
                    </div>

                    <div class="form-group mb-2">
                        <label class="form-lbl" for="qrStyle">Tampilan Gambar</label>
                        <select class="py-ctrl" id="qrStyle">
                            <option value="poster" selected>Kartu Poster QRIS (Merchant + Nominal)</option>
                            <option value="plain">QR Polos (Putih Bersih)</option>
                        </select>
                        <div class="preset-row mt-1">
                            <select class="py-ctrl qris-size-sel" id="qrSize" aria-label="Ukuran QR">
                                <option value="320">Ukuran 320px</option>
                                <option value="440" selected>Ukuran 440px (Standar)</option>
                                <option value="640">Ukuran 640px (HD Cetak)</option>
                            </select>
                        </div>
                    </div>
                </div>

                <div class="qris-meta-grid" id="encodeMeta" hidden></div>

                <div class="qris-output-box" id="qrOutputBox">
                    <div class="qris-empty-qr" id="qrEmptyHint">
                        <div>📱</div>
                        <span>Masukkan string QRIS di atas untuk menampilkan gambar QR secara otomatis.</span>
                    </div>
                    <canvas id="qrOutputCanvas" hidden></canvas>
                    <div id="qrScratch" style="position:absolute;left:-9999px;top:-9999px;" aria-hidden="true"></div>
                </div>

                <div class="qris-actions">
                    <button type="button" class="btn-qris primary" id="btnDownloadPng" disabled>⬇️ Unduh PNG</button>
                    <button type="button" class="btn-qris secondary" id="btnCopyImg" disabled>🖼️ Salin Gambar</button>
                    <button type="button" class="btn-qris secondary" id="btnCopyEncodedStr" disabled>📋 Salin String Hasil</button>
                </div>
            </div>
        </section>
    </div>
</div>`;

  const extraScripts = `
<script>window.QRIS_TOOL_CFG = { savedQris: ${JSON.stringify(savedQris)} };</script>
<script src="https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.min.js" defer></script>
<script src="https://cdn.jsdelivr.net/npm/qrcodejs@1.0.0/qrcode.min.js" defer></script>
<script src="/assets/backend/js/payment-qris.js" defer></script>`;

  res.html(
    renderLayout(req, {
      pageTitle: 'Penerjemah QRIS (Gambar ↔ String)',
      bodyClass: 'light',
      pageCss: ['css/payment-gateway.css', 'css/payment-qris.css'],
      content,
      extraScripts,
    })
  );
}

// ==================== 4. MANAJEMEN SELLER (/simple/admin/sellers) ====================

function slRupiah(amount) {
  return `Rp ${formatNumber(Math.trunc(Number(amount || 0)))}`;
}

function slWaLink(phone, username, balance) {
  let digits = String(phone || '').replace(/\D+/g, '');
  if (digits.length < 8) return '';
  if (digits.startsWith('0')) digits = '62' + digits.slice(1);
  else if (!digits.startsWith('62')) digits = '62' + digits;
  const msg = `Halo ${username}, info saldo Seller DOiTWiFi saat ini: ${slRupiah(balance)}.`;
  return `https://wa.me/${digits}?text=${encodeURIComponent(msg)}`;
}

function handleAdminSellers(req, res) {
  if (!requireAdmin(req, res)) return;
  const db = store.app();
  const activeRouterId = getActiveRouterId(req);
  const firstRid = getFirstRouterId();
  const csrfToken = req.ensureCsrf('seller_csrf');

  // Ensure topup_logs & router_id assignment
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS topup_logs (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id       INTEGER NOT NULL,
        seller_name   TEXT NOT NULL DEFAULT '',
        amount        INTEGER NOT NULL DEFAULT 0,
        balance_after INTEGER NOT NULL DEFAULT 0,
        message       TEXT NOT NULL DEFAULT '',
        is_read       INTEGER NOT NULL DEFAULT 0,
        created_at    DATETIME NOT NULL DEFAULT (datetime('now', '+7 hours'))
      )
    `);
    db.prepare("UPDATE users SET router_id = ? WHERE role = 'seller' AND (router_id IS NULL OR router_id <= 0)").run(firstRid);
  } catch {}

  const redirectFlash = (msg, type = 'success') => {
    req.session.seller_flash = { message: msg, type };
    return res.redirect('/simple/admin/sellers');
  };

  if (req.method === 'POST') {
    const csrf = String(req.body.csrf_token || '');
    if (!req.verifyCsrf(csrf, 'seller_csrf')) {
      return redirectFlash('Token keamanan tidak valid. Muat ulang halaman lalu coba lagi.', 'error');
    }

    const action = String(req.body.action || '').trim();
    try {
      if (action === 'add') {
        const username = String(req.body.username || '').trim();
        const password = String(req.body.password || '');
        const phone = String(req.body.phone || '').trim();
        const telegram = String(req.body.telegram || '').trim();
        const chatId = String(req.body.chat_id || '').trim();
        const balance = Number(req.body.balance ?? 0);

        if (!username || !password) throw new Error('Username dan password wajib diisi.');
        if (password.length < 6) throw new Error('Password minimal 6 karakter.');
        if (!Number.isInteger(balance) || balance < 0) throw new Error('Saldo awal harus berupa angka 0 atau lebih.');

        const info = db
          .prepare(
            `INSERT INTO users (username, password_hash, role, phone, telegram, chat_id, balance, is_active, router_id)
             VALUES (?, ?, 'seller', ?, ?, ?, ?, 1, ?)`
          )
          .run(username, hashPassword(password), phone, telegram, chatId, balance, activeRouterId);
        const newId = Number(info.lastInsertRowid || 0);

        if (balance > 0 && newId > 0) {
          db.prepare(
            `INSERT INTO topup_logs (user_id, seller_name, amount, balance_after, message, is_read, created_at)
             VALUES (?, ?, ?, ?, ?, 0, ?)`
          ).run(newId, username, balance, balance, 'Saldo awal pendaftaran seller', nowDateTime());
        }
        return redirectFlash(`Seller "${username}" berhasil ditambahkan.`);
      }

      if (action === 'edit') {
        const id = Number(req.body.id || 0);
        const username = String(req.body.username || '').trim();
        const password = String(req.body.password || '');
        const phone = String(req.body.phone || '').trim();
        const telegram = String(req.body.telegram || '').trim();
        const chatId = String(req.body.chat_id || '').trim();
        const isActive = String(req.body.is_active || '0') === '1' ? 1 : 0;

        if (!id || !username) throw new Error('Data seller tidak valid.');
        if (password && password.length < 6) throw new Error('Password baru minimal 6 karakter.');

        if (password) {
          db.prepare(
            `UPDATE users SET username = ?, password_hash = ?, phone = ?, telegram = ?, chat_id = ?, is_active = ?
             WHERE id = ? AND role = 'seller' AND router_id = ?`
          ).run(username, hashPassword(password), phone, telegram, chatId, isActive, id, activeRouterId);
        } else {
          db.prepare(
            `UPDATE users SET username = ?, phone = ?, telegram = ?, chat_id = ?, is_active = ?
             WHERE id = ? AND role = 'seller' AND router_id = ?`
          ).run(username, phone, telegram, chatId, isActive, id, activeRouterId);
        }
        return redirectFlash(`Data seller "${username}" berhasil diperbarui.`);
      }

      if (action === 'toggle_status') {
        const id = Number(req.body.id || 0);
        const target = String(req.body.target_active || '1') === '1' ? 1 : 0;
        if (!id) throw new Error('ID seller tidak valid.');
        db.prepare("UPDATE users SET is_active = ? WHERE id = ? AND role = 'seller' AND router_id = ?").run(target, id, activeRouterId);
        return redirectFlash(target === 1 ? 'Akun seller diaktifkan kembali.' : 'Akun seller dinonaktifkan.');
      }

      if (action === 'delete') {
        const id = Number(req.body.id || 0);
        if (!id) throw new Error('ID seller tidak valid.');
        const info = db.prepare("DELETE FROM users WHERE id = ? AND role = 'seller' AND router_id = ?").run(id, activeRouterId);
        if (info.changes > 0) return redirectFlash('Seller berhasil dihapus.');
        return redirectFlash('Seller tidak ditemukan pada router ini.', 'error');
      }

      if (action === 'topup') {
        const id = Number(req.body.id || 0);
        const mode = String(req.body.mode || '').trim() === 'deduct' ? 'deduct' : 'add';
        const amount = Number(req.body.amount || 0);
        const msg = String(req.body.message || '').trim();

        if (!id || !Number.isInteger(amount) || amount < 1) {
          throw new Error('ID seller atau nominal saldo tidak valid.');
        }

        const seller = db
          .prepare("SELECT id, username, balance FROM users WHERE id = ? AND role = 'seller' AND router_id = ? LIMIT 1")
          .get(id, activeRouterId);
        if (!seller) throw new Error('Seller tidak ditemukan pada router ini.');

        const curBal = Number(seller.balance || 0);
        const delta = mode === 'deduct' ? -amount : amount;
        const newBal = curBal + delta;
        if (newBal < 0) {
          throw new Error(`Saldo seller tidak mencukupi untuk pemotongan ${slRupiah(amount)}.`);
        }

        db.prepare("UPDATE users SET balance = ? WHERE id = ? AND role = 'seller' AND router_id = ?").run(newBal, id, activeRouterId);
        const logNote = msg || (mode === 'deduct' ? 'Koreksi / potong saldo oleh admin' : 'Top up saldo oleh admin');
        db.prepare(
          `INSERT INTO topup_logs (user_id, seller_name, amount, balance_after, message, is_read, created_at)
           VALUES (?, ?, ?, ?, ?, 0, ?)`
        ).run(id, seller.username, delta, newBal, logNote, nowDateTime());

        const verb = mode === 'deduct' ? 'Potong saldo' : 'Top up';
        return redirectFlash(`${verb} ${slRupiah(amount)} untuk ${seller.username} berhasil. Saldo baru: ${slRupiah(newBal)}.`);
      }

      throw new Error('Aksi tidak dikenal.');
    } catch (err) {
      if (String(err.message || '').toLowerCase().includes('unique')) {
        return redirectFlash('Username sudah digunakan oleh akun lain.', 'error');
      }
      return redirectFlash(err.message, 'error');
    }
  }

  const flash = req.popFlash('seller_flash');

  const sellers = db
    .prepare(
      `SELECT id, username, phone, telegram, chat_id, balance, is_active, created_at
       FROM users WHERE role = 'seller' AND router_id = ?
       ORDER BY is_active DESC, balance DESC, id DESC`
    )
    .all(activeRouterId);

  const monthPrefix = `${nowMonth()}%`;
  const perfByUser = new Map();
  let monthVcTotal = 0;
  let monthOmset = 0;
  try {
    const perfRows = db
      .prepare(
        `SELECT l.user_id, COUNT(*) AS vc_cnt, COALESCE(SUM(l.sell_price), 0) AS omset, COALESCE(SUM(l.profit), 0) AS profit
         FROM seller_voucher_logs l
         INNER JOIN users u ON u.id = l.user_id
         WHERE l.created_at LIKE ? AND u.role = 'seller' AND u.router_id = ?
         GROUP BY l.user_id`
      )
      .all(monthPrefix, activeRouterId);
    for (const pr of perfRows) {
      const uid = Number(pr.user_id);
      const cnt = Number(pr.vc_cnt || 0);
      const omset = Number(pr.omset || 0);
      perfByUser.set(uid, { cnt, omset, profit: Number(pr.profit || 0) });
      monthVcTotal += cnt;
      monthOmset += omset;
    }
  } catch {}

  let topupLogs = [];
  let monthTopupSum = 0;
  try {
    topupLogs = db
      .prepare(
        `SELECT t.id, t.user_id, t.seller_name, t.amount, t.balance_after, t.message, t.is_read, t.created_at
         FROM topup_logs t
         INNER JOIN users u ON u.id = t.user_id
         WHERE u.router_id = ?
         ORDER BY t.id DESC LIMIT 50`
      )
      .all(activeRouterId);
    const tmRow = db
      .prepare(
        `SELECT COALESCE(SUM(t.amount), 0) AS s
         FROM topup_logs t
         INNER JOIN users u ON u.id = t.user_id
         WHERE t.amount > 0 AND t.created_at LIKE ? AND u.router_id = ?`
      )
      .get(monthPrefix, activeRouterId);
    monthTopupSum = Number(tmRow?.s || 0);
  } catch {}

  const totalSellers = sellers.length;
  let activeCount = 0;
  let inactiveCount = 0;
  let lowBalCount = 0;
  let totalBalance = 0;
  for (const s of sellers) {
    const bal = Number(s.balance || 0);
    const act = Number(s.is_active || 0) === 1;
    totalBalance += bal;
    if (act) {
      activeCount++;
      if (bal < 50000) lowBalCount++;
    } else {
      inactiveCount++;
    }
  }

  const sellerRowsHtml = sellers
    .map((s) => {
      const sid = Number(s.id);
      const bal = Number(s.balance || 0);
      const isAct = Number(s.is_active || 0) === 1;
      const isLow = isAct && bal < 50000;
      const perf = perfByUser.get(sid) || { cnt: 0, omset: 0, profit: 0 };
      const waHref = slWaLink(s.phone || '', s.username, bal);
      const initial = String(s.username || 'S').slice(0, 2).toUpperCase();
      const editJson = {
        id: sid,
        username: String(s.username || ''),
        phone: String(s.phone || ''),
        telegram: String(s.telegram || ''),
        chat_id: String(s.chat_id || ''),
        is_active: isAct ? 1 : 0,
      };
      const searchStr = `${s.username || ''} ${s.phone || ''} ${s.telegram || ''} ${s.chat_id || ''}`.toLowerCase();

      return `<tr class="sl-row"
          data-active="${isAct ? 'yes' : 'no'}"
          data-low="${isLow ? 'yes' : 'no'}"
          data-search="${e(searchStr)}">
          <td>
              <div class="seller-cell">
                  <span class="avatar-badge">${e(initial)}</span>
                  <div>
                      <span class="u-name">${e(s.username)}</span>
                      <span class="u-meta">
                          #${sid}${s.telegram ? ' · TG: ' + e(s.telegram) : ''}${s.chat_id ? ' · ID: ' + e(s.chat_id) : ''}
                      </span>
                  </div>
              </div>
          </td>
          <td>
              ${
                s.phone
                  ? `<span style="font-family:monospace;font-size:.81rem;display:block;">${e(s.phone)}</span>
                     ${waHref ? `<a class="btn-act btn-wa" href="${e(waHref)}" target="_blank" rel="noopener noreferrer">💬 WA</a>` : ''}`
                  : '<span style="color:var(--sl-muted);">-</span>'
              }
          </td>
          <td>
              <span class="bal-val ${isLow ? 'bal-low' : ''}">${e(slRupiah(bal))}</span>
              ${isLow ? '<span class="u-meta" style="color:#d97706;">Saldo rendah</span>' : ''}
          </td>
          <td style="white-space:nowrap;">
              <span style="font-weight:700;display:block;">${perf.cnt} voucher</span>
              <span class="u-meta">Omset: ${e(slRupiah(perf.omset))}</span>
          </td>
          <td>
              ${isAct ? '<span class="st-pill on">✔ Aktif</span>' : '<span class="st-pill off">⛔ Nonaktif</span>'}
          </td>
          <td>
              <div class="act-row">
                  <button type="button" class="btn-act btn-topup"
                          onclick='openTopupModal(${sid}, ${safeJsonAttr(String(s.username || ''))}, ${bal})'>
                      💰 Top Up
                  </button>
                  <button type="button" class="btn-act btn-ed"
                          onclick='openEditModal(${safeJsonAttr(editJson)})'>
                      ✏️ Edit
                  </button>
                  <form method="post" class="act-form"
                        data-title="${isAct ? 'Nonaktifkan Seller?' : 'Aktifkan Seller?'}"
                        data-text="${isAct ? 'Seller tidak akan bisa login selama dinonaktifkan.' : 'Aktifkan kembali akun seller ini?'}"
                        data-confirm="Ya, Lanjutkan"
                        data-color="${isAct ? '#d97706' : '#16a34a'}">
                      <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                      <input type="hidden" name="action" value="toggle_status">
                      <input type="hidden" name="id" value="${sid}">
                      <input type="hidden" name="target_active" value="${isAct ? '0' : '1'}">
                      <button type="submit" class="btn-act btn-tog" title="${isAct ? 'Nonaktifkan' : 'Aktifkan'}">
                          ${isAct ? '⏸' : '▶'}
                      </button>
                  </form>
                  <form method="post" class="act-form"
                        data-title="Hapus Seller?"
                        data-text="Akun seller ${e(s.username)} akan dihapus permanen."
                        data-confirm="Ya, Hapus"
                        data-color="#e11d48">
                      <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                      <input type="hidden" name="action" value="delete">
                      <input type="hidden" name="id" value="${sid}">
                      <button type="submit" class="btn-act btn-del" title="Hapus seller">🗑️</button>
                  </form>
              </div>
          </td>
      </tr>`;
    })
    .join('');

  const topupRowsHtml =
    topupLogs.length === 0
      ? '<tr><td colspan="6" class="empty-cell">Belum ada riwayat top up saldo.</td></tr>'
      : topupLogs
          .map((lg) => {
            const amt = Number(lg.amount || 0);
            const isNeg = amt < 0;
            return `<tr>
              <td style="white-space:nowrap;font-size:.8rem;color:var(--sl-muted);">${e(lg.created_at)}</td>
              <td><strong>${e(lg.seller_name)}</strong></td>
              <td style="font-weight:800;white-space:nowrap;color:${isNeg ? '#e11d48' : '#16a34a'};">
                  ${isNeg ? '-' : '+'}${e(slRupiah(Math.abs(amt)))}
              </td>
              <td style="font-weight:700;white-space:nowrap;">${e(slRupiah(lg.balance_after))}</td>
              <td style="font-size:.82rem;color:var(--sl-muted);">${e(lg.message || '-')}</td>
              <td>
                  ${Number(lg.is_read || 0) === 1 ? '<span class="st-pill on">Dibaca</span>' : '<span class="st-pill new">Baru</span>'}
              </td>
            </tr>`;
          })
          .join('');

  const content = `
<header class="sl-topbar">
    <h1>👥 Manajemen Seller</h1>
    <div class="sl-nav">
        <button type="button" class="sl-pill active" id="tabBtnSellers" onclick="switchTab('sellers')">👥 Seller (${totalSellers})</button>
        <button type="button" class="sl-pill" id="tabBtnLogs" onclick="switchTab('logs')">📜 Riwayat Top Up (${topupLogs.length})</button>
        <button type="button" class="sl-pill primary" onclick="openAddModal()">＋ Tambah Seller</button>
    </div>
</header>

<div class="sl-wrap">
    ${
      flash
        ? `<div class="sl-alert ${flash.type === 'success' ? 'success' : 'error'}" role="alert">
            ${flash.type === 'success' ? '✅ ' : '⚠️ '}${e(flash.message)}
        </div>`
        : ''
    }

    <section class="kpi-grid">
        <button type="button" class="kpi-card c-bal" onclick="switchTab('logs')">
            <div class="kpi-lbl">Total Saldo Seller</div>
            <div class="kpi-val">${e(slRupiah(totalBalance))}</div>
            <div class="kpi-sub">Top up bulan ini: ${e(slRupiah(monthTopupSum))}</div>
        </button>

        <button type="button" class="kpi-card c-all" onclick="switchTab('sellers'); setSellerFilter('all')">
            <div class="kpi-lbl">Total Seller</div>
            <div class="kpi-val">${totalSellers}</div>
            <div class="kpi-sub">${activeCount} aktif · ${inactiveCount} nonaktif</div>
        </button>

        <div class="kpi-card c-vc" style="cursor:default;">
            <div class="kpi-lbl">Voucher Bulan Ini</div>
            <div class="kpi-val">${formatNumber(monthVcTotal)}</div>
            <div class="kpi-sub">Omset: ${e(slRupiah(monthOmset))}</div>
        </div>

        <button type="button" class="kpi-card c-low" onclick="switchTab('sellers'); setSellerFilter('low')">
            <div class="kpi-lbl">Saldo &lt; Rp 50rb</div>
            <div class="kpi-val">${lowBalCount}</div>
            <div class="kpi-sub">${lowBalCount > 0 ? 'Seller aktif perlu top up' : 'Semua saldo aman'}</div>
        </button>
    </section>

    <section class="sl-panel tab-pane-box" id="paneSellers">
        <div class="sl-toolbar">
            <input type="search" id="q" class="sl-input" placeholder="🔍 Cari username seller, No. WA, Telegram, atau Chat ID..." autocomplete="off">
            <div class="sl-nav">
                <button type="button" class="sl-pill active" data-sf="all">Semua (${totalSellers})</button>
                <button type="button" class="sl-pill" data-sf="active">Aktif (${activeCount})</button>
                <button type="button" class="sl-pill" data-sf="low">Saldo Rendah (${lowBalCount})</button>
                <button type="button" class="sl-pill" data-sf="inactive">Nonaktif (${inactiveCount})</button>
            </div>
        </div>

        <div class="sl-table-wrap">
            <table class="sl-table">
                <thead>
                    <tr>
                        <th>Seller</th>
                        <th>Kontak WA</th>
                        <th>Saldo</th>
                        <th>Bulan Ini</th>
                        <th>Status</th>
                        <th>Aksi</th>
                    </tr>
                </thead>
                <tbody>
                    ${sellerRowsHtml}
                    <tr id="emptyRow" style="${sellers.length > 0 ? 'display:none;' : ''}">
                        <td colspan="6" class="empty-cell">Belum ada data seller yang sesuai filter.</td>
                    </tr>
                </tbody>
            </table>
        </div>
    </section>

    <section class="sl-panel tab-pane-box" id="paneLogs" hidden>
        <div class="sl-toolbar">
            <strong style="font-size:.9rem;">📜 50 Riwayat Top Up &amp; Koreksi Saldo Terbaru</strong>
            <button type="button" class="sl-pill" onclick="switchTab('sellers')">← Kembali ke Daftar Seller</button>
        </div>

        <div class="sl-table-wrap">
            <table class="sl-table">
                <thead>
                    <tr>
                        <th>Waktu</th>
                        <th>Seller</th>
                        <th>Nominal</th>
                        <th>Saldo Akhir</th>
                        <th>Catatan</th>
                        <th>Notif</th>
                    </tr>
                </thead>
                <tbody>${topupRowsHtml}</tbody>
            </table>
        </div>
    </section>
</div>

<div class="modal fade" id="modalAdd" tabindex="-1" role="dialog" aria-hidden="true">
    <div class="modal-dialog modal-dialog-centered" role="document">
        <form method="post" class="modal-content" autocomplete="off">
            <div class="modal-header py-3">
                <h5 class="modal-title" style="font-weight:800;font-size:1rem;">➕ Tambah Seller Baru</h5>
                <button type="button" class="close" data-dismiss="modal" style="color:var(--sl-muted);"><span>&times;</span></button>
            </div>
            <div class="modal-body">
                <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                <input type="hidden" name="action" value="add">

                <div class="form-row">
                    <div class="col-6 form-group">
                        <label for="add-username">Username *</label>
                        <input id="add-username" name="username" class="form-control" required maxlength="100" placeholder="Contoh: warung_budi">
                    </div>
                    <div class="col-6 form-group">
                        <label for="add-password">Password * <small>(min 6)</small></label>
                        <input id="add-password" name="password" type="password" class="form-control" required minlength="6">
                    </div>
                    <div class="col-6 form-group">
                        <label for="add-balance">Saldo Awal (Rp)</label>
                        <input id="add-balance" name="balance" type="number" min="0" step="1000" value="0" class="form-control">
                    </div>
                    <div class="col-6 form-group">
                        <label for="add-phone">No. WhatsApp</label>
                        <input id="add-phone" name="phone" class="form-control" placeholder="08xxxxxxxxxx">
                    </div>
                    <div class="col-6 form-group mb-0">
                        <label for="add-telegram">Username Telegram</label>
                        <input id="add-telegram" name="telegram" class="form-control" placeholder="@username">
                    </div>
                    <div class="col-6 form-group mb-0">
                        <label for="add-chatid">Chat ID Telegram</label>
                        <input id="add-chatid" name="chat_id" class="form-control" placeholder="Opsional">
                    </div>
                </div>
            </div>
            <div class="modal-footer py-2">
                <button type="button" class="btn btn-sm btn-secondary" data-dismiss="modal">Batal</button>
                <button type="submit" class="btn btn-sm btn-success font-weight-bold px-3">💾 Simpan Seller</button>
            </div>
        </form>
    </div>
</div>

<div class="modal fade" id="modalEdit" tabindex="-1" role="dialog" aria-hidden="true">
    <div class="modal-dialog modal-dialog-centered" role="document">
        <form method="post" class="modal-content" autocomplete="off">
            <div class="modal-header py-3">
                <h5 class="modal-title" style="font-weight:800;font-size:1rem;">✏️ Edit Data Seller</h5>
                <button type="button" class="close" data-dismiss="modal" style="color:var(--sl-muted);"><span>&times;</span></button>
            </div>
            <div class="modal-body">
                <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                <input type="hidden" name="action" value="edit">
                <input type="hidden" name="id" id="edit-id">

                <div class="form-row">
                    <div class="col-6 form-group">
                        <label for="edit-username">Username *</label>
                        <input id="edit-username" name="username" class="form-control" required>
                    </div>
                    <div class="col-6 form-group">
                        <label for="edit-password">Password Baru <small>(opsional)</small></label>
                        <input id="edit-password" name="password" type="password" minlength="6" class="form-control" placeholder="Kosongkan jika tetap">
                    </div>
                    <div class="col-6 form-group">
                        <label for="edit-phone">No. WhatsApp</label>
                        <input id="edit-phone" name="phone" class="form-control">
                    </div>
                    <div class="col-6 form-group">
                        <label for="edit-active">Status Akun</label>
                        <select id="edit-active" name="is_active" class="form-control">
                            <option value="1">✔ Aktif</option>
                            <option value="0">⛔ Nonaktif</option>
                        </select>
                    </div>
                    <div class="col-6 form-group mb-0">
                        <label for="edit-telegram">Telegram</label>
                        <input id="edit-telegram" name="telegram" class="form-control">
                    </div>
                    <div class="col-6 form-group mb-0">
                        <label for="edit-chatid">Chat ID</label>
                        <input id="edit-chatid" name="chat_id" class="form-control">
                    </div>
                </div>
            </div>
            <div class="modal-footer py-2">
                <button type="button" class="btn btn-sm btn-secondary" data-dismiss="modal">Batal</button>
                <button type="submit" class="btn btn-sm btn-primary font-weight-bold px-3">💾 Simpan Perubahan</button>
            </div>
        </form>
    </div>
</div>

<div class="modal fade" id="modalTopup" tabindex="-1" role="dialog" aria-hidden="true">
    <div class="modal-dialog modal-dialog-centered" role="document">
        <form method="post" class="modal-content" autocomplete="off">
            <div class="modal-header py-3">
                <h5 class="modal-title" style="font-weight:800;font-size:1rem;">💰 Top Up Saldo: <span id="tp-name"></span></h5>
                <button type="button" class="close" data-dismiss="modal" style="color:var(--sl-muted);"><span>&times;</span></button>
            </div>
            <div class="modal-body">
                <input type="hidden" name="csrf_token" value="${e(csrfToken)}">
                <input type="hidden" name="action" value="topup">
                <input type="hidden" name="id" id="tp-id">

                <div class="bal-preview" id="tpPreview">
                    <span>Saldo sekarang: <strong id="tpCur">Rp 0</strong></span>
                    <span>Setelah proses: <strong id="tpAfter">Rp 0</strong></span>
                </div>

                <div class="form-row">
                    <div class="col-5 form-group">
                        <label for="tp-mode">Jenis Transaksi</label>
                        <select id="tp-mode" name="mode" class="form-control" onchange="updateTopupPreview()">
                            <option value="add">➕ Tambah Saldo</option>
                            <option value="deduct">➖ Potong / Koreksi</option>
                        </select>
                    </div>
                    <div class="col-7 form-group">
                        <label for="tp-amount">Nominal (Rp) *</label>
                        <input id="tp-amount" name="amount" type="number" min="1" step="1" class="form-control" required oninput="updateTopupPreview()">
                    </div>
                </div>

                <div class="preset-row mb-3">
                    <button type="button" class="preset-btn" onclick="setTopupAmt(25000)">+25rb</button>
                    <button type="button" class="preset-btn" onclick="setTopupAmt(50000)">+50rb</button>
                    <button type="button" class="preset-btn" onclick="setTopupAmt(100000)">+100rb</button>
                    <button type="button" class="preset-btn" onclick="setTopupAmt(250000)">+250rb</button>
                    <button type="button" class="preset-btn" onclick="setTopupAmt(500000)">+500rb</button>
                </div>

                <div class="form-group mb-0">
                    <label for="tp-message">Catatan (tampil di notifikasi seller)</label>
                    <input id="tp-message" name="message" class="form-control" maxlength="500" placeholder="Contoh: Transfer BCA / Cash tunai">
                </div>
            </div>
            <div class="modal-footer py-2">
                <button type="button" class="btn btn-sm btn-secondary" data-dismiss="modal">Batal</button>
                <button type="submit" class="btn btn-sm btn-success font-weight-bold px-3">✔ Proses Saldo</button>
            </div>
        </form>
    </div>
</div>`;

  res.html(
    renderLayout(req, {
      pageTitle: 'Manajemen Seller',
      bodyClass: 'light',
      pageCss: ['css/admin-seller.css'],
      content,
      extraScripts: '<script src="/assets/backend/js/admin-seller.js"></script>',
    })
  );
}

function registerAdminPaymentSellerRoutes(router) {
  router.all('/simple/admin/orders', handleAdminOrders);
  router.all('/simple/admin/gateway', handleAdminGateway);
  router.all('/simple/admin/qris', handleAdminQris);
  router.all('/simple/admin/sellers', handleAdminSellers);
}

module.exports = { registerAdminPaymentSellerRoutes };
