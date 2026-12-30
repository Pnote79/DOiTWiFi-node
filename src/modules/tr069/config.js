'use strict';

const os = require('node:os');
const path = require('node:path');

/**
 * Auto-detect primary IPv4 address of this host/container.
 * Falls back to '127.0.0.1' if no non-internal IPv4 exists.
 */
function detectLocalIp() {
  const override = String(process.env.PUBLIC_IP || process.env.SERVER_IP || '').trim();
  if (override) return override;

  const nets = os.networkInterfaces();
  const candidates = [];
  for (const [name, addrs] of Object.entries(nets)) {
    if (!Array.isArray(addrs)) continue;
    for (const a of addrs) {
      if (a.family === 'IPv4' && !a.internal && a.address) {
        candidates.push({ name, address: a.address });
      }
    }
  }
  // Prefer LAN addresses (192.168.x.x, 10.x.x.x) over bridge/docker IPs
  const lan = candidates.find((c) => c.address.startsWith('192.168.') || c.address.startsWith('10.'));
  return (lan || candidates[0] || { address: '127.0.0.1' }).address;
}

/**
 * Resolve host IP from an incoming HTTP Host header or fall back to detected IP.
 */
function resolveRequestHost(req, fallbackIp) {
  const h = String(req?.headers?.host || '').trim();
  if (h) {
    // Strip port (handles IPv4/hostname; leaves IPv6 intact if bracketed)
    const clean = h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.split(':')[0];
    if (clean && clean !== '0.0.0.0') return clean;
  }
  return fallbackIp || detectLocalIp();
}

const DATA_DIR = process.env.TR069_DATA_DIR || process.env.STORAGE_DIR || path.join(process.cwd(), 'storage');
const DB_PATH = process.env.TR069_DB_PATH || path.join(DATA_DIR, 'tr069.sqlite3');

const CONFIG = {
  ENABLED: process.env.ENABLE_TR069 !== 'false' && process.env.INFO_SERVER !== 'true',
  CWMP_PORT: Number(process.env.TR069_CWMP_PORT || process.env.CWMP_PORT || 7547),
  NBI_PORT: Number(process.env.TR069_NBI_PORT || process.env.NBI_PORT || 7557),
  UI_PORT: Number(process.env.TR069_UI_PORT || process.env.UI_PORT || 3000),
  DATA_DIR,
  DB_PATH,
  CWMP_USER: process.env.TR069_CWMP_USER || process.env.CWMP_USER || '',
  CWMP_PASS: process.env.TR069_CWMP_PASS || process.env.CWMP_PASS || '',
  NBI_TOKEN: process.env.TR069_NBI_TOKEN || process.env.NBI_TOKEN || '',
  INFORM_INTERVAL: Number(process.env.TR069_INFORM_INTERVAL || process.env.INFORM_INTERVAL || 300),
  ONLINE_TIMEOUT_SEC: Number(process.env.TR069_ONLINE_TIMEOUT_SEC || process.env.ONLINE_TIMEOUT_SEC || 1800),
  DETECTED_IP: detectLocalIp(),
};

module.exports = {
  CONFIG,
  detectLocalIp,
  resolveRequestHost,
};
