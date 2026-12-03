const express = require('express');
const path = require('node:path');
const fs = require('node:fs');
const multer = require('multer');
const {
  getDb,
  getSettings,
  updateSettings,
  insertProbesBatch,
  getDbStats,
  pruneOldData,
  BACKUP_DIR
} = require('../db/database');
const {
  createBackup,
  listBackups,
  getBackupById,
  deleteBackup,
  restoreBackupById,
  restoreFromFile,
  startBackupScheduler
} = require('../db/backupManager');
const {
  runCentralProbeCycle,
  startProbeScheduler,
  computeQualityScore,
  onProbeBatch,
  notifyListeners
} = require('../services/probeEngine');
const { summarizeService, generateAnalysisReport } = require('../services/analyzer');

const router = express.Router();

const uploadDir = path.join(__dirname, '..', '..', 'data', 'uploads');
fs.mkdirSync(uploadDir, { recursive: true });
const upload = multer({
  dest: uploadDir,
  limits: { fileSize: 200 * 1024 * 1024 } // 200MB max backup upload
});

const RANGE_MAP = {
  '15m': 15 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '6h': 6 * 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000
};

function parseRangeMs(rangeKey) {
  return RANGE_MAP[rangeKey] || RANGE_MAP['24h'];
}

function getBucketSizeMs(rangeMs) {
  if (rangeMs <= 60 * 60 * 1000) return 60 * 1000; // 1 min
  if (rangeMs <= 6 * 60 * 60 * 1000) return 5 * 60 * 1000; // 5 min
  if (rangeMs <= 24 * 60 * 60 * 1000) return 15 * 60 * 1000; // 15 min
  if (rangeMs <= 7 * 24 * 60 * 60 * 1000) return 60 * 60 * 1000; // 1 hour
  return 6 * 60 * 60 * 1000; // 6 hours
}

// Health check
router.get('/health', (req, res) => {
  res.json({ ok: true, timestamp: Date.now(), db: getDbStats() });
});

// SSE Live Stream
router.get('/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  res.write(`event: connected\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);

  const unsubscribe = onProbeBatch((event, payload) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  });

  const keepAlive = setInterval(() => {
    res.write(': ping\n\n');
  }, 20000);

  req.on('close', () => {
    clearInterval(keepAlive);
    unsubscribe();
  });
});

// Dashboard Data
router.get('/dashboard', (req, res) => {
  try {
    const rangeKey = req.query.range || '24h';
    const serviceFilter = req.query.service || 'all';
    const sourceFilter = req.query.source || 'all';
    const rangeMs = parseRangeMs(rangeKey);
    const since = Date.now() - rangeMs;

    const conn = getDb();
    const settings = getSettings();
    const slaUptime = parseFloat(settings.sla_uptime_target) || 99.9;
    const slaLatency = parseFloat(settings.sla_latency_target_ms) || 400;

    let sql = 'SELECT * FROM probes WHERE timestamp >= ?';
    const params = [since];
    if (serviceFilter !== 'all') {
      sql += ' AND service = ?';
      params.push(serviceFilter);
    }
    if (sourceFilter !== 'all') {
      sql += ' AND source_id = ?';
      params.push(sourceFilter);
    }
    sql += ' ORDER BY timestamp ASC';

    const rows = conn.prepare(sql).all(...params);

    const waRows = rows.filter((r) => r.service === 'whatsapp');
    const fbRows = rows.filter((r) => r.service === 'facebook');
    const gmRows = rows.filter((r) => r.service === 'gaming');

    const summary = {
      whatsapp: summarizeService(waRows, slaUptime, slaLatency),
      facebook: summarizeService(fbRows, slaUptime, slaLatency),
      gaming: summarizeService(gmRows, slaUptime, slaLatency)
    };

    // Bucketed time-series
    const bucketMs = getBucketSizeMs(rangeMs);
    const buckets = new Map();
    for (const r of rows) {
      const bTs = Math.floor(r.timestamp / bucketMs) * bucketMs;
      if (!buckets.has(bTs)) {
        buckets.set(bTs, {
          timestamp: bTs,
          waLat: [],
          fbLat: [],
          gmLat: [],
          waScore: [],
          fbScore: [],
          gmScore: [],
          dns: [],
          tls: [],
          jitter: [],
          loss: []
        });
      }
      const b = buckets.get(bTs);
      if (r.service === 'whatsapp') {
        if (r.total_ms != null) b.waLat.push(r.total_ms);
        b.waScore.push(r.quality_score);
      } else if (r.service === 'facebook') {
        if (r.total_ms != null) b.fbLat.push(r.total_ms);
        b.fbScore.push(r.quality_score);
      } else if (r.service === 'gaming') {
        if (r.total_ms != null) b.gmLat.push(r.total_ms);
        b.gmScore.push(r.quality_score);
      }
      if (r.dns_ms != null) b.dns.push(r.dns_ms);
      if (r.tls_ms != null) b.tls.push(r.tls_ms);
      if (r.jitter_ms != null) b.jitter.push(r.jitter_ms);
      b.loss.push(r.packet_loss_pct || 0);
    }

    const avg = (arr) => (arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 100) / 100 : null);
    const timeSeries = Array.from(buckets.values()).map((b) => ({
      timestamp: b.timestamp,
      whatsapp_ms: avg(b.waLat),
      facebook_ms: avg(b.fbLat),
      gaming_ms: avg(b.gmLat),
      whatsapp_score: avg(b.waScore),
      facebook_score: avg(b.fbScore),
      gaming_score: avg(b.gmScore),
      dns_ms: avg(b.dns),
      tls_ms: avg(b.tls),
      jitter_ms: avg(b.jitter),
      loss_pct: avg(b.loss)
    }));

    // Per-endpoint aggregation
    const endpointMap = new Map();
    for (const r of rows) {
      const key = `${r.service}|${r.endpoint}`;
      if (!endpointMap.has(key)) {
        endpointMap.set(key, {
          service: r.service,
          endpoint: r.endpoint,
          category: r.category,
          samples: 0,
          successCount: 0,
          latencies: [],
          dns: [],
          tls: [],
          jitter: [],
          scores: [],
          latest: r
        });
      }
      const e = endpointMap.get(key);
      e.samples++;
      if (r.success) e.successCount++;
      if (r.total_ms != null) e.latencies.push(r.total_ms);
      if (r.dns_ms != null) e.dns.push(r.dns_ms);
      if (r.tls_ms != null) e.tls.push(r.tls_ms);
      if (r.jitter_ms != null) e.jitter.push(r.jitter_ms);
      e.scores.push(r.quality_score);
      if (r.timestamp >= e.latest.timestamp) e.latest = r;
    }

    const endpoints = Array.from(endpointMap.values()).map((e) => ({
      service: e.service,
      endpoint: e.endpoint,
      category: e.category,
      samples: e.samples,
      availabilityPct: Math.round((e.successCount / e.samples) * 10000) / 100,
      avgTotalMs: avg(e.latencies) ?? 0,
      avgDnsMs: avg(e.dns) ?? 0,
      avgTlsMs: avg(e.tls) ?? 0,
      avgJitterMs: avg(e.jitter) ?? 0,
      avgScore: avg(e.scores) ?? 0,
      latestStatus: e.latest.status_label,
      latestHttpStatus: e.latest.http_status,
      sslDaysRemaining: e.latest.ssl_days_remaining,
      lastChecked: e.latest.timestamp
    }));

    const recentProbes = rows.slice(-40).reverse();
    const devices = conn.prepare('SELECT * FROM devices ORDER BY last_seen DESC').all();

    res.json({
      range: rangeKey,
      slaTargets: { uptimePct: slaUptime, latencyMs: slaLatency },
      summary,
      timeSeries,
      endpoints,
      recentProbes,
      devices,
      dbStats: getDbStats()
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Trigger immediate central probe
router.post('/probe/run', async (req, res) => {
  try {
    const results = await runCentralProbeCycle();
    res.json({ ok: true, count: results.length, probes: results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Ingest telemetry from Mobile or Laptop client
router.post('/telemetry', (req, res) => {
  try {
    const {
      source_id,
      source_name,
      device_type,
      os_browser,
      network_type,
      effective_type,
      client_downlink_mbps,
      client_rtt_ms,
      probes
    } = req.body || {};

    if (!source_id || !Array.isArray(probes) || probes.length === 0) {
      return res.status(400).json({ error: 'source_id and non-empty probes array are required' });
    }

    const now = Date.now();
    const normalized = probes.map((p) => {
      const success = Boolean(p.success);
      const totalMs = p.total_ms != null ? Number(p.total_ms) : null;
      const jitterMs = p.jitter_ms != null ? Number(p.jitter_ms) : 0;
      const { score, label } = computeQualityScore({
        success,
        totalMs: totalMs ?? 9999,
        dnsMs: 0,
        tlsMs: 0,
        jitterMs,
        httpStatus: success ? 200 : 0,
        sslValid: true
      });

      return {
        timestamp: p.timestamp || now,
        source_id: String(source_id).slice(0, 64),
        source_name: String(source_name || source_id).slice(0, 100),
        device_type: ['mobile', 'tablet', 'laptop', 'desktop', 'server'].includes(device_type)
          ? device_type
          : 'laptop',
        os_browser: os_browser ? String(os_browser).slice(0, 120) : null,
        network_type: network_type ? String(network_type).slice(0, 32) : null,
        effective_type: effective_type ? String(effective_type).slice(0, 16) : null,
        client_downlink_mbps: client_downlink_mbps != null ? Number(client_downlink_mbps) : null,
        client_rtt_ms: client_rtt_ms != null ? Number(client_rtt_ms) : null,
        service: ['whatsapp', 'facebook', 'gaming'].includes(p.service) ? p.service : 'whatsapp',
        endpoint: String(p.endpoint || 'unknown').slice(0, 120),
        category: String(p.category || 'client-probe').slice(0, 32),
        dns_ms: null,
        tcp_ms: null,
        tls_ms: null,
        ttfb_ms: totalMs,
        total_ms: totalMs,
        jitter_ms: jitterMs,
        packet_loss_pct: success ? 0 : 100,
        throughput_kbps: null,
        http_status: success ? 200 : 0,
        ssl_valid: true,
        ssl_days_remaining: null,
        success,
        quality_score: p.quality_score ?? score,
        status_label: p.status_label || label,
        error_message: p.error_message ? String(p.error_message).slice(0, 240) : null
      };
    });

    insertProbesBatch(normalized);
    notifyListeners('probes', { source: source_id, count: normalized.length, probes: normalized });
    res.json({ ok: true, ingested: normalized.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Analysis & Probable Solutions
router.get('/analysis', (req, res) => {
  try {
    const rangeMs = parseRangeMs(req.query.range || '24h');
    const report = generateAnalysisReport(rangeMs);
    res.json(report);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Export Reports (CSV / JSON)
router.get('/reports/export', (req, res) => {
  try {
    const format = (req.query.format || 'csv').toLowerCase();
    const rangeKey = req.query.range || '24h';
    const serviceFilter = req.query.service || 'all';
    const rangeMs = parseRangeMs(rangeKey);
    const since = Date.now() - rangeMs;

    const conn = getDb();
    let sql = 'SELECT * FROM probes WHERE timestamp >= ?';
    const params = [since];
    if (serviceFilter !== 'all') {
      sql += ' AND service = ?';
      params.push(serviceFilter);
    }
    sql += ' ORDER BY timestamp DESC LIMIT 10000';
    const rows = conn.prepare(sql).all(...params);
    const analysis = generateAnalysisReport(rangeMs);

    if (format === 'json') {
      res.setHeader('Content-Disposition', `attachment; filename="wa-fb-report-${rangeKey}.json"`);
      return res.json({
        exportedAt: new Date().toISOString(),
        range: rangeKey,
        service: serviceFilter,
        analysis,
        probes: rows
      });
    }

    // CSV export
    const headers = [
      'timestamp_iso',
      'source_name',
      'device_type',
      'network_type',
      'effective_type',
      'service',
      'endpoint',
      'category',
      'dns_ms',
      'tcp_ms',
      'tls_ms',
      'ttfb_ms',
      'total_ms',
      'jitter_ms',
      'packet_loss_pct',
      'throughput_kbps',
      'http_status',
      'success',
      'quality_score',
      'status_label',
      'error_message'
    ];

    const escapeCsv = (val) => {
      if (val === null || val === undefined) return '';
      const s = String(val);
      if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
      return s;
    };

    const lines = [headers.join(',')];
    for (const r of rows) {
      const line = [
        new Date(r.timestamp).toISOString(),
        r.source_name,
        r.device_type,
        r.network_type,
        r.effective_type,
        r.service,
        r.endpoint,
        r.category,
        r.dns_ms,
        r.tcp_ms,
        r.tls_ms,
        r.ttfb_ms,
        r.total_ms,
        r.jitter_ms,
        r.packet_loss_pct,
        r.throughput_kbps,
        r.http_status,
        r.success ? 'true' : 'false',
        r.quality_score,
        r.status_label,
        r.error_message
      ].map(escapeCsv);
      lines.push(line.join(','));
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="wa-fb-report-${rangeKey}.csv"`);
    res.send(lines.join('\n'));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Backup & Restore Routes
router.get('/backups', (req, res) => {
  try {
    res.json({ backups: listBackups(), dbStats: getDbStats() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/backups', (req, res) => {
  try {
    const notes = req.body?.notes || 'Manual backup via UI';
    const backup = createBackup('manual', notes);
    res.json({ ok: true, backup });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/backups/:id/download', (req, res) => {
  try {
    const row = getBackupById(Number(req.params.id));
    if (!row) return res.status(404).json({ error: 'Backup not found' });
    const filePath = path.join(BACKUP_DIR, row.filename);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Backup file missing' });
    res.download(filePath, row.filename);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/backups/:id/restore', (req, res) => {
  try {
    const result = restoreBackupById(Number(req.params.id));
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/backups/upload-restore', upload.single('backupFile'), (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No backup file uploaded' });
    }
    const result = restoreFromFile(req.file.path, req.file.originalname || 'uploaded-backup.sqlite');
    try {
      fs.unlinkSync(req.file.path);
    } catch (_) {}
    res.json({ ok: true, ...result });
  } catch (err) {
    if (req.file?.path) {
      try {
        fs.unlinkSync(req.file.path);
      } catch (_) {}
    }
    res.status(400).json({ error: err.message });
  }
});

router.delete('/backups/:id', (req, res) => {
  try {
    const deleted = deleteBackup(Number(req.params.id));
    if (!deleted) return res.status(404).json({ error: 'Backup not found' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Settings & Maintenance
router.get('/settings', (req, res) => {
  res.json(getSettings());
});

router.put('/settings', (req, res) => {
  try {
    const updated = updateSettings(req.body || {});
    startProbeScheduler();
    startBackupScheduler();
    res.json({ ok: true, settings: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/db/prune', (req, res) => {
  try {
    const result = pruneOldData();
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
