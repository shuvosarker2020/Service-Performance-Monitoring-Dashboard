const dns = require('node:dns').promises;
const net = require('node:net');
const tls = require('node:tls');
const https = require('node:https');
const os = require('node:os');
const { insertProbesBatch, getSettings } = require('../db/database');

const TARGETS = [
  // WhatsApp Service Endpoints
  { service: 'whatsapp', host: 'web.whatsapp.com', path: '/', category: 'web' },
  { service: 'whatsapp', host: 'www.whatsapp.com', path: '/', category: 'web' },
  { service: 'whatsapp', host: 'static.whatsapp.net', path: '/', category: 'cdn' },
  { service: 'whatsapp', host: 'graph.facebook.com', path: '/v19.0/', category: 'api' },

  // Facebook Service Endpoints
  { service: 'facebook', host: 'www.facebook.com', path: '/', category: 'web' },
  { service: 'facebook', host: 'm.facebook.com', path: '/', category: 'mobile-web' },
  { service: 'facebook', host: 'static.xx.fbcdn.net', path: '/', category: 'cdn' },
  { service: 'facebook', host: 'connect.facebook.net', path: '/en_US/sdk.js', category: 'sdk' },

  // Gaming Service Endpoints (PUBG Mobile, Free Fire, Valorant/Riot, Steam, Epic/Fortnite, Roblox)
  { service: 'gaming', host: 'www.pubgmobile.com', path: '/', category: 'game-pubgm' },
  { service: 'gaming', host: 'ff.garena.com', path: '/', category: 'game-freefire' },
  { service: 'gaming', host: 'auth.riotgames.com', path: '/', category: 'game-valorant' },
  { service: 'gaming', host: 'api.steampowered.com', path: '/', category: 'game-steam' },
  { service: 'gaming', host: 'status.epicgames.com', path: '/api/v2/status.json', category: 'game-epic' },
  { service: 'gaming', host: 'www.roblox.com', path: '/', category: 'game-roblox' }
];

const lastTotalMsByEndpoint = new Map();
let probeTimer = null;
let isRunning = false;
const listeners = new Set();

function onProbeBatch(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notifyListeners(event, payload) {
  for (const fn of listeners) {
    try {
      fn(event, payload);
    } catch (_) {}
  }
}

function msSince(startNs) {
  return Number(process.hrtime.bigint() - startNs) / 1e6;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function computeQualityScore({ success, totalMs, dnsMs, tlsMs, jitterMs, httpStatus, sslValid }) {
  if (!success) return { score: 0, label: 'Critical' };

  let score = 100;
  // Latency penalty
  if (totalMs > 150) {
    score -= Math.min(40, (totalMs - 150) / 25);
  }
  // DNS penalty
  if (dnsMs > 50) {
    score -= Math.min(15, (dnsMs - 50) / 15);
  }
  // TLS penalty
  if (tlsMs > 120) {
    score -= Math.min(15, (tlsMs - 120) / 20);
  }
  // Jitter penalty (critical for WhatsApp calls & FB Live)
  if (jitterMs > 20) {
    score -= Math.min(20, (jitterMs - 20) / 5);
  }
  // HTTP 5xx penalty
  if (httpStatus >= 500) {
    score -= 35;
  }
  // SSL penalty
  if (sslValid === false) {
    score -= 25;
  }

  score = Math.max(5, Math.min(100, Math.round(score)));
  let label = 'Excellent';
  if (score < 25) label = 'Critical';
  else if (score < 50) label = 'Poor';
  else if (score < 75) label = 'Degraded';
  else if (score < 90) label = 'Good';

  return { score, label };
}

async function probeEndpoint(target, timeoutMs = 8000) {
  const timestamp = Date.now();
  const key = `${target.service}:${target.host}`;
  let dnsMs = null;
  let tcpMs = null;
  let tlsMs = null;
  let ttfbMs = null;
  let totalMs = null;
  let httpStatus = null;
  let sslValid = true;
  let sslDaysRemaining = null;
  let throughputKbps = null;
  let errorMessage = null;
  let success = false;

  try {
    // 1. DNS Lookup
    const dnsStart = process.hrtime.bigint();
    const { address } = await dns.lookup(target.host, { family: 4 });
    dnsMs = round2(msSince(dnsStart));

    // 2. TCP + TLS + HTTP Request using custom socket timing
    const result = await new Promise((resolve, reject) => {
      const reqStart = process.hrtime.bigint();
      let tcpDoneAt = null;
      let tlsDoneAt = null;
      let ttfbAt = null;
      let byteCount = 0;

      const socket = net.connect({ host: address, port: 443, timeout: timeoutMs });

      socket.on('timeout', () => {
        socket.destroy();
        reject(new Error('TCP connection timeout'));
      });

      socket.on('error', (err) => {
        reject(err);
      });

      socket.on('connect', () => {
        tcpDoneAt = msSince(reqStart);
        const tlsSocket = tls.connect({
          socket,
          servername: target.host,
          rejectUnauthorized: false
        });

        tlsSocket.on('timeout', () => {
          tlsSocket.destroy();
          reject(new Error('TLS handshake timeout'));
        });

        tlsSocket.on('error', (err) => {
          reject(err);
        });

        tlsSocket.on('secureConnect', () => {
          tlsDoneAt = msSince(reqStart) - tcpDoneAt;
          sslValid = tlsSocket.authorized;
          try {
            const cert = tlsSocket.getPeerCertificate();
            if (cert && cert.valid_to) {
              const expMs = new Date(cert.valid_to).getTime();
              sslDaysRemaining = Math.floor((expMs - Date.now()) / (1000 * 60 * 60 * 24));
            }
          } catch (_) {}

          const req = https.request(
            {
              hostname: target.host,
              port: 443,
              path: target.path,
              method: 'GET',
              createConnection: () => tlsSocket,
              headers: {
                'User-Agent': 'WhatsApp-FB-PerfMonitor/1.0',
                'Accept': '*/*',
                'Connection': 'close'
              },
              timeout: timeoutMs
            },
            (res) => {
              ttfbAt = msSince(reqStart);
              httpStatus = res.statusCode;
              res.on('data', (chunk) => {
                byteCount += chunk.length;
                // Cap read at 64KB to stay lightweight during continuous monitoring
                if (byteCount >= 65536) {
                  res.destroy();
                }
              });
              res.on('end', () => {
                const total = msSince(reqStart);
                resolve({
                  tcpDoneAt,
                  tlsDoneAt,
                  ttfbAt,
                  total,
                  byteCount
                });
              });
              res.on('close', () => {
                const total = msSince(reqStart);
                resolve({
                  tcpDoneAt,
                  tlsDoneAt,
                  ttfbAt,
                  total,
                  byteCount
                });
              });
            }
          );

          req.on('error', (err) => reject(err));
          req.on('timeout', () => {
            req.destroy();
            reject(new Error('HTTP request timeout'));
          });
          req.end();
        });
      });
    });

    tcpMs = round2(result.tcpDoneAt);
    tlsMs = round2(result.tlsDoneAt);
    ttfbMs = round2(result.ttfbAt);
    totalMs = round2(dnsMs + result.total);

    const transferSec = Math.max(0.001, (result.total - result.ttfbAt) / 1000);
    throughputKbps = result.byteCount > 0 ? round2((result.byteCount * 8) / 1000 / transferSec) : 0;
    success = httpStatus !== null && httpStatus < 500;
  } catch (err) {
    errorMessage = err.message || 'Probe failed';
    success = false;
  }

  const prevTotal = lastTotalMsByEndpoint.get(key);
  let jitterMs = 0;
  if (success && prevTotal !== undefined && totalMs !== null) {
    jitterMs = round2(Math.abs(totalMs - prevTotal));
  }
  if (success && totalMs !== null) {
    lastTotalMsByEndpoint.set(key, totalMs);
  }

  const { score, label } = computeQualityScore({
    success,
    totalMs: totalMs ?? 9999,
    dnsMs: dnsMs ?? 0,
    tlsMs: tlsMs ?? 0,
    jitterMs,
    httpStatus,
    sslValid
  });

  return {
    timestamp,
    source_id: 'central-server',
    source_name: `Central Server (${os.hostname()})`,
    device_type: 'server',
    os_browser: `Node.js ${process.version} / ${os.platform()}`,
    network_type: 'ethernet',
    effective_type: '4g',
    client_downlink_mbps: null,
    client_rtt_ms: null,
    service: target.service,
    endpoint: target.host,
    category: target.category,
    dns_ms: dnsMs,
    tcp_ms: tcpMs,
    tls_ms: tlsMs,
    ttfb_ms: ttfbMs,
    total_ms: totalMs,
    jitter_ms: jitterMs,
    packet_loss_pct: success ? 0 : 100,
    throughput_kbps: throughputKbps,
    http_status: httpStatus,
    ssl_valid: sslValid,
    ssl_days_remaining: sslDaysRemaining,
    success,
    quality_score: score,
    status_label: label,
    error_message: errorMessage
  };
}

async function runCentralProbeCycle() {
  if (isRunning) return [];
  isRunning = true;
  try {
    const results = await Promise.all(TARGETS.map((t) => probeEndpoint(t)));
    insertProbesBatch(results);
    notifyListeners('probes', { source: 'central-server', count: results.length, probes: results });
    return results;
  } finally {
    isRunning = false;
  }
}

function startProbeScheduler() {
  stopProbeScheduler();
  const settings = getSettings();
  const intervalSec = Math.max(10, parseInt(settings.probe_interval_sec, 10) || 30);

  // Run initial probe immediately on startup
  runCentralProbeCycle().catch((err) => console.error('Initial probe error:', err.message));

  probeTimer = setInterval(() => {
    runCentralProbeCycle().catch((err) => console.error('Scheduled probe error:', err.message));
  }, intervalSec * 1000);

  if (probeTimer.unref) probeTimer.unref();
}

function stopProbeScheduler() {
  if (probeTimer) {
    clearInterval(probeTimer);
    probeTimer = null;
  }
}

module.exports = {
  TARGETS,
  computeQualityScore,
  runCentralProbeCycle,
  startProbeScheduler,
  stopProbeScheduler,
  onProbeBatch,
  notifyListeners
};
