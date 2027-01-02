'use strict';

/**
 * Unified Backup, MikroTik Text Backup (mikrotik.sqlite) & Private GitHub Storage Sync Engine.
 *
 * 100% schema & binary format compatible with PHP:
 *  - db/backup.php         (pure-JS ZIP, backup_logs, app_settings backup_*, MikroTik FTP upload)
 *  - db/mikrotik_backup.php (storage/mikrotik.sqlite -> mikrotik_backups table)
 *  - db/storage_sync.php   (AES-256-GCM DWENC1 encryption, GitHub Private Repo API, auto-sync on DB change)
 *
 * Zero external npm dependencies (uses Node 22 built-in node:sqlite, node:zlib, node:crypto, node:net, fetch).
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const net = require('node:net');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const store = require('./db');
const { tgSendMessage } = require('./telegram');
const { formatBytes, nowDate, nowDateTime } = require('./utils');

const STORAGE_DIR = process.env.STORAGE_DIR || path.join(__dirname, '..', '..', 'storage');
const BACKUP_DIR = path.join(STORAGE_DIR, 'backups');
const MT_DB_PATH = path.join(STORAGE_DIR, 'mikrotik.sqlite');
const SYNC_STATE_FILE = path.join(BACKUP_DIR, '.sync-state.json');

const DEFAULT_PRIVATE_REPO = 'Pnote79/doitwifi-storage-private';

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function sanitizeFolder(raw, def = 'doitwifi.backups') {
  const clean = String(raw || '')
    .replace(/\\/g, '/')
    .replace(/\.\./g, '')
    .replace(/\0/g, '')
    .replace(/^\/+|\/+$/g, '')
    .replace(/[^A-Za-z0-9._\-/]/g, '');
  return clean || def;
}

function normalizeRepo(raw) {
  const s = String(raw || '')
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s) ? s : '';
}

/* ============================================================================
 * SCHEMA & CONFIG (100% compatible with PHP backup_* & sync_* app_settings)
 * ============================================================================ */

function ensureBackupSchema() {
  const db = store.app();
  db.exec(`
    CREATE TABLE IF NOT EXISTS backup_logs (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      trigger_source TEXT NOT NULL DEFAULT 'manual',
      filename       TEXT NOT NULL DEFAULT '',
      size_bytes     INTEGER NOT NULL DEFAULT 0,
      local_ok       INTEGER NOT NULL DEFAULT 0,
      mikrotik_ok    INTEGER NOT NULL DEFAULT 0,
      mikrotik_msg   TEXT NOT NULL DEFAULT '',
      email_ok       INTEGER NOT NULL DEFAULT 0,
      email_msg      TEXT NOT NULL DEFAULT '',
      created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  return db;
}

let _mtDb = null;

function mtBackupDb() {
  if (_mtDb) return _mtDb;
  ensureDir(STORAGE_DIR);
  const db = new DatabaseSync(MT_DB_PATH);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS mikrotik_backups (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      router_id   INTEGER NOT NULL DEFAULT 1,
      router_name TEXT NOT NULL DEFAULT '',
      router_host TEXT NOT NULL DEFAULT '',
      filename    TEXT NOT NULL DEFAULT '',
      format      TEXT NOT NULL DEFAULT 'txt',
      content     TEXT NOT NULL DEFAULT '',
      size_bytes  INTEGER NOT NULL DEFAULT 0,
      sha256      TEXT NOT NULL DEFAULT '',
      source      TEXT NOT NULL DEFAULT 'manual',
      notes       TEXT NOT NULL DEFAULT '',
      created_at  DATETIME NOT NULL,
      updated_at  DATETIME NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mtb_router_created ON mikrotik_backups(router_id, created_at DESC);
  `);
  _mtDb = db;
  return _mtDb;
}

function closeMtBackupDb() {
  if (_mtDb) {
    try { _mtDb.close(); } catch {}
    _mtDb = null;
  }
}

function backupGetConfig() {
  ensureBackupSchema();
  const defaults = {
    backup_auto_enabled: '1',
    backup_schedule_time: '00:00',
    backup_retain_local: '14',
    backup_retain_mikrotik: '7',
    backup_mt_enabled: '1',
    backup_mt_folder: 'doitwifi.backups',
    backup_mt_ftp_host: '',
    backup_mt_ftp_port: '21',
    backup_mt_ftp_user: '',
    backup_mt_ftp_pass: '',
    backup_email_enabled: '0',
    backup_email_to: '',
    backup_email_folder: 'doitwifi.backups',
    backup_tg_notify: '1',
    backup_cron_key: '',
    backup_last_auto_date: '',
    backup_last_run_at: '',
  };
  const all = store.getAllSettings();
  const cfg = { ...defaults };
  for (const k of Object.keys(defaults)) {
    if (all[k] !== undefined) cfg[k] = String(all[k]);
  }
  if (!cfg.backup_cron_key.trim()) {
    cfg.backup_cron_key = crypto.randomBytes(16).toString('hex');
    store.setSetting('backup_cron_key', cfg.backup_cron_key);
  }
  cfg.backup_mt_folder = sanitizeFolder(cfg.backup_mt_folder, 'doitwifi.backups');
  cfg.backup_email_folder = sanitizeFolder(cfg.backup_email_folder, 'doitwifi.backups');
  if (!/^\d{2}:\d{2}$/.test(cfg.backup_schedule_time)) cfg.backup_schedule_time = '00:00';
  return cfg;
}

function backupSaveSettings(pairs) {
  ensureBackupSchema();
  for (const [k, v] of Object.entries(pairs || {})) {
    store.setSetting(String(k), String(v ?? ''));
  }
}

function readSyncStateFile() {
  ensureDir(BACKUP_DIR);
  try {
    if (!fs.existsSync(SYNC_STATE_FILE)) return {};
    const j = JSON.parse(fs.readFileSync(SYNC_STATE_FILE, 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch {
    return {};
  }
}

function writeSyncStateFile(st) {
  ensureDir(BACKUP_DIR);
  try {
    fs.writeFileSync(SYNC_STATE_FILE, JSON.stringify(st, null, 2));
  } catch {}
}

function storageSyncGetConfig() {
  ensureBackupSchema();
  const defaults = {
    sync_enabled: '1',
    sync_gh_repo: DEFAULT_PRIVATE_REPO,
    sync_gh_branch: 'main',
    sync_gh_token: '',
    sync_gh_path: 'doitwifi.backups',
    sync_encrypt: '1',
    sync_enc_key: '',
    sync_mt_on_change: '0',
    sync_daily_only: '0', // default '0' => auto-upload setiap ada perubahan database!
    sync_min_interval: '60',
    sync_cron_key: '',
    sync_owner_uid: '0',
    sync_owner_user: '',
    sync_last_hash: '',
    sync_last_at: '',
    sync_last_status: '',
    sync_last_size: '0',
  };
  const all = store.getAllSettings();
  const cfg = { ...defaults };
  for (const k of Object.keys(defaults)) {
    if (all[k] !== undefined) cfg[k] = String(all[k]);
  }
  if (!cfg.sync_gh_repo.trim()) cfg.sync_gh_repo = DEFAULT_PRIVATE_REPO;
  cfg.sync_gh_repo = normalizeRepo(cfg.sync_gh_repo) || DEFAULT_PRIVATE_REPO;
  cfg.sync_gh_path = sanitizeFolder(cfg.sync_gh_path, 'doitwifi.backups');
  cfg.sync_gh_branch = String(cfg.sync_gh_branch || 'main').replace(/[^A-Za-z0-9._\-/]/g, '') || 'main';

  const toSave = {};
  if (!cfg.sync_cron_key.trim()) {
    cfg.sync_cron_key = crypto.randomBytes(16).toString('hex');
    toSave.sync_cron_key = cfg.sync_cron_key;
  }
  if (!cfg.sync_enc_key.trim()) {
    cfg.sync_enc_key = crypto.randomBytes(32).toString('hex');
    toSave.sync_enc_key = cfg.sync_enc_key;
  }
  if (Object.keys(toSave).length) backupSaveSettings(toSave);

  const st = readSyncStateFile();
  for (const sk of ['sync_last_hash', 'sync_last_at', 'sync_last_status', 'sync_last_size']) {
    if (st[sk] !== undefined && String(st[sk]) !== '') cfg[sk] = String(st[sk]);
  }
  return cfg;
}

/* ============================================================================
 * PURE-JS ZIP WRITER & READER (CRC32 + node:zlib raw deflate/inflate)
 * ============================================================================ */

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(d = new Date()) {
  const yr = Math.max(1980, d.getFullYear());
  const dosDate = ((yr - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  return { dosTime, dosDate };
}

function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  let count = 0;
  const { dosTime, dosDate } = dosDateTime();

  for (const [entryName, rawVal] of Object.entries(entries)) {
    const name = String(entryName).replace(/\\/g, '/').replace(/^\/+/, '');
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.isBuffer(rawVal) ? rawVal : Buffer.from(String(rawVal), 'utf8');
    const c = crc32(rawBuf);
    let compBuf = rawBuf;
    let method = 0;
    if (rawBuf.length > 0) {
      try {
        compBuf = zlib.deflateRawSync(rawBuf, { level: 6 });
        method = 8;
      } catch {
        compBuf = rawBuf;
        method = 0;
      }
    }

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(dosTime, 10);
    lh.writeUInt16LE(dosDate, 12);
    lh.writeUInt32LE(c, 14);
    lh.writeUInt32LE(compBuf.length, 18);
    lh.writeUInt32LE(rawBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    localParts.push(lh, nameBuf, compBuf);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(dosTime, 12);
    ch.writeUInt16LE(dosDate, 14);
    ch.writeUInt32LE(c, 16);
    ch.writeUInt32LE(compBuf.length, 20);
    ch.writeUInt32LE(rawBuf.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(32, 38);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + compBuf.length;
    count++;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function readZipBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('File ZIP tidak valid atau kosong.');
  const sig = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
  let eocdPos = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) throw new Error('Format arsip ZIP rusak (EOCD tidak ditemukan).');
  const cdSize = buf.readUInt32LE(eocdPos + 12);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);
  let pos = cdOffset;
  const end = cdOffset + cdSize;
  const entries = {};

  while (pos + 46 <= end && pos + 46 <= buf.length) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOff = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;
    if (!name || name.endsWith('/')) continue;
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) continue;
    const lhNameLen = buf.readUInt16LE(localOff + 26);
    const lhExtraLen = buf.readUInt16LE(localOff + 28);
    const dataOff = localOff + 30 + lhNameLen + lhExtraLen;
    const compData = buf.subarray(dataOff, dataOff + compSize);
    if (method === 0) entries[name] = Buffer.from(compData);
    else if (method === 8) entries[name] = zlib.inflateRawSync(compData);
    else throw new Error(`Metode kompresi ZIP tidak didukung (${method}) pada ${name}`);
  }
  return entries;
}

/* ============================================================================
 * AES-256-GCM ENCRYPTION (100% compatible with PHP DWENC1)
 * ============================================================================ */

function encryptBlob(plainBuf, secretKey) {
  const key = crypto.createHash('sha256').update(String(secretKey || '')).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from('DOiTWiFi-Storage-v1', 'utf8'));
  const ct = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from('DWENC1', 'ascii'), iv, tag, ct]);
}

function decryptBlob(blob, secretKey) {
  if (!Buffer.isBuffer(blob) || blob.length < 35 || blob.subarray(0, 6).toString('ascii') !== 'DWENC1') {
    throw new Error('Format file terenkripsi tidak valid (header DWENC1 tidak cocok).');
  }
  const key = crypto.createHash('sha256').update(String(secretKey || '')).digest();
  const iv = blob.subarray(6, 18);
  const tag = blob.subarray(18, 34);
  const ct = blob.subarray(34);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from('DOiTWiFi-Storage-v1', 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

/* ============================================================================
 * SQLITE SNAPSHOT, ARCHIVE & RESTORE
 * ============================================================================ */

function listDatabases() {
  ensureDir(STORAGE_DIR);
  try {
    mtBackupDb(); // ensure mikrotik.sqlite exists in storage/
  } catch {}
  const list = [];
  for (const name of fs.readdirSync(STORAGE_DIR)) {
    if (!name.endsWith('.sqlite') || name.startsWith('.')) continue;
    const full = path.join(STORAGE_DIR, name);
    try {
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      list.push({
        name,
        path: full,
        size: st.size,
        modified: nowDateTime(new Date(st.mtimeMs)),
      });
    } catch {}
  }
  list.sort((a, b) => a.name.localeCompare(b.name));
  return list;
}

function snapshotSqliteBinary(dbPath) {
  ensureDir(BACKUP_DIR);
  const tmp = path.join(BACKUP_DIR, `.snap-${crypto.randomBytes(6).toString('hex')}.sqlite`);
  let opened = null;
  try {
    const base = path.basename(dbPath);
    let db = null;
    if (base === 'app.sqlite') db = store.app();
    else if (base === 'order.sqlite') db = store.orders();
    else if (base === 'mikrotik.sqlite') db = mtBackupDb();
    else if (base === 'radius.sqlite') db = require('./radiusSqlite').db();
    else {
      opened = new DatabaseSync(dbPath);
      db = opened;
    }
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch {}
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    if (fs.existsSync(tmp) && fs.statSync(tmp).size > 0) {
      const bin = fs.readFileSync(tmp);
      try { fs.unlinkSync(tmp); } catch {}
      return bin;
    }
  } catch {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  } finally {
    if (opened) try { opened.close(); } catch {}
  }
  return fs.readFileSync(dbPath);
}

function createBackupArchive(prefix = 'doitwifi-backup', folderInside = 'doitwifi.backups') {
  ensureDir(BACKUP_DIR);
  const folder = sanitizeFolder(folderInside, 'doitwifi.backups');
  const dbs = listDatabases();
  if (!dbs.length) throw new Error('Tidak ada file database SQLite di folder storage/.');

  const entries = {};
  const manifest = {
    app: 'DOiTWiFi-Node',
    folder,
    created_at: `${nowDateTime()} WIB`,
    host: os.hostname() || 'doitwifi-node',
    files: [],
  };

  for (const d of dbs) {
    const bin = snapshotSqliteBinary(d.path);
    entries[`${folder}/${d.name}`] = bin;
    manifest.files.push({
      name: d.name,
      size: bin.length,
      sha256: crypto.createHash('sha256').update(bin).digest('hex'),
    });
  }
  entries[`${folder}/manifest.json`] = JSON.stringify(manifest, null, 2);

  const safePref = String(prefix || 'doitwifi-backup').replace(/[^A-Za-z0-9._\-]/g, '') || 'doitwifi-backup';
  const stamp = nowDateTime().replace(/[- :]/g, '').slice(0, 14);
  const filename = `${safePref}-${stamp.slice(0, 8)}-${stamp.slice(8)}.zip`;
  const zipPath = path.join(BACKUP_DIR, filename);
  const zipBuf = buildZipBuffer(entries);
  fs.writeFileSync(zipPath, zipBuf);

  return { filename, path: zipPath, size: zipBuf.length, files: manifest.files };
}

function listLocalArchives() {
  ensureDir(BACKUP_DIR);
  const list = [];
  for (const name of fs.readdirSync(BACKUP_DIR)) {
    if ((!name.endsWith('.zip') && !name.endsWith('.sqlite')) || name.startsWith('.')) continue;
    const full = path.join(BACKUP_DIR, name);
    try {
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      list.push({
        filename: name,
        path: full,
        size: st.size,
        mtime: st.mtimeMs,
        modified: nowDateTime(new Date(st.mtimeMs)),
      });
    } catch {}
  }
  list.sort((a, b) => b.mtime - a.mtime);
  return list;
}

function pruneLocalArchives(keep = 14) {
  const maxKeep = Math.max(1, Math.min(180, Number(keep) || 14));
  const zips = listLocalArchives().filter((x) => x.filename.endsWith('.zip') && !x.filename.startsWith('pre-restore-'));
  for (const old of zips.slice(maxKeep)) {
    try { fs.unlinkSync(old.path); } catch {}
  }
}

function validateSqliteBinary(bin, label) {
  if (!Buffer.isBuffer(bin) || bin.length < 100 || bin.subarray(0, 16).toString('utf8') !== 'SQLite format 3\0') {
    throw new Error(`File ${label} bukan database SQLite3 yang valid.`);
  }
  ensureDir(BACKUP_DIR);
  const tmp = path.join(BACKUP_DIR, `.verify-${crypto.randomBytes(6).toString('hex')}.sqlite`);
  fs.writeFileSync(tmp, bin);
  let db = null;
  try {
    db = new DatabaseSync(tmp);
    const chk = db.prepare('PRAGMA integrity_check').get();
    const val = String(Object.values(chk || {})[0] || '').toLowerCase().trim();
    if (val !== 'ok') throw new Error(`Integritas SQLite ${label} gagal: ${val}`);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((r) => String(r.name));
    return tables;
  } finally {
    if (db) try { db.close(); } catch {}
    try { fs.unlinkSync(tmp); } catch {}
  }
}

function restoreFromBuffer(buf, originalName) {
  if (!Buffer.isBuffer(buf) || buf.length < 100) throw new Error('File backup kosong atau tidak valid.');
  const ext = path.extname(String(originalName || '')).toLowerCase().replace(/^\./, '');
  const toPut = {};

  if (ext === 'dwenc' || buf.subarray(0, 6).toString('ascii') === 'DWENC1') {
    const syncCfg = storageSyncGetConfig();
    const decrypted = decryptBlob(buf, syncCfg.sync_enc_key);
    return restoreFromBuffer(decrypted, 'decrypted.zip');
  }

  if (ext === 'zip' || (buf[0] === 0x50 && buf[1] === 0x4b)) {
    const entries = readZipBuffer(buf);
    for (const [entryName, bin] of Object.entries(entries)) {
      const base = path.basename(entryName.replace(/\\/g, '/'));
      if (!/^[A-Za-z0-9._\-]+\.sqlite$/.test(base)) continue;
      validateSqliteBinary(bin, base);
      toPut[base] = bin;
    }
    if (!Object.keys(toPut).length) throw new Error('Tidak ada file *.sqlite yang valid di dalam arsip ZIP.');
  } else if (['sqlite', 'db', 'sqlite3'].includes(ext)) {
    const tables = validateSqliteBinary(buf, originalName);
    let target = 'app.sqlite';
    if (tables.includes('orders') && !tables.includes('users')) target = 'order.sqlite';
    else if (tables.includes('mikrotik_backups') && !tables.includes('users')) target = 'mikrotik.sqlite';
    else if (tables.includes('users') || tables.includes('app_settings')) target = 'app.sqlite';
    else {
      const base = path.basename(originalName);
      if (/^[A-Za-z0-9._\-]+\.sqlite$/.test(base)) target = base;
    }
    toPut[target] = buf;
  } else {
    throw new Error('Format tidak didukung. Unggah file .zip, .dwenc, atau .sqlite.');
  }

  const safety = createBackupArchive('pre-restore', 'doitwifi.backups');
  store.close();
  closeMtBackupDb();

  const restored = [];
  try {
    for (const [base, bin] of Object.entries(toPut)) {
      const dest = path.join(STORAGE_DIR, base);
      for (const suf of ['-wal', '-shm']) {
        try { if (fs.existsSync(dest + suf)) fs.unlinkSync(dest + suf); } catch {}
      }
      fs.writeFileSync(dest, bin);
      restored.push(`${base} (${formatBytes(bin.length)})`);
    }
  } finally {
    store.init();
    mtBackupDb();
  }

  return { ok: true, restored, safety_backup: safety.filename };
}

/* ============================================================================
 * PURE-JS PASSIVE FTP CLIENT FOR MIKROTIK (Upload Backup + Fetch /export .rsc)
 * ============================================================================ */

function resolveMikrotikFtpCreds(cfg = null) {
  const c = cfg || backupGetConfig();
  const router = store.resolveActiveRouter();
  return {
    host: String(c.backup_mt_ftp_host || router.host || '').trim(),
    port: Math.max(1, Math.min(65535, Number(c.backup_mt_ftp_port || 21) || 21)),
    user: String(c.backup_mt_ftp_user || router.username || '').trim(),
    pass: String(c.backup_mt_ftp_pass || router.password || ''),
  };
}

class SimpleFtpClient {
  constructor(host, port = 21) {
    this.host = host;
    this.port = port;
    this.sock = null;
    this.buf = '';
    this.waiter = null;
  }

  connect(timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      this.sock = sock;
      sock.setTimeout(timeoutMs);
      sock.on('timeout', () => { sock.destroy(); reject(new Error('FTP timeout')); });
      sock.on('error', (err) => reject(err));
      sock.on('data', (chunk) => {
        this.buf += chunk.toString('latin1');
        this._flush();
      });
      this._readResp().then((r) => (r.code === 220 ? resolve(r) : reject(new Error(`FTP banner ${r.code}`)))).catch(reject);
    });
  }

  _flush() {
    if (!this.waiter) return;
    const lines = this.buf.split(/\r?\n/);
    for (let i = 0; i < lines.length - 1; i++) {
      const line = lines[i];
      if (/^\d{3} /.test(line)) {
        const code = parseInt(line.slice(0, 3), 10);
        const text = lines.slice(0, i + 1).join('\n');
        this.buf = lines.slice(i + 1).join('\n');
        const w = this.waiter;
        this.waiter = null;
        w.resolve({ code, text });
        return;
      }
    }
  }

  _readResp() {
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
      this._flush();
    });
  }

  async cmd(line) {
    this.sock.write(`${line}\r\n`);
    return this._readResp();
  }

  async login(user, pass) {
    let r = await this.cmd(`USER ${user}`);
    if (r.code === 331) r = await this.cmd(`PASS ${pass}`);
    if (r.code !== 230) throw new Error(`FTP login gagal (${r.code})`);
    await this.cmd('TYPE I');
  }

  async openPasv() {
    const r = await this.cmd('PASV');
    if (r.code !== 227) throw new Error(`PASV gagal (${r.code})`);
    const m = r.text.match(/\((\d+),(\d+),(\d+),(\d+),(\d+),(\d+)\)/);
    if (!m) throw new Error('Format PASV tidak valid');
    const port = (parseInt(m[5], 10) << 8) + parseInt(m[6], 10);
    return new Promise((resolve, reject) => {
      const ds = net.createConnection({ host: this.host, port });
      ds.setTimeout(20000);
      ds.on('error', reject);
      ds.on('connect', () => resolve(ds));
    });
  }

  async uploadBuffer(remotePath, dataBuf) {
    const ds = await this.openPasv();
    const r = await this.cmd(`STOR ${remotePath}`);
    if (r.code !== 125 && r.code !== 150) {
      ds.destroy();
      throw new Error(`STOR ${remotePath} gagal (${r.code})`);
    }
    await new Promise((resolve, reject) => {
      ds.on('error', reject);
      ds.end(dataBuf, resolve);
    });
    return this._readResp();
  }

  async downloadText(remotePath) {
    const ds = await this.openPasv();
    const chunks = [];
    const doneData = new Promise((resolve, reject) => {
      ds.on('data', (c) => chunks.push(c));
      ds.on('error', reject);
      ds.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    const r = await this.cmd(`RETR ${remotePath}`);
    if (r.code !== 125 && r.code !== 150) {
      ds.destroy();
      return null;
    }
    const text = await doneData;
    await this._readResp();
    return text;
  }

  async quit() {
    try { await this.cmd('QUIT'); } catch {}
    try { this.sock.destroy(); } catch {}
  }
}

async function testMikrotikFtp(cfg = null) {
  const mt = resolveMikrotikFtpCreds(cfg);
  if (!mt.host || !mt.user) return { ok: false, msg: 'Host/User FTP MikroTik belum diisi.' };
  const ftp = new SimpleFtpClient(mt.host, mt.port);
  try {
    await ftp.connect(8000);
    await ftp.login(mt.user, mt.pass);
    await ftp.quit();
    return { ok: true, msg: `Koneksi FTP MikroTik (${mt.host}:${mt.port}) berhasil!` };
  } catch (err) {
    try { await ftp.quit(); } catch {}
    return { ok: false, msg: `FTP MikroTik gagal: ${err.message}` };
  }
}

async function uploadArchiveToMikrotik(zipPath, cfg = null) {
  const c = cfg || backupGetConfig();
  const mt = resolveMikrotikFtpCreds(c);
  if (!mt.host || !mt.user) return { ok: false, msg: 'Host/User MikroTik belum dikonfigurasi.' };
  const folder = sanitizeFolder(c.backup_mt_folder, 'doitwifi.backups');
  const fname = path.basename(zipPath);
  const bin = fs.readFileSync(zipPath);
  const ftp = new SimpleFtpClient(mt.host, mt.port);
  try {
    await ftp.connect(10000);
    await ftp.login(mt.user, mt.pass);
    try { await ftp.cmd(`MKD ${folder}`); } catch {}
    let remote = `${folder}/${fname}`;
    try {
      await ftp.uploadBuffer(remote, bin);
    } catch {
      remote = `flash/${folder}/${fname}`;
      try { await ftp.cmd(`MKD flash/${folder}`); } catch {}
      await ftp.uploadBuffer(remote, bin);
    }
    await ftp.quit();
    return { ok: true, msg: `Terunggah ke MikroTik: ${remote} (${formatBytes(bin.length)})` };
  } catch (err) {
    try { await ftp.quit(); } catch {}
    return { ok: false, msg: `Upload FTP MikroTik gagal: ${err.message}` };
  }
}

async function listMikrotikBackupFiles(cfg = null) {
  const c = cfg || backupGetConfig();
  const folder = sanitizeFolder(c.backup_mt_folder, 'doitwifi.backups');
  const router = store.resolveActiveRouter();
  const api = await store.connectRouter(router, 4000);
  if (!api) return [];
  try {
    const files = await api.comm('/file/print', { '.proplist': 'name,size,creation-time' });
    return (files || [])
      .filter((f) => String(f.name || '').includes(folder))
      .map((f) => ({
        name: String(f.name || ''),
        size: Number(f.size || 0),
        time: String(f['creation-time'] || ''),
      }))
      .sort((a, b) => b.name.localeCompare(a.name));
  } catch {
    return [];
  } finally {
    api.disconnect();
  }
}

/* ============================================================================
 * MIKROTIK TEXT BACKUP -> storage/mikrotik.sqlite
 * ============================================================================ */

async function mtBackupExportViaApi(router) {
  const api = await store.connectRouter(router, 8000);
  if (!api) throw new Error('Router MikroTik offline / tidak dapat dihubungi.');
  const sections = [
    ['/system/identity', '/system/identity/print'],
    ['/ip/address', '/ip/address/print'],
    ['/ip/route', '/ip/route/print'],
    ['/ip/dns', '/ip/dns/print'],
    ['/ip/pool', '/ip/pool/print'],
    ['/ip/dhcp-server', '/ip/dhcp-server/print'],
    ['/ip/dhcp-server/network', '/ip/dhcp-server/network/print'],
    ['/ip/hotspot/profile', '/ip/hotspot/profile/print'],
    ['/ip/hotspot/user/profile', '/ip/hotspot/user/profile/print'],
    ['/ip/hotspot/user', '/ip/hotspot/user/print'],
    ['/ip/hotspot/ip-binding', '/ip/hotspot/ip-binding/print'],
    ['/ppp/profile', '/ppp/profile/print'],
    ['/ppp/secret', '/ppp/secret/print'],
    ['/queue/simple', '/queue/simple/print'],
    ['/ip/firewall/nat', '/ip/firewall/nat/print'],
    ['/ip/firewall/filter', '/ip/firewall/filter/print'],
    ['/ip/firewall/address-list', '/ip/firewall/address-list/print'],
    ['/system/scheduler', '/system/scheduler/print'],
    ['/system/script', '/system/script/print'],
  ];
  const lines = [
    '# ============================================================',
    '# DOiTWiFi-Node MikroTik Text Backup (RouterOS API Export)',
    `# Router : ${router.name || router.hotspot_dns || 'MikroTik'} (${router.host || '-'})`,
    `# Waktu  : ${nowDateTime()} WIB`,
    '# ============================================================',
    '',
  ];
  let anyData = false;
  try {
    for (const [label, cmd] of sections) {
      try {
        const rows = await api.comm(cmd);
        if (!Array.isArray(rows) || !rows.length) continue;
        anyData = true;
        lines.push(label);
        for (const row of rows) {
          const pairs = [];
          for (const [k, v] of Object.entries(row || {})) {
            if (k === '.id' || k === 'dynamic' || k === 'invalid' || v === '' || v === undefined) continue;
            let vs = String(v);
            if (/[\s="]/.test(vs)) vs = `"${vs.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
            pairs.push(`${k}=${vs}`);
          }
          if (pairs.length) lines.push(`add ${pairs.join(' ')}`);
        }
        lines.push('');
      } catch {}
    }
  } finally {
    api.disconnect();
  }
  if (!anyData) throw new Error('Router MikroTik tidak mengembalikan data konfigurasi.');
  return lines.join('\n');
}

function mtBackupSaveRecord(input) {
  const db = mtBackupDb();
  const content = String(input.content || '');
  const size = Buffer.byteLength(content, 'utf8');
  const sha = crypto.createHash('sha256').update(content).digest('hex');
  const now = nowDateTime();
  let fname = path.basename(String(input.filename || '')).replace(/[^A-Za-z0-9._\-]/g, '_') || `mikrotik-${now.replace(/[- :]/g, '')}.txt`;
  if (!/\.(txt|rsc)$/i.test(fname)) fname += '.txt';
  const fmt = path.extname(fname).slice(1).toLowerCase() || 'txt';

  const info = db
    .prepare(
      `INSERT INTO mikrotik_backups
       (router_id, router_name, router_host, filename, format, content, size_bytes, sha256, source, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      Number(input.router_id || 1),
      String(input.router_name || 'MikroTik'),
      String(input.router_host || ''),
      fname,
      fmt,
      content,
      size,
      sha,
      String(input.source || 'manual'),
      String(input.notes || ''),
      now,
      now
    );

  return { id: Number(info.lastInsertRowid), filename: fname, size_bytes: size, sha256: sha, created_at: now };
}

function mtBackupUpdateContent(id, filename, content, notes = '') {
  const db = mtBackupDb();
  let fname = path.basename(String(filename || '')).replace(/[^A-Za-z0-9._\-]/g, '_') || `mikrotik-${id}.txt`;
  if (!/\.(txt|rsc)$/i.test(fname)) fname += '.txt';
  const size = Buffer.byteLength(content, 'utf8');
  const sha = crypto.createHash('sha256').update(content).digest('hex');
  const info = db
    .prepare('UPDATE mikrotik_backups SET filename=?, content=?, size_bytes=?, sha256=?, notes=?, updated_at=? WHERE id=?')
    .run(fname, content, size, sha, String(notes || ''), nowDateTime(), Number(id));
  return Number(info.changes) > 0;
}

function mtBackupList(limit = 20) {
  return mtBackupDb()
    .prepare(
      'SELECT id, router_id, router_name, router_host, filename, format, size_bytes, sha256, source, notes, created_at, updated_at FROM mikrotik_backups ORDER BY id DESC LIMIT ?'
    )
    .all(Math.max(1, Math.min(100, Number(limit) || 20)));
}

function mtBackupFindById(id) {
  return mtBackupDb().prepare('SELECT * FROM mikrotik_backups WHERE id = ? LIMIT 1').get(Number(id)) || null;
}

function mtBackupDelete(id) {
  const info = mtBackupDb().prepare('DELETE FROM mikrotik_backups WHERE id = ?').run(Number(id));
  return Number(info.changes) > 0;
}

function mtBackupPrune(keep = 14) {
  const maxKeep = Math.max(3, Math.min(180, Number(keep) || 14));
  const db = mtBackupDb();
  const ids = db.prepare('SELECT id FROM mikrotik_backups ORDER BY id DESC').all().map((r) => Number(r.id));
  if (ids.length <= maxKeep) return;
  const del = ids.slice(maxKeep);
  db.exec(`DELETE FROM mikrotik_backups WHERE id IN (${del.join(',')})`);
}

async function mtBackupCaptureFromRouter(source = 'manual', backupCfg = null, routerOverride = null) {
  const cfg = backupCfg || backupGetConfig();
  const router = routerOverride || store.resolveActiveRouter();
  const mtCreds = resolveMikrotikFtpCreds(cfg);
  const routerId = Number(router.id || 1);
  const routerName = String(router.name || router.hotspot_dns || `Router-${routerId}`).replace(/@/g, '').trim();
  const routerHost = mtCreds.host || String(router.host || '');
  const slug = routerName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || `router-${routerId}`;

  let content = null;
  let method = '';

  // Metode 1: /export file=... via RouterOS API + download .rsc via FTP
  if (mtCreds.host && mtCreds.user) {
    const tmpName = `doitwifi_exp_${nowDateTime().replace(/[- :]/g, '').slice(8, 14)}`;
    const api = await store.connectRouter(router, 6000);
    if (api) {
      try {
        try {
          await api.comm('/export', { file: tmpName, 'show-sensitive': '' });
        } catch {
          await api.comm('/export', { file: tmpName });
        }
      } catch {} finally {
        api.disconnect();
      }
      await new Promise((r) => setTimeout(r, 1500));
      const ftp = new SimpleFtpClient(mtCreds.host, mtCreds.port);
      try {
        await ftp.connect(8000);
        await ftp.login(mtCreds.user, mtCreds.pass);
        for (const cand of [`${tmpName}.rsc`, `flash/${tmpName}.rsc`]) {
          const txt = await ftp.downloadText(cand).catch(() => null);
          if (txt && txt.trim()) {
            content = txt;
            method = 'MikroTik /export (.rsc → .txt via FTP)';
            try { await ftp.cmd(`DELE ${cand}`); } catch {}
            break;
          }
        }
        await ftp.quit();
      } catch {
        try { await ftp.quit(); } catch {}
      }
    }
  }

  // Metode 2: Fallback RouterOS API Text Export
  if (!content || !content.trim()) {
    content = await mtBackupExportViaApi(router);
    method = 'RouterOS API Text Export (.txt)';
  }

  const stamp = nowDateTime().replace(/[- :]/g, '').slice(0, 14);
  const filename = `mikrotik-${slug}-${stamp.slice(0, 8)}-${stamp.slice(8)}.txt`;
  const saved = mtBackupSaveRecord({
    router_id: routerId,
    router_name: routerName,
    router_host: routerHost,
    filename,
    content,
    source,
    notes: method,
  });

  mtBackupPrune(Math.max(7, Number(cfg.backup_retain_local || 14)));

  return {
    ok: true,
    id: saved.id,
    filename,
    size: saved.size_bytes,
    method,
    msg: `Backup MikroTik tersimpan ke mikrotik.sqlite: ${filename} (${formatBytes(saved.size_bytes)} · ${method})`,
  };
}

/* ============================================================================
 * GITHUB PRIVATE STORAGE SYNC (Pnote79/doitwifi-storage-private)
 * ============================================================================ */

async function ghRequest(method, endpoint, token, body = null) {
  const url = `https://api.github.com${endpoint}`;
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'DOiTWiFi-Node-PrivateSync/2.4',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const opts = { method: method.toUpperCase(), headers, signal: AbortSignal.timeout(45000) };
  if (body !== null) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  try {
    const resp = await fetch(url, opts);
    const text = await resp.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    const ok = resp.status >= 200 && resp.status < 300;
    const msg = (data && data.message) || `HTTP ${resp.status}`;
    return { ok, code: resp.status, data, msg };
  } catch (err) {
    return { ok: false, code: 0, data: null, msg: `Gagal terhubung ke GitHub API: ${err.message}` };
  }
}

async function ensurePrivateRepo(cfg, autoCreate = false) {
  const repo = normalizeRepo(cfg.sync_gh_repo);
  const token = String(cfg.sync_gh_token || '').trim();
  if (!repo || !token) {
    return { ok: false, msg: 'Isi Nama Repository Private (Pnote79/doitwifi-storage-private) dan GitHub Token (PAT) terlebih dahulu.' };
  }
  const chk = await ghRequest('GET', `/repos/${repo}`, token);
  if (chk.ok && chk.data) {
    if (!chk.data.private) {
      return { ok: false, msg: `DITOLAK DEMI KEAMANAN: Repository ${repo} berstatus PUBLIC! Ubah menjadi PRIVATE di GitHub.` };
    }
    return { ok: true, msg: `Repository ${repo} terverifikasi PRIVATE 🔒.` };
  }
  if (autoCreate && chk.code === 404) {
    const repoName = repo.split('/')[1];
    const cr = await ghRequest('POST', '/user/repos', token, {
      name: repoName,
      description: 'DOiTWiFi Private Encrypted Storage Sync (Hidden from Public)',
      private: true,
      auto_init: true,
    });
    if (cr.ok && cr.data && cr.data.private) {
      return { ok: true, msg: `Repository PRIVATE ${repo} berhasil dibuat otomatis 🔒!` };
    }
    return { ok: false, msg: `Gagal membuat repo private otomatis: ${cr.msg}` };
  }
  return { ok: false, msg: `Repository ${repo} tidak dapat diakses (${chk.msg}). Pastikan PAT memiliki izin Contents: Read & Write.` };
}

async function putGithubFile(cfg, remotePath, binaryBuf, commitMsg) {
  const repo = normalizeRepo(cfg.sync_gh_repo);
  const branch = String(cfg.sync_gh_branch || 'main');
  const token = String(cfg.sync_gh_token || '').trim();
  const encodedPath = remotePath.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
  const ep = `/repos/${repo}/contents/${encodedPath}`;

  let existingSha = null;
  const get = await ghRequest('GET', `${ep}?ref=${encodeURIComponent(branch)}`, token);
  if (get.ok && get.data && get.data.sha) existingSha = String(get.data.sha);

  const body = {
    message: commitMsg,
    content: binaryBuf.toString('base64'),
    branch,
  };
  if (existingSha) body.sha = existingSha;

  const put = await ghRequest('PUT', ep, token, body);
  if (!put.ok) return { ok: false, msg: `Upload GitHub Private gagal: ${put.msg}` };
  return { ok: true, msg: `Terunggah privat ke ${repo}/${remotePath}` };
}

async function downloadFromPrivateGithub(cfg) {
  const repo = normalizeRepo(cfg.sync_gh_repo);
  const branch = String(cfg.sync_gh_branch || 'main');
  const token = String(cfg.sync_gh_token || '').trim();
  const folder = sanitizeFolder(cfg.sync_gh_path, 'doitwifi.backups');
  if (!repo || !token) throw new Error('Konfigurasi Private GitHub Repo / PAT belum lengkap.');

  const isEnc = cfg.sync_encrypt === '1';
  const fname = isEnc ? 'storage-latest.zip.dwenc' : 'storage-latest.zip';
  const remote = `${folder}/${fname}`;
  const encodedPath = remote.split('/').map(encodeURIComponent).join('/');
  const ep = `/repos/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`;

  const get = await ghRequest('GET', ep, token);
  if (!get.ok || !get.data) {
    throw new Error(`File sync privat belum tersedia di ${repo}/${remote} (${get.msg})`);
  }

  let blob = null;
  const rawB64 = String(get.data.content || '').replace(/[\r\n\s]/g, '');
  if (rawB64) {
    blob = Buffer.from(rawB64, 'base64');
  } else if (get.data.download_url) {
    const resp = await fetch(get.data.download_url, {
      headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'DOiTWiFi-Node-PrivateSync/2.4' },
      signal: AbortSignal.timeout(45000),
    });
    if (!resp.ok) throw new Error(`Gagal mengunduh blob privat (HTTP ${resp.status})`);
    blob = Buffer.from(await resp.arrayBuffer());
  }
  if (!blob || !blob.length) throw new Error('Isi file privat dari GitHub kosong.');

  const zipBuf = blob.subarray(0, 6).toString('ascii') === 'DWENC1'
    ? decryptBlob(blob, cfg.sync_enc_key)
    : blob;
  return { buffer: zipBuf, size: zipBuf.length, remote };
}

function scanStorageFiles() {
  ensureDir(STORAGE_DIR);
  const files = [];
  for (const name of fs.readdirSync(STORAGE_DIR)) {
    if (name.startsWith('.') || name.endsWith('-wal') || name.endsWith('-shm')) continue;
    const full = path.join(STORAGE_DIR, name);
    try {
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      const ext = path.extname(name).slice(1).toLowerCase();
      if (['php', 'htaccess', 'lock'].includes(ext)) continue;
      const walPath = `${full}-wal`;
      const walSt = fs.existsSync(walPath) ? fs.statSync(walPath) : null;
      files.push({
        name,
        path: full,
        ext,
        size: st.size,
        mtime: Math.floor(st.mtimeMs),
        wal_size: walSt ? walSt.size : 0,
        wal_mtime: walSt ? Math.floor(walSt.mtimeMs) : 0,
      });
    } catch {}
  }
  files.sort((a, b) => a.name.localeCompare(b.name));
  return files;
}

function quickMetaSig(files) {
  const s = files.map((f) => `${f.name}:${f.size}:${f.mtime}:${f.wal_size}:${f.wal_mtime}`).join('|');
  return crypto.createHash('sha256').update(s).digest('hex');
}

function buildSyncPayload(folderInside = 'doitwifi.backups') {
  const folder = sanitizeFolder(folderInside, 'doitwifi.backups');
  const files = scanStorageFiles();
  if (!files.length) throw new Error('Folder storage/ tidak memiliki file database.');

  const entries = {};
  const hashCtx = crypto.createHash('sha256');
  const manifest = {
    app: 'DOiTWiFi-Node-StorageSync',
    folder,
    created_at: `${nowDateTime()} WIB`,
    files: [],
  };

  for (const f of files) {
    const bin = ['sqlite', 'sqlite3', 'db'].includes(f.ext) ? snapshotSqliteBinary(f.path) : fs.readFileSync(f.path);
    const sha = crypto.createHash('sha256').update(bin).digest('hex');
    hashCtx.update(`${f.name}:${sha}\n`);
    entries[`${folder}/${f.name}`] = bin;
    manifest.files.push({ name: f.name, size: bin.length, sha256: sha });
  }

  const contentHash = hashCtx.digest('hex');
  manifest.content_sha256 = contentHash;
  entries[`${folder}/manifest.json`] = JSON.stringify(manifest, null, 2);

  const zipBin = buildZipBuffer(entries);
  return {
    hash: contentHash,
    meta_sig: quickMetaSig(files),
    zip_bin: zipBin,
    zip_size: zipBin.length,
    files: manifest.files,
  };
}

let syncInFlight = false;

async function storageSyncRunIfChanged(source = 'auto_change', force = false) {
  const cfg = storageSyncGetConfig();
  if (!force && cfg.sync_enabled !== '1') {
    return { ok: true, changed: false, uploaded: false, reason: 'disabled' };
  }
  if (syncInFlight) return { ok: true, changed: false, uploaded: false, reason: 'locked' };
  syncInFlight = true;

  try {
    const st = readSyncStateFile();
    const today = nowDate();
    if (!force && cfg.sync_daily_only === '1' && String(st.last_sync_date || '') === today) {
      return { ok: true, changed: false, uploaded: false, reason: 'already_synced_today' };
    }
    const minInterval = Math.max(15, Number(cfg.sync_min_interval || 60));
    const nowSec = Math.floor(Date.now() / 1000);
    if (!force && nowSec - Number(st.last_check_ts || 0) < minInterval) {
      return { ok: true, changed: false, uploaded: false, reason: 'cooldown' };
    }

    const files = scanStorageFiles();
    const metaSig = quickMetaSig(files);
    if (!force && st.last_meta_sig && st.last_meta_sig === metaSig) {
      st.last_check_ts = nowSec;
      writeSyncStateFile(st);
      return { ok: true, changed: false, uploaded: false, reason: 'no_change_meta' };
    }

    const folder = cfg.sync_gh_path || 'doitwifi.backups';
    const payload = buildSyncPayload(folder);
    if (!force && st.sync_last_hash && st.sync_last_hash === payload.hash) {
      st.last_check_ts = nowSec;
      st.last_meta_sig = payload.meta_sig;
      writeSyncStateFile(st);
      return { ok: true, changed: false, uploaded: false, reason: 'no_change_hash' };
    }

    const useEnc = cfg.sync_encrypt === '1';
    const blob = useEnc ? encryptBlob(payload.zip_bin, cfg.sync_enc_key) : payload.zip_bin;
    const ext = useEnc ? 'zip.dwenc' : 'zip';
    const results = {};
    let anyOk = false;

    // 1. Target Utama: GitHub Private Repo (Pnote79/doitwifi-storage-private)
    if (cfg.sync_gh_repo && String(cfg.sync_gh_token || '').trim()) {
      const priv = await ensurePrivateRepo(cfg, false);
      if (!priv.ok) {
        results.github = priv;
      } else {
        const remotePath = `${folder}/storage-latest.${ext}`;
        const commitMsg = `Private storage sync [${payload.hash.slice(0, 10)}] ${nowDateTime()} WIB (${source})`;
        const ghRes = await putGithubFile(cfg, remotePath, blob, commitMsg);
        results.github = ghRes;
        if (ghRes.ok) anyOk = true;
      }
    }

    // 2. Target Tambahan: MikroTik FTP on change (opsional)
    if (cfg.sync_mt_on_change === '1') {
      const tmpPath = path.join(BACKUP_DIR, `storage-sync-${nowDateTime().replace(/[- :]/g, '').slice(0, 14)}.${ext}`);
      fs.writeFileSync(tmpPath, blob);
      try {
        const mtRes = await uploadArchiveToMikrotik(tmpPath, backupGetConfig());
        results.mikrotik = mtRes;
        if (mtRes.ok) anyOk = true;
      } finally {
        try { fs.unlinkSync(tmpPath); } catch {}
      }
    }

    if (!Object.keys(results).length) {
      return {
        ok: false,
        changed: true,
        uploaded: false,
        message: 'GitHub Token (PAT) belum diisi di pengaturan Private Storage Sync.',
      };
    }

    const nowWib = nowDateTime();
    const summaryText = Object.entries(results)
      .map(([k, r]) => `${k.toUpperCase()}: ${r.ok ? '✅ ' : '❌ '}${r.msg || ''}`)
      .join(' | ');

    st.last_check_ts = nowSec;
    st.sync_last_at = nowWib;
    st.sync_last_status = summaryText;
    st.sync_last_size = String(blob.length);
    if (anyOk) {
      st.sync_last_hash = payload.hash;
      st.last_meta_sig = payload.meta_sig;
      st.last_sync_date = today;
    }
    writeSyncStateFile(st);

    return {
      ok: anyOk,
      changed: true,
      uploaded: anyOk,
      encrypted: useEnc,
      hash: payload.hash.slice(0, 12),
      size: blob.length,
      results,
      message: summaryText,
      time: `${nowWib} WIB`,
    };
  } finally {
    syncInFlight = false;
  }
}

/* ============================================================================
 * FULL BACKUP EXECUTION & SCHEDULED 00:00 WIB RUNNER
 * ============================================================================ */

function backupListLogs(limit = 15) {
  ensureBackupSchema();
  return store
    .app()
    .prepare('SELECT * FROM backup_logs ORDER BY id DESC LIMIT ?')
    .all(Math.max(1, Math.min(100, Number(limit) || 15)));
}

async function backupExecuteFull(source = 'manual') {
  const cfg = backupGetConfig();

  // 1. Capture fresh MikroTik text config into storage/mikrotik.sqlite
  let mtTxtRes = { ok: false, msg: 'Dilewati' };
  try {
    mtTxtRes = await mtBackupCaptureFromRouter(source, cfg);
  } catch (err) {
    mtTxtRes = { ok: false, msg: err.message };
  }

  // 2. Build local ZIP archive (app.sqlite + order.sqlite + mikrotik.sqlite + manifest.json)
  const archive = createBackupArchive('doitwifi-backup', cfg.backup_mt_folder);
  pruneLocalArchives(Number(cfg.backup_retain_local || 14));

  // 3. Upload ZIP to MikroTik FTP folder if enabled
  let mtRes = { ok: false, msg: 'Nonaktif' };
  if (cfg.backup_mt_enabled === '1') {
    mtRes = await uploadArchiveToMikrotik(archive.path, cfg);
  }

  // 4. Upload encrypted storage/ (including fresh mikrotik.sqlite) to GitHub Private Repo!
  let ghRes = { ok: false, msg: 'Nonaktif / PAT kosong' };
  try {
    const syncCfg = storageSyncGetConfig();
    if (syncCfg.sync_gh_repo && syncCfg.sync_gh_token) {
      const sr = await storageSyncRunIfChanged(source, true);
      ghRes = { ok: Boolean(sr.ok), msg: sr.message || sr.reason || 'Selesai' };
    }
  } catch (err) {
    ghRes = { ok: false, msg: err.message };
  }

  const nowWib = nowDateTime();
  backupSaveSettings({ backup_last_run_at: nowWib });

  try {
    ensureBackupSchema()
      .prepare(
        `INSERT INTO backup_logs (trigger_source, filename, size_bytes, local_ok, mikrotik_ok, mikrotik_msg, email_ok, email_msg, created_at)
         VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)`
      )
      .run(
        source,
        archive.filename,
        archive.size,
        mtRes.ok ? 1 : 0,
        `${mtRes.msg}${mtTxtRes.ok ? ` | TXT: ${mtTxtRes.filename}` : ''}`,
        ghRes.ok ? 1 : 0,
        `GitHub: ${ghRes.msg}`,
        nowWib
      );
  } catch {}

  if (cfg.backup_tg_notify === '1') {
    tgSendMessage(
      `💾 <b>LAPORAN BACKUP DOiTWiFi (${source.toUpperCase()})</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `📦 Arsip  : <code>${archive.filename}</code> (${formatBytes(archive.size)})\n` +
        `📄 MikroTik DB: ${mtTxtRes.ok ? '✅' : '⚠️'} ${mtTxtRes.msg}\n` +
        `🛰️ FTP MT : ${mtRes.ok ? '✅' : '—'} ${mtRes.msg}\n` +
        `🔒 GitHub : ${ghRes.ok ? '✅' : '—'} ${ghRes.msg}\n` +
        `🕒 ${nowWib} WIB`
    ).catch(() => {});
  }

  return { ok: true, archive, mt_txt: mtTxtRes, mikrotik: mtRes, github: ghRes };
}

async function backupRunScheduledIfDue(source = 'auto_00:00', force = false) {
  const cfg = backupGetConfig();
  if (!force && cfg.backup_auto_enabled !== '1') {
    return { ok: true, ran: false, reason: 'disabled' };
  }
  const today = nowDate();
  const hhmm = nowDateTime().slice(11, 16); // HH:MM WIB
  if (!force) {
    if (cfg.backup_last_auto_date === today) {
      return { ok: true, ran: false, reason: 'already_ran_today' };
    }
    if (hhmm < cfg.backup_schedule_time) {
      return { ok: true, ran: false, reason: 'not_due_yet' };
    }
  }
  backupSaveSettings({ backup_last_auto_date: today });
  const result = await backupExecuteFull(source);
  return { ok: true, ran: true, reason: 'executed', result };
}

async function installMikrotikBackupScheduler(cronUrl, scheduleTime = '00:00', schedName = 'doitwifi-auto-backup', comment = 'DOiTWiFi Auto-Backup Harian 00:00 WIB') {
  const router = store.resolveActiveRouter();
  const api = await store.connectRouter(router, 5000);
  if (!api) return { ok: false, msg: 'Router MikroTik offline / gagal terhubung.' };
  const startTime = /^\d{2}:\d{2}$/.test(scheduleTime) ? `${scheduleTime}:00` : '00:00:00';
  const onEvent = `/tool fetch url="${String(cronUrl).replace(/"/g, '')}" keep-result=no`;
  try {
    const existing = await api.comm('/system/scheduler/print', { '?name': schedName });
    if (existing && existing[0] && existing[0]['.id']) {
      await api.comm('/system/scheduler/set', {
        '.id': existing[0]['.id'],
        'start-time': startTime,
        interval: '1d',
        'on-event': onEvent,
        disabled: 'no',
        comment,
      });
    } else {
      await api.comm('/system/scheduler/add', {
        name: schedName,
        'start-time': startTime,
        interval: '1d',
        'on-event': onEvent,
        comment,
      });
    }
    return { ok: true, msg: `Scheduler MikroTik "${schedName}" (${startTime} WIB tiap hari) berhasil dipasang!` };
  } catch (err) {
    return { ok: false, msg: `Gagal pasang scheduler MikroTik: ${err.message}` };
  } finally {
    api.disconnect();
  }
}

/* ============================================================================
 * BUILT-IN NODE BACKGROUND DAEMON:
 *  1) Every 30s: auto-detect any database change in storage/ -> upload to GitHub Private
 *  2) Every 60s: check 00:00 WIB daily schedule -> capture mikrotik.sqlite + full ZIP + upload GitHub
 * ============================================================================ */

let daemonTimers = [];

function startBackupDaemon() {
  if (daemonTimers.length) return;
  try { mtBackupDb(); } catch {}

  // 1. Auto-sync watcher (every 30s, zero DB load when files unchanged)
  const tSync = setInterval(() => {
    storageSyncRunIfChanged('auto_db_change', false).catch((err) => {
      console.error('[AUTO-SYNC]', err.message);
    });
  }, 30 * 1000);
  tSync.unref();

  // 2. Daily 00:00 WIB MikroTik + Full DB Backup scheduler (checked every 60s)
  const tDaily = setInterval(() => {
    backupRunScheduledIfDue('auto_00:00', false).catch((err) => {
      console.error('[AUTO-BACKUP-00]', err.message);
    });
  }, 60 * 1000);
  tDaily.unref();

  daemonTimers.push(tSync, tDaily);
}

function stopBackupDaemon() {
  for (const t of daemonTimers) clearInterval(t);
  daemonTimers = [];
  closeMtBackupDb();
}

module.exports = {
  STORAGE_DIR,
  BACKUP_DIR,
  MT_DB_PATH,
  DEFAULT_PRIVATE_REPO,
  ensureBackupSchema,
  mtBackupDb,
  closeMtBackupDb,
  backupGetConfig,
  backupSaveSettings,
  storageSyncGetConfig,
  normalizeRepo,
  sanitizeFolder,
  listDatabases,
  snapshotSqliteBinary,
  buildZipBuffer,
  readZipBuffer,
  createBackupArchive,
  listLocalArchives,
  pruneLocalArchives,
  restoreFromBuffer,
  resolveMikrotikFtpCreds,
  testMikrotikFtp,
  uploadArchiveToMikrotik,
  listMikrotikBackupFiles,
  mtBackupCaptureFromRouter,
  mtBackupSaveRecord,
  mtBackupUpdateContent,
  mtBackupList,
  mtBackupFindById,
  mtBackupDelete,
  mtBackupPrune,
  ensurePrivateRepo,
  downloadFromPrivateGithub,
  storageSyncRunIfChanged,
  backupListLogs,
  backupExecuteFull,
  backupRunScheduledIfDue,
  installMikrotikBackupScheduler,
  startBackupDaemon,
  stopBackupDaemon,
};
