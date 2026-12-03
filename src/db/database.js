const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

const DATA_DIR = path.join(__dirname, '..', '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'monitor.sqlite');
const BACKUP_DIR = path.join(__dirname, '..', '..', 'backups');

let db = null;

function ensureDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
}

const DEFAULT_SETTINGS = {
  probe_interval_sec: '30',
  sla_uptime_target: '99.9',
  sla_latency_target_ms: '400',
  region_profile: 'bangladesh',
  backup_enabled: 'true',
  backup_interval_hours: '6',
  backup_max_keep: '20',
  retention_days: '90',
  client_telemetry_enabled: 'true'
};

function initDb() {
  ensureDirs();
  if (db) return db;

  db = new DatabaseSync(DB_PATH);
  // Optimized SQLite configuration for time-series & concurrent reads/writes
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -16000;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS probes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp INTEGER NOT NULL,
      source_id TEXT NOT NULL,
      source_name TEXT NOT NULL,
      device_type TEXT NOT NULL,
      os_browser TEXT,
      network_type TEXT,
      effective_type TEXT,
      client_downlink_mbps REAL,
      client_rtt_ms REAL,
      service TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      category TEXT NOT NULL,
      dns_ms REAL,
      tcp_ms REAL,
      tls_ms REAL,
      ttfb_ms REAL,
      total_ms REAL,
      jitter_ms REAL,
      packet_loss_pct REAL DEFAULT 0,
      throughput_kbps REAL,
      http_status INTEGER,
      ssl_valid INTEGER DEFAULT 1,
      ssl_days_remaining INTEGER,
      success INTEGER NOT NULL,
      quality_score REAL NOT NULL,
      status_label TEXT NOT NULL,
      error_message TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_probes_ts ON probes(timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_probes_service_ts ON probes(service, timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_probes_source_ts ON probes(source_id, timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_probes_endpoint_ts ON probes(endpoint, timestamp DESC);

    CREATE TABLE IF NOT EXISTS hourly_rollups (
      bucket_ts INTEGER NOT NULL,
      service TEXT NOT NULL,
      device_type TEXT NOT NULL,
      sample_count INTEGER NOT NULL,
      success_count INTEGER NOT NULL,
      avg_total_ms REAL,
      p95_total_ms REAL,
      avg_dns_ms REAL,
      avg_tls_ms REAL,
      avg_ttfb_ms REAL,
      avg_jitter_ms REAL,
      avg_loss_pct REAL,
      avg_quality_score REAL,
      PRIMARY KEY (bucket_ts, service, device_type)
    );

    CREATE TABLE IF NOT EXISTS incidents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      started_at INTEGER NOT NULL,
      resolved_at INTEGER,
      service TEXT NOT NULL,
      severity TEXT NOT NULL,
      title TEXT NOT NULL,
      root_cause TEXT NOT NULL,
      probable_solutions_json TEXT NOT NULL,
      affected_sources TEXT,
      status TEXT NOT NULL DEFAULT 'active'
    );

    CREATE INDEX IF NOT EXISTS idx_incidents_status ON incidents(status, started_at DESC);

    CREATE TABLE IF NOT EXISTS devices (
      source_id TEXT PRIMARY KEY,
      source_name TEXT NOT NULL,
      device_type TEXT NOT NULL,
      os_browser TEXT,
      network_type TEXT,
      effective_type TEXT,
      last_seen INTEGER NOT NULL,
      total_reports INTEGER NOT NULL DEFAULT 0,
      avg_quality_score REAL DEFAULT 100
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS backups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      filename TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      probe_count INTEGER NOT NULL,
      notes TEXT
    );
  `);

  const insertSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    insertSetting.run(k, v);
  }

  return db;
}

function getDb() {
  if (!db) return initDb();
  return db;
}

function closeDb() {
  if (db) {
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch (_) {
      // ignore checkpoint errors during close
    }
    db.close();
    db = null;
  }
}

function reopenDb() {
  closeDb();
  return initDb();
}

function getSettings() {
  const conn = getDb();
  const rows = conn.prepare('SELECT key, value FROM settings').all();
  const out = { ...DEFAULT_SETTINGS };
  for (const row of rows) {
    out[row.key] = row.value;
  }
  return out;
}

function updateSettings(updates) {
  const conn = getDb();
  const stmt = conn.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
  conn.exec('BEGIN');
  try {
    for (const [k, v] of Object.entries(updates)) {
      if (Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, k)) {
        stmt.run(k, String(v));
      }
    }
    conn.exec('COMMIT');
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
  return getSettings();
}

function insertProbesBatch(probes) {
  if (!probes || probes.length === 0) return;
  const conn = getDb();
  const insertProbeStmt = conn.prepare(`
    INSERT INTO probes (
      timestamp, source_id, source_name, device_type, os_browser, network_type, effective_type,
      client_downlink_mbps, client_rtt_ms, service, endpoint, category,
      dns_ms, tcp_ms, tls_ms, ttfb_ms, total_ms, jitter_ms, packet_loss_pct,
      throughput_kbps, http_status, ssl_valid, ssl_days_remaining,
      success, quality_score, status_label, error_message
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?
    )
  `);

  const upsertDeviceStmt = conn.prepare(`
    INSERT INTO devices (source_id, source_name, device_type, os_browser, network_type, effective_type, last_seen, total_reports, avg_quality_score)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
    ON CONFLICT(source_id) DO UPDATE SET
      source_name = excluded.source_name,
      device_type = excluded.device_type,
      os_browser = COALESCE(excluded.os_browser, devices.os_browser),
      network_type = COALESCE(excluded.network_type, devices.network_type),
      effective_type = COALESCE(excluded.effective_type, devices.effective_type),
      last_seen = excluded.last_seen,
      total_reports = devices.total_reports + 1,
      avg_quality_score = ROUND((devices.avg_quality_score * 0.85) + (excluded.avg_quality_score * 0.15), 1)
  `);

  conn.exec('BEGIN');
  try {
    for (const p of probes) {
      insertProbeStmt.run(
        p.timestamp,
        p.source_id,
        p.source_name,
        p.device_type,
        p.os_browser || null,
        p.network_type || null,
        p.effective_type || null,
        p.client_downlink_mbps ?? null,
        p.client_rtt_ms ?? null,
        p.service,
        p.endpoint,
        p.category,
        p.dns_ms ?? null,
        p.tcp_ms ?? null,
        p.tls_ms ?? null,
        p.ttfb_ms ?? null,
        p.total_ms ?? null,
        p.jitter_ms ?? null,
        p.packet_loss_pct ?? 0,
        p.throughput_kbps ?? null,
        p.http_status ?? null,
        p.ssl_valid !== undefined ? (p.ssl_valid ? 1 : 0) : 1,
        p.ssl_days_remaining ?? null,
        p.success ? 1 : 0,
        p.quality_score,
        p.status_label,
        p.error_message || null
      );

      upsertDeviceStmt.run(
        p.source_id,
        p.source_name,
        p.device_type,
        p.os_browser || null,
        p.network_type || null,
        p.effective_type || null,
        p.timestamp,
        p.quality_score
      );
    }
    conn.exec('COMMIT');
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
}

function getDbStats() {
  const conn = getDb();
  const probeStats = conn.prepare(`
    SELECT
      COUNT(*) as total_probes,
      MIN(timestamp) as oldest_ts,
      MAX(timestamp) as newest_ts
    FROM probes
  `).get();

  const deviceCount = conn.prepare('SELECT COUNT(*) as cnt FROM devices').get().cnt;
  const incidentCount = conn.prepare('SELECT COUNT(*) as cnt FROM incidents').get().cnt;
  const backupCount = conn.prepare('SELECT COUNT(*) as cnt FROM backups').get().cnt;
  const journalMode = conn.prepare('PRAGMA journal_mode').get().journal_mode;

  let dbSizeBytes = 0;
  let walSizeBytes = 0;
  try {
    dbSizeBytes = fs.statSync(DB_PATH).size;
  } catch (_) {}
  try {
    walSizeBytes = fs.statSync(DB_PATH + '-wal').size;
  } catch (_) {}

  return {
    dbPath: DB_PATH,
    journalMode,
    dbSizeBytes,
    walSizeBytes,
    totalProbes: probeStats.total_probes || 0,
    oldestTs: probeStats.oldest_ts || null,
    newestTs: probeStats.newest_ts || null,
    deviceCount,
    incidentCount,
    backupCount
  };
}

function pruneOldData() {
  const settings = getSettings();
  const retentionDays = Math.max(1, parseInt(settings.retention_days, 10) || 90);
  const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  const conn = getDb();
  const result = conn.prepare('DELETE FROM probes WHERE timestamp < ?').run(cutoffMs);
  return { deletedProbes: result.changes || 0, retentionDays };
}

module.exports = {
  DB_PATH,
  BACKUP_DIR,
  initDb,
  getDb,
  closeDb,
  reopenDb,
  getSettings,
  updateSettings,
  insertProbesBatch,
  getDbStats,
  pruneOldData
};
