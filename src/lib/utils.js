'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');

const TZ = process.env.TZ || 'Asia/Jakarta';
let APP_VERSION = '2.4.1-node';
try {
  const vj = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', 'version.json'), 'utf8'));
  if (vj && vj.version) APP_VERSION = `${String(vj.version).replace(/^v/i, '')}-node`;
} catch {}

function e(val) {
  if (val === null || val === undefined) return '';
  return String(val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJson(val) {
  return JSON.stringify(val)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/'/g, '\\u0027');
}

function formatNumber(val) {
  return Math.round(Number(val) || 0)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

function formatBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(b) / Math.log(1024)), units.length - 1);
  return `${Number((b / Math.pow(1024, i)).toFixed(2))} ${units[i]}`;
}

function getNowParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = {};
  for (const p of fmt.formatToParts(date)) parts[p.type] = p.value;
  if (parts.hour === '24') parts.hour = '00';
  return parts;
}

function nowDate(d = new Date()) {
  const p = getNowParts(d);
  return `${p.year}-${p.month}-${p.day}`;
}

function nowMonth(d = new Date()) {
  const p = getNowParts(d);
  return `${p.year}-${p.month}`;
}

function nowYear(d = new Date()) {
  return getNowParts(d).year;
}

function nowTime(d = new Date()) {
  const p = getNowParts(d);
  return `${p.hour}:${p.minute}:${p.second}`;
}

function nowHourMin(d = new Date()) {
  const p = getNowParts(d);
  return `${p.hour}:${p.minute}`;
}

function nowDateTime(d = new Date()) {
  const p = getNowParts(d);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

function nowIsoWib(d = new Date()) {
  const p = getNowParts(d);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}+07:00`;
}

function formatDateOnly(val) {
  if (!val) return '-';
  const s = String(val).trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return s || '-';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${m[3]}-${months[Number(m[2]) - 1] || m[2]}-${m[1]}`;
}

function formatDateTime(val) {
  if (!val) return '-';
  const s = String(val).trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}:\d{2}(?::\d{2})?)/);
  if (!m) return formatDateOnly(s);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${m[3]}-${months[Number(m[2]) - 1] || m[2]}-${m[1]} ${m[4]}`;
}

function normalizeIncomeDate(value) {
  const v = String(value || '').trim();
  const m1 = v.match(/^(\d{4}-\d{2}-\d{2})/);
  if (m1) return m1[1];
  const m2 = v.match(/^([A-Za-z]{3})\/(\d{1,2})\/(\d{4})/);
  if (m2) {
    const monMap = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
    const mm = monMap[m2[1].toLowerCase()];
    if (mm) return `${m2[3]}-${mm}-${String(m2[2]).padStart(2, '0')}`;
  }
  return null;
}

function splitDnsBrand(raw) {
  let dn = 'DOiT';
  let ns = 'WiFi';
  const s = String(raw || '').trim();
  if (s !== '') {
    if (s.includes('@')) {
      const idx = s.indexOf('@');
      dn = s.slice(0, idx).trim();
      ns = s.slice(idx + 1).trim();
    } else if (s.includes(' ')) {
      const idx = s.indexOf(' ');
      dn = s.slice(0, idx).trim();
      ns = s.slice(idx + 1).trim();
    } else if (s.includes('.')) {
      const idx = s.indexOf('.');
      dn = s.slice(0, idx).trim();
      ns = s.slice(idx + 1).trim();
    } else {
      dn = s;
      ns = '';
    }
    if (!dn) { dn = 'DOiT'; ns = 'WiFi'; }
  }
  return { dn, ns, brandName: `${dn}${ns}`.trim() || 'DOiTWiFi' };
}

function verifyPassword(plain, hash) {
  if (!plain || !hash) return false;
  const h = String(hash);
  if (h.startsWith('$2y$') || h.startsWith('$2a$') || h.startsWith('$2b$')) {
    const normalized = h.startsWith('$2y$') ? '$2a$' + h.slice(4) : h;
    try {
      return bcrypt.compareSync(String(plain), normalized);
    } catch {
      return false;
    }
  }
  return String(plain) === h;
}

function hashPassword(plain) {
  return bcrypt.hashSync(String(plain), 10);
}

function ip4(value) {
  const s = String(value || '').split('/')[0].trim();
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  if (!parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) >= 0 && Number(p) <= 255)) return null;
  return s;
}

function getIpSuffix(ip) {
  const valid = ip4(ip);
  if (!valid) return '';
  return valid.split('.')[3].padStart(3, '0');
}

function normalizeWa(value) {
  let digits = String(value || '').replace(/\D+/g, '');
  if (!digits) return '';
  if (digits.startsWith('62')) digits = digits.slice(2);
  else if (digits.startsWith('0')) digits = digits.slice(1);
  return digits;
}

function normalizeWa62(value) {
  const d = normalizeWa(value);
  return d.length >= 8 ? '62' + d : '';
}

function isValidHost(host) {
  const h = String(host || '').trim();
  if (!h || h.length > 253) return false;
  return Boolean(ip4(h)) || /^[a-zA-Z0-9.-]+$/.test(h);
}

function queueParts(comment) {
  const c = String(comment || '').trim();
  return c === '' ? [] : c.split('|').map((s) => s.trim());
}

/**
 * Exact port of PHP parseQueueComment (simple/app/admin/income/_helpers.php)
 * Format: field1 | field2 | YYYY-MM-DD | status | note | phone
 * Example: 100 | 100 | 2026-12-05 | l | 0 | 088239607781
 */
function parseQueueComment(comment) {
  const fields = queueParts(comment);
  if (fields.length < 4) return null;
  const f1Digits = String(fields[0] || '').replace(/\D+/g, '');
  const status = String(fields[3] || '').trim().toLowerCase();
  if (!f1Digits || !status) return null;
  const f1 = parseInt(f1Digits, 10) || 0;
  const f2Digits = String(fields[1] || '').replace(/\D+/g, '');
  const f2 = f2Digits ? parseInt(f2Digits, 10) : f1;
  return {
    field1: f1,
    field2: f2,
    date: String(fields[2] || '').trim(),
    status,
    note: String(fields[4] || '0').trim(),
    phone: String(fields[5] || '').trim(),
    fields,
    priceRp: f1 * 1000,
    amountRp: f2 * 1000,
    paid: status === 'l' || status === 'lunas' || status === 'paid',
  };
}

function formatMaxLimit(raw) {
  const s = String(raw || '').trim();
  if (!s || s === '0/0') return '';
  const fmtOne = (v) => {
    const t = String(v || '').trim();
    if (!t || t === '0') return '0';
    if (!/^\d+$/.test(t)) return t;
    const b = Number(t);
    if (b <= 0) return '0';
    if (b % 1000000 === 0) return `${b / 1000000}M`;
    if (b % 1000 === 0) return `${b / 1000}k`;
    return String(b);
  };
  if (!s.includes('/')) return fmtOne(s);
  const [u, d] = s.split('/', 2);
  const fu = fmtOne(u), fd = fmtOne(d);
  return fu === '0' && fd === '0' ? '' : `${fu}/${fd}`;
}

function cleanQueueName(name) {
  let s = String(name || '');
  s = s.replace(/@?(?:kwhotspot(?:\.net)?|kwmedia(?:\.id)?)/gi, '');
  s = s.replace(/[0-9.]+/g, '');
  return s.trim() || '-';
}

function invoiceRpRaw(total) {
  const digits = parseInt(String(total || '').replace(/\D+/g, ''), 10) || 0;
  return digits > 0 ? digits * 1000 : 0;
}

function invoiceRpLabel(total) {
  const rp = invoiceRpRaw(total);
  return rp > 0 ? `Rp ${formatNumber(rp)}` : '-';
}

const PAID_STATUSES = new Set(['l', 'lunas', 'paid']);
const INVOICE_STATUS_LABELS = {
  l: 'Lunas',
  t: 'Tertunda',
  '!': 'Peringatan',
  i: 'Isolir',
  b: 'Belum Bayar',
};
const PAKET_NAMA_TAMPILAN = {
  '50': 'Slowly ⚠️',
  '75': 'Hemat ⏱️',
  '100': 'Silver ⚡',
  '150': 'Gold 🚀',
  '200': 'Diamon 💎',
};

function isPaid(status) {
  return PAID_STATUSES.has(String(status || '').trim().toLowerCase());
}

function invoiceStatusLabel(status) {
  const key = String(status || '').trim().toLowerCase();
  if (!key) return '-';
  return INVOICE_STATUS_LABELS[key] || key.toUpperCase();
}

function paketLabel(raw) {
  const key = String(parseInt(String(raw || '').replace(/\D+/g, ''), 10) || '');
  return PAKET_NAMA_TAMPILAN[key] || (raw ? String(raw) : '-');
}

function signInvoicePayload(payloadObj, secret) {
  const b64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', String(secret || 'doitwifi-inv-secret')).update(b64).digest('hex').slice(0, 24);
  return { d: b64, sig };
}

function verifyInvoicePayload(d, sig, secret) {
  if (!d || !sig) return null;
  const expected = crypto.createHmac('sha256', String(secret || 'doitwifi-inv-secret')).update(String(d)).digest('hex').slice(0, 24);
  if (expected.length !== String(sig).length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(sig)))) return null;
  try {
    return JSON.parse(Buffer.from(String(d), 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function makeSlug(raw, fallbackId = 0) {
  let s = String(raw || '').replace(/@/g, '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  if (!s) s = `router-${fallbackId || crypto.randomInt(10, 99)}`;
  return s;
}

module.exports = {
  TZ,
  APP_VERSION,
  e,
  safeJson,
  formatNumber,
  formatBytes,
  getNowParts,
  nowDate,
  nowMonth,
  nowYear,
  nowTime,
  nowHourMin,
  nowDateTime,
  nowIsoWib,
  formatDateOnly,
  formatDateTime,
  normalizeIncomeDate,
  splitDnsBrand,
  verifyPassword,
  hashPassword,
  ip4,
  getIpSuffix,
  normalizeWa,
  normalizeWa62,
  isValidHost,
  queueParts,
  parseQueueComment,
  formatMaxLimit,
  cleanQueueName,
  invoiceRpRaw,
  invoiceRpLabel,
  isPaid,
  invoiceStatusLabel,
  paketLabel,
  signInvoicePayload,
  verifyInvoicePayload,
  makeSlug,
};
