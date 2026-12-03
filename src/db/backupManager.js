const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const {
  DB_PATH,
  BACKUP_DIR,
  getDb,
  closeDb,
  reopenDb,
  getSettings
} = require('./database');

let backupTimer = null;

function formatTimestampForFile(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function createBackup(type = 'manual', notes = '') {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const conn = getDb();
  const now = Date.now();
  const safeType = ['auto', 'manual', 'pre-restore'].includes(type) ? type : 'manual';
  const filename = `monitor-${safeType}-${formatTimestampForFile(now)}.sqlite`;
  const targetPath = path.join(BACKUP_DIR, filename);

  // Use SQLite VACUUM INTO for a consistent hot online backup even in WAL mode
  const escapedPath = targetPath.replace(/'/g, "''");
  conn.exec(`VACUUM INTO '${escapedPath}'`);

  const stats = fs.statSync(targetPath);
  const probeCount = conn.prepare('SELECT COUNT(*) as cnt FROM probes').get().cnt;

  const info = conn
    .prepare(
      'INSERT INTO backups (filename, created_at, type, size_bytes, probe_count, notes) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run(filename, now, safeType, stats.size, probeCount, notes || `${safeType} backup`);

  if (safeType === 'auto') {
    pruneAutoBackups();
  }

  return {
    id: Number(info.lastInsertRowid),
    filename,
    created_at: now,
    type: safeType,
    size_bytes: stats.size,
    probe_count: probeCount,
    notes: notes || `${safeType} backup`
  };
}

function pruneAutoBackups() {
  const settings = getSettings();
  const maxKeep = Math.max(2, parseInt(settings.backup_max_keep, 10) || 20);
  const conn = getDb();
  const autoBackups = conn
    .prepare("SELECT id, filename FROM backups WHERE type = 'auto' ORDER BY created_at DESC")
    .all();

  if (autoBackups.length <= maxKeep) return;
  const toDelete = autoBackups.slice(maxKeep);
  const delStmt = conn.prepare('DELETE FROM backups WHERE id = ?');
  for (const b of toDelete) {
    const filePath = path.join(BACKUP_DIR, b.filename);
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch (_) {}
    delStmt.run(b.id);
  }
}

function listBackups() {
  const conn = getDb();
  const rows = conn.prepare('SELECT * FROM backups ORDER BY created_at DESC').all();
  return rows.map((r) => ({
    ...r,
    exists: fs.existsSync(path.join(BACKUP_DIR, r.filename))
  }));
}

function getBackupById(id) {
  const conn = getDb();
  return conn.prepare('SELECT * FROM backups WHERE id = ?').get(id);
}

function deleteBackup(id) {
  const conn = getDb();
  const row = getBackupById(id);
  if (!row) return false;
  const filePath = path.join(BACKUP_DIR, row.filename);
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
  conn.prepare('DELETE FROM backups WHERE id = ?').run(id);
  return true;
}

function validateBackupFile(filePath) {
  let testDb = null;
  try {
    testDb = new DatabaseSync(filePath, { readOnly: true });
    const integrity = testDb.prepare('PRAGMA integrity_check').get();
    if (!integrity || integrity.integrity_check !== 'ok') {
      throw new Error('SQLite integrity check failed');
    }
    const tables = testDb
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((t) => t.name);
    if (!tables.includes('probes') || !tables.includes('settings')) {
      throw new Error('Backup file is missing required monitoring tables (probes, settings)');
    }
    const probeCount = testDb.prepare('SELECT COUNT(*) as cnt FROM probes').get().cnt;
    return { valid: true, probeCount };
  } finally {
    if (testDb) {
      try {
        testDb.close();
      } catch (_) {}
    }
  }
}

function restoreFromFile(sourceFilePath, sourceLabel = 'backup') {
  const validation = validateBackupFile(sourceFilePath);

  // Create a pre-restore safety snapshot of current state before overwriting
  let preRestoreBackup = null;
  try {
    preRestoreBackup = createBackup('pre-restore', `Auto safety snapshot before restoring ${sourceLabel}`);
  } catch (err) {
    console.warn('Pre-restore snapshot warning:', err.message);
  }

  closeDb();

  try {
    // Remove WAL/SHM sidecar files before swapping
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = DB_PATH + suffix;
      if (fs.existsSync(sidecar)) fs.unlinkSync(sidecar);
    }
    fs.copyFileSync(sourceFilePath, DB_PATH);
  } finally {
    reopenDb();
  }

  // Re-sync backups table with files on disk if needed
  syncBackupsTableWithDisk();

  return {
    restored: true,
    sourceLabel,
    restoredProbes: validation.probeCount,
    preRestoreBackup
  };
}

function restoreBackupById(id) {
  const row = getBackupById(id);
  if (!row) {
    throw new Error('Backup record not found');
  }
  const filePath = path.join(BACKUP_DIR, row.filename);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Backup file missing on disk: ${row.filename}`);
  }
  return restoreFromFile(filePath, row.filename);
}

function syncBackupsTableWithDisk() {
  if (!fs.existsSync(BACKUP_DIR)) return;
  const conn = getDb();
  const files = fs.readdirSync(BACKUP_DIR).filter((f) => f.endsWith('.sqlite'));
  const existing = new Set(
    conn.prepare('SELECT filename FROM backups').all().map((r) => r.filename)
  );
  const insertStmt = conn.prepare(
    'INSERT OR IGNORE INTO backups (filename, created_at, type, size_bytes, probe_count, notes) VALUES (?, ?, ?, ?, ?, ?)'
  );
  for (const f of files) {
    if (!existing.has(f)) {
      const fullPath = path.join(BACKUP_DIR, f);
      const stat = fs.statSync(fullPath);
      const type = f.includes('-auto-') ? 'auto' : f.includes('-pre-restore-') ? 'pre-restore' : 'manual';
      let probeCount = 0;
      try {
        const v = validateBackupFile(fullPath);
        probeCount = v.probeCount;
      } catch (_) {}
      insertStmt.run(f, stat.mtimeMs, type, stat.size, probeCount, 'Discovered on disk');
    }
  }
}

function startBackupScheduler() {
  stopBackupScheduler();
  const settings = getSettings();
  if (settings.backup_enabled !== 'true') return;

  const hours = Math.max(1, parseFloat(settings.backup_interval_hours) || 6);
  const intervalMs = hours * 60 * 60 * 1000;

  backupTimer = setInterval(() => {
    try {
      const current = getSettings();
      if (current.backup_enabled === 'true') {
        createBackup('auto', `Scheduled ${hours}h automatic backup`);
      }
    } catch (err) {
      console.error('Scheduled backup failed:', err.message);
    }
  }, intervalMs);

  // Prevent timer from keeping process alive if shutting down
  if (backupTimer.unref) backupTimer.unref();
}

function stopBackupScheduler() {
  if (backupTimer) {
    clearInterval(backupTimer);
    backupTimer = null;
  }
}

module.exports = {
  createBackup,
  listBackups,
  getBackupById,
  deleteBackup,
  validateBackupFile,
  restoreFromFile,
  restoreBackupById,
  syncBackupsTableWithDisk,
  startBackupScheduler,
  stopBackupScheduler
};
