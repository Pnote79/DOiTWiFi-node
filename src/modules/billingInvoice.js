'use strict';

/**
 * Tagihan Bulanan & Invoice/Kwitansi Pro + Studio Tema — 100% Parity with PHP:
 *  - simple/app/admin/income/income.php  -> /simple/admin/billing
 *  - simple/app/admin/income/invoice.php -> /simple/invoice (& ?settings=1, ?embed=1, ?preview=1)
 */

const store = require('../lib/db');
const renderLayout = require('../views/layout');
const { requireAdmin } = require('./auth');
const { markPaidInRouterQueue } = require('./shop');
const {
  e,
  formatNumber,
  formatDateOnly,
  nowDate,
  nowDateTime,
  splitDnsBrand,
  ip4,
  normalizeWa62,
  parseQueueComment,
  formatMaxLimit,
  cleanQueueName,
  signInvoicePayload,
  verifyInvoicePayload,
} = require('../lib/utils');

// ==================== INVOICE THEME PRESETS & SETTINGS ====================

const INVOICE_THEMES = {
  navy: {
    label: 'Navy Pro',
    desc: 'Header navy gelap elegan',
    hd_bg: 'linear-gradient(135deg, #0f172a 0%, #1e293b 100%)',
    hd_text: '#ffffff',
    hd_sub: '#cbd5e1',
    hd_meta: '#94a3b8',
    brand_accent: '#ef4444',
    paid_color: '#16a34a',
    paid_grad: 'linear-gradient(135deg, #16a34a, #10b981)',
    paid_soft: '#f0fdf4',
    unpaid_color: '#e11d48',
    unpaid_grad: 'linear-gradient(135deg, #e11d48, #f97316)',
    unpaid_soft: '#fff1f2',
    tbl_bg: '#0f172a',
    tbl_text: '#ffffff',
    swatch: ['#0f172a', '#334155', '#ef4444'],
  },
  ocean: {
    label: 'Ocean Blue',
    desc: 'Biru modern segar',
    hd_bg: 'linear-gradient(135deg, #1e3a8a 0%, #0284c7 100%)',
    hd_text: '#ffffff',
    hd_sub: '#e0f2fe',
    hd_meta: '#bae6fd',
    brand_accent: '#fde047',
    paid_color: '#059669',
    paid_grad: 'linear-gradient(135deg, #059669, #10b981)',
    paid_soft: '#ecfdf5',
    unpaid_color: '#ea580c',
    unpaid_grad: 'linear-gradient(135deg, #ea580c, #f97316)',
    unpaid_soft: '#fff7ed',
    tbl_bg: '#1e3a8a',
    tbl_text: '#ffffff',
    swatch: ['#1e3a8a', '#0284c7', '#38bdf8'],
  },
  emerald: {
    label: 'Emerald Fresh',
    desc: 'Hijau zamrud bersih',
    hd_bg: 'linear-gradient(135deg, #064e3b 0%, #059669 100%)',
    hd_text: '#ffffff',
    hd_sub: '#d1fae5',
    hd_meta: '#a7f3d0',
    brand_accent: '#fef08a',
    paid_color: '#16a34a',
    paid_grad: 'linear-gradient(135deg, #15803d, #22c55e)',
    paid_soft: '#f0fdf4',
    unpaid_color: '#dc2626',
    unpaid_grad: 'linear-gradient(135deg, #dc2626, #ef4444)',
    unpaid_soft: '#fef2f2',
    tbl_bg: '#064e3b',
    tbl_text: '#ffffff',
    swatch: ['#064e3b', '#059669', '#22c55e'],
  },
  royal: {
    label: 'Royal Violet',
    desc: 'Ungu premium eksklusif',
    hd_bg: 'linear-gradient(135deg, #3b0764 0%, #7c3aed 100%)',
    hd_text: '#ffffff',
    hd_sub: '#ede9fe',
    hd_meta: '#ddd6fe',
    brand_accent: '#f9a8d4',
    paid_color: '#10b981',
    paid_grad: 'linear-gradient(135deg, #059669, #10b981)',
    paid_soft: '#ecfdf5',
    unpaid_color: '#e11d48',
    unpaid_grad: 'linear-gradient(135deg, #be123c, #f43f5e)',
    unpaid_soft: '#fff1f2',
    tbl_bg: '#4c1d95',
    tbl_text: '#ffffff',
    swatch: ['#3b0764', '#7c3aed', '#c084fc'],
  },
  crimson: {
    label: 'Crimson Executive',
    desc: 'Merah tegas & profesional',
    hd_bg: 'linear-gradient(135deg, #7f1d1d 0%, #be123c 100%)',
    hd_text: '#ffffff',
    hd_sub: '#ffe4e6',
    hd_meta: '#fecdd3',
    brand_accent: '#fde047',
    paid_color: '#15803d',
    paid_grad: 'linear-gradient(135deg, #15803d, #16a34a)',
    paid_soft: '#f0fdf4',
    unpaid_color: '#d97706',
    unpaid_grad: 'linear-gradient(135deg, #b45309, #f59e0b)',
    unpaid_soft: '#fffbeb',
    tbl_bg: '#7f1d1d',
    tbl_text: '#ffffff',
    swatch: ['#7f1d1d', '#be123c', '#f43f5e'],
  },
  minimal: {
    label: 'Minimalist Clean',
    desc: 'Putih bersih, hemat tinta',
    hd_bg: 'linear-gradient(135deg, #f8fafc 0%, #ffffff 100%)',
    hd_text: '#0f172a',
    hd_sub: '#475569',
    hd_meta: '#64748b',
    brand_accent: '#2563eb',
    paid_color: '#15803d',
    paid_grad: 'linear-gradient(135deg, #15803d, #16a34a)',
    paid_soft: '#f0fdf4',
    unpaid_color: '#dc2626',
    unpaid_grad: 'linear-gradient(135deg, #dc2626, #ef4444)',
    unpaid_soft: '#fef2f2',
    tbl_bg: '#1e293b',
    tbl_text: '#ffffff',
    swatch: ['#f8fafc', '#2563eb', '#1e293b'],
  },
};

const INVOICE_DEFAULTS = {
  inv_theme: 'navy',
  inv_brand_name: '',
  inv_tagline: 'Layanan Internet Wi-Fi & Broadband Cepat',
  inv_meta: 'Koneksi Stabil · Dukungan Cepat · Billing Otomatis',
  inv_address: '',
  inv_title_paid: 'KWITANSI PEMBAYARAN',
  inv_title_unpaid: 'INVOICE TAGIHAN',
  inv_tag_paid: 'LUNAS (PAID)',
  inv_tag_unpaid: 'BELUM BAYAR (UNPAID)',
  inv_prefix_paid: 'KWT',
  inv_prefix_unpaid: 'INV',
  inv_billto_paid: 'Diterima Dari',
  inv_billto_unpaid: 'Ditagihkan Kepada',
  inv_item_desc: 'Langganan Internet Wi-Fi Bulanan',
  inv_stamp_paid: 'PEMBAYARAN LUNAS',
  inv_stamp_unpaid: 'MENUNGGU PEMBAYARAN',
  inv_note_paid:
    'Status layanan internet Anda AKTIF. Simpan dokumen ini sebagai bukti pembayaran resmi.\nHubungi admin melalui WhatsApp jika memerlukan bantuan teknis.',
  inv_note_unpaid:
    'Harap menyelesaikan tagihan sebelum jatuh tempo ({tempo}) untuk menghindari isolir otomatis.\nSetelah melakukan pembayaran, konfirmasi ke admin agar status segera diperbarui menjadi Lunas.',
  inv_footer_text: 'Terima kasih atas kepercayaan Anda.',
  inv_show_dns: '1',
  vc_theme: 'navy',
  vc_subtitle: 'Voucher Wi-Fi Hotspot',
  vc_code_label: 'Kode Voucher',
  vc_footer_tip: 'Login Hotspot: {dns}',
  vc_thermal_footer: 'Terima kasih · Selamat berselancar',
};

function loadInvoiceSettings() {
  const all = store.getAllSettings();
  const out = { ...INVOICE_DEFAULTS };
  for (const k of Object.keys(INVOICE_DEFAULTS)) {
    if (all[k] !== undefined && all[k] !== '') out[k] = String(all[k]);
  }
  if (!INVOICE_THEMES[out.inv_theme]) out.inv_theme = 'navy';
  return out;
}

function buildRowInvoiceMeta(row, req, invSettings) {
  const secret = store.getSetting('invoice_hmac_secret', 'doitwifi-inv-secret');
  const paid = Boolean(row.paid);
  const prefix = paid ? invSettings.inv_prefix_paid : invSettings.inv_prefix_unpaid;
  const docNo = `${prefix}-${nowDate().replace(/-/g, '').slice(2)}-${String(row.host || row.id || '001').split('.').pop().padStart(3, '0')}`;
  const payload = {
    id: docNo,
    name: row.name,
    host: row.host || row.target || '',
    phone: row.phone || '',
    due_date: row.date || '-',
    total: Number(row.amount || 0),
    paid,
    status: row.status || (paid ? 'l' : 'b'),
    max_limit: row.max_limit || '',
    paid_at: nowDateTime(),
    seller: req.session?.username || 'Admin',
  };
  const signed = signInvoicePayload(payload, secret);
  const viewUrl = `/simple/invoice?d=${encodeURIComponent(signed.d)}&sig=${encodeURIComponent(signed.sig)}`;
  const absUrl = `${req.origin}${viewUrl}`;
  const waDigits = normalizeWa62(row.phone || '');
  const brand = invSettings.inv_brand_name || splitDnsBrand(store.resolveActiveRouter(req).hotspot_dns || 'DOiT@WiFi').brandName;
  const hostClean = String(row.host || row.target || '').split(',')[0].split('/')[0].trim();
  const idLen = Math.max(0, parseInt(store.getSetting('billing_id_length', '3'), 10) || 3);
  const ipLast = /^\d{1,3}(\.\d{1,3}){3}$/.test(hostClean) ? hostClean.split('.').pop() : '';
  const clientId = ipLast ? (idLen > 0 ? String(parseInt(ipLast, 10)).padStart(idLen, '0') : String(parseInt(ipLast, 10))) : '';
  const cekLine = `\n\nCek Tagihan https://info.kwhotspot.online/Tagihan${clientId ? ` Dengan ID=${clientId}` : ''}`;
  const idLine = clientId ? `ID: ${clientId}\n` : '';
  const waMsg = paid
    ? `*${invSettings.inv_title_paid} - ${brand}*\nNo: ${docNo}\nPelanggan: ${row.name}\n${idLine}Nominal: *Rp ${formatNumber(row.amount)}*\nStatus: *LUNAS*\nJatuh Tempo Baru: ${row.date || '-'}${cekLine}\n\nLihat/Cetak Kwitansi:\n${absUrl}`
    : `*${invSettings.inv_title_unpaid} - ${brand}*\nNo: ${docNo}\nPelanggan: ${row.name}\n${idLine}Tagihan: *Rp ${formatNumber(row.amount)}*\nJatuh Tempo: ${row.date || '-'}\nStatus: *BELUM BAYAR*${cekLine}\n\nLihat Invoice:\n${absUrl}`;
  return { viewUrl, absUrl, waDigits, waMsg, docNo };
}

function normalizeTargetInput(target) {
  return String(target || '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => (ip4(p) && !p.includes('/') ? `${p}/32` : p))
    .join(',');
}

function normalizeMaxLimitInput(val) {
  const s = String(val || '').replace(/\s+/g, '');
  if (!s || s.toLowerCase() === 'unlimited' || s === '0' || s === '0/0') return '0/0';
  return s.includes('/') ? s : `${s}/${s}`;
}

function parseRupiahToK(val) {
  const d = parseInt(String(val || '').replace(/\D+/g, ''), 10) || 0;
  if (d > 0 && d < 1000) return d;
  return Math.round(d / 1000);
}

// ==================== 1. TAGIHAN BULANAN (/simple/admin/billing) ====================

async function handleAdminBillingPro(req, res) {
  if (!requireAdmin(req, res)) return;
  const router = store.resolveActiveRouter(req);
  const csrf = req.ensureCsrf('billing_csrf');
  const activeDefaultParent = String(router.queue_parent || '').trim();
  let selectedParent = String(req.query.parent || req.body.view_parent || activeDefaultParent || '__ALL__').trim();
  const filterStatus = ['semua', 'lunas', 'belum'].includes(String(req.query.status || '').toLowerCase())
    ? String(req.query.status).toLowerCase()
    : 'semua';
  const searchQ = String(req.query.q || '').trim();

  let successMsg = req.popFlash('bill_ok') || '';
  let errorMsg = req.popFlash('bill_err') || '';

  if (req.method === 'POST') {
    const act = String(req.body.action || req.body.act || '').trim();
    const backUrl = `/simple/admin/billing?parent=${encodeURIComponent(selectedParent)}`;

    try {
      if (act === 'set_default_parent') {
        const pName = String(req.body.parent_name || '').trim();
        if (router && router.id) {
          store.app().prepare('UPDATE mikrotik_devices SET queue_parent=? WHERE id=?').run(pName, router.id);
        }
        req.session.bill_ok = `Parent "${pName || '(kosong)'}" disimpan sebagai Default DB.`;
        return res.redirect(`/simple/admin/billing?parent=${encodeURIComponent(pName || '__ALL__')}`);
      }

      if (act === 'bayar' || act === 'pay') {
        const qid = String(req.body.queue_id || req.body.id || '').trim();
        const paid = await markPaidInRouterQueue(qid, { router, method: 'admin-cash' });
        req.session.bill_ok = `Pembayaran ${paid.raw_name || paid.name} (Rp ${formatNumber(paid.amount_rp)}) berhasil dicatat. Jatuh tempo baru: ${paid.due_date}. Isolir dihapus: ${paid.removed_isolir}.`;
        return res.redirect(backUrl);
      }

      if (act === 'add_customer' || act === 'edit_customer') {
        const api = await store.connectRouter(router, 5000);
        if (!api) throw new Error('Router MikroTik tidak terhubung.');
        try {
          const qid = String(req.body.queue_id || '').trim();
          const name = String(req.body.name || '').trim();
          const target = normalizeTargetInput(req.body.target || '');
          const parent = String(req.body.parent || activeDefaultParent || 'none').trim() || 'none';
          const maxLimit = normalizeMaxLimitInput(req.body.max_limit || '');
          const f1 = parseRupiahToK(req.body.amount_rp || '0');
          const f2 = req.body.field2_rp ? parseRupiahToK(req.body.field2_rp) : f1;
          const due = String(req.body.due_date || nowDate()).trim();
          const st = ['l', 'b', 'i', 't'].includes(String(req.body.status || 'b').toLowerCase())
            ? String(req.body.status).toLowerCase()
            : 'b';
          const note = String(req.body.note || '0').replace(/[|\r\n]/g, ' ').trim() || '0';
          const phone = String(req.body.phone || '').replace(/[|\r\n]/g, ' ').trim();
          if (!name || !target || f1 <= 0) throw new Error('Nama, Target IP, dan Nominal wajib diisi.');
          const comment = `${f1} | ${f2 || f1} | ${due} | ${st} | ${note} | ${phone}`;
          const payload = { name, target, parent, 'max-limit': maxLimit, comment };

          if (act === 'add_customer') {
            const out = await api.comm('/queue/simple/add', payload);
            if (out && out['!trap']) throw new Error(out['!trap'][0]?.message || 'Gagal menambah pelanggan.');
            req.session.bill_ok = `Pelanggan "${name}" (${target} · Rp ${formatNumber(f1 * 1000)}) berhasil ditambahkan.`;
          } else {
            if (!qid) throw new Error('ID queue tidak valid.');
            const out = await api.comm('/queue/simple/set', { '.id': qid, ...payload });
            if (out && out['!trap']) throw new Error(out['!trap'][0]?.message || 'Gagal memperbarui pelanggan.');
            req.session.bill_ok = `Data pelanggan "${name}" berhasil diperbarui.`;
          }
        } finally {
          api.disconnect();
        }
        return res.redirect(backUrl);
      }

      if (act === 'delete_customer') {
        const qid = String(req.body.queue_id || '').trim();
        const api = await store.connectRouter(router, 5000);
        if (!api) throw new Error('Router MikroTik tidak terhubung.');
        try {
          await api.comm('/queue/simple/remove', { '.id': qid });
        } finally {
          api.disconnect();
        }
        req.session.bill_ok = 'Pelanggan dihapus dari Simple Queue MikroTik.';
        return res.redirect(backUrl);
      }
    } catch (err) {
      req.session.bill_err = err.message;
      return res.redirect(backUrl);
    }
  }

  // Fetch Simple Queues from MikroTik
  const rows = [];
  const unformatted = [];
  const childCounts = new Map();
  const parentNames = new Set();
  if (activeDefaultParent) parentNames.add(activeDefaultParent);

  const api = await store.connectRouter(router, 5000);
  if (!api) {
    if (!errorMsg) errorMsg = 'Gagal mengambil Simple Queue dari router MikroTik. Periksa koneksi di Settings.';
  } else {
    try {
      const allQueues = await api.comm('/queue/simple/print', {
        '.proplist': '.id,name,parent,target,max-limit,comment,disabled',
      });
      for (const q of allQueues) {
        const p = String(q.parent || '').trim();
        if (p && p.toLowerCase() !== 'none') {
          parentNames.add(p);
          childCounts.set(p, (childCounts.get(p) || 0) + 1);
        }
      }
      for (const q of allQueues) {
        const qId = String(q['.id'] || '');
        const qName = String(q.name || '').trim();
        const qParent = String(q.parent || '').trim();
        const qTarget = String(q.target || '').trim();
        const qMax = formatMaxLimit(q['max-limit'] || '');
        const qCmt = String(q.comment || '').trim();
        const parsed = parseQueueComment(qCmt);
        const isRoot = !qParent || qParent.toLowerCase() === 'none' || childCounts.has(qName) || qName === activeDefaultParent;
        if (isRoot && qName) parentNames.add(qName);

        const matchParent = selectedParent === '__ALL__' || qParent === selectedParent;
        if (!matchParent) continue;

        if (!parsed) {
          if (qParent && qParent.toLowerCase() !== 'none' && !isRoot) {
            unformatted.push({ id: qId, name: qName, parent: qParent, target: qTarget, host: ip4(qTarget) || qTarget, max_limit: qMax });
          }
          continue;
        }
        rows.push({
          id: qId,
          name: qName,
          clean_name: cleanQueueName(qName),
          parent: qParent,
          target: qTarget,
          host: ip4(qTarget) || qTarget,
          max_limit: qMax,
          date: parsed.date,
          status: parsed.status,
          note: parsed.note,
          phone: parsed.phone,
          field1: parsed.field1,
          field2: parsed.field2,
          paid: parsed.paid,
          amount: parsed.amountRp,
        });
      }
    } finally {
      api.disconnect();
    }
  }

  // Sort: unpaid first, then alphabetical
  rows.sort((a, b) => (a.paid !== b.paid ? (a.paid ? 1 : -1) : a.name.localeCompare(b.name)));

  let totalPaid = 0, totalUnpaid = 0, paidCount = 0, unpaidCount = 0;
  for (const r of rows) {
    if (r.paid) { totalPaid += r.amount; paidCount++; }
    else { totalUnpaid += r.amount; unpaidCount++; }
  }
  const totalAll = totalPaid + totalUnpaid;
  const paidPct = rows.length ? Math.round((paidCount / rows.length) * 100) : 0;

  const invSettings = loadInvoiceSettings();
  const totalQueueCount = Array.from(childCounts.values()).reduce((a, b) => a + b, 0);
  const parentList = Array.from(parentNames).sort((a, b) => {
    if (a === activeDefaultParent) return -1;
    if (b === activeDefaultParent) return 1;
    return (childCounts.get(b) || 0) - (childCounts.get(a) || 0);
  });

  const parentOpts = `<option value="__ALL__" ${selectedParent === '__ALL__' ? 'selected' : ''}>Semua Parent (${totalQueueCount} queue)</option>` +
    parentList.map((p) => `<option value="${e(p)}" ${selectedParent === p ? 'selected' : ''}>${e(p)}${p === activeDefaultParent ? ' ★ Default' : ''} (${childCounts.get(p) || 0})</option>`).join('');

  const modalParentOpts = '<option value="none">none (Tanpa Parent)</option>' +
    parentList.map((p) => `<option value="${e(p)}">${e(p)}</option>`).join('');

  const trsHtml = rows.map((row) => {
    const inv = buildRowInvoiceMeta(row, req, invSettings);
    const waHref = inv.waDigits ? `https://wa.me/${inv.waDigits}?text=${encodeURIComponent(inv.waMsg)}` : `https://wa.me/?text=${encodeURIComponent(inv.waMsg)}`;
    return `<tr class="income-data-row"
        data-name="${e(row.name)}"
        data-target="${e(row.target)}"
        data-parent="${e(row.parent)}"
        data-phone="${e(row.phone)}"
        data-status="${row.paid ? 'lunas' : 'belum'}">
      <td>
        <span class="client-name">${e(row.name)}</span>
        <span class="client-meta">
          <span>${e(row.host)}</span>
          ${row.phone ? `<span>· ${e(row.phone)}</span>` : ''}
          ${row.max_limit ? `<span class="meta-chip rate">⚡ ${e(row.max_limit)}</span>` : ''}
          ${selectedParent === '__ALL__' && row.parent ? `<span class="meta-chip par">🗂️ ${e(row.parent)}</span>` : ''}
        </span>
      </td>
      <td style="white-space:nowrap;color:var(--inc-muted);">${e(row.date || '-')}</td>
      <td>${row.paid ? '<span class="st-badge paid">✔ Lunas</span>' : `<span class="st-badge unpaid">Belum (${e(row.status.toUpperCase())})</span>`}</td>
      <td class="amt-val ${row.paid ? 'paid' : 'unpaid'}">Rp ${formatNumber(row.amount)}</td>
      <td>
        <div class="act-group">
          ${!row.paid ? `<form method="post" action="/simple/admin/billing" class="d-inline" onsubmit="return confirm('Catat pembayaran LUNAS untuk ${e(row.name)} (Rp ${formatNumber(row.amount)})?');">
            <input type="hidden" name="action" value="bayar">
            <input type="hidden" name="queue_id" value="${e(row.id)}">
            <input type="hidden" name="view_parent" value="${e(selectedParent)}">
            <button type="submit" class="btn-pay">✔ Bayar</button>
          </form>` : ''}
          <button type="button" class="btn-edit" onclick='openCustModal(${JSON.stringify({ mode: 'edit', id: row.id, name: row.name, target: row.target, parent: row.parent, max_limit: row.max_limit, amount: row.field1 * 1000, field2: row.field2 * 1000, date: row.date, status: row.status, note: row.note, phone: row.phone })})'>✏️ Edit</button>
          <a class="btn-inv" href="${e(inv.viewUrl)}" target="_blank" rel="noopener">📄 ${row.paid ? 'Kwitansi' : 'Invoice'}</a>
          <a class="btn-wa-mini" href="${e(waHref)}" target="_blank" rel="noopener" title="Kirim via WhatsApp">💬 WA</a>
        </div>
      </td>
    </tr>`;
  }).join('');

  const unfmtHtml = unformatted.length
    ? `<section class="unfmt-box">
        <div class="unfmt-head"><span>💡 ${unformatted.length} Simple Queue di parent ini belum berformat tagihan bulanan (klik untuk melengkapi)</span></div>
        <div class="unfmt-list">
          ${unformatted.slice(0, 30).map((uf) => `<button type="button" class="unfmt-chip" onclick='openCustModal(${JSON.stringify({ mode: 'edit', id: uf.id, name: uf.name, target: uf.target, parent: uf.parent, max_limit: uf.max_limit, amount: 100000, field2: 100000, date: nowDate(), status: 'b', note: '0', phone: '' })})'>
            <b>${e(uf.name)}</b> <span style="color:var(--inc-muted);">${e(uf.host)}</span> <span style="color:var(--th-accent);font-weight:700;">✏️ Atur</span>
          </button>`).join('')}
        </div>
      </section>`
    : '';

  const content = `
<header class="inc-topbar">
  <h1>📋 Tagihan &amp; Pelanggan Bulanan</h1>
  <div class="inc-nav-pills">
    <a href="/simple/admin/income" class="inc-pill">📊 Ringkasan Income</a>
    <a href="/simple/admin/income?tab=pengeluaran" class="inc-pill">💸 Pengeluaran</a>
    <a href="/simple/admin/billing" class="inc-pill active">📋 Tagihan Bulanan</a>
    <a href="/simple/invoice?settings=1" class="inc-pill">🎨 Tema Invoice &amp; Voucher</a>
    <button type="button" class="inc-pill add-btn" onclick="openCustModal({mode:'add'})">➕ Tambah Pelanggan</button>
  </div>
</header>

<div class="inc-wrap">
  ${successMsg ? `<div class="inc-alert success" role="alert">✅ ${e(successMsg)}</div>` : ''}
  ${errorMsg ? `<div class="inc-alert error" role="alert">⚠️ ${e(errorMsg)}</div>` : ''}

  <section class="parent-strip">
    <div class="parent-strip-left">
      <label for="parentFilterSelect">🗂️ Parent Queue:</label>
      <form method="get" action="/simple/admin/billing" style="display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap;">
        <select id="parentFilterSelect" name="parent" class="parent-select" onchange="this.form.submit()">${parentOpts}</select>
      </form>
      ${selectedParent !== '__ALL__' && selectedParent !== activeDefaultParent ? `
      <form method="post" action="/simple/admin/billing" style="display:inline;">
        <input type="hidden" name="action" value="set_default_parent">
        <input type="hidden" name="parent_name" value="${e(selectedParent)}">
        <button type="submit" class="btn-inv">💾 Simpan sbg Default DB</button>
      </form>` : ''}
      <span class="db-badge">💾 Default DB: ${e(activeDefaultParent || 'Belum diset')}</span>
    </div>
  </section>

  <section class="sum-grid">
    <button type="button" class="sum-card all" onclick="setBillFilter('semua')">
      <div class="sum-lbl">Total Tagihan</div>
      <div class="sum-val">Rp ${formatNumber(totalAll)}</div>
      <div class="sum-sub">${rows.length} pelanggan · Parent: ${e(selectedParent === '__ALL__' ? 'Semua' : selectedParent)}</div>
    </button>
    <button type="button" class="sum-card paid" onclick="setBillFilter('lunas')">
      <div class="sum-lbl">Sudah Bayar (${paidPct}%)</div>
      <div class="sum-val">Rp ${formatNumber(totalPaid)}</div>
      <div class="sum-sub">${paidCount} pelanggan lunas</div>
    </button>
    <button type="button" class="sum-card unpaid" onclick="setBillFilter('belum')">
      <div class="sum-lbl">Belum Bayar</div>
      <div class="sum-val">Rp ${formatNumber(totalUnpaid)}</div>
      <div class="sum-sub">${unpaidCount} pelanggan menunggu bayar</div>
    </button>
  </section>

  <section class="inc-card">
    <div class="toolbar">
      <input type="search" id="billQ" class="search-input" value="${e(searchQ)}" placeholder="🔍 Cari nama pelanggan, IP target, parent, atau nomor WA..." oninput="applyBillFilter()">
      <div class="inc-nav-pills">
        <button type="button" class="inc-pill ${filterStatus === 'semua' ? 'active' : ''}" data-st="semua" onclick="setBillFilter('semua')">Semua (${rows.length})</button>
        <button type="button" class="inc-pill ${filterStatus === 'belum' ? 'active' : ''}" data-st="belum" onclick="setBillFilter('belum')">Belum Bayar (${unpaidCount})</button>
        <button type="button" class="inc-pill ${filterStatus === 'lunas' ? 'active' : ''}" data-st="lunas" onclick="setBillFilter('lunas')">Lunas (${paidCount})</button>
      </div>
    </div>
    <div class="table-wrap">
      <table class="bill-table">
        <thead><tr><th>Pelanggan</th><th>Jatuh Tempo</th><th>Status</th><th>Tagihan</th><th>Aksi</th></tr></thead>
        <tbody id="billTbody">
          ${trsHtml || '<tr><td colspan="5" class="empty-cell">Tidak ada data pelanggan berformat tagihan di parent ini.</td></tr>'}
        </tbody>
      </table>
    </div>
  </section>

  ${unfmtHtml}
</div>

<!-- MODAL TAMBAH / EDIT PELANGGAN -->
<div class="modal fade" id="custModal" tabindex="-1">
  <div class="modal-dialog modal-dialog-centered">
    <form class="modal-content" method="post" action="/simple/admin/billing">
      <div class="modal-header py-2">
        <h6 class="modal-title font-weight-bold" id="custModalTitle">➕ Tambah Pelanggan</h6>
        <button type="button" class="close" data-dismiss="modal">&times;</button>
      </div>
      <div class="modal-body">
        <input type="hidden" name="action" id="cm-action" value="add_customer">
        <input type="hidden" name="queue_id" id="cm-id" value="">
        <input type="hidden" name="view_parent" value="${e(selectedParent)}">
        <input type="hidden" name="csrf_token" value="${e(csrf)}">
        <div class="form-row">
          <div class="form-group col-md-6 mb-2"><label class="small">Nama Pelanggan / Queue</label><input name="name" id="cm-name" class="form-control form-control-sm" required></div>
          <div class="form-group col-md-6 mb-2"><label class="small">Target IP (mis. 10.10.1.5)</label><input name="target" id="cm-target" class="form-control form-control-sm" required></div>
        </div>
        <div class="form-row">
          <div class="form-group col-md-6 mb-2"><label class="small">Parent Queue</label><select name="parent" id="cm-parent" class="form-control form-control-sm">${modalParentOpts}</select></div>
          <div class="form-group col-md-6 mb-2"><label class="small">Max Limit (mis. 5M/10M)</label><input name="max_limit" id="cm-limit" class="form-control form-control-sm" placeholder="0/0"></div>
        </div>
        <div class="form-row">
          <div class="form-group col-md-4 mb-2"><label class="small">Harga Paket (Rp)</label><input name="amount_rp" id="cm-amt" type="number" class="form-control form-control-sm" value="100000" required></div>
          <div class="form-group col-md-4 mb-2"><label class="small">Tagihan Bulan Ini</label><input name="field2_rp" id="cm-f2" type="number" class="form-control form-control-sm" value="100000"></div>
          <div class="form-group col-md-4 mb-2"><label class="small">Jatuh Tempo</label><input name="due_date" id="cm-date" type="date" class="form-control form-control-sm" value="${nowDate()}"></div>
        </div>
        <div class="form-row">
          <div class="form-group col-md-4 mb-2"><label class="small">Status</label>
            <select name="status" id="cm-status" class="form-control form-control-sm">
              <option value="b">Belum Bayar (b)</option>
              <option value="l">Lunas (l)</option>
              <option value="i">Isolir (i)</option>
              <option value="t">Tertunda (t)</option>
            </select>
          </div>
          <div class="form-group col-md-3 mb-2"><label class="small">Catatan</label><input name="note" id="cm-note" class="form-control form-control-sm" value="0"></div>
          <div class="form-group col-md-5 mb-2"><label class="small">Nomor WhatsApp</label><input name="phone" id="cm-phone" class="form-control form-control-sm" placeholder="08xxxxxxxxxx"></div>
        </div>
      </div>
      <div class="modal-footer py-2 d-flex justify-content-between">
        <button type="button" id="cm-del-btn" class="btn btn-sm btn-outline-danger" style="display:none;" onclick="deleteCustomer()">🗑 Hapus</button>
        <div>
          <button type="button" class="btn btn-sm btn-secondary" data-dismiss="modal">Batal</button>
          <button type="submit" class="btn btn-sm btn-primary">💾 Simpan ke MikroTik</button>
        </div>
      </div>
    </form>
  </div>
</div>
<form id="delCustForm" method="post" action="/simple/admin/billing" style="display:none;">
  <input type="hidden" name="action" value="delete_customer">
  <input type="hidden" name="queue_id" id="del-qid" value="">
  <input type="hidden" name="view_parent" value="${e(selectedParent)}">
</form>`;

  const extraScripts = `<script>
var curSt = ${JSON.stringify(filterStatus)};
var defParent = ${JSON.stringify(selectedParent !== '__ALL__' ? selectedParent : (activeDefaultParent || 'none'))};
function setBillFilter(st) {
  curSt = st;
  document.querySelectorAll('[data-st]').forEach(b => b.classList.toggle('active', b.dataset.st === st));
  applyBillFilter();
}
function applyBillFilter() {
  var q = (document.getElementById('billQ').value || '').toLowerCase().trim();
  document.querySelectorAll('.income-data-row').forEach(tr => {
    var stOk = (curSt === 'semua' || tr.dataset.status === curSt);
    var hay = (tr.dataset.name + ' ' + tr.dataset.target + ' ' + tr.dataset.parent + ' ' + tr.dataset.phone).toLowerCase();
    tr.style.display = (stOk && (!q || hay.includes(q))) ? '' : 'none';
  });
}
function openCustModal(d) {
  var isEdit = d && d.mode === 'edit';
  document.getElementById('custModalTitle').textContent = isEdit ? '✏️ Edit Pelanggan: ' + d.name : '➕ Tambah Pelanggan Baru';
  document.getElementById('cm-action').value = isEdit ? 'edit_customer' : 'add_customer';
  document.getElementById('cm-id').value = isEdit ? (d.id || '') : '';
  document.getElementById('cm-name').value = isEdit ? (d.name || '') : '';
  document.getElementById('cm-target').value = isEdit ? (d.target || '') : '';
  document.getElementById('cm-parent').value = isEdit ? (d.parent || 'none') : defParent;
  document.getElementById('cm-limit').value = isEdit ? (d.max_limit || '') : '';
  document.getElementById('cm-amt').value = isEdit ? (d.amount || 100000) : 100000;
  document.getElementById('cm-f2').value = isEdit ? (d.field2 || d.amount || 100000) : 100000;
  document.getElementById('cm-date').value = isEdit && d.date ? d.date : ${JSON.stringify(nowDate())};
  document.getElementById('cm-status').value = isEdit ? (d.status || 'b') : 'b';
  document.getElementById('cm-note').value = isEdit ? (d.note || '0') : '0';
  document.getElementById('cm-phone').value = isEdit ? (d.phone || '') : '';
  document.getElementById('cm-del-btn').style.display = isEdit ? '' : 'none';
  $('#custModal').modal('show');
}
function deleteCustomer() {
  if (!confirm('Yakin hapus queue pelanggan ini dari MikroTik?')) return;
  document.getElementById('del-qid').value = document.getElementById('cm-id').value;
  document.getElementById('delCustForm').submit();
}
applyBillFilter();
</script>`;

  res.html(renderLayout(req, {
    pageTitle: 'Tagihan Bulanan & Pelanggan',
    pageCss: ['css/income-billing.css'],
    content,
    extraScripts,
  }));
}

// ==================== 2. INVOICE / KWITANSI PRO & STUDIO TEMA (/simple/invoice) ====================

function renderInvoiceStudio(req, res) {
  if (!requireAdmin(req, res)) return;

  if (req.method === 'POST') {
    for (const k of Object.keys(INVOICE_DEFAULTS)) {
      if (req.body[k] !== undefined) {
        store.setSetting(k, String(req.body[k]).trim());
      }
    }
    store.setSetting('inv_show_dns', req.body.inv_show_dns ? '1' : '0');
    return res.redirect('/simple/invoice?settings=1&saved=1');
  }

  const s = loadInvoiceSettings();
  const themeCards = Object.entries(INVOICE_THEMES).map(([key, t]) => `
    <label class="col-6 col-md-4 mb-2" style="cursor:pointer;">
      <input type="radio" name="inv_theme" value="${key}" ${s.inv_theme === key ? 'checked' : ''} class="d-none" onchange="updateThemeHighlight(this)">
      <div class="card p-2 h-100 inv-theme-card ${s.inv_theme === key ? 'border-primary' : ''}" style="border-width:2px;">
        <div class="d-flex mb-1" style="gap:4px;">
          ${t.swatch.map((c) => `<span style="width:18px;height:18px;border-radius:50%;background:${c};border:1px solid rgba(0,0,0,.15);"></span>`).join('')}
        </div>
        <strong style="font-size:12.5px;">${e(t.label)}</strong>
        <small class="text-muted" style="font-size:11px;">${e(t.desc)}</small>
      </div>
    </label>`).join('');

  const content = `
<header class="pro-topbar">
  <div><h2>🎨 Studio Tema Invoice, Kwitansi &amp; Voucher</h2><div class="pro-sub">Pilih preset warna &amp; ubah label dokumen persis seperti PHP — berlaku di Admin, Seller &amp; Portal</div></div>
  <div class="pro-actions">
    <a href="/simple/admin/billing" class="btn btn-sm btn-outline-primary">📋 Tagihan Bulanan</a>
    <a href="/simple/invoice?preview=1&paid=1" target="_blank" class="btn btn-sm btn-success">👁️ Preview Kwitansi</a>
    <a href="/simple/invoice?preview=1&paid=0" target="_blank" class="btn btn-sm btn-warning">👁️ Preview Invoice</a>
  </div>
</header>
<div class="pro-wrap">
  ${req.query.saved ? '<div class="alert alert-success py-2 small mb-3" style="border-radius:10px;">✅ Pengaturan tema &amp; label Invoice/Kwitansi berhasil disimpan.</div>' : ''}
  <div class="row">
    <div class="col-lg-7 mb-3">
      <form method="post" action="/simple/invoice?settings=1" id="invStudioForm">
        <div class="card mb-3">
          <div class="card-header">🎨 Pilih Preset Tema Warna</div>
          <div class="card-body"><div class="row">${themeCards}</div></div>
        </div>
        <div class="card mb-3">
          <div class="card-header">🏷️ Identitas Brand &amp; Label Dokumen</div>
          <div class="card-body">
            <div class="form-row">
              <div class="form-group col-md-6"><label class="small">Nama Brand Custom (kosong = otomatis router)</label><input name="inv_brand_name" class="form-control form-control-sm" value="${e(s.inv_brand_name)}"></div>
              <div class="form-group col-md-6"><label class="small">Tagline Header</label><input name="inv_tagline" class="form-control form-control-sm" value="${e(s.inv_tagline)}"></div>
            </div>
            <div class="form-row">
              <div class="form-group col-md-6"><label class="small">Info Meta / Layanan</label><input name="inv_meta" class="form-control form-control-sm" value="${e(s.inv_meta)}"></div>
              <div class="form-group col-md-6"><label class="small">Alamat / Kontak Kantor</label><input name="inv_address" class="form-control form-control-sm" value="${e(s.inv_address)}"></div>
            </div>
            <div class="form-row">
              <div class="form-group col-md-6"><label class="small">Judul Kwitansi (Lunas)</label><input name="inv_title_paid" class="form-control form-control-sm" value="${e(s.inv_title_paid)}"></div>
              <div class="form-group col-md-6"><label class="small">Judul Invoice (Belum Bayar)</label><input name="inv_title_unpaid" class="form-control form-control-sm" value="${e(s.inv_title_unpaid)}"></div>
            </div>
            <div class="form-row">
              <div class="form-group col-md-3"><label class="small">Tag Lunas</label><input name="inv_tag_paid" class="form-control form-control-sm" value="${e(s.inv_tag_paid)}"></div>
              <div class="form-group col-md-3"><label class="small">Tag Belum</label><input name="inv_tag_unpaid" class="form-control form-control-sm" value="${e(s.inv_tag_unpaid)}"></div>
              <div class="form-group col-md-3"><label class="small">Prefix Lunas</label><input name="inv_prefix_paid" class="form-control form-control-sm" value="${e(s.inv_prefix_paid)}"></div>
              <div class="form-group col-md-3"><label class="small">Prefix Belum</label><input name="inv_prefix_unpaid" class="form-control form-control-sm" value="${e(s.inv_prefix_unpaid)}"></div>
            </div>
            <div class="form-row">
              <div class="form-group col-md-3"><label class="small">Stempel Lunas</label><input name="inv_stamp_paid" class="form-control form-control-sm" value="${e(s.inv_stamp_paid)}"></div>
              <div class="form-group col-md-3"><label class="small">Stempel Belum</label><input name="inv_stamp_unpaid" class="form-control form-control-sm" value="${e(s.inv_stamp_unpaid)}"></div>
              <div class="form-group col-md-6"><label class="small">Deskripsi Item Layanan</label><input name="inv_item_desc" class="form-control form-control-sm" value="${e(s.inv_item_desc)}"></div>
            </div>
            <div class="form-row">
              <div class="form-group col-md-6"><label class="small">Catatan Kwitansi Lunas</label><textarea name="inv_note_paid" rows="3" class="form-control form-control-sm">${e(s.inv_note_paid)}</textarea></div>
              <div class="form-group col-md-6"><label class="small">Catatan Invoice Belum Bayar ({tempo})</label><textarea name="inv_note_unpaid" rows="3" class="form-control form-control-sm">${e(s.inv_note_unpaid)}</textarea></div>
            </div>
            <div class="form-row align-items-center">
              <div class="form-group col-md-8"><label class="small">Footer Dokumen</label><input name="inv_footer_text" class="form-control form-control-sm" value="${e(s.inv_footer_text)}"></div>
              <div class="form-group col-md-4 pt-3"><div class="custom-control custom-switch">
                <input type="checkbox" class="custom-control-input" id="showDns" name="inv_show_dns" value="1" ${s.inv_show_dns === '1' ? 'checked' : ''}>
                <label class="custom-control-label small" for="showDns">Tampilkan DNS Hotspot</label>
              </div></div>
            </div>
            <button type="submit" class="btn btn-primary btn-sm">💾 Simpan Tema &amp; Label</button>
          </div>
        </div>
      </form>
    </div>
    <div class="col-lg-5 mb-3">
      <div class="card" style="position:sticky;top:76px;">
        <div class="card-header d-flex justify-content-between align-items-center">
          <span>👁️ Live Preview <span class="badge badge-success ml-1">REALTIME</span></span>
          <div class="btn-group btn-group-sm">
            <button type="button" id="btnPrevPaid" class="btn btn-success btn-xs" onclick="setPrev(1)">Kwitansi Lunas</button>
            <button type="button" id="btnPrevUnpaid" class="btn btn-outline-danger btn-xs" onclick="setPrev(0)">Invoice Tagihan</button>
          </div>
        </div>
        <iframe id="invPrevFrame" src="/simple/invoice?preview=1&paid=1&embed=1" style="width:100%;height:680px;border:0;background:#fff;"></iframe>
      </div>
    </div>
  </div>
</div>
<script>
var prevPaid = 1;
var prevTimer = null;
function refreshLivePreview() {
  var form = document.getElementById('invStudioForm');
  if (!form) return;
  var params = new URLSearchParams();
  params.set('preview', '1');
  params.set('paid', String(prevPaid));
  params.set('embed', '1');
  var fd = new FormData(form);
  fd.forEach(function (v, k) { params.set(k, String(v)); });
  params.set('inv_show_dns', document.getElementById('showDns').checked ? '1' : '0');
  document.getElementById('invPrevFrame').src = '/simple/invoice?' + params.toString();
}
function schedulePreview() {
  clearTimeout(prevTimer);
  prevTimer = setTimeout(refreshLivePreview, 180);
}
function setPrev(p) {
  prevPaid = p;
  document.getElementById('btnPrevPaid').className = p ? 'btn btn-success btn-xs' : 'btn btn-outline-success btn-xs';
  document.getElementById('btnPrevUnpaid').className = !p ? 'btn btn-danger btn-xs' : 'btn btn-outline-danger btn-xs';
  refreshLivePreview();
}
function updateThemeHighlight(inp) {
  document.querySelectorAll('.inv-theme-card').forEach(c => c.classList.remove('border-primary'));
  inp.closest('label').querySelector('.inv-theme-card').classList.add('border-primary');
  refreshLivePreview();
}
(function () {
  var form = document.getElementById('invStudioForm');
  if (!form) return;
  form.addEventListener('input', schedulePreview);
  form.addEventListener('change', schedulePreview);
})();
</script>`;

  res.html(renderLayout(req, { pageTitle: 'Tema Invoice & Voucher', content }));
}

function handlePublicInvoicePro(req, res) {
  if (req.query.settings === '1') return renderInvoiceStudio(req, res);

  const s = loadInvoiceSettings();
  if (req.query.preview === '1') {
    for (const k of Object.keys(INVOICE_DEFAULTS)) {
      if (req.query[k] !== undefined) s[k] = String(req.query[k]);
    }
    if (!INVOICE_THEMES[s.inv_theme]) s.inv_theme = 'navy';
  }
  const theme = INVOICE_THEMES[s.inv_theme] || INVOICE_THEMES.navy;
  const router = store.resolveActiveRouter(req);
  const brandObj = splitDnsBrand(s.inv_brand_name || router.hotspot_dns || router.name || 'DOiT@WiFi');
  const logoUrl = store.getSetting('media_logo', '');
  const mtDns = String(router.mt_dns || '').trim();
  const embed = req.query.embed === '1';

  let payload = null;
  if (req.query.preview === '1') {
    const isPaidPrev = req.query.paid !== '0';
    payload = {
      id: `${isPaidPrev ? s.inv_prefix_paid : s.inv_prefix_unpaid}-${nowDate().replace(/-/g, '').slice(2)}-015`,
      name: 'Budi Santoso (Contoh)',
      host: '10.17.18.15',
      phone: '081234567890',
      due_date: nowDate(),
      total: 150000,
      paid: isPaidPrev,
      max_limit: '10M/20M',
      paid_at: nowDateTime(),
      seller: req.session?.username || 'Admin',
    };
  } else {
    const secret = store.getSetting('invoice_hmac_secret', 'doitwifi-inv-secret');
    payload = verifyInvoicePayload(req.query.d, req.query.sig, secret);
    if (!payload) {
      return res.html('<div style="font-family:system-ui,sans-serif;text-align:center;padding:50px;color:#0f172a;"><h3>⚠️ Invoice / Kwitansi tidak valid</h3><p style="color:#64748b;">Tautan tidak sah atau tanda tangan digital tidak cocok.</p></div>', 400);
    }
  }

  const paid = payload.paid !== undefined ? Boolean(payload.paid) : !String(payload.voucher || '').toUpperCase().includes('TAGIHAN');
  const docTitle = paid ? s.inv_title_paid : s.inv_title_unpaid;
  const statusTag = paid ? s.inv_tag_paid : s.inv_tag_unpaid;
  const billToLabel = paid ? s.inv_billto_paid : s.inv_billto_unpaid;
  const stampText = paid ? s.inv_stamp_paid : s.inv_stamp_unpaid;
  const noteRaw = (paid ? s.inv_note_paid : s.inv_note_unpaid).replace(/\{tempo\}/g, payload.due_date || '-');
  const statusColor = paid ? theme.paid_color : theme.unpaid_color;
  const statusGrad = paid ? theme.paid_grad : theme.unpaid_grad;
  const statusSoft = paid ? theme.paid_soft : theme.unpaid_soft;
  const waDigits = normalizeWa62(payload.phone || '');
  const shareUrl = `${req.origin}${req.url}`;
  const hostClean = String(payload.host || '').split(',')[0].split('/')[0].trim();
  const idLen = Math.max(0, parseInt(store.getSetting('billing_id_length', '3'), 10) || 3);
  const ipLast = /^\d{1,3}(\.\d{1,3}){3}$/.test(hostClean) ? hostClean.split('.').pop() : '';
  const clientId = ipLast ? (idLen > 0 ? String(parseInt(ipLast, 10)).padStart(idLen, '0') : String(parseInt(ipLast, 10))) : '';
  const cekLine = `\n\nCek Tagihan https://info.kwhotspot.online/Tagihan${clientId ? ` Dengan ID=${clientId}` : ''}`;
  const waShare = `https://wa.me/${waDigits}?text=${encodeURIComponent(`*${docTitle} - ${brandObj.brandName}*\nNo: ${payload.id || '-'}\nNama: ${payload.name || '-'}\n${clientId ? `ID: ${clientId}\n` : ''}Total: Rp ${formatNumber(payload.total || 0)}\nStatus: ${statusTag}${cekLine}\n\n${shareUrl}`)}`;

  res.html(`<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${e(docTitle)} — ${e(brandObj.brandName)}</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    body { margin:0; padding:${embed ? '10px' : '22px 14px 40px'}; background:${embed ? '#ffffff' : '#f1f5f9'}; color:#0f172a; font-family:'Inter',system-ui,-apple-system,Segoe UI,Roboto,sans-serif; }
    .toolbar { max-width:740px; margin:0 auto 14px; display:flex; flex-wrap:wrap; gap:8px; justify-content:space-between; align-items:center; }
    .tbtn { border:1px solid #cbd5e1; background:#fff; color:#0f172a; padding:8px 13px; border-radius:10px; font-size:13px; font-weight:700; cursor:pointer; text-decoration:none; display:inline-flex; align-items:center; gap:6px; }
    .tbtn.pri { background:${theme.tbl_bg}; color:#fff; border-color:transparent; }
    .tbtn.wa { background:#16a34a; color:#fff; border-color:transparent; }
    .sheet { max-width:740px; margin:0 auto; background:#fff; border-radius:16px; overflow:hidden; box-shadow:${embed ? 'none' : '0 14px 36px rgba(15,23,42,.12)'}; border:1px solid #e2e8f0; }
    .hd { background:${theme.hd_bg}; color:${theme.hd_text}; padding:24px 28px; display:flex; flex-wrap:wrap; justify-content:space-between; align-items:flex-start; gap:14px; }
    .brand-row { display:flex; align-items:center; gap:12px; }
    .brand-title { font-size:24px; font-weight:900; letter-spacing:-.02em; line-height:1.1; }
    .brand-title .acc { color:${theme.brand_accent}; }
    .brand-sub { font-size:12.5px; color:${theme.hd_sub}; margin-top:4px; }
    .brand-meta { font-size:11.5px; color:${theme.hd_meta}; margin-top:2px; }
    .doc-box { text-align:right; }
    .doc-title { font-size:18px; font-weight:900; letter-spacing:.03em; }
    .doc-no { font-family:ui-monospace,monospace; font-size:12.5px; color:${theme.hd_sub}; margin-top:3px; }
    .status-pill { display:inline-block; margin-top:8px; padding:5px 12px; border-radius:999px; font-size:11.5px; font-weight:800; background:${statusGrad}; color:#fff; letter-spacing:.03em; }
    .body { padding:24px 28px; }
    .meta-grid { display:grid; grid-template-columns:1.2fr 1fr; gap:16px; margin-bottom:20px; padding-bottom:18px; border-bottom:1px dashed #cbd5e1; }
    .m-lbl { font-size:11px; font-weight:800; text-transform:uppercase; letter-spacing:.05em; color:#64748b; margin-bottom:4px; }
    .m-name { font-size:17px; font-weight:800; color:#0f172a; }
    .m-line { font-size:12.5px; color:#475569; margin-top:3px; }
    .kv { display:flex; justify-content:space-between; font-size:12.5px; padding:3px 0; gap:10px; }
    .kv span { color:#64748b; }
    .kv strong { color:#0f172a; text-align:right; }
    .tbl { width:100%; border-collapse:collapse; margin-bottom:18px; border-radius:10px; overflow:hidden; }
    .tbl th { background:${theme.tbl_bg}; color:${theme.tbl_text}; text-align:left; font-size:11.5px; text-transform:uppercase; letter-spacing:.04em; padding:10px 14px; }
    .tbl td { padding:12px 14px; border-bottom:1px solid #e2e8f0; font-size:13.5px; }
    .tbl .num { text-align:right; font-weight:700; white-space:nowrap; }
    .total-row { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:14px; background:${statusSoft}; border:1.5px solid ${statusColor}; border-radius:12px; padding:14px 18px; margin-bottom:18px; }
    .stamp { font-size:12px; font-weight:900; letter-spacing:.08em; color:${statusColor}; border:2px solid ${statusColor}; padding:5px 12px; border-radius:8px; text-transform:uppercase; }
    .total-val { text-align:right; }
    .total-val small { display:block; font-size:11px; color:#64748b; font-weight:700; text-transform:uppercase; }
    .total-val strong { font-size:24px; font-weight:900; color:${statusColor}; }
    .vc-box { background:#f8fafc; border:1px dashed #94a3b8; border-radius:10px; padding:10px 14px; margin-bottom:16px; text-align:center; font-family:ui-monospace,monospace; font-size:15px; font-weight:800; color:#0f172a; }
    .note-box { background:#f8fafc; border-left:4px solid ${statusColor}; padding:12px 14px; border-radius:0 10px 10px 0; font-size:12.5px; color:#334155; line-height:1.55; white-space:pre-line; margin-bottom:16px; }
    .ft { text-align:center; padding-top:14px; border-top:1px solid #e2e8f0; font-size:12px; color:#64748b; }
    /* Thermal 58mm mode */
    body.thermal-mode .sheet { max-width:58mm; border-radius:0; border:0; box-shadow:none; }
    body.thermal-mode .hd { background:#fff !important; color:#000 !important; padding:6px 4px; border-bottom:1px dashed #000; display:block; text-align:center; }
    body.thermal-mode .brand-row { justify-content:center; }
    body.thermal-mode .brand-title { font-size:15px; }
    body.thermal-mode .brand-title .acc, body.thermal-mode .brand-sub, body.thermal-mode .brand-meta, body.thermal-mode .doc-no { color:#000 !important; }
    body.thermal-mode .doc-box { text-align:center; margin-top:4px; }
    body.thermal-mode .status-pill { background:#000 !important; color:#fff !important; font-size:10px; padding:2px 8px; }
    body.thermal-mode .body { padding:6px 4px; }
    body.thermal-mode .meta-grid { grid-template-columns:1fr; gap:6px; margin-bottom:8px; padding-bottom:8px; }
    body.thermal-mode .tbl th { background:#fff !important; color:#000 !important; border-bottom:1px dashed #000; padding:4px 2px; font-size:10px; }
    body.thermal-mode .tbl td { padding:5px 2px; font-size:11px; border-bottom:1px dashed #000; }
    body.thermal-mode .total-row { background:#fff !important; border:1px dashed #000 !important; padding:6px; }
    body.thermal-mode .stamp { color:#000 !important; border-color:#000 !important; font-size:10px; }
    body.thermal-mode .total-val strong { color:#000 !important; font-size:15px; }
    body.thermal-mode .note-box { display:none; }
    @media (max-width:600px) { .meta-grid { grid-template-columns:1fr; } .doc-box { text-align:left; } .hd, .body { padding:18px; } }
    @media print {
      body { background:#fff !important; padding:0 !important; }
      .no-print { display:none !important; }
      .sheet { box-shadow:none !important; border:0 !important; }
    }
  </style>
</head>
<body>
  ${embed ? '' : `<div class="toolbar no-print">
    <div style="display:flex;gap:8px;flex-wrap:wrap;">
      <button class="tbtn pri" onclick="printA4()">🖨️ Cetak A4 / PDF</button>
      <button class="tbtn" onclick="printThermal()">🧾 Thermal 58mm</button>
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;">
      <a class="tbtn wa" href="${e(waShare)}" target="_blank" rel="noopener">💬 Kirim WhatsApp</a>
      <button class="tbtn" onclick="copyLink()">📋 Salin Link</button>
    </div>
  </div>`}

  <article class="sheet">
    <header class="hd">
      <div class="brand-row">
        ${logoUrl ? `<img src="${e(logoUrl)}" style="width:44px;height:44px;object-fit:contain;border-radius:10px;background:rgba(255,255,255,.12);padding:4px;">` : ''}
        <div>
          <div class="brand-title"><span class="acc">${e(brandObj.dn)}</span>${e(brandObj.ns)}</div>
          <div class="brand-sub">${e(s.inv_tagline)}</div>
          <div class="brand-meta">${e(s.inv_address || s.inv_meta)}</div>
        </div>
      </div>
      <div class="doc-box">
        <div class="doc-title">${e(docTitle)}</div>
        <div class="doc-no"># ${e(payload.id || '-')}</div>
        <span class="status-pill">${e(statusTag)}</span>
      </div>
    </header>

    <div class="body">
      <div class="meta-grid">
        <div>
          <div class="m-lbl">${e(billToLabel)}</div>
          <div class="m-name">${e(payload.name || '-')}</div>
          ${payload.host ? `<div class="m-line">IP / Target: <strong>${e(payload.host)}</strong></div>` : ''}
          ${payload.phone ? `<div class="m-line">WhatsApp: ${e(payload.phone)}</div>` : ''}
          ${payload.max_limit ? `<div class="m-line">Kecepatan: ${e(payload.max_limit)}</div>` : ''}
        </div>
        <div>
          <div class="kv"><span>Tanggal Cetak</span><strong>${e(formatDateOnly(payload.paid_at || nowDate()))}</strong></div>
          <div class="kv"><span>Jatuh Tempo</span><strong>${e(payload.due_date || '-')}</strong></div>
          <div class="kv"><span>Loket / Petugas</span><strong>${e(payload.seller || 'Admin')}</strong></div>
          <div class="kv"><span>Status</span><strong style="color:${statusColor};">${e(statusTag)}</strong></div>
        </div>
      </div>

      <table class="tbl">
        <thead><tr><th>Deskripsi Layanan</th><th class="num">Nominal</th></tr></thead>
        <tbody>
          <tr>
            <td><strong>${e(s.inv_item_desc)}</strong>${payload.due_date ? `<div style="font-size:12px;color:#64748b;margin-top:2px;">Periode / Jatuh Tempo: ${e(payload.due_date)}</div>` : ''}</td>
            <td class="num">Rp ${formatNumber(payload.total || 0)}</td>
          </tr>
        </tbody>
      </table>

      ${payload.voucher ? `<div class="vc-box">${e(payload.voucher)}</div>` : ''}

      <div class="total-row">
        <span class="stamp">${e(stampText)}</span>
        <div class="total-val">
          <small>${paid ? 'Total Dibayar' : 'Total Tagihan'}</small>
          <strong>Rp ${formatNumber(payload.total || 0)}</strong>
        </div>
      </div>

      <div class="note-box">${e(noteRaw)}</div>

      <footer class="ft">
        <div><strong>${e(s.inv_footer_text)}</strong></div>
        ${s.inv_show_dns === '1' && mtDns ? `<div style="margin-top:3px;">Portal Hotspot: http://${e(mtDns)}</div>` : ''}
      </footer>
    </div>
  </article>

  <script>
    function printA4() { document.body.classList.remove('thermal-mode'); window.print(); }
    function printThermal() { document.body.classList.add('thermal-mode'); setTimeout(function(){ window.print(); setTimeout(function(){ document.body.classList.remove('thermal-mode'); }, 400); }, 100); }
    function copyLink() {
      if (navigator.clipboard) navigator.clipboard.writeText(location.href).then(function(){ alert('Tautan invoice berhasil disalin!'); });
      else prompt('Salin tautan:', location.href);
    }
  </script>
</body>
</html>`);
}

function registerBillingInvoiceRoutes(router) {
  router.all('/simple/admin/billing', handleAdminBillingPro);
  router.all('/simple/invoice', handlePublicInvoicePro);
}

module.exports = { registerBillingInvoiceRoutes, loadInvoiceSettings, INVOICE_THEMES };
