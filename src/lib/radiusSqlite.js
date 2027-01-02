'use strict';

/**
 * RadiusSqlite3 — Built-in Lightweight RADIUS Server (RFC 2865 / 2866 / 5176)
 * backed by Node 22 built-in `node:sqlite` (storage/radius.sqlite) and `node:dgram`.
 *
 * Supports:
 *  - Access-Request (UDP 1812): PAP, CHAP, MAC-Auth
 *  - Accounting-Request (UDP 1813): Start, Interim-Update, Stop, Accounting-On/Off
 *  - Disconnect-Request / CoA (UDP 3799): Kick active sessions on MikroTik NAS
 *  - Standard & MikroTik Vendor-Specific Attributes (Vendor ID 14988)
 */

const fs = require('node:fs');
const path = require('node:path');
const dgram = require('node:dgram');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const store = require('./db');
const { nowDateTime } = require('./utils');

const STORAGE_DIR = process.env.STORAGE_DIR || path.join(__dirname, '..', '..', 'storage');
const RADIUS_DB_PATH = process.env.RADIUS_DB_PATH || path.join(STORAGE_DIR, 'radius.sqlite');

// Standard RADIUS Packet Codes
const CODE_ACCESS_REQUEST = 1;
const CODE_ACCESS_ACCEPT = 2;
const CODE_ACCESS_REJECT = 3;
const CODE_ACCOUNTING_REQUEST = 4;
const CODE_ACCOUNTING_RESPONSE = 5;
const CODE_DISCONNECT_REQUEST = 40;
const CODE_DISCONNECT_ACK = 41;
const CODE_DISCONNECT_NAK = 42;

// Standard RADIUS Attribute Types
const ATTR_USER_NAME = 1;
const ATTR_USER_PASSWORD = 2;
const ATTR_CHAP_PASSWORD = 3;
const ATTR_NAS_IP_ADDRESS = 4;
const ATTR_NAS_PORT = 5;
const ATTR_SERVICE_TYPE = 6;
const ATTR_FRAMED_PROTOCOL = 7;
const ATTR_FRAMED_IP_ADDRESS = 8;
const ATTR_REPLY_MESSAGE = 18;
const ATTR_VENDOR_SPECIFIC = 26;
const ATTR_SESSION_TIMEOUT = 27;
const ATTR_IDLE_TIMEOUT = 28;
const ATTR_CALLED_STATION_ID = 30;
const ATTR_CALLING_STATION_ID = 31;
const ATTR_NAS_IDENTIFIER = 32;
const ATTR_ACCT_STATUS_TYPE = 40;
const ATTR_ACCT_INPUT_OCTETS = 42;
const ATTR_ACCT_OUTPUT_OCTETS = 43;
const ATTR_ACCT_SESSION_ID = 44;
const ATTR_ACCT_SESSION_TIME = 46;
const ATTR_ACCT_INPUT_PACKETS = 47;
const ATTR_ACCT_OUTPUT_PACKETS = 48;
const ATTR_ACCT_TERMINATE_CAUSE = 49;
const ATTR_ACCT_INPUT_GIGAWORDS = 52;
const ATTR_ACCT_OUTPUT_GIGAWORDS = 53;
const ATTR_CHAP_CHALLENGE = 60;
const ATTR_NAS_PORT_TYPE = 61;
const ATTR_MESSAGE_AUTHENTICATOR = 80;
const ATTR_NAS_PORT_ID = 87;

// MikroTik Vendor ID & Attributes
const VENDOR_MIKROTIK = 14988;
const MIKROTIK_ATTRS = {
  'Mikrotik-Recv-Limit': { id: 1, type: 'int' },
  'Mikrotik-Xmit-Limit': { id: 2, type: 'int' },
  'Mikrotik-Group': { id: 3, type: 'string' },
  'Mikrotik-Wireless-Forward': { id: 4, type: 'int' },
  'Mikrotik-Wireless-Skip-Dot1x': { id: 5, type: 'int' },
  'Mikrotik-Wireless-Enc-Algo': { id: 6, type: 'int' },
  'Mikrotik-Wireless-Enc-Key': { id: 7, type: 'string' },
  'Mikrotik-Rate-Limit': { id: 8, type: 'string' },
  'Mikrotik-Realm': { id: 9, type: 'string' },
  'Mikrotik-Host-IP': { id: 10, type: 'ip' },
  'Mikrotik-Mark-Id': { id: 11, type: 'string' },
  'Mikrotik-Advertise-URL': { id: 12, type: 'string' },
  'Mikrotik-Advertise-Interval': { id: 13, type: 'int' },
  'Mikrotik-Recv-Limit-Gigawords': { id: 14, type: 'int' },
  'Mikrotik-Xmit-Limit-Gigawords': { id: 15, type: 'int' },
  'Mikrotik-Total-Limit': { id: 17, type: 'int' },
  'Mikrotik-Total-Limit-Gigawords': { id: 18, type: 'int' },
  'Mikrotik-Address-List': { id: 19, type: 'string' },
};

const STANDARD_REPLY_ATTRS = {
  'Service-Type': { id: ATTR_SERVICE_TYPE, type: 'int' },
  'Framed-Protocol': { id: ATTR_FRAMED_PROTOCOL, type: 'int' },
  'Framed-IP-Address': { id: ATTR_FRAMED_IP_ADDRESS, type: 'ip' },
  'Framed-Pool': { id: 88, type: 'string' },
  'Reply-Message': { id: ATTR_REPLY_MESSAGE, type: 'string' },
  'Session-Timeout': { id: ATTR_SESSION_TIMEOUT, type: 'int' },
  'Idle-Timeout': { id: ATTR_IDLE_TIMEOUT, type: 'int' },
  'Acct-Interim-Interval': { id: 85, type: 'int' },
};

let _db = null;
let _authSock = null;
let _acctSock = null;
const _stats = {
  startedAt: null,
  authPort: 1812,
  acctPort: 1813,
  authRequests: 0,
  authAccepts: 0,
  authRejects: 0,
  acctRequests: 0,
  acctErrors: 0,
  lastActivityAt: null,
};

function db() {
  if (_db) return _db;
  const dir = path.dirname(RADIUS_DB_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const conn = new DatabaseSync(RADIUS_DB_PATH);
  conn.exec('PRAGMA journal_mode = WAL;');
  conn.exec('PRAGMA synchronous = NORMAL;');
  conn.exec('PRAGMA busy_timeout = 5000;');
  conn.exec(`
    CREATE TABLE IF NOT EXISTS nas (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id   INTEGER NOT NULL DEFAULT 0,
      nasname     TEXT NOT NULL,
      shortname   TEXT NOT NULL DEFAULT '',
      type        TEXT NOT NULL DEFAULT 'mikrotik',
      ports       INTEGER NOT NULL DEFAULT 3799,
      secret      TEXT NOT NULL DEFAULT 'testing123',
      description TEXT NOT NULL DEFAULT '',
      is_active   INTEGER NOT NULL DEFAULT 1,
      created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_nas_ip ON nas(nasname);

    CREATE TABLE IF NOT EXISTS radcheck (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id  INTEGER NOT NULL DEFAULT 0,
      username   TEXT NOT NULL,
      attribute  TEXT NOT NULL DEFAULT 'Cleartext-Password',
      op         TEXT NOT NULL DEFAULT ':=',
      value      TEXT NOT NULL DEFAULT '',
      is_active  INTEGER NOT NULL DEFAULT 1,
      expired_at TEXT NOT NULL DEFAULT '',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_radcheck_user ON radcheck(username);

    CREATE TABLE IF NOT EXISTS radreply (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id INTEGER NOT NULL DEFAULT 0,
      username  TEXT NOT NULL,
      attribute TEXT NOT NULL,
      op        TEXT NOT NULL DEFAULT ':=',
      value     TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_radreply_user ON radreply(username);

    CREATE TABLE IF NOT EXISTS radgroupcheck (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id INTEGER NOT NULL DEFAULT 0,
      groupname TEXT NOT NULL,
      attribute TEXT NOT NULL,
      op        TEXT NOT NULL DEFAULT ':=',
      value     TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_radgroupcheck_grp ON radgroupcheck(groupname);

    CREATE TABLE IF NOT EXISTS radgroupreply (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id INTEGER NOT NULL DEFAULT 0,
      groupname TEXT NOT NULL,
      attribute TEXT NOT NULL,
      op        TEXT NOT NULL DEFAULT ':=',
      value     TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_radgroupreply_grp ON radgroupreply(groupname);

    CREATE TABLE IF NOT EXISTS radusergroup (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id INTEGER NOT NULL DEFAULT 0,
      username  TEXT NOT NULL,
      groupname TEXT NOT NULL,
      priority  INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS idx_radusergroup_user ON radusergroup(username);

    CREATE TABLE IF NOT EXISTS radacct (
      radacctid          INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id          INTEGER NOT NULL DEFAULT 0,
      acctsessionid      TEXT NOT NULL DEFAULT '',
      acctuniqueid       TEXT NOT NULL DEFAULT '',
      username           TEXT NOT NULL DEFAULT '',
      groupname          TEXT NOT NULL DEFAULT '',
      nasipaddress       TEXT NOT NULL DEFAULT '',
      nasportid          TEXT NOT NULL DEFAULT '',
      nasporttype        TEXT NOT NULL DEFAULT '',
      acctstarttime      DATETIME DEFAULT NULL,
      acctupdatetime     DATETIME DEFAULT NULL,
      acctstoptime       DATETIME DEFAULT NULL,
      acctsessiontime    INTEGER NOT NULL DEFAULT 0,
      acctinputoctets    INTEGER NOT NULL DEFAULT 0,
      acctoutputoctets   INTEGER NOT NULL DEFAULT 0,
      calledstationid    TEXT NOT NULL DEFAULT '',
      callingstationid   TEXT NOT NULL DEFAULT '',
      acctterminatecause TEXT NOT NULL DEFAULT '',
      framedipaddress    TEXT NOT NULL DEFAULT '',
      servicetype        TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_radacct_user ON radacct(username);
    CREATE INDEX IF NOT EXISTS idx_radacct_sess ON radacct(acctsessionid, nasipaddress);
    CREATE INDEX IF NOT EXISTS idx_radacct_open ON radacct(acctstoptime);

    CREATE TABLE IF NOT EXISTS radpostauth (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id        INTEGER NOT NULL DEFAULT 0,
      username         TEXT NOT NULL DEFAULT '',
      pass             TEXT NOT NULL DEFAULT '',
      reply            TEXT NOT NULL DEFAULT '',
      reason           TEXT NOT NULL DEFAULT '',
      nasipaddress     TEXT NOT NULL DEFAULT '',
      callingstationid TEXT NOT NULL DEFAULT '',
      authdate         DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_radpostauth_date ON radpostauth(authdate);
  `);

  // Seed default wildcard NAS if empty
  const nasCount = Number(conn.prepare('SELECT COUNT(*) AS c FROM nas').get()?.c || 0);
  if (nasCount === 0) {
    conn
      .prepare('INSERT INTO nas (router_id, nasname, shortname, type, ports, secret, description, is_active) VALUES (0, ?, ?, ?, 3799, ?, ?, 1)')
      .run('0.0.0.0', 'default-mikrotik', 'mikrotik', 'doitwifi123', 'Default NAS (semua IP MikroTik)');
  }

  _db = conn;
  return _db;
}

function closeDb() {
  if (_db) {
    try { _db.close(); } catch {}
    _db = null;
  }
}

// ==================== RADIUS PACKET CODEC ====================

function md5(buf) {
  return crypto.createHash('md5').update(buf).digest();
}

function ipToBuffer(ip) {
  const parts = String(ip || '0.0.0.0').split('.').map((n) => Number(n) & 0xff);
  if (parts.length !== 4) return Buffer.from([0, 0, 0, 0]);
  return Buffer.from(parts);
}

function bufferToIp(buf) {
  if (!buf || buf.length < 4) return '';
  return `${buf[0]}.${buf[1]}.${buf[2]}.${buf[3]}`;
}

function parseAttributes(buf) {
  const attrs = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const type = buf[offset];
    const len = buf[offset + 1];
    if (len < 2 || offset + len > buf.length) break;
    const val = buf.subarray(offset + 2, offset + len);
    attrs.push({ type, value: val });
    offset += len;
  }
  return attrs;
}

function parsePacket(msg) {
  if (!Buffer.isBuffer(msg) || msg.length < 20) return null;
  const code = msg[0];
  const identifier = msg[1];
  const length = msg.readUInt16BE(2);
  if (length < 20 || length > msg.length) return null;
  const authenticator = Buffer.from(msg.subarray(4, 20));
  const rawAttrs = msg.subarray(20, length);
  const attrs = parseAttributes(rawAttrs);
  return { code, identifier, length, authenticator, rawAttrs, attrs };
}

function decryptPapPassword(encBuf, secret, reqAuth) {
  if (!encBuf || encBuf.length === 0 || encBuf.length % 16 !== 0) return '';
  const secBuf = Buffer.from(String(secret || ''), 'utf8');
  const out = Buffer.alloc(encBuf.length);
  let prev = reqAuth;
  for (let i = 0; i < encBuf.length; i += 16) {
    const hash = md5(Buffer.concat([secBuf, prev]));
    const block = encBuf.subarray(i, i + 16);
    for (let j = 0; j < 16; j++) {
      out[i + j] = block[j] ^ hash[j];
    }
    prev = block;
  }
  const nul = out.indexOf(0);
  return (nul >= 0 ? out.subarray(0, nul) : out).toString('utf8');
}

function verifyChapPassword(chapPassBuf, chapChallengeBuf, reqAuth, cleartext) {
  if (!chapPassBuf || chapPassBuf.length !== 17) return false;
  const chapId = chapPassBuf[0];
  const chapHash = chapPassBuf.subarray(1, 17);
  const challenge = chapChallengeBuf && chapChallengeBuf.length > 0 ? chapChallengeBuf : reqAuth;
  const expected = md5(Buffer.concat([Buffer.from([chapId]), Buffer.from(String(cleartext || ''), 'utf8'), challenge]));
  return crypto.timingSafeEqual(chapHash, expected);
}

function encodeAttr(type, valBuf) {
  const len = 2 + valBuf.length;
  if (len > 255) return Buffer.alloc(0);
  const out = Buffer.alloc(len);
  out[0] = type & 0xff;
  out[1] = len & 0xff;
  valBuf.copy(out, 2);
  return out;
}

function encodeVsa(vendorId, vType, valBuf) {
  const vLen = 2 + valBuf.length;
  if (vLen > 249) return Buffer.alloc(0);
  const inner = Buffer.alloc(4 + vLen);
  inner.writeUInt32BE(vendorId, 0);
  inner[4] = vType & 0xff;
  inner[5] = vLen & 0xff;
  valBuf.copy(inner, 6);
  return encodeAttr(ATTR_VENDOR_SPECIFIC, inner);
}

function encodeNamedAttribute(name, value) {
  const strVal = String(value ?? '');
  if (MIKROTIK_ATTRS[name]) {
    const spec = MIKROTIK_ATTRS[name];
    let vBuf;
    if (spec.type === 'int') {
      vBuf = Buffer.alloc(4);
      vBuf.writeUInt32BE(Math.max(0, Number(strVal) || 0) >>> 0, 0);
    } else if (spec.type === 'ip') {
      vBuf = ipToBuffer(strVal);
    } else {
      vBuf = Buffer.from(strVal, 'utf8');
    }
    return encodeVsa(VENDOR_MIKROTIK, spec.id, vBuf);
  }
  if (STANDARD_REPLY_ATTRS[name]) {
    const spec = STANDARD_REPLY_ATTRS[name];
    let vBuf;
    if (spec.type === 'int') {
      vBuf = Buffer.alloc(4);
      vBuf.writeUInt32BE(Math.max(0, Number(strVal) || 0) >>> 0, 0);
    } else if (spec.type === 'ip') {
      vBuf = ipToBuffer(strVal);
    } else {
      vBuf = Buffer.from(strVal, 'utf8');
    }
    return encodeAttr(spec.id, vBuf);
  }
  return Buffer.alloc(0);
}

function buildResponsePacket(code, identifier, reqAuthenticator, secret, attrBuffers = []) {
  const secBuf = Buffer.from(String(secret || ''), 'utf8');
  const validAttrs = attrBuffers.filter((b) => b && b.length > 0);
  const attrsBuf = Buffer.concat(validAttrs);
  // Include Message-Authenticator (Type 80, Len 18, 16-byte HMAC-MD5) for RouterOS 7.20+ (BlastRADIUS)
  const includeMsgAuth = code === CODE_ACCESS_ACCEPT || code === CODE_ACCESS_REJECT;
  const msgAuthLen = includeMsgAuth ? 18 : 0;
  const length = 20 + attrsBuf.length + msgAuthLen;
  const pkt = Buffer.alloc(length);
  pkt[0] = code & 0xff;
  pkt[1] = identifier & 0xff;
  pkt.writeUInt16BE(length, 2);
  reqAuthenticator.copy(pkt, 4, 0, 16);
  attrsBuf.copy(pkt, 20);
  if (includeMsgAuth) {
    const maOffset = 20 + attrsBuf.length;
    pkt[maOffset] = ATTR_MESSAGE_AUTHENTICATOR;
    pkt[maOffset + 1] = 18;
    // Value is 16 zero bytes during HMAC-MD5 calculation with Request Authenticator in header
    const hmac = crypto.createHmac('md5', secBuf).update(pkt).digest();
    hmac.copy(pkt, maOffset + 2, 0, 16);
  }
  const respAuth = md5(Buffer.concat([pkt, secBuf]));
  respAuth.copy(pkt, 4, 0, 16);
  return pkt;
}

function getAttr(attrs, type) {
  return attrs.find((a) => a.type === type)?.value || null;
}

function getAttrString(attrs, type) {
  const v = getAttr(attrs, type);
  return v ? v.toString('utf8') : '';
}

function getAttrUint32(attrs, type) {
  const v = getAttr(attrs, type);
  return v && v.length >= 4 ? v.readUInt32BE(0) : 0;
}

// ==================== NAS & USER RESOLUTION ====================

function findNas(remoteIp) {
  const d = db();
  const exact = d.prepare('SELECT * FROM nas WHERE nasname = ? AND is_active = 1 LIMIT 1').get(remoteIp);
  if (exact) return exact;
  const wildcard = d.prepare("SELECT * FROM nas WHERE nasname IN ('0.0.0.0', '*') AND is_active = 1 ORDER BY id ASC LIMIT 1").get();
  return wildcard || null;
}

function logPostAuth(routerId, username, passMask, reply, reason, nasIp, callingId) {
  try {
    const d = db();
    d.prepare(
      'INSERT INTO radpostauth (router_id, username, pass, reply, reason, nasipaddress, callingstationid, authdate) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(routerId || 0, username, passMask, reply, reason || '', nasIp || '', callingId || '', nowDateTime());
    // Keep table compact (max 500 rows)
    const cnt = Number(d.prepare('SELECT COUNT(*) AS c FROM radpostauth').get()?.c || 0);
    if (cnt > 600) {
      d.exec('DELETE FROM radpostauth WHERE id IN (SELECT id FROM radpostauth ORDER BY id ASC LIMIT 150)');
    }
  } catch {}
}

function handleAccessRequest(pkt, rinfo) {
  _stats.authRequests++;
  _stats.lastActivityAt = nowDateTime();

  const nas = findNas(rinfo.address);
  if (!nas) return; // Ignore unknown NAS silently per RFC

  const secret = String(nas.secret || 'testing123');
  const routerId = Number(nas.router_id || 0);
  const username = getAttrString(pkt.attrs, ATTR_USER_NAME).trim();
  const callingId = getAttrString(pkt.attrs, ATTR_CALLING_STATION_ID).trim();
  const nasIpBuf = getAttr(pkt.attrs, ATTR_NAS_IP_ADDRESS);
  const nasIp = nasIpBuf ? bufferToIp(nasIpBuf) : rinfo.address;

  const sendReject = (reason) => {
    _stats.authRejects++;
    logPostAuth(routerId, username, '***', 'Access-Reject', reason, nasIp, callingId);
    const replyAttrs = [encodeNamedAttribute('Reply-Message', reason || 'Authentication failed')];
    const resp = buildResponsePacket(CODE_ACCESS_REJECT, pkt.identifier, pkt.authenticator, secret, replyAttrs);
    _authSock.send(resp, rinfo.port, rinfo.address);
  };

  if (!username) return sendReject('Username kosong');

  const d = db();
  const checks = d
    .prepare('SELECT * FROM radcheck WHERE username = ? ORDER BY id ASC')
    .all(username);

  if (!checks.length) return sendReject('User tidak ditemukan');
  if (checks.some((c) => Number(c.is_active) === 0)) return sendReject('Akun dinonaktifkan');

  // Check expiration
  const nowStr = nowDateTime();
  for (const c of checks) {
    if (c.expired_at && c.expired_at < nowStr) {
      return sendReject('Akun sudah kadaluarsa');
    }
  }

  const passRow = checks.find((c) => ['Cleartext-Password', 'User-Password', 'Password'].includes(c.attribute));
  const authTypeRow = checks.find((c) => c.attribute === 'Auth-Type');
  const acceptAny = authTypeRow && authTypeRow.value.toLowerCase() === 'accept';

  let authenticated = false;
  if (acceptAny) {
    authenticated = true;
  } else if (passRow) {
    const chapPass = getAttr(pkt.attrs, ATTR_CHAP_PASSWORD);
    const chapChal = getAttr(pkt.attrs, ATTR_CHAP_CHALLENGE);
    const papPass = getAttr(pkt.attrs, ATTR_USER_PASSWORD);

    if (chapPass) {
      authenticated = verifyChapPassword(chapPass, chapChal, pkt.authenticator, passRow.value);
    } else if (papPass) {
      const clear = decryptPapPassword(papPass, secret, pkt.authenticator);
      authenticated = clear === passRow.value;
    }
  }

  if (!authenticated) return sendReject('Password salah');

  // Check Simultaneous-Use limit (user or group)
  const userGroups = d
    .prepare('SELECT groupname FROM radusergroup WHERE username = ? ORDER BY priority ASC, id ASC')
    .all(username)
    .map((g) => g.groupname);

  let simLimit = 0;
  const simCheckUser = checks.find((c) => c.attribute === 'Simultaneous-Use');
  if (simCheckUser) simLimit = Number(simCheckUser.value || 0);
  if (!simLimit && userGroups.length) {
    const grpChecks = d
      .prepare(`SELECT value FROM radgroupcheck WHERE groupname IN (${userGroups.map(() => '?').join(',')}) AND attribute = 'Simultaneous-Use' LIMIT 1`)
      .get(...userGroups);
    if (grpChecks) simLimit = Number(grpChecks.value || 0);
  }
  if (simLimit > 0) {
    const activeSessions = Number(
      d.prepare('SELECT COUNT(*) AS c FROM radacct WHERE username = ? AND acctstoptime IS NULL').get(username)?.c || 0
    );
    if (activeSessions >= simLimit) {
      return sendReject(`Batas login bersamaan (${simLimit}) tercapai`);
    }
  }

  // Gather reply attributes (group first, then user overrides)
  const replyMap = new Map();
  if (userGroups.length) {
    const gReplies = d
      .prepare(`SELECT attribute, value FROM radgroupreply WHERE groupname IN (${userGroups.map(() => '?').join(',')}) ORDER BY id ASC`)
      .all(...userGroups);
    for (const r of gReplies) replyMap.set(r.attribute, r.value);
  }
  const uReplies = d.prepare('SELECT attribute, value FROM radreply WHERE username = ? ORDER BY id ASC').all(username);
  for (const r of uReplies) replyMap.set(r.attribute, r.value);

  const replyAttrBufs = [];
  for (const [attrName, attrVal] of replyMap.entries()) {
    const b = encodeNamedAttribute(attrName, attrVal);
    if (b.length) replyAttrBufs.push(b);
  }

  _stats.authAccepts++;
  logPostAuth(routerId, username, '***', 'Access-Accept', userGroups[0] || 'OK', nasIp, callingId);
  const resp = buildResponsePacket(CODE_ACCESS_ACCEPT, pkt.identifier, pkt.authenticator, secret, replyAttrBufs);
  _authSock.send(resp, rinfo.port, rinfo.address);
}

function handleAccountingRequest(pkt, rinfo) {
  _stats.acctRequests++;
  _stats.lastActivityAt = nowDateTime();

  const nas = findNas(rinfo.address);
  if (!nas) return;

  const secret = String(nas.secret || 'testing123');
  const routerId = Number(nas.router_id || 0);

  // Verify Accounting Request Authenticator: MD5(code + id + len + 16*0x00 + attrs + secret)
  const zeroAuth = Buffer.alloc(16, 0);
  const hdr = Buffer.alloc(4);
  hdr[0] = pkt.code;
  hdr[1] = pkt.identifier;
  hdr.writeUInt16BE(pkt.length, 2);
  const expectedAuth = md5(Buffer.concat([hdr, zeroAuth, pkt.rawAttrs, Buffer.from(secret, 'utf8')]));
  if (!crypto.timingSafeEqual(expectedAuth, pkt.authenticator)) {
    _stats.acctErrors++;
    return;
  }

  const statusType = getAttrUint32(pkt.attrs, ATTR_ACCT_STATUS_TYPE);
  const sessionId = getAttrString(pkt.attrs, ATTR_ACCT_SESSION_ID);
  const username = getAttrString(pkt.attrs, ATTR_USER_NAME).trim();
  const nasIpBuf = getAttr(pkt.attrs, ATTR_NAS_IP_ADDRESS);
  const nasIp = nasIpBuf ? bufferToIp(nasIpBuf) : rinfo.address;
  const nasPortId = getAttrString(pkt.attrs, ATTR_NAS_PORT_ID);
  const framedIpBuf = getAttr(pkt.attrs, ATTR_FRAMED_IP_ADDRESS);
  const framedIp = framedIpBuf ? bufferToIp(framedIpBuf) : '';
  const callingId = getAttrString(pkt.attrs, ATTR_CALLING_STATION_ID);
  const calledId = getAttrString(pkt.attrs, ATTR_CALLED_STATION_ID);
  const sessionTime = getAttrUint32(pkt.attrs, ATTR_ACCT_SESSION_TIME);
  const inOct = getAttrUint32(pkt.attrs, ATTR_ACCT_INPUT_OCTETS);
  const outOct = getAttrUint32(pkt.attrs, ATTR_ACCT_OUTPUT_OCTETS);
  const inGiga = getAttrUint32(pkt.attrs, ATTR_ACCT_INPUT_GIGAWORDS);
  const outGiga = getAttrUint32(pkt.attrs, ATTR_ACCT_OUTPUT_GIGAWORDS);
  const totalIn = inGiga * 4294967296 + inOct;
  const totalOut = outGiga * 4294967296 + outOct;
  const termCause = String(getAttrUint32(pkt.attrs, ATTR_ACCT_TERMINATE_CAUSE) || '');
  const nowStr = nowDateTime();
  const d = db();

  try {
    if (statusType === 1) {
      // Acct-Start
      const grp = d.prepare('SELECT groupname FROM radusergroup WHERE username = ? LIMIT 1').get(username)?.groupname || '';
      const uniqueId = crypto.createHash('md5').update(`${nasIp}:${sessionId}:${username}`).digest('hex').slice(0, 16);
      const existing = d.prepare('SELECT radacctid FROM radacct WHERE acctsessionid = ? AND nasipaddress = ? AND acctstoptime IS NULL LIMIT 1').get(sessionId, nasIp);
      if (!existing) {
        d.prepare(
          `INSERT INTO radacct
           (router_id, acctsessionid, acctuniqueid, username, groupname, nasipaddress, nasportid, acctstarttime, acctupdatetime, acctsessiontime, acctinputoctets, acctoutputoctets, calledstationid, callingstationid, framedipaddress)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`
        ).run(routerId, sessionId, uniqueId, username, grp, nasIp, nasPortId, nowStr, nowStr, totalIn, totalOut, calledId, callingId, framedIp);
      }
    } else if (statusType === 3) {
      // Interim-Update
      d.prepare(
        `UPDATE radacct SET acctupdatetime=?, acctsessiontime=?, acctinputoctets=?, acctoutputoctets=?, framedipaddress=COALESCE(NULLIF(?,''), framedipaddress)
         WHERE acctsessionid=? AND nasipaddress=? AND acctstoptime IS NULL`
      ).run(nowStr, sessionTime, totalIn, totalOut, framedIp, sessionId, nasIp);
    } else if (statusType === 2) {
      // Acct-Stop
      d.prepare(
        `UPDATE radacct SET acctstoptime=?, acctupdatetime=?, acctsessiontime=?, acctinputoctets=?, acctoutputoctets=?, acctterminatecause=?, framedipaddress=COALESCE(NULLIF(?,''), framedipaddress)
         WHERE acctsessionid=? AND nasipaddress=? AND acctstoptime IS NULL`
      ).run(nowStr, nowStr, sessionTime, totalIn, totalOut, termCause, framedIp, sessionId, nasIp);
    } else if (statusType === 7 || statusType === 8) {
      // Accounting-On / Off -> close open sessions on this NAS
      d.prepare("UPDATE radacct SET acctstoptime=?, acctterminatecause='NAS-Reboot' WHERE nasipaddress=? AND acctstoptime IS NULL").run(nowStr, nasIp);
    }
  } catch {
    _stats.acctErrors++;
  }

  const resp = buildResponsePacket(CODE_ACCOUNTING_RESPONSE, pkt.identifier, pkt.authenticator, secret, []);
  _acctSock.send(resp, rinfo.port, rinfo.address);
}

// ==================== SERVER LIFECYCLE ====================

function startRadiusServers() {
  const enabled = store.getSetting('radius_enabled', '0') === '1';
  if (!enabled) return { ok: true, running: false, msg: 'RADIUS nonaktif' };
  if (_authSock || _acctSock) return { ok: true, running: true, msg: 'RADIUS sudah berjalan' };

  db(); // ensure radius.sqlite initialized
  const authPort = Math.max(1024, Math.min(65535, Number(store.getSetting('radius_auth_port', process.env.RADIUS_AUTH_PORT || '1812')) || 1812));
  const acctPort = Math.max(1024, Math.min(65535, Number(store.getSetting('radius_acct_port', process.env.RADIUS_ACCT_PORT || '1813')) || 1813));

  _stats.authPort = authPort;
  _stats.acctPort = acctPort;
  _stats.startedAt = nowDateTime();

  _authSock = dgram.createSocket('udp4');
  _authSock.on('message', (msg, rinfo) => {
    try {
      const pkt = parsePacket(msg);
      if (pkt && pkt.code === CODE_ACCESS_REQUEST) handleAccessRequest(pkt, rinfo);
    } catch {}
  });
  _authSock.on('error', (err) => {
    console.error('[RADIUS Auth Error]', err.message);
  });
  _authSock.bind(authPort, '0.0.0.0', () => {
    console.log(`[RadiusSqlite3] Auth UDP listening on :${authPort}`);
  });

  _acctSock = dgram.createSocket('udp4');
  _acctSock.on('message', (msg, rinfo) => {
    try {
      const pkt = parsePacket(msg);
      if (pkt && pkt.code === CODE_ACCOUNTING_REQUEST) handleAccountingRequest(pkt, rinfo);
    } catch {}
  });
  _acctSock.on('error', (err) => {
    console.error('[RADIUS Acct Error]', err.message);
  });
  _acctSock.bind(acctPort, '0.0.0.0', () => {
    console.log(`[RadiusSqlite3] Acct UDP listening on :${acctPort}`);
  });

  return { ok: true, running: true, authPort, acctPort };
}

function stopRadiusServers() {
  if (_authSock) {
    try { _authSock.close(); } catch {}
    _authSock = null;
  }
  if (_acctSock) {
    try { _acctSock.close(); } catch {}
    _acctSock = null;
  }
  _stats.startedAt = null;
}

function restartRadiusServers() {
  stopRadiusServers();
  return startRadiusServers();
}

function getRadiusStatus() {
  const d = db();
  const users = Number(d.prepare('SELECT COUNT(DISTINCT username) AS c FROM radcheck').get()?.c || 0);
  const groups = Number(d.prepare('SELECT COUNT(DISTINCT groupname) AS c FROM radgroupreply').get()?.c || 0);
  const nas = Number(d.prepare('SELECT COUNT(*) AS c FROM nas WHERE is_active = 1').get()?.c || 0);
  const activeSessions = Number(d.prepare('SELECT COUNT(*) AS c FROM radacct WHERE acctstoptime IS NULL').get()?.c || 0);
  return {
    enabled: store.getSetting('radius_enabled', '0') === '1',
    running: Boolean(_authSock && _acctSock),
    authPort: _stats.authPort,
    acctPort: _stats.acctPort,
    startedAt: _stats.startedAt,
    lastActivityAt: _stats.lastActivityAt,
    authRequests: _stats.authRequests,
    authAccepts: _stats.authAccepts,
    authRejects: _stats.authRejects,
    acctRequests: _stats.acctRequests,
    users,
    groups,
    nas,
    activeSessions,
  };
}

/**
 * Send RADIUS Disconnect-Request (RFC 5176, UDP 3799) to kick an active session on MikroTik.
 */
function sendDisconnectRequest({ nasIp, port = 3799, secret, username, sessionId, framedIp }) {
  return new Promise((resolve) => {
    if (!nasIp || !secret) return resolve({ ok: false, msg: 'NAS IP atau secret kosong.' });
    const sock = dgram.createSocket('udp4');
    const identifier = crypto.randomBytes(1)[0];
    const attrs = [];
    if (username) attrs.push(encodeAttr(ATTR_USER_NAME, Buffer.from(String(username), 'utf8')));
    if (sessionId) attrs.push(encodeAttr(ATTR_ACCT_SESSION_ID, Buffer.from(String(sessionId), 'utf8')));
    if (framedIp) attrs.push(encodeAttr(ATTR_FRAMED_IP_ADDRESS, ipToBuffer(framedIp)));

    const attrsBuf = Buffer.concat(attrs);
    const length = 20 + attrsBuf.length;
    const pkt = Buffer.alloc(length);
    pkt[0] = CODE_DISCONNECT_REQUEST;
    pkt[1] = identifier;
    pkt.writeUInt16BE(length, 2);
    // Disconnect-Request Authenticator = MD5(Code + ID + Length + 16*0x00 + Attributes + Secret)
    attrsBuf.copy(pkt, 20);
    const auth = md5(Buffer.concat([pkt, Buffer.from(String(secret), 'utf8')]));
    auth.copy(pkt, 4, 0, 16);

    const timer = setTimeout(() => {
      try { sock.close(); } catch {}
      resolve({ ok: false, msg: `Timeout CoA/Disconnect ke ${nasIp}:${port}` });
    }, 4000);

    sock.on('message', (msg) => {
      clearTimeout(timer);
      try { sock.close(); } catch {}
      const resp = parsePacket(msg);
      if (resp && resp.code === CODE_DISCONNECT_ACK) {
        resolve({ ok: true, msg: `Session ${username || sessionId} berhasil diputus (Disconnect-ACK).` });
      } else {
        const errMsg = resp ? getAttrString(resp.attrs, ATTR_REPLY_MESSAGE) : '';
        resolve({ ok: false, msg: errMsg || 'NAS menolak Disconnect-Request (Disconnect-NAK).' });
      }
    });

    sock.on('error', (err) => {
      clearTimeout(timer);
      try { sock.close(); } catch {}
      resolve({ ok: false, msg: err.message });
    });

    sock.send(pkt, Number(port) || 3799, nasIp);
  });
}

/**
 * Import data from an existing SQLite3 RADIUS database buffer (.db / .sqlite).
 * Supports both standard FreeRADIUS schema (radcheck, radgroupreply, radusergroup, nas, radacct)
 * and custom KWHotspot RADIUS tables (users/vouchers, profiles/packages).
 */
function importFromSqliteBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 100 || buf.subarray(0, 16).toString('utf8') !== 'SQLite format 3\0') {
    throw new Error('File bukan database SQLite3 yang valid.');
  }
  const tmpPath = path.join(path.dirname(RADIUS_DB_PATH), `.import-rad-${crypto.randomBytes(6).toString('hex')}.sqlite`);
  fs.writeFileSync(tmpPath, buf);

  let src = null;
  const stats = { users: 0, groups: 0, nas: 0, sessions: 0 };
  try {
    src = new DatabaseSync(tmpPath, { open: true });
    const tables = src
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((r) => r.name);
    const has = (t) => tables.includes(t);
    const dst = db();

    // 1. Standard FreeRADIUS tables
    if (has('nas')) {
      const rows = src.prepare('SELECT * FROM nas').all();
      const ins = dst.prepare(
        'INSERT INTO nas (router_id, nasname, shortname, type, ports, secret, description, is_active) VALUES (0, ?, ?, ?, ?, ?, ?, 1)'
      );
      for (const r of rows) {
        const ip = String(r.nasname || r.ip || r.host || '').trim();
        if (!ip) continue;
        const exists = dst.prepare('SELECT id FROM nas WHERE nasname = ? LIMIT 1').get(ip);
        if (!exists) {
          ins.run(ip, String(r.shortname || ip), String(r.type || 'mikrotik'), Number(r.ports || 3799), String(r.secret || 'testing123'), String(r.description || ''));
          stats.nas++;
        }
      }
    }

    if (has('radgroupreply')) {
      const rows = src.prepare('SELECT * FROM radgroupreply').all();
      const ins = dst.prepare('INSERT INTO radgroupreply (groupname, attribute, op, value) VALUES (?, ?, ?, ?)');
      for (const r of rows) {
        if (!r.groupname || !r.attribute) continue;
        const exists = dst.prepare('SELECT id FROM radgroupreply WHERE groupname=? AND attribute=? LIMIT 1').get(r.groupname, r.attribute);
        if (!exists) {
          ins.run(String(r.groupname), String(r.attribute), String(r.op || ':='), String(r.value ?? ''));
          stats.groups++;
        }
      }
    }

    if (has('radgroupcheck')) {
      const rows = src.prepare('SELECT * FROM radgroupcheck').all();
      const ins = dst.prepare('INSERT INTO radgroupcheck (groupname, attribute, op, value) VALUES (?, ?, ?, ?)');
      for (const r of rows) {
        if (!r.groupname || !r.attribute) continue;
        const exists = dst.prepare('SELECT id FROM radgroupcheck WHERE groupname=? AND attribute=? LIMIT 1').get(r.groupname, r.attribute);
        if (!exists) ins.run(String(r.groupname), String(r.attribute), String(r.op || ':='), String(r.value ?? ''));
      }
    }

    if (has('radcheck')) {
      const rows = src.prepare('SELECT * FROM radcheck').all();
      const ins = dst.prepare('INSERT INTO radcheck (username, attribute, op, value, is_active, expired_at) VALUES (?, ?, ?, ?, ?, ?)');
      for (const r of rows) {
        if (!r.username || !r.attribute) continue;
        const exists = dst.prepare('SELECT id FROM radcheck WHERE username=? AND attribute=? LIMIT 1').get(r.username, r.attribute);
        if (!exists) {
          ins.run(String(r.username), String(r.attribute), String(r.op || ':='), String(r.value ?? ''), Number(r.is_active ?? 1), String(r.expired_at || ''));
          stats.users++;
        }
      }
    }

    if (has('radreply')) {
      const rows = src.prepare('SELECT * FROM radreply').all();
      const ins = dst.prepare('INSERT INTO radreply (username, attribute, op, value) VALUES (?, ?, ?, ?)');
      for (const r of rows) {
        if (!r.username || !r.attribute) continue;
        const exists = dst.prepare('SELECT id FROM radreply WHERE username=? AND attribute=? LIMIT 1').get(r.username, r.attribute);
        if (!exists) ins.run(String(r.username), String(r.attribute), String(r.op || ':='), String(r.value ?? ''));
      }
    }

    if (has('radusergroup')) {
      const rows = src.prepare('SELECT * FROM radusergroup').all();
      const ins = dst.prepare('INSERT INTO radusergroup (username, groupname, priority) VALUES (?, ?, ?)');
      for (const r of rows) {
        if (!r.username || !r.groupname) continue;
        const exists = dst.prepare('SELECT id FROM radusergroup WHERE username=? AND groupname=? LIMIT 1').get(r.username, r.groupname);
        if (!exists) ins.run(String(r.username), String(r.groupname), Number(r.priority || 1));
      }
    }

    // 2. Custom KWHotspot RADIUS tables fallback (profiles/packages & users/vouchers)
    for (const pTable of ['profiles', 'packages', 'rad_profiles']) {
      if (!has(pTable)) continue;
      const rows = src.prepare(`SELECT * FROM "${pTable}"`).all();
      for (const r of rows) {
        const gname = String(r.name || r.groupname || r.profile_name || '').trim();
        if (!gname) continue;
        const exists = dst.prepare('SELECT id FROM radgroupreply WHERE groupname=? LIMIT 1').get(gname);
        if (!exists) {
          const rate = String(r.rate_limit || r.mikrotik_rate_limit || '').trim();
          const pool = String(r.framed_pool || r.pool || '').trim();
          const sim = Number(r.shared_users || r.shared || r.simultaneous_use || 0);
          if (rate) dst.prepare("INSERT INTO radgroupreply (groupname, attribute, op, value) VALUES (?, 'Mikrotik-Rate-Limit', ':=', ?)").run(gname, rate);
          if (pool) dst.prepare("INSERT INTO radgroupreply (groupname, attribute, op, value) VALUES (?, 'Framed-Pool', ':=', ?)").run(gname, pool);
          if (!rate && !pool) dst.prepare("INSERT INTO radgroupreply (groupname, attribute, op, value) VALUES (?, 'Acct-Interim-Interval', ':=', '300')").run(gname);
          if (sim > 0) dst.prepare("INSERT INTO radgroupcheck (groupname, attribute, op, value) VALUES (?, 'Simultaneous-Use', ':=', ?)").run(gname, String(sim));
          stats.groups++;
        }
      }
    }

    for (const uTable of ['users', 'vouchers', 'rad_users']) {
      if (!has(uTable)) continue;
      const rows = src.prepare(`SELECT * FROM "${uTable}"`).all();
      for (const r of rows) {
        const uname = String(r.username || r.code || '').trim();
        const pass = String(r.password || r.pass || uname).trim();
        if (!uname) continue;
        const exists = dst.prepare("SELECT id FROM radcheck WHERE username=? AND attribute='Cleartext-Password' LIMIT 1").get(uname);
        if (!exists) {
          const active = String(r.status || '').toLowerCase() === 'expired' || Number(r.is_active ?? 1) === 0 ? 0 : 1;
          dst.prepare("INSERT INTO radcheck (username, attribute, op, value, is_active) VALUES (?, 'Cleartext-Password', ':=', ?, ?)").run(uname, pass, active);
          const grp = String(r.profile || r.groupname || r.paket || '').trim();
          if (grp) dst.prepare('INSERT INTO radusergroup (username, groupname, priority) VALUES (?, ?, 1)').run(uname, grp);
          const rate = String(r.rate_limit || '').trim();
          if (rate) dst.prepare("INSERT INTO radreply (username, attribute, op, value) VALUES (?, 'Mikrotik-Rate-Limit', ':=', ?)").run(uname, rate);
          stats.users++;
        }
      }
    }

    return { ok: true, tables, stats };
  } finally {
    if (src) try { src.close(); } catch {}
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
  }
}

module.exports = {
  RADIUS_DB_PATH,
  db,
  closeDb,
  startRadiusServers,
  stopRadiusServers,
  restartRadiusServers,
  getRadiusStatus,
  sendDisconnectRequest,
  importFromSqliteBuffer,
};
