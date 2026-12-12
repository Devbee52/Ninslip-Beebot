'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const config = require('../config');
const logger = require('../utils/logger');

let db = null;

function open() {
  if (db) return db;
  const dir = path.dirname(config.db.path);
  fs.mkdirSync(dir, { recursive: true });

  // ---- persistence guard ------------------------------------------------
  // Warn loudly when the DB file lives on an ephemeral filesystem in
  // production (Railway/Render/Fly wipe the container FS on redeploy), so
  // users/credits are never silently lost. The fix is a mounted volume:
  //   Railway  -> add a Volume at /data (DB_PATH=/data/ninslip.sqlite)
  //   Render   -> add a Disk at /data
  //   Fly.io   -> attach a volume at /data
  const onRailway = Boolean(process.env.RAILWAY_SERVICE_ID || process.env.RAILWAY_STATIC_URL || process.env.RAILWAY_ENVIRONMENT);
  const isProd = config.nodeEnv === 'production';
  if (isProd) {
    const insideAppDir = dir.startsWith(path.join(__dirname, '..', '..'));
    if (onRailway && insideAppDir) {
      logger.warn({ dir }, 'db.ephemeral_path', 'DB_PATH is inside the app directory on Railway — data will be LOST on every deploy. Mount a volume and set DB_PATH=/data/ninslip.sqlite.');
    }
    // Verify the directory is actually writable; fail fast if it is not.
    try {
      fs.accessSync(dir, fs.constants.W_OK);
    } catch (e) {
      logger.error({ dir, err: e.message }, 'db.dir_not_writable');
      throw new Error(`Database directory is not writable: ${dir}. Set DB_PATH to a persistent, writable location.`);
    }
  }

  db = new Database(config.db.path);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id            INTEGER PRIMARY KEY,
      username      TEXT,
      first_name    TEXT,
      last_name     TEXT,
      language_code TEXT,
      status        TEXT NOT NULL DEFAULT 'active',   -- active | banned
      is_admin      INTEGER NOT NULL DEFAULT 0,
      free_queries  INTEGER NOT NULL DEFAULT 0,        -- remaining trial queries
      created_at    TEXT NOT NULL,
      last_seen_at  TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS queries (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id       INTEGER NOT NULL REFERENCES users(id),
      query_type    TEXT NOT NULL,                     -- phone | nin | bvn | nin_validation | demography ...
      input_value   TEXT NOT NULL,
      report_id     TEXT,
      status        TEXT NOT NULL DEFAULT 'pending',   -- pending | success | failed | invalid | no_data
      api_message   TEXT,
      slip_tier     TEXT,                              -- standard | premium | regular
      cost          INTEGER NOT NULL DEFAULT 0,
      used_free     INTEGER NOT NULL DEFAULT 0,
      ip            TEXT,
      created_at    TEXT NOT NULL,
      completed_at  TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_queries_user ON queries(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_queries_status ON queries(status);

    CREATE TABLE IF NOT EXISTS credit_logs (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER NOT NULL REFERENCES users(id),
      amount     INTEGER NOT NULL,
      reason     TEXT,
      ref        TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_credit_logs_user ON credit_logs(user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS bot_state (
      key        TEXT PRIMARY KEY,
      value      TEXT
    );

    CREATE TABLE IF NOT EXISTS fund_requests (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER NOT NULL REFERENCES users(id),
      ref_text   TEXT NOT NULL,
      status     TEXT NOT NULL DEFAULT 'pending',  -- pending | credited | declined
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_fund_requests_status ON fund_requests(status, created_at DESC);

    CREATE TABLE IF NOT EXISTS payment_links (
      reference  TEXT PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id),
      amount     INTEGER NOT NULL,
      status     TEXT NOT NULL DEFAULT 'pending',  -- pending | credited
      created_at TEXT NOT NULL,
      credited_at TEXT,
      flw_ref    TEXT                       -- Flutterwave order reference (dynamic VA)
    );
    CREATE INDEX IF NOT EXISTS idx_payment_links_user ON payment_links(user_id, created_at DESC);

    -- Paystack virtual accounts / customer codes for bank-transfer auto-settlement
    CREATE INDEX IF NOT EXISTS idx_payment_links_user ON payment_links(user_id, created_at DESC);
  `);

  // Idempotent column migrations (SQLite has no ALTER TABLE IF NOT EXISTS).
  const cols = db.prepare(`PRAGMA table_info(users)`).all().map((c) => c.name);
  const addCol = (name, decl) => {
    if (!cols.includes(name)) {
      db.exec(`ALTER TABLE users ADD COLUMN ${name} ${decl}`);
    }
  };
  addCol('paystack_customer', 'TEXT');
  addCol('virtual_account_number', 'TEXT');
  addCol('virtual_account_bank', 'TEXT');

  // payment_links schema migration for the Flutterwave dynamic-VA order ref.
  const plCols = db.prepare(`PRAGMA table_info(payment_links)`).all().map((c) => c.name);
  if (!plCols.includes('flw_ref')) {
    db.exec(`ALTER TABLE payment_links ADD COLUMN flw_ref TEXT`);
  }

  // Now that the columns exist, create the supporting index.
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_paystack_customer ON users(paystack_customer) WHERE paystack_customer IS NOT NULL`);

  // Seed free trial credits for users created before this column existed
  db.prepare(
    'UPDATE users SET free_queries = ? WHERE free_queries IS NULL'
  ).run(config.pricing.freeTrialQueries);

  return db;
}

function nowIso() {
  return new Date().toISOString();
}

const userStmts = () => {
  const d = open();
  return {
    upsert: d.prepare(`
      INSERT INTO users (id, username, first_name, last_name, language_code, status, is_admin, free_queries, created_at, last_seen_at)
      VALUES (@id, @username, @first_name, @last_name, @language_code, 'active', @is_admin, @free_queries, @created_at, @last_seen_at)
      ON CONFLICT(id) DO UPDATE SET
        username = CASE WHEN excluded.username IS NOT NULL THEN excluded.username ELSE users.username END,
        first_name = CASE WHEN excluded.first_name IS NOT NULL THEN excluded.first_name ELSE users.first_name END,
        last_name  = excluded.last_name,
        language_code = excluded.language_code,
        last_seen_at = excluded.last_seen_at
    `),
    get: d.prepare('SELECT * FROM users WHERE id = ?'),
    setStatus: d.prepare('UPDATE users SET status = ? WHERE id = ?'),
    addFree: d.prepare('UPDATE users SET free_queries = free_queries + ? WHERE id = ?'),
    useFree: d.prepare('UPDATE users SET free_queries = free_queries - 1 WHERE id = ? AND free_queries > 0'),
    count: d.prepare('SELECT COUNT(*) AS n FROM users'),
    countActive: d.prepare("SELECT COUNT(*) AS n FROM users WHERE status = 'active'"),
    list: d.prepare('SELECT * FROM users ORDER BY created_at DESC LIMIT ? OFFSET ?'),
    setCustomer: d.prepare('UPDATE users SET paystack_customer = ? WHERE id = ?'),
    setVirtualAccount: d.prepare("UPDATE users SET virtual_account_number = ?, paystack_customer = COALESCE(NULLIF(?, ''), paystack_customer), virtual_account_bank = '' WHERE id = ?"),
    byVirtualAccount: d.prepare('SELECT * FROM users WHERE virtual_account_number = ?'),
    byCustomerCode: d.prepare('SELECT * FROM users WHERE paystack_customer = ?'),
  };
};

const queryStmts = () => {
  const d = open();
  return {
    insert: d.prepare(`
      INSERT INTO queries (user_id, query_type, input_value, report_id, status, api_message, slip_tier, cost, used_free, ip, created_at, completed_at)
      VALUES (@user_id, @query_type, @input_value, @report_id, @status, @api_message, @slip_tier, @cost, @used_free, @ip, @created_at, @completed_at)
    `),
    update: d.prepare(`
      UPDATE queries SET status = @status, api_message = @api_message, report_id = @report_id, slip_tier = @slip_tier, cost = @cost, used_free = @used_free, completed_at = @completed_at
      WHERE id = @id
    `),
    get: d.prepare('SELECT * FROM queries WHERE id = ?'),
    byUser: d.prepare('SELECT * FROM queries WHERE user_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?'),
    count: d.prepare('SELECT COUNT(*) AS n FROM queries'),
    last24h: d.prepare('SELECT COUNT(*) AS n FROM queries WHERE created_at >= ?'),
    countSince: d.prepare('SELECT COUNT(*) AS n FROM queries WHERE user_id = ? AND created_at >= ?'),
    byStatus: d.prepare('SELECT status, COUNT(*) AS n FROM queries GROUP BY status'),
  };
};

const creditStmts = () => {
  const d = open();
  return {
    add: d.prepare(`
      INSERT INTO credit_logs (user_id, amount, reason, ref, created_at)
      VALUES (@user_id, @amount, @reason, @ref, @created_at)
    `),
    balance: d.prepare('SELECT COALESCE(SUM(amount),0) AS balance FROM credit_logs WHERE user_id = ?'),
    history: d.prepare('SELECT * FROM credit_logs WHERE user_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?'),
  };
};

const fundStmts = () => {
  const d = open();
  return {
    insert: d.prepare('INSERT INTO fund_requests (user_id, ref_text, status, created_at) VALUES (@user_id, @ref_text, @status, @created_at)'),
    listPending: d.prepare('SELECT * FROM fund_requests WHERE status = ? ORDER BY created_at DESC LIMIT ? OFFSET ?'),
    mark: d.prepare('UPDATE fund_requests SET status = ? WHERE id = ?'),
  };
};

const stateStmts = () => {
  const d = open();
  return {
    get: d.prepare('SELECT value FROM bot_state WHERE key = ?'),
    set: d.prepare('INSERT INTO bot_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
  };
};

const paymentLinkStmts = () => {
  const d = open();
  return {
    insert: d.prepare(`
      INSERT INTO payment_links (reference, user_id, amount, status, created_at)
      VALUES (@reference, @user_id, @amount, @status, @created_at)
    `),
    getByRef: d.prepare('SELECT * FROM payment_links WHERE reference = ?'),
    listByUser: d.prepare('SELECT * FROM payment_links WHERE user_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?'),
    setFlwRef: d.prepare('UPDATE payment_links SET flw_ref = ? WHERE reference = ?'),
    mark: d.prepare('UPDATE payment_links SET status = @status, credited_at = @credited_at WHERE reference = @reference'),
    userPending: d.prepare("SELECT COALESCE(SUM(amount),0) AS total FROM payment_links WHERE user_id = ? AND status = 'pending'"),
  };
};

module.exports = {
  open,
  nowIso,
  userStmts,
  queryStmts,
  creditStmts,
  fundStmts,
  stateStmts,
  paymentLinkStmts,
  /** @returns {import('better-sqlite3').Database} */
  get raw() {
    return open();
  },
};