'use strict';

/**
 * EMVCo QRIS Dynamic Generator & Unique Amount Engine
 * Exact port of shop/qris_helper.php + shop/gateway.php.
 */

const crypto = require('node:crypto');
const store = require('./db');
const { formatNumber } = require('./utils');

const UNIQUE_AMOUNT_THRESHOLD = 30000;

function uniqueQrisAmount(base) {
  const b = Number(base) || 0;
  if (b < UNIQUE_AMOUNT_THRESHOLD) {
    return Math.max(1000, b - crypto.randomInt(1, 300));
  }
  return b + crypto.randomInt(1, 1000);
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

  generateUniqueTotal(baseAmount) {
    for (let attempt = 0; attempt < 2000; attempt++) {
      const total = uniqueQrisAmount(baseAmount);
      if (!store.orderFindPendingByAmount(total)) {
        return total;
      }
    }
    throw new Error('Nominal unik sedang penuh. Silakan coba lagi dalam beberapa menit.');
  }

  createQris(orderId, baseAmount, name, ttl = 900) {
    if (!this.qrisStaticString) throw new Error('QRIS statis belum dikonfigurasi.');
    if (baseAmount < 1000) throw new Error('Nominal dasar pembayaran tidak valid.');

    const total = this.generateUniqueTotal(baseAmount);
    const dynamicQris = makeDynamicQris(this.qrisStaticString, total);
    const qrImage = `https://api.qrserver.com/v1/create-qr-code/?size=500x500&margin=10&data=${encodeURIComponent(dynamicQris)}`;
    const expiredAt = new Date(Date.now() + Math.max(60, ttl) * 1000).toISOString();

    return {
      order_id: orderId,
      merchant: this.merchantName,
      base_amount: baseAmount,
      amount: total,
      qr_string: dynamicQris,
      qr_image: qrImage,
      expired_at: expiredAt,
      instructions: `Scan QRIS ini dan bayar tepat Rp ${formatNumber(total)} agar terdeteksi otomatis.`,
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
  uniqueQrisAmount,
  calculateCRC16,
  makeDynamicQris,
  PayhookStaticGateway,
  makeGateway,
};
