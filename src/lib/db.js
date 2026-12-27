'use strict';

/**
 * Unified SQLite3 Adapter for DOiTWiFi-node using Node 22 built-in `node:sqlite`.
 * Manages:
 *  - storage/app.sqlite   (users, mikrotik_devices, profiles, topup_logs, app_settings,
 *                          agenda_tickets, seller_voucher_logs, seller_billing_logs)
 *  - storage/order.sqlite (orders — with atomic claim + 15-min auto-expire sweep)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { hashPassword, nowDateTime, makeSlug } = require('./utils');
const RouterOSAPI = require('./routeros');

const STORAGE_DIR = process.env.STORAGE_DIR || path.join(__dirname, '..', '..', 'storage');
const APP_DB_PATH = process.env.APP_DB_PATH || path.join(STORAGE_DIR, 'app.sqlite');
const ORDER_DB_PATH = process.env.ORDER_DB_PATH || path.join(STORAGE_DIR, 'order.sqlite');

function openSqlite(filePath) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(filePath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');
  return db;
}

class Store {
  constructor() {
    this._app = null;
    this._orders = null;
  }

  init() {
    this.app();
    this.orders();
  }

  app() {
    if (this._app) return this._app;
    const db = openSqlite(APP_DB_PATH);
    db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        username      TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role          TEXT NOT NULL DEFAULT 'seller',
        phone         TEXT NOT NULL DEFAULT '',
        email         TEXT NOT NULL DEFAULT '',
        telegram      TEXT NOT NULL DEFAULT '',
        chat_id       TEXT NOT NULL DEFAULT '',
        balance       INTEGER NOT NULL DEFAULT 0,
        is_active     INTEGER NOT NULL DEFAULT 1,
        router_id     INTEGER DEFAULT NULL,
        is_superadmin INTEGER NOT NULL DEFAULT 0,
        created_at    DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS mikrotik_devices (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        name            TEXT NOT NULL DEFAULT '',
        slug            TEXT NOT NULL DEFAULT '',
        host            TEXT NOT NULL DEFAULT '',
        port            INTEGER NOT NULL DEFAULT 8728,
        username        TEXT NOT NULL DEFAULT '',
        password        TEXT NOT NULL DEFAULT '',
        hotspot_dns     TEXT NOT NULL DEFAULT '',
        mt_dns          TEXT NOT NULL DEFAULT '',
        acs_url         TEXT NOT NULL DEFAULT '',
        queue_parent    TEXT NOT NULL DEFAULT '3.PPPOE-STATIC',
        hotspot_profile TEXT NOT NULL DEFAULT '',
        wa_admin        TEXT NOT NULL DEFAULT '',
        qris_static     TEXT NOT NULL DEFAULT '',
        notes           TEXT NOT NULL DEFAULT '',
        tg_bot_token    TEXT NOT NULL DEFAULT '',
        tg_chat_id      TEXT NOT NULL DEFAULT '',
        wa_bot_url      TEXT NOT NULL DEFAULT '',
        wa_bot_token    TEXT NOT NULL DEFAULT '',
        admin_email     TEXT NOT NULL DEFAULT '',
        is_active       INTEGER NOT NULL DEFAULT 1,
        created_at      DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS profiles (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        legacy_id      INTEGER,
        type           TEXT NOT NULL DEFAULT 'hotspot',
        name           TEXT NOT NULL,
        profile        TEXT NOT NULL,
        validity       TEXT NOT NULL DEFAULT '',
        amount         INTEGER NOT NULL DEFAULT 0,
        margin         INTEGER NOT NULL DEFAULT 0,
        quantity       INTEGER NOT NULL DEFAULT 1,
        length         INTEGER NOT NULL DEFAULT 4,
        limit_bytes    TEXT NOT NULL DEFAULT '',
        comment_prefix TEXT NOT NULL DEFAULT '',
        p_simple       TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS topup_logs (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id       INTEGER,
        seller_name   TEXT NOT NULL DEFAULT '',
        amount        INTEGER NOT NULL DEFAULT 0,
        balance_after INTEGER NOT NULL DEFAULT 0,
        message       TEXT NOT NULL DEFAULT '',
        is_read       INTEGER NOT NULL DEFAULT 0,
        created_at    DATETIME NOT NULL
      );
      CREATE TABLE IF NOT EXISTS app_settings (
        "key"      TEXT PRIMARY KEY,
        "value"    TEXT NOT NULL DEFAULT '',
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS agenda_tickets (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        router_id      INTEGER NOT NULL DEFAULT 0,
        ticket_no      TEXT NOT NULL UNIQUE,
        type           TEXT NOT NULL DEFAULT 'psb',
        customer_name  TEXT NOT NULL DEFAULT '',
        phone          TEXT NOT NULL DEFAULT '',
        address        TEXT NOT NULL DEFAULT '',
        package_name   TEXT NOT NULL DEFAULT '',
        package_amount INTEGER NOT NULL DEFAULT 0,
        description    TEXT NOT NULL DEFAULT '',
        status         TEXT NOT NULL DEFAULT 'baru',
        schedule_date  TEXT NOT NULL DEFAULT '',
        technician     TEXT NOT NULL DEFAULT '',
        source         TEXT NOT NULL DEFAULT 'web',
        created_at     DATETIME NOT NULL,
        updated_at     DATETIME NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agenda_tg_messages (
        ticket_id  INTEGER NOT NULL,
        chat_id    TEXT NOT NULL,
        message_id INTEGER NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (ticket_id, chat_id)
      );
      CREATE TABLE IF NOT EXISTS seller_voucher_logs (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id        INTEGER NOT NULL,
        seller_name    TEXT NOT NULL DEFAULT '',
        profile_id     INTEGER NOT NULL DEFAULT 0,
        profile_name   TEXT NOT NULL DEFAULT '',
        profile_code   TEXT NOT NULL DEFAULT '',
        voucher_code   TEXT NOT NULL DEFAULT '',
        sell_price     INTEGER NOT NULL DEFAULT 0,
        cost_price     INTEGER NOT NULL DEFAULT 0,
        profit         INTEGER NOT NULL DEFAULT 0,
        balance_before INTEGER NOT NULL DEFAULT 0,
        balance_after  INTEGER NOT NULL DEFAULT 0,
        limit_bytes    INTEGER NOT NULL DEFAULT 0,
        validity       TEXT NOT NULL DEFAULT '',
        created_at     DATETIME NOT NULL
      );
      CREATE TABLE IF NOT EXISTS seller_billing_logs (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id       INTEGER NOT NULL,
        seller_name   TEXT NOT NULL DEFAULT '',
        queue_id      TEXT NOT NULL DEFAULT '',
        customer_name TEXT NOT NULL DEFAULT '',
        customer_ip   TEXT NOT NULL DEFAULT '',
        customer_wa   TEXT NOT NULL DEFAULT '',
        amount_rp     INTEGER NOT NULL DEFAULT 0,
        voucher       TEXT NOT NULL DEFAULT '',
        due_date      TEXT NOT NULL DEFAULT '',
        invoice_url   TEXT NOT NULL DEFAULT '',
        router_id     INTEGER NOT NULL DEFAULT 0,
        created_at    DATETIME NOT NULL
      );
      CREATE TABLE IF NOT EXISTS expenses (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        router_id  INTEGER NOT NULL DEFAULT 0,
        exp_date   TEXT NOT NULL,
        category   TEXT NOT NULL DEFAULT 'lainnya',
        title      TEXT NOT NULL,
        amount     INTEGER NOT NULL DEFAULT 0,
        notes      TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL DEFAULT '',
        created_at DATETIME NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_expenses_date_router ON expenses(exp_date, router_id);
    `);

    // Lightweight column migrations for existing app.sqlite databases
    const safeAlter = (sql) => { try { db.exec(sql); } catch {} };
    for (const col of [
      "ALTER TABLE mikrotik_devices ADD COLUMN slug TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE mikrotik_devices ADD COLUMN wa_admin TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE mikrotik_devices ADD COLUMN qris_static TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE mikrotik_devices ADD COLUMN notes TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE mikrotik_devices ADD COLUMN tg_bot_token TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE mikrotik_devices ADD COLUMN tg_chat_id TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE mikrotik_devices ADD COLUMN wa_bot_url TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE mikrotik_devices ADD COLUMN wa_bot_token TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE mikrotik_devices ADD COLUMN admin_email TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE users ADD COLUMN router_id INTEGER DEFAULT NULL",
      "ALTER TABLE users ADD COLUMN is_superadmin INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE users ADD COLUMN email TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE agenda_tickets ADD COLUMN router_id INTEGER NOT NULL DEFAULT 0",
    ]) safeAlter(col);

    // Upgrade legacy agenda_tickets CHECK constraint if 'deposit' is not yet allowed
    try {
      const ddl = String(
        (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='agenda_tickets'").get() || {}).sql || ''
      );
      if (ddl && /CHECK/i.test(ddl) && !/deposit/i.test(ddl)) {
        db.exec('BEGIN IMMEDIATE');
        db.exec(`
          CREATE TABLE agenda_tickets_new (
            id             INTEGER PRIMARY KEY AUTOINCREMENT,
            router_id      INTEGER NOT NULL DEFAULT 0,
            ticket_no      TEXT NOT NULL UNIQUE,
            type           TEXT NOT NULL DEFAULT 'psb',
            customer_name  TEXT NOT NULL DEFAULT '',
            phone          TEXT NOT NULL DEFAULT '',
            address        TEXT NOT NULL DEFAULT '',
            package_name   TEXT NOT NULL DEFAULT '',
            package_amount INTEGER NOT NULL DEFAULT 0,
            description    TEXT NOT NULL DEFAULT '',
            status         TEXT NOT NULL DEFAULT 'baru',
            schedule_date  TEXT NOT NULL DEFAULT '',
            technician     TEXT NOT NULL DEFAULT '',
            source         TEXT NOT NULL DEFAULT 'web',
            created_at     DATETIME NOT NULL,
            updated_at     DATETIME NOT NULL
          );
          INSERT INTO agenda_tickets_new
            (id, router_id, ticket_no, type, customer_name, phone, address, package_name, package_amount, description, status, schedule_date, technician, source, created_at, updated_at)
          SELECT id, COALESCE(router_id, 0), ticket_no, type, customer_name, phone, address, package_name, package_amount, description, status, schedule_date, technician, source, created_at, updated_at
          FROM agenda_tickets;
          DROP TABLE agenda_tickets;
          ALTER TABLE agenda_tickets_new RENAME TO agenda_tickets;
        `);
        db.exec('COMMIT');
      }
    } catch {
      try { db.exec('ROLLBACK'); } catch {}
    }

    // Ensure at least 1 admin exists if completely empty
    const uCnt = Number(db.prepare('SELECT COUNT(*) AS c FROM users').get().c);
    if (uCnt === 0) {
      db.prepare(
        `INSERT INTO users (username, password_hash, role, phone, balance, is_active, is_superadmin)
         VALUES ('admin', ?, 'admin', '-', 0, 1, 1)`
      ).run(hashPassword('admin'));
    } else {
      const saCnt = Number(db.prepare("SELECT COUNT(*) AS c FROM users WHERE role='admin' AND is_superadmin=1").get().c);
      if (saCnt === 0) {
        const first = db.prepare("SELECT id FROM users WHERE role='admin' ORDER BY id ASC LIMIT 1").get();
        if (first) db.prepare('UPDATE users SET is_superadmin=1 WHERE id=?').run(first.id);
      }
    }

    // Ensure router slugs populated
    const missingSlugs = db.prepare("SELECT id, name, hotspot_dns FROM mikrotik_devices WHERE TRIM(COALESCE(slug, '')) = ''").all();
    for (const r of missingSlugs) {
      let slug = makeSlug(r.hotspot_dns || r.name, r.id);
      const dup = db.prepare('SELECT COUNT(*) AS c FROM mikrotik_devices WHERE slug = ? AND id != ?').get(slug, r.id);
      if (Number(dup.c) > 0) slug += `-${r.id}`;
      db.prepare('UPDATE mikrotik_devices SET slug = ? WHERE id = ?').run(slug, r.id);
    }

    this._app = db;
    return db;
  }

  orders() {
    if (this._orders) return this._orders;
    const db = openSqlite(ORDER_DB_PATH);
    db.exec(`
      CREATE TABLE IF NOT EXISTS orders (
        order_id        TEXT PRIMARY KEY,
        kind            TEXT NOT NULL DEFAULT 'invoice',
        queue_id        TEXT NOT NULL DEFAULT '',
        target          TEXT NOT NULL DEFAULT '',
        client_id       TEXT NOT NULL DEFAULT '',
        client_name     TEXT NOT NULL DEFAULT '',
        nowa            TEXT NOT NULL DEFAULT '',
        price           TEXT NOT NULL DEFAULT '',
        paket_id        TEXT NOT NULL DEFAULT '',
        jenis           TEXT NOT NULL DEFAULT '',
        total           INTEGER NOT NULL DEFAULT 0,
        paid_amount     INTEGER NOT NULL DEFAULT 0,
        due_date        TEXT NOT NULL DEFAULT '',
        status          TEXT NOT NULL DEFAULT 'pending',
        gateway         TEXT NOT NULL DEFAULT '',
        qr_string       TEXT NOT NULL DEFAULT '',
        qr_image        TEXT NOT NULL DEFAULT '',
        voucher         TEXT NOT NULL DEFAULT '',
        expires_at      TEXT NOT NULL DEFAULT '',
        created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        paid_at         DATETIME,
        settle_source   TEXT NOT NULL DEFAULT '',
        error           TEXT NOT NULL DEFAULT '',
        tg_pending_msgs TEXT NOT NULL DEFAULT '',
        router_id       INTEGER NOT NULL DEFAULT 0,
        router_slug     TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_orders_status_total_expires ON orders(status, total, expires_at);
      CREATE INDEX IF NOT EXISTS idx_orders_voucher_status ON orders(voucher, status);
    `);

    const safeAlter = (sql) => { try { db.exec(sql); } catch {} };
    for (const col of [
      "ALTER TABLE orders ADD COLUMN jenis TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE orders ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE orders ADD COLUMN settle_source TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE orders ADD COLUMN error TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE orders ADD COLUMN tg_pending_msgs TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE orders ADD COLUMN router_id INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE orders ADD COLUMN router_slug TEXT NOT NULL DEFAULT ''",
    ]) safeAlter(col);

    this._orders = db;
    return db;
  }

  // ==================== APP SETTINGS ====================

  getAllSettings() {
    const rows = this.app().prepare('SELECT "key", "value" FROM app_settings').all();
    const out = {};
    for (const r of rows) out[r.key] = String(r.value ?? '');
    return out;
  }

  getSetting(key, def = '') {
    const row = this.app().prepare('SELECT "value" FROM app_settings WHERE "key" = ? LIMIT 1').get(key);
    return row ? String(row.value) : def;
  }

  setSetting(key, value) {
    this.app()
      .prepare(
        `INSERT INTO app_settings ("key", "value", updated_at) VALUES (?, ?, ?)
         ON CONFLICT("key") DO UPDATE SET "value" = excluded."value", updated_at = excluded.updated_at`
      )
      .run(key, String(value ?? ''), nowDateTime());
  }

  // ==================== ROUTERS (MULTI-TENANT) ====================

  listRouters() {
    return this.app().prepare('SELECT * FROM mikrotik_devices ORDER BY is_active DESC, id ASC').all();
  }

  findRouterById(id) {
    if (!id || Number(id) <= 0) return null;
    return this.app().prepare('SELECT * FROM mikrotik_devices WHERE id = ? LIMIT 1').get(Number(id)) || null;
  }

  findRouterBySlug(slug) {
    const s = String(slug || '').trim().toLowerCase();
    if (!s) return null;
    return this.app().prepare('SELECT * FROM mikrotik_devices WHERE LOWER(slug) = ? LIMIT 1').get(s) || null;
  }

  resolveActiveRouter(req = null) {
    if (req && req.query) {
      if (req.query.r) {
        const bySlug = this.findRouterBySlug(req.query.r);
        if (bySlug) return bySlug;
      }
      if (req.query.router) {
        const byId = this.findRouterById(req.query.router);
        if (byId) return byId;
      }
    }
    if (req && req.session) {
      const rid = Number(req.session.active_router_id || req.session.assigned_router_id || 0);
      if (rid > 0) {
        const r = this.findRouterById(rid);
        if (r) return r;
      }
    }
    return (
      this.app().prepare('SELECT * FROM mikrotik_devices WHERE is_active = 1 ORDER BY id ASC LIMIT 1').get() ||
      this.app().prepare('SELECT * FROM mikrotik_devices ORDER BY id ASC LIMIT 1').get() ||
      {}
    );
  }

  async connectRouter(routerOrReq = null, timeoutMs = 5000) {
    const r = routerOrReq && routerOrReq.host !== undefined ? routerOrReq : this.resolveActiveRouter(routerOrReq);
    if (!r || !r.host) return null;
    const api = new RouterOSAPI({ port: Number(r.port) || 8728, timeout: timeoutMs });
    const ok = await api.connect(r.host, r.username, r.password, Number(r.port) || 8728);
    return ok ? api : null;
  }

  // ==================== PROFILES / PAKET ====================

  getPakets(type = null) {
    if (type) {
      return this.app()
        .prepare('SELECT * FROM profiles WHERE type = ? ORDER BY amount ASC, name ASC')
        .all(type);
    }
    return this.app().prepare('SELECT * FROM profiles ORDER BY type ASC, amount ASC, name ASC').all();
  }

  getPaketById(id) {
    return this.app().prepare('SELECT * FROM profiles WHERE id = ? LIMIT 1').get(Number(id)) || null;
  }

  // ==================== USERS ====================

  findUserByUsername(username) {
    return (
      this.app()
        .prepare('SELECT * FROM users WHERE LOWER(username) = LOWER(?) LIMIT 1')
        .get(String(username || '').trim()) || null
    );
  }

  findUserById(id) {
    return this.app().prepare('SELECT * FROM users WHERE id = ? LIMIT 1').get(Number(id)) || null;
  }

  findUserByChatId(chatId) {
    return this.app().prepare('SELECT * FROM users WHERE chat_id = ? LIMIT 1').get(String(chatId)) || null;
  }

  // ==================== ORDERS (order.sqlite) ====================

  orderCreate(data) {
    const cols = [
      'order_id', 'kind', 'queue_id', 'target', 'client_id', 'client_name', 'nowa',
      'price', 'paket_id', 'jenis', 'total', 'paid_amount', 'due_date', 'status',
      'gateway', 'qr_string', 'qr_image', 'voucher', 'expires_at', 'settle_source',
      'error', 'tg_pending_msgs', 'router_id', 'router_slug',
    ];
    const now = nowDateTime();
    const present = cols.filter((c) => data[c] !== undefined);
    const allCols = [...present, 'created_at', 'updated_at'];
    const vals = [...present.map((c) => data[c]), now, now];
    const placeholders = allCols.map(() => '?').join(', ');
    this.orders()
      .prepare(`INSERT INTO orders (${allCols.map((c) => `"${c}"`).join(', ')}) VALUES (${placeholders})`)
      .run(...vals);
    return this.orderFindById(data.order_id);
  }

  orderFindById(orderId) {
    return this.orders().prepare('SELECT * FROM orders WHERE order_id = ? LIMIT 1').get(String(orderId)) || null;
  }

  orderUpdate(orderId, fields) {
    const allowed = new Set([
      'kind', 'queue_id', 'target', 'client_id', 'client_name', 'nowa', 'price',
      'paket_id', 'jenis', 'total', 'paid_amount', 'due_date', 'status', 'gateway',
      'qr_string', 'qr_image', 'voucher', 'expires_at', 'paid_at', 'settle_source',
      'error', 'tg_pending_msgs', 'router_id', 'router_slug',
    ]);
    const keys = Object.keys(fields).filter((k) => allowed.has(k));
    if (keys.length === 0) return false;
    const setSql = [...keys.map((k) => `"${k}" = ?`), '"updated_at" = ?'].join(', ');
    const vals = [...keys.map((k) => fields[k]), nowDateTime(), String(orderId)];
    const info = this.orders().prepare(`UPDATE orders SET ${setSql} WHERE order_id = ?`).run(...vals);
    return info.changes > 0;
  }

  orderClaimForSettlement(orderId) {
    const db = this.orders();
    db.exec('BEGIN IMMEDIATE');
    try {
      const info = db
        .prepare("UPDATE orders SET status = 'processing', updated_at = ? WHERE order_id = ? AND LOWER(status) = 'pending'")
        .run(nowDateTime(), String(orderId));
      if (info.changes !== 1) {
        db.exec('ROLLBACK');
        return null;
      }
      const row = db.prepare('SELECT * FROM orders WHERE order_id = ? LIMIT 1').get(String(orderId));
      db.exec('COMMIT');
      return row || null;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  orderReleaseClaim(orderId, reason = '') {
    this.orderUpdate(orderId, { status: 'pending', error: String(reason).slice(0, 300) });
  }

  orderSweepExpired(maxPendingSeconds = 900) {
    const db = this.orders();
    const maxSec = Math.max(60, maxPendingSeconds);
    const nowMs = Date.now();
    const nowWib = nowDateTime();
    const rows = db
      .prepare("SELECT order_id, status, created_at, updated_at, expires_at, tg_pending_msgs FROM orders WHERE LOWER(status) IN ('pending', 'processing')")
      .all();

    const expired = [];
    for (const r of rows) {
      const st = String(r.status || '').toLowerCase();
      const parseTs = (s) => {
        if (!s) return NaN;
        const str = String(s).trim();
        return Date.parse(str.includes('T') ? str : str.replace(' ', 'T') + '+07:00');
      };
      const creMs = parseTs(r.created_at);
      const updMs = parseTs(r.updated_at);
      const expMs = parseTs(r.expires_at);

      let isDue = false;
      if (st === 'pending') {
        let deadline = Number.isNaN(creMs) ? null : creMs + maxSec * 1000;
        if (!Number.isNaN(expMs)) deadline = deadline !== null ? Math.min(deadline, expMs) : expMs;
        if (deadline !== null && nowMs >= deadline) isDue = true;
      } else if (st === 'processing') {
        const ref = !Number.isNaN(updMs) ? updMs : creMs;
        if (!Number.isNaN(ref) && nowMs - ref >= maxSec * 1000) isDue = true;
      }
      if (isDue) expired.push(r);
    }

    const upd = db.prepare(
      `UPDATE orders SET status = 'expired', error = CASE WHEN error = '' THEN ? ELSE error END, updated_at = ?
       WHERE order_id = ? AND LOWER(status) IN ('pending', 'processing')`
    );
    for (const r of expired) {
      const reason = String(r.status).toLowerCase() === 'processing' ? 'processing_timeout_15m' : 'expired_15m';
      upd.run(reason, nowWib, r.order_id);
    }
    return expired;
  }

  orderFindPendingByAmount(amount) {
    if (!amount || amount <= 0) return null;
    this.orderSweepExpired(900);
    return (
      this.orders()
        .prepare("SELECT * FROM orders WHERE LOWER(status) = 'pending' AND total = ? ORDER BY created_at ASC LIMIT 1")
        .get(Number(amount)) || null
    );
  }

  // ==================== AGENDA & DEPOSIT TICKETS ====================

  agendaSummaryCounts(routerId = 0) {
    const db = this.app();
    const where = routerId > 0 ? ' AND (router_id = ? OR router_id = 0)' : '';
    const params = routerId > 0 ? [routerId] : [];
    const rows = db
      .prepare(`SELECT type, status, COUNT(*) AS c FROM agenda_tickets WHERE status IN ('baru','proses')${where} GROUP BY type, status`)
      .all(...params);
    const out = { psb_open: 0, trouble_open: 0, deposit_open: 0, psb_baru: 0, trouble_baru: 0, deposit_baru: 0, open_total: 0 };
    for (const r of rows) {
      const c = Number(r.c) || 0;
      if (r.type === 'psb') { out.psb_open += c; if (r.status === 'baru') out.psb_baru += c; }
      else if (r.type === 'trouble') { out.trouble_open += c; if (r.status === 'baru') out.trouble_baru += c; }
      else if (r.type === 'deposit') { out.deposit_open += c; if (r.status === 'baru') out.deposit_baru += c; }
      out.open_total += c;
    }
    return out;
  }

  agendaListTickets({ status = 'aktif', type = '', routerId = 0, limit = 50 } = {}) {
    let sql = 'SELECT * FROM agenda_tickets WHERE 1=1';
    const params = [];
    if (status === 'aktif') sql += " AND status IN ('baru','proses')";
    else if (status && status !== 'all') { sql += ' AND status = ?'; params.push(status); }
    if (type) { sql += ' AND type = ?'; params.push(type); }
    if (routerId > 0) { sql += ' AND (router_id = ? OR router_id = 0)'; params.push(routerId); }
    sql += ` ORDER BY id DESC LIMIT ${Math.min(200, Number(limit) || 50)}`;
    return this.app().prepare(sql).all(...params);
  }

  agendaCreateTicket(data) {
    const prefix = data.type === 'trouble' ? 'TRB' : data.type === 'deposit' ? 'DEP' : 'PSB';
    const ticketNo = `${prefix}-${nowDateTime().replace(/[- :]/g, '').slice(2, 12)}-${crypto.randomInt(100, 999)}`;
    const now = nowDateTime();
    const info = this.app()
      .prepare(
        `INSERT INTO agenda_tickets
         (router_id, ticket_no, type, customer_name, phone, address, package_name, package_amount, description, status, schedule_date, technician, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'baru', ?, '', ?, ?, ?)`
      )
      .run(
        Number(data.router_id) || 0,
        ticketNo,
        data.type || 'psb',
        data.customer_name || '',
        data.phone || '',
        data.address || '',
        data.package_name || '',
        Number(data.package_amount) || 0,
        data.description || '',
        data.schedule_date || '',
        data.source || 'web',
        now,
        now
      );
    return this.app().prepare('SELECT * FROM agenda_tickets WHERE id = ?').get(Number(info.lastInsertRowid));
  }

  agendaGetTicketById(id) {
    return this.app().prepare('SELECT * FROM agenda_tickets WHERE id = ?').get(Number(id)) || null;
  }

  agendaFindOpenDeposit(username, amount = 0) {
    const db = this.app();
    if (Number(amount) > 0) {
      const exact = db
        .prepare(
          "SELECT * FROM agenda_tickets WHERE type = 'deposit' AND status IN ('baru','proses') AND LOWER(customer_name) = LOWER(?) AND package_amount = ? ORDER BY id DESC LIMIT 1"
        )
        .get(String(username || '').trim(), Number(amount));
      if (exact) return exact;
    }
    return (
      db
        .prepare(
          "SELECT * FROM agenda_tickets WHERE type = 'deposit' AND status IN ('baru','proses') AND LOWER(customer_name) = LOWER(?) ORDER BY id DESC LIMIT 1"
        )
        .get(String(username || '').trim()) || null
    );
  }

  agendaSaveTgMessage(ticketId, chatId, messageId) {
    if (!ticketId || !chatId || !messageId) return;
    try {
      this.app()
        .prepare(
          'INSERT OR REPLACE INTO agenda_tg_messages (ticket_id, chat_id, message_id, created_at) VALUES (?, ?, ?, ?)'
        )
        .run(Number(ticketId), String(chatId), Number(messageId), nowDateTime());
    } catch {}
  }

  agendaGetTgMessages(ticketId) {
    try {
      return this.app().prepare('SELECT chat_id, message_id FROM agenda_tg_messages WHERE ticket_id = ?').all(Number(ticketId));
    } catch {
      return [];
    }
  }

  agendaClearTgMessages(ticketId) {
    try {
      this.app().prepare('DELETE FROM agenda_tg_messages WHERE ticket_id = ?').run(Number(ticketId));
    } catch {}
  }

  agendaApproveDepositAtomic(ticketId, actor = 'Admin Dashboard') {
    const db = this.app();
    const now = nowDateTime();
    db.exec('BEGIN IMMEDIATE');
    try {
      const t = db.prepare('SELECT * FROM agenda_tickets WHERE id = ?').get(Number(ticketId));
      if (!t || t.type !== 'deposit') {
        db.exec('ROLLBACK');
        return { ok: false, error: 'Tiket deposit tidak ditemukan.' };
      }
      if (t.status === 'selesai') {
        db.exec('ROLLBACK');
        return { ok: false, already: true, status: 'selesai', ticket: t, error: `Deposit ${t.ticket_no} sudah di-ACC sebelumnya.` };
      }
      if (t.status === 'batal') {
        db.exec('ROLLBACK');
        return { ok: false, already: true, status: 'batal', ticket: t, error: `Deposit ${t.ticket_no} sudah ditolak sebelumnya.` };
      }

      const seller = db
        .prepare('SELECT * FROM users WHERE LOWER(username) = LOWER(?) LIMIT 1')
        .get(String(t.customer_name || '').trim());
      if (!seller) {
        db.exec('ROLLBACK');
        return { ok: false, ticket: t, error: `Akun seller "${t.customer_name}" tidak ditemukan.` };
      }

      const amt = Number(t.package_amount || 0);
      if (amt <= 0) {
        db.exec('ROLLBACK');
        return { ok: false, ticket: t, error: 'Nominal deposit tidak valid.' };
      }

      const upd = db
        .prepare("UPDATE agenda_tickets SET status = 'selesai', technician = ?, updated_at = ? WHERE id = ? AND status IN ('baru','proses')")
        .run(String(actor || 'Admin').slice(0, 80), now, Number(t.id));
      if (!upd || Number(upd.changes) < 1) {
        db.exec('ROLLBACK');
        return { ok: false, already: true, ticket: t, error: 'Tiket deposit sudah diproses sebelumnya.' };
      }

      const balBefore = Number(seller.balance || 0);
      const balAfter = balBefore + amt;
      db.prepare('UPDATE users SET balance = ? WHERE id = ?').run(balAfter, seller.id);
      db.prepare(
        'INSERT INTO topup_logs (user_id, seller_name, amount, balance_after, message, is_read, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)'
      ).run(seller.id, seller.username, amt, balAfter, `Deposit ACC via ${actor} (${t.ticket_no})`, now);

      db.exec('COMMIT');
      const updatedTicket = db.prepare('SELECT * FROM agenda_tickets WHERE id = ?').get(Number(t.id));
      return {
        ok: true,
        ticket: updatedTicket || t,
        seller: { ...seller, balance: balAfter },
        amount: amt,
        balance_before: balBefore,
        balance_after: balAfter,
      };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      return { ok: false, error: err.message };
    }
  }

  agendaRejectDepositAtomic(ticketId, actor = 'Admin Dashboard') {
    const db = this.app();
    const now = nowDateTime();
    db.exec('BEGIN IMMEDIATE');
    try {
      const t = db.prepare('SELECT * FROM agenda_tickets WHERE id = ?').get(Number(ticketId));
      if (!t || t.type !== 'deposit') {
        db.exec('ROLLBACK');
        return { ok: false, error: 'Tiket deposit tidak ditemukan.' };
      }
      if (t.status === 'selesai') {
        db.exec('ROLLBACK');
        return { ok: false, already: true, status: 'selesai', ticket: t, error: `Deposit ${t.ticket_no} sudah di-ACC sebelumnya.` };
      }
      if (t.status === 'batal') {
        db.exec('ROLLBACK');
        return { ok: false, already: true, status: 'batal', ticket: t, error: `Deposit ${t.ticket_no} sudah ditolak sebelumnya.` };
      }
      const upd = db
        .prepare("UPDATE agenda_tickets SET status = 'batal', technician = ?, updated_at = ? WHERE id = ? AND status IN ('baru','proses')")
        .run(String(actor || 'Admin').slice(0, 80), now, Number(t.id));
      if (!upd || Number(upd.changes) < 1) {
        db.exec('ROLLBACK');
        return { ok: false, already: true, ticket: t, error: 'Tiket deposit sudah diproses sebelumnya.' };
      }
      const seller = db
        .prepare('SELECT * FROM users WHERE LOWER(username) = LOWER(?) LIMIT 1')
        .get(String(t.customer_name || '').trim()) || null;
      db.exec('COMMIT');
      const updatedTicket = db.prepare('SELECT * FROM agenda_tickets WHERE id = ?').get(Number(t.id));
      return {
        ok: true,
        ticket: updatedTicket || t,
        seller,
        amount: Number(t.package_amount || 0),
      };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      return { ok: false, error: err.message };
    }
  }

  // ==================== EXPENSES (PENGELUARAN) ====================

  expenseListForMonth(month, year, routerId = 0) {
    const db = this.app();
    const prefix = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-%`;
    if (routerId > 0) {
      return db
        .prepare(
          `SELECT id, router_id, exp_date, category, title, amount, notes, created_by, created_at
           FROM expenses
           WHERE exp_date LIKE ? AND (router_id = ? OR router_id = 0)
           ORDER BY exp_date DESC, id DESC`
        )
        .all(prefix, Number(routerId));
    }
    return db
      .prepare(
        `SELECT id, router_id, exp_date, category, title, amount, notes, created_by, created_at
         FROM expenses
         WHERE exp_date LIKE ?
         ORDER BY exp_date DESC, id DESC`
      )
      .all(prefix);
  }

  expenseListForYear(year, routerId = 0) {
    const db = this.app();
    const prefix = `${String(year).padStart(4, '0')}-%`;
    if (routerId > 0) {
      return db
        .prepare(
          `SELECT id, router_id, exp_date, category, title, amount, notes, created_by, created_at
           FROM expenses
           WHERE exp_date LIKE ? AND (router_id = ? OR router_id = 0)
           ORDER BY exp_date DESC, id DESC`
        )
        .all(prefix, Number(routerId));
    }
    return db
      .prepare(
        `SELECT id, router_id, exp_date, category, title, amount, notes, created_by, created_at
         FROM expenses
         WHERE exp_date LIKE ?
         ORDER BY exp_date DESC, id DESC`
      )
      .all(prefix);
  }

  expenseAvailableYears() {
    try {
      const rows = this.app()
        .prepare('SELECT DISTINCT substr(exp_date, 1, 4) AS y FROM expenses WHERE length(exp_date) >= 4')
        .all();
      return rows
        .map((r) => parseInt(r.y, 10))
        .filter((y) => Number.isFinite(y) && y >= 2000 && y <= 2100);
    } catch {
      return [];
    }
  }

  expenseCreate(data) {
    const allowedCats = new Set(['bw', 'alat', 'teknisi', 'listrik', 'sewa', 'lainnya']);
    let cat = String(data.category || 'lainnya').trim().toLowerCase();
    if (!allowedCats.has(cat)) cat = 'lainnya';
    const rawDate = String(data.exp_date || '').trim();
    const expDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : nowDateTime().slice(0, 10);
    const title = String(data.title || '').trim();
    const amount = Math.max(0, Math.round(Number(data.amount || 0)));
    const notes = String(data.notes || '').trim();
    const routerId = Math.max(0, Number(data.router_id || 0));
    const createdBy = String(data.created_by || 'admin').trim();

    if (!title) throw new Error('Keterangan pengeluaran wajib diisi.');
    if (amount < 1) throw new Error('Nominal pengeluaran harus lebih dari 0.');

    const info = this.app()
      .prepare(
        `INSERT INTO expenses (router_id, exp_date, category, title, amount, notes, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(routerId, expDate, cat, title.slice(0, 200), amount, notes.slice(0, 500), createdBy.slice(0, 80), nowDateTime());
    return Number(info.lastInsertRowid || 0);
  }

  expenseUpdate(id, data, routerId = 0) {
    const eid = Number(id || 0);
    if (eid <= 0) throw new Error('ID pengeluaran tidak valid.');
    const allowedCats = new Set(['bw', 'alat', 'teknisi', 'listrik', 'sewa', 'lainnya']);
    let cat = String(data.category || 'lainnya').trim().toLowerCase();
    if (!allowedCats.has(cat)) cat = 'lainnya';
    const rawDate = String(data.exp_date || '').trim();
    const expDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : nowDateTime().slice(0, 10);
    const title = String(data.title || '').trim();
    const amount = Math.max(0, Math.round(Number(data.amount || 0)));
    const notes = String(data.notes || '').trim();

    if (!title) throw new Error('Keterangan pengeluaran wajib diisi.');
    if (amount < 1) throw new Error('Nominal pengeluaran harus lebih dari 0.');

    const db = this.app();
    if (routerId > 0) {
      const info = db
        .prepare(
          `UPDATE expenses SET exp_date = ?, category = ?, title = ?, amount = ?, notes = ?
           WHERE id = ? AND (router_id = ? OR router_id = 0)`
        )
        .run(expDate, cat, title.slice(0, 200), amount, notes.slice(0, 500), eid, Number(routerId));
      return info.changes > 0;
    }
    const info = db
      .prepare('UPDATE expenses SET exp_date = ?, category = ?, title = ?, amount = ?, notes = ? WHERE id = ?')
      .run(expDate, cat, title.slice(0, 200), amount, notes.slice(0, 500), eid);
    return info.changes > 0;
  }

  expenseDelete(id, routerId = 0) {
    const eid = Number(id || 0);
    if (eid <= 0) throw new Error('ID pengeluaran tidak valid.');
    const db = this.app();
    if (routerId > 0) {
      return db.prepare('DELETE FROM expenses WHERE id = ? AND (router_id = ? OR router_id = 0)').run(eid, Number(routerId)).changes > 0;
    }
    return db.prepare('DELETE FROM expenses WHERE id = ?').run(eid).changes > 0;
  }

  close() {
    if (this._app) { try { this._app.close(); } catch {} this._app = null; }
    if (this._orders) { try { this._orders.close(); } catch {} this._orders = null; }
  }
}

module.exports = new Store();
