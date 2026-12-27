'use strict';

/**
 * EMVCo QRIS Dynamic Generator & Unique Amount Engine
 * Exact port of shop/qris_helper.php + shop/gateway.php.
 */

const crypto = require('node:crypto');
const store = require('./db');
const { formatNumber } = require('./utils');

const UNIQUE_AMOUNT_THRESHOLD = 30000;

const PAY_UNIQUE_DEFAULTS = {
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
};

function payUniqueNormalizeKind(kind) {
  const k = String(kind || '').trim().toLowerCase();
  if (['buy', 'voucher', 'hotspot'].includes(k)) return 'voucher';
  if (['invoice', 'tagihan', 'member', 'bill'].includes(k)) return 'invoice';
  return 'other';
}

function payUniqueLoadSettings() {
  const out = { ...PAY_UNIQUE_DEFAULTS };
  for (const [k, def] of Object.entries(PAY_UNIQUE_DEFAULTS)) {
    const v = store.getSetting(k, null);
    if (v !== null && v !== undefined && String(v) !== '') out[k] = String(v);
  }
  return out;
}

function payUniqueRuleForKind(kind = 'other', cfg = null) {
  const s = cfg || payUniqueLoadSettings();
  const cat = payUniqueNormalizeKind(kind);
  let mode = String(s[`pay_unique_${cat}_mode`] || 'add').trim().toLowerCase();
  if (!['add', 'sub', 'none'].includes(mode)) mode = 'add';

  let min = Math.max(1, parseInt(s[`pay_unique_${cat}_min`] || '1', 10) || 1);
  let max = Math.max(1, parseInt(s[`pay_unique_${cat}_max`] || '999', 10) || 999);
  if (min > max) [min, max] = [max, min];

  const floor = Math.max(100, parseInt(s.pay_unique_min_amount || '1000', 10) || 1000);
  const enabled = String(s.pay_unique_enabled ?? '1') === '1' && mode !== 'none';

  return { enabled, mode, min, max, floor, kind: cat };
}

function uniqueQrisAmount(base, kind = 'other', cfg = null) {
  const b = Math.round(Number(base) || 0);
  const rule = payUniqueRuleForKind(kind, cfg);
  if (!rule.enabled || rule.mode === 'none') return b;

  if (rule.mode === 'sub') {
    const maxDelta = Math.max(0, b - rule.floor);
    if (maxDelta < 1) return Math.max(rule.floor, b);
    let low = Math.min(rule.min, maxDelta);
    let high = Math.min(rule.max, maxDelta);
    if (low > high) low = high;
    const delta = low === high ? low : crypto.randomInt(low, high + 1);
    return Math.max(rule.floor, b - delta);
  }

  const delta = rule.min === rule.max ? rule.min : crypto.randomInt(rule.min, rule.max + 1);
  return b + delta;
}

function calculateCRC16(payload) {
  let crc = 0xffff;
  for (let i = 0; i < payload.length; i++) {
    crc ^= payload.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function makeDynamicQris(staticQris, amount) {
  const amt = Math.round(Number(amount) || 0);
  if (amt <= 0) throw new Error('Nominal harus lebih dari 0.');

  let qris = String(staticQris || '').trim();
  if (qris.slice(-8, -4) !== '6304') {
    throw new Error('QRIS statis tidak valid, tidak ada tag 6304.');
  }
  qris = qris.slice(0, -8);

  const tag01 = qris.slice(6, 12);
  if (tag01 === '010211') {
    qris = qris.slice(0, 6) + '010212' + qris.slice(12);
  } else if (tag01 !== '010212') {
    throw new Error(`Tag 01 tidak ditemukan di awal QRIS. Isi: ${tag01}`);
  }

  const amountStr = String(amt);
  const tag54 = `54${String(amountStr.length).padStart(2, '0')}${amountStr}`;

  let pos = qris.indexOf('5802ID');
  if (pos === -1) throw new Error('Tag 58 (5802ID) tidak ditemukan.');

  const before58 = qris.slice(0, pos);
  const existing54 = before58.match(/54(\d{2})(\d+)$/);
  if (existing54) {
    const trimmed = before58.slice(0, -existing54[0].length);
    qris = trimmed + qris.slice(pos);
    pos = trimmed.length;
  }

  qris = qris.slice(0, pos) + tag54 + qris.slice(pos);
  const withTag = qris + '6304';
  return withTag + calculateCRC16(withTag);
}

class PayhookStaticGateway {
  constructor(qrisStaticString, merchantName = 'KWHotspot') {
    this.qrisStaticString = String(qrisStaticString || '').trim();
    this.merchantName = merchantName;
  }

  resolveKind(orderId, kind) {
    const k = String(kind || '').trim().toLowerCase();
    if (k && k !== 'auto') return k;
    const oid = String(orderId || '').trim().toUpperCase();
    if (oid.startsWith('BUY-')) return 'voucher';
    if (oid.startsWith('KWH-')) return 'invoice';
    return 'other';
  }

  generateUniqueTotal(baseAmount, kind = 'other') {
    const rule = payUniqueRuleForKind(kind);
    if (!rule.enabled || rule.mode === 'none') {
      return Math.round(Number(baseAmount) || 0);
    }
    for (let attempt = 0; attempt < 2000; attempt++) {
      const total = uniqueQrisAmount(baseAmount, kind);
      if (!store.orderFindPendingByAmount(total)) {
        return total;
      }
    }
    throw new Error('Nominal unik sedang penuh. Silakan coba lagi dalam beberapa menit.');
  }

  createQris(orderId, baseAmount, name, ttl = 900, kind = 'auto') {
    if (!this.qrisStaticString) throw new Error('QRIS statis belum dikonfigurasi.');
    if (baseAmount < 1000) throw new Error('Nominal dasar pembayaran tidak valid.');

    const resolvedKind = this.resolveKind(orderId, kind);
    const rule = payUniqueRuleForKind(resolvedKind);
    const total = this.generateUniqueTotal(baseAmount, resolvedKind);
    const dynamicQris = makeDynamicQris(this.qrisStaticString, total);
    const qrImage = `https://api.qrserver.com/v1/create-qr-code/?size=500x500&margin=10&data=${encodeURIComponent(dynamicQris)}`;
    const expiredAt = new Date(Date.now() + Math.max(60, ttl) * 1000).toISOString();
    const delta = total - baseAmount;
    const instructions =
      delta === 0
        ? `Scan QRIS ini dan bayar tepat Rp ${formatNumber(total)}.`
        : `Scan QRIS ini dan bayar tepat Rp ${formatNumber(total)} agar terdeteksi otomatis.`;

    return {
      order_id: orderId,
      merchant: this.merchantName,
      base_amount: baseAmount,
      amount: total,
      unique_delta: delta,
      unique_mode: rule.mode,
      kind: resolvedKind,
      qr_string: dynamicQris,
      qr_image: qrImage,
      expired_at: expiredAt,
      instructions,
    };
  }

  queryStatus(orderId) {
    const order = store.orderFindById(orderId);
    if (!order) return { status: 'unknown' };
    const st = String(order.status || '').toLowerCase();
    if (st === 'paid') return { status: 'paid', amount: Number(order.paid_amount || order.total) };
    if (st === 'failed' || st === 'expired') return { status: 'failed' };
    return { status: 'pending' };
  }

  name() {
    return 'payhook-static';
  }
}

function makeGateway(router = null) {
  const autoEnabled = store.getSetting('qris_auto_enabled', '1') === '1';
  if (!autoEnabled) return null;

  const r = router || store.resolveActiveRouter();
  const merchant =
    (r.hotspot_dns ? String(r.hotspot_dns).replace(/@/g, '').trim() : '') ||
    (r.name ? String(r.name).trim() : '') ||
    'KWHotspot';

  const qrisStatic = (r.qris_static && String(r.qris_static).trim()) || store.getSetting('qris_static_string', '').trim();
  if (!qrisStatic) return null;
  return new PayhookStaticGateway(qrisStatic, merchant);
}

module.exports = {
  PAY_UNIQUE_DEFAULTS,
  payUniqueNormalizeKind,
  payUniqueLoadSettings,
  payUniqueRuleForKind,
  uniqueQrisAmount,
  calculateCRC16,
  makeDynamicQris,
  PayhookStaticGateway,
  makeGateway,
};
