'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { CONFIG } = require('./config');
const { DEFAULT_VIRTUAL_DEFS, getDefaultProbePaths, firstParam } = require('./virtual');

fs.mkdirSync(path.dirname(CONFIG.DB_PATH), { recursive: true });

const db = new DatabaseSync(CONFIG.DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA synchronous = NORMAL;');
db.exec('PRAGMA busy_timeout = 5000;');

db.exec(`
  CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    oui TEXT DEFAULT '',
    manufacturer TEXT DEFAULT '',
    product_class TEXT DEFAULT '',
    serial_number TEXT DEFAULT '',
    software_version TEXT DEFAULT '',
    hardware_version TEXT DEFAULT '',
    conn_req_url TEXT DEFAULT '',
    conn_req_user TEXT DEFAULT '',
    conn_req_pass TEXT DEFAULT '',
    remote_ip TEXT DEFAULT '',
    params_json TEXT DEFAULT '{}',
    last_inform TEXT DEFAULT '',
    last_inform_ts INTEGER DEFAULT 0,
    first_seen TEXT DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT NOT NULL,
    name TEXT NOT NULL,
    payload_json TEXT DEFAULT '{}',
    status TEXT DEFAULT 'pending',
    fault_code TEXT DEFAULT '',
    fault_string TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_tasks_device_status ON tasks(device_id, status);

  CREATE TABLE IF NOT EXISTS logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    level TEXT DEFAULT 'INFO',
    device_id TEXT DEFAULT '',
    event TEXT NOT NULL,
    detail TEXT DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS virtual_params (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE NOT NULL,
    label TEXT DEFAULT '',
    paths_json TEXT NOT NULL DEFAULT '[]',
    normalizer TEXT DEFAULT 'none',
    skip_values_json TEXT DEFAULT '[]',
    is_default_probe INTEGER DEFAULT 1,
    enabled INTEGER DEFAULT 1,
    updated_at TEXT NOT NULL
  );
`);

const stmts = {
  getDevice: db.prepare('SELECT * FROM devices WHERE id = ?'),
  allDevices: db.prepare('SELECT * FROM devices ORDER BY last_inform_ts DESC, id ASC'),
  upsertDevice: db.prepare(`
    INSERT INTO devices (
      id, oui, manufacturer, product_class, serial_number,
      software_version, hardware_version, conn_req_url, conn_req_user, conn_req_pass,
      remote_ip, params_json, last_inform, last_inform_ts, first_seen
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      oui = excluded.oui,
      manufacturer = excluded.manufacturer,
      product_class = excluded.product_class,
      serial_number = excluded.serial_number,
      software_version = CASE WHEN excluded.software_version != '' THEN excluded.software_version ELSE devices.software_version END,
      hardware_version = CASE WHEN excluded.hardware_version != '' THEN excluded.hardware_version ELSE devices.hardware_version END,
      conn_req_url = CASE WHEN excluded.conn_req_url != '' THEN excluded.conn_req_url ELSE devices.conn_req_url END,
      conn_req_user = CASE WHEN excluded.conn_req_user != '' THEN excluded.conn_req_user ELSE devices.conn_req_user END,
      conn_req_pass = CASE WHEN excluded.conn_req_pass != '' THEN excluded.conn_req_pass ELSE devices.conn_req_pass END,
      remote_ip = CASE WHEN excluded.remote_ip != '' THEN excluded.remote_ip ELSE devices.remote_ip END,
      params_json = excluded.params_json,
      last_inform = excluded.last_inform,
      last_inform_ts = excluded.last_inform_ts
  `),
  deleteDevice: db.prepare('DELETE FROM devices WHERE id = ?'),
  deleteDeviceTasks: db.prepare('DELETE FROM tasks WHERE device_id = ?'),
  insertTask: db.prepare('INSERT INTO tasks (device_id, name, payload_json, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'),
  pendingTasks: db.prepare("SELECT * FROM tasks WHERE device_id = ? AND status = 'pending' ORDER BY id ASC"),
  allTasksForDevice: db.prepare('SELECT * FROM tasks WHERE device_id = ? ORDER BY id DESC LIMIT 50'),
  updateTask: db.prepare('UPDATE tasks SET status = ?, fault_code = ?, fault_string = ?, updated_at = ? WHERE id = ?'),
  countPendingTasks: db.prepare("SELECT COUNT(*) AS cnt FROM tasks WHERE status = 'pending'"),
  insertLog: db.prepare('INSERT INTO logs (ts, level, device_id, event, detail) VALUES (?, ?, ?, ?, ?)'),
  recentLogs: db.prepare('SELECT * FROM logs ORDER BY id DESC LIMIT 120'),
  pruneLogs: db.prepare('DELETE FROM logs WHERE id NOT IN (SELECT id FROM logs ORDER BY id DESC LIMIT 500)'),

  allSettings: db.prepare('SELECT key, value, updated_at FROM settings'),
  upsertSetting: db.prepare(`
    INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `),

  countVirtuals: db.prepare('SELECT COUNT(*) AS cnt FROM virtual_params'),
  allVirtuals: db.prepare('SELECT * FROM virtual_params ORDER BY id ASC'),
  getVirtualById: db.prepare('SELECT * FROM virtual_params WHERE id = ?'),
  insertVirtual: db.prepare(`
    INSERT INTO virtual_params (name, label, paths_json, normalizer, skip_values_json, is_default_probe, enabled, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `),
  updateVirtual: db.prepare(`
    UPDATE virtual_params
    SET name = ?, label = ?, paths_json = ?, normalizer = ?, skip_values_json = ?, is_default_probe = ?, enabled = ?, updated_at = ?
    WHERE id = ?
  `),
  deleteVirtual: db.prepare('DELETE FROM virtual_params WHERE id = ?'),
};

// Seed default virtual_params once if table is empty
if ((stmts.countVirtuals.get()?.cnt || 0) === 0) {
  const nowIso = new Date().toISOString();
  for (const def of DEFAULT_VIRTUAL_DEFS) {
    stmts.insertVirtual.run(
      def.name,
      def.label || def.name,
      JSON.stringify(def.paths || []),
      def.normalizer || 'none',
      JSON.stringify(def.skip_values || []),
      def.is_default_probe ? 1 : 0,
      def.enabled ? 1 : 0,
      nowIso
    );
  }
}

// Seed default settings keys if missing
const DEFAULT_SETTINGS = {
  inform_interval: String(CONFIG.INFORM_INTERVAL),
  online_timeout_sec: String(CONFIG.ONLINE_TIMEOUT_SEC),
  public_ip: '',
  cwmp_user: CONFIG.CWMP_USER || '',
  cwmp_pass: CONFIG.CWMP_PASS || '',
  nbi_token: CONFIG.NBI_TOKEN || '',
};
const existingSettingsKeys = new Set(stmts.allSettings.all().map((r) => r.key));
const seedNow = new Date().toISOString();
for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
  if (!existingSettingsKeys.has(k)) {
    stmts.upsertSetting.run(k, v, seedNow);
  }
}

function getAllSettings() {
  const out = { ...DEFAULT_SETTINGS };
  for (const r of stmts.allSettings.all()) {
    out[r.key] = r.value;
  }
  return out;
}

function saveSettings(obj) {
  const allowed = Object.keys(DEFAULT_SETTINGS);
  const nowIso = new Date().toISOString();
  for (const k of allowed) {
    if (Object.prototype.hasOwnProperty.call(obj, k)) {
      let v = String(obj[k] ?? '').trim();
      if (k === 'inform_interval') {
        const n = parseInt(v, 10);
        v = String(Number.isFinite(n) && n >= 30 ? n : 300);
      }
      if (k === 'online_timeout_sec') {
        const n = parseInt(v, 10);
        v = String(Number.isFinite(n) && n >= 60 ? n : 1800);
      }
      stmts.upsertSetting.run(k, v, nowIso);
    }
  }
  return getAllSettings();
}

function mapVirtualRow(r) {
  if (!r) return null;
  let paths = [];
  let skipValues = [];
  try { paths = JSON.parse(r.paths_json || '[]'); } catch (_) {}
  try { skipValues = JSON.parse(r.skip_values_json || '[]'); } catch (_) {}
  return {
    id: r.id,
    name: r.name,
    label: r.label || r.name,
    paths: Array.isArray(paths) ? paths : [],
    normalizer: r.normalizer || 'none',
    skip_values: Array.isArray(skipValues) ? skipValues : [],
    is_default_probe: Boolean(r.is_default_probe),
    enabled: Boolean(r.enabled),
    updated_at: r.updated_at,
  };
}

function listVirtualParams() {
  return stmts.allVirtuals.all().map(mapVirtualRow);
}

function getVirtualParamById(id) {
  return mapVirtualRow(stmts.getVirtualById.get(Number(id)));
}

function parseListInput(val) {
  if (Array.isArray(val)) {
    return val.map((x) => String(x || '').trim()).filter(Boolean);
  }
  return String(val || '')
    .split(/[\r\n,]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

function createVirtualParam(input) {
  const name = String(input.name || '').trim().replace(/[^a-zA-Z0-9_.-]/g, '');
  if (!name) throw new Error('Nama Virtual Parameter wajib diisi (huruf/angka/underscore).');
  const label = String(input.label || name).trim();
  const paths = parseListInput(input.paths);
  if (!paths.length) throw new Error('Minimal 1 path OID TR-069 wajib diisi.');
  const normalizer = String(input.normalizer || 'none').trim();
  const skipValues = parseListInput(input.skip_values);
  const isProbe = input.is_default_probe === false || input.is_default_probe === 0 || input.is_default_probe === '0' ? 0 : 1;
  const enabled = input.enabled === false || input.enabled === 0 || input.enabled === '0' ? 0 : 1;
  const nowIso = new Date().toISOString();

  const res = stmts.insertVirtual.run(
    name, label, JSON.stringify(paths), normalizer, JSON.stringify(skipValues), isProbe, enabled, nowIso
  );
  return getVirtualParamById(Number(res.lastInsertRowid));
}

function updateVirtualParam(id, input) {
  const existing = getVirtualParamById(id);
  if (!existing) throw new Error('Virtual Parameter tidak ditemukan.');
  const name = String(input.name ?? existing.name).trim().replace(/[^a-zA-Z0-9_.-]/g, '');
  if (!name) throw new Error('Nama Virtual Parameter tidak boleh kosong.');
  const label = String(input.label ?? existing.label).trim();
  const paths = input.paths !== undefined ? parseListInput(input.paths) : existing.paths;
  if (!paths.length) throw new Error('Minimal 1 path OID TR-069 wajib diisi.');
  const normalizer = String(input.normalizer ?? existing.normalizer).trim();
  const skipValues = input.skip_values !== undefined ? parseListInput(input.skip_values) : existing.skip_values;
  const isProbe = input.is_default_probe !== undefined
    ? (input.is_default_probe === false || input.is_default_probe === 0 || input.is_default_probe === '0' ? 0 : 1)
    : (existing.is_default_probe ? 1 : 0);
  const enabled = input.enabled !== undefined
    ? (input.enabled === false || input.enabled === 0 || input.enabled === '0' ? 0 : 1)
    : (existing.enabled ? 1 : 0);
  const nowIso = new Date().toISOString();

  stmts.updateVirtual.run(
    name, label, JSON.stringify(paths), normalizer, JSON.stringify(skipValues), isProbe, enabled, nowIso, Number(id)
  );
  return getVirtualParamById(id);
}

function deleteVirtualParam(id) {
  const existing = getVirtualParamById(id);
  if (!existing) return null;
  stmts.deleteVirtual.run(Number(id));
  return existing;
}

let logCounter = 0;
function addLog(event, detail = '', deviceId = '', level = 'INFO') {
  const ts = new Date().toISOString();
  try {
    stmts.insertLog.run(ts, level, deviceId, event, String(detail).slice(0, 1000));
    logCounter++;
    if (logCounter % 100 === 0) stmts.pruneLogs.run();
  } catch (_) {}
  console.log(`[${ts}] [${level}] ${deviceId ? `(${deviceId}) ` : ''}${event}${detail ? ' :: ' + detail : ''}`);
}

function queueProbeTasks(deviceId, paramNames) {
  const nowIso = new Date().toISOString();
  const list = Array.isArray(paramNames) && paramNames.length
    ? paramNames
    : getDefaultProbePaths(listVirtualParams());
  for (const p of list) {
    stmts.insertTask.run(
      deviceId,
      'getParameterValues',
      JSON.stringify({ parameterNames: [p] }),
      'pending',
      nowIso,
      nowIso
    );
  }
  return list.length;
}

function mergeDeviceParams(deviceId, newParams) {
  const row = stmts.getDevice.get(deviceId);
  if (!row) return;
  let flat = {};
  try { flat = JSON.parse(row.params_json || '{}'); } catch (_) {}
  const nowIso = new Date().toISOString();
  for (const [k, v] of Object.entries(newParams)) {
    flat[k] = { _value: v._value, _type: v._type || 'xsd:string', _ts: nowIso };
  }
  const sw = firstParam(flat, ['InternetGatewayDevice.DeviceInfo.SoftwareVersion', 'Device.DeviceInfo.SoftwareVersion']);
  const hw = firstParam(flat, ['InternetGatewayDevice.DeviceInfo.HardwareVersion', 'Device.DeviceInfo.HardwareVersion']);
  const crUrl = firstParam(flat, ['InternetGatewayDevice.ManagementServer.ConnectionRequestURL', 'Device.ManagementServer.ConnectionRequestURL']);
  const crUser = firstParam(flat, ['InternetGatewayDevice.ManagementServer.ConnectionRequestUsername', 'Device.ManagementServer.ConnectionRequestUsername']);
  const crPass = firstParam(flat, ['InternetGatewayDevice.ManagementServer.ConnectionRequestPassword', 'Device.ManagementServer.ConnectionRequestPassword']);

  stmts.upsertDevice.run(
    row.id,
    row.oui,
    row.manufacturer,
    row.product_class,
    row.serial_number,
    sw || row.software_version,
    hw || row.hardware_version,
    crUrl || row.conn_req_url,
    crUser || row.conn_req_user,
    crPass || row.conn_req_pass,
    row.remote_ip,
    JSON.stringify(flat),
    row.last_inform,
    row.last_inform_ts,
    row.first_seen || nowIso
  );
}

module.exports = {
  db,
  stmts,
  addLog,
  queueProbeTasks,
  mergeDeviceParams,
  getAllSettings,
  saveSettings,
  listVirtualParams,
  getVirtualParamById,
  createVirtualParam,
  updateVirtualParam,
  deleteVirtualParam,
};
