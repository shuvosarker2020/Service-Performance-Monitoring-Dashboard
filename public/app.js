const state = {
  view: 'dashboard',
  range: '24h',
  service: 'all',
  clientTelemetry: true,
  latencyChart: null,
  qualityChart: null,
  pendingRestoreId: null,
  sourceId: null,
  deviceInfo: null
};

// Register Service Worker for Mobile/Desktop PWA
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

function getOrCreateDeviceInfo() {
  let sourceId = localStorage.getItem('waf_source_id');
  const ua = navigator.userAgent;
  let deviceType = 'laptop';
  if (/Mobi|Android|iPhone/i.test(ua)) deviceType = 'mobile';
  else if (/iPad|Tablet/i.test(ua)) deviceType = 'tablet';

  if (!sourceId) {
    sourceId = `${deviceType}-${Math.random().toString(36).slice(2, 8)}`;
    localStorage.setItem('waf_source_id', sourceId);
  }

  const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  const osBrowser = `${navigator.platform || 'Web'} / ${ua.includes('Chrome') ? 'Chrome' : ua.includes('Safari') ? 'Safari' : ua.includes('Firefox') ? 'Firefox' : 'Browser'}`;

  state.sourceId = sourceId;
  state.deviceInfo = {
    source_id: sourceId,
    source_name: `${deviceType === 'mobile' ? 'Mobile' : 'Laptop/Web'} (${sourceId.slice(-6)})`,
    device_type: deviceType,
    os_browser: osBrowser,
    network_type: conn?.type || (deviceType === 'mobile' ? 'cellular' : 'wifi'),
    effective_type: conn?.effectiveType || '4g',
    client_downlink_mbps: conn?.downlink ?? null,
    client_rtt_ms: conn?.rtt ?? null
  };

  const badge = document.getElementById('myDeviceBadge');
  if (badge) {
    badge.textContent = `${deviceType.toUpperCase()} • ${state.deviceInfo.effective_type} • ${sourceId.slice(-6)}`;
  }
}

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 3200);
}

function fmtBytes(bytes) {
  if (!bytes) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${(bytes / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`;
}

function fmtTime(ts) {
  if (!ts) return '--';
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function fmtDateTime(ts) {
  if (!ts) return '--';
  return new Date(ts).toLocaleString();
}

// Navigation switching
function switchView(viewName) {
  state.view = viewName;
  document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
  const target = document.getElementById(`view-${viewName}`);
  if (target) target.classList.add('active');

  document.querySelectorAll('[data-view]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });

  const titles = {
    dashboard: 'Service Performance Monitoring Dashboard',
    analysis: 'Analysis & Probable Solutions',
    history: 'Historical Performance & Devices',
    reports: 'SLA Reports & Export',
    backups: 'Database & Graphical Backup/Restore'
  };
  document.getElementById('pageTitle').textContent = titles[viewName] || 'Monitor';

  if (viewName === 'analysis') loadAnalysis();
  if (viewName === 'reports') loadReportPreview();
  if (viewName === 'backups') loadBackupsAndSettings();
}

// Active Client-Side Probe (runs from Laptop or Mobile and reports to Central Server)
const CLIENT_TARGETS = [
  { service: 'whatsapp', endpoint: 'web.whatsapp.com', url: 'https://web.whatsapp.com/favicon.ico', category: 'client-web' },
  { service: 'whatsapp', endpoint: 'static.whatsapp.net', url: 'https://static.whatsapp.net/rsrc.php/v3/yz/r/ujTY9i_Jhs1.png', category: 'client-cdn' },
  { service: 'facebook', endpoint: 'www.facebook.com', url: 'https://www.facebook.com/favicon.ico', category: 'client-web' },
  { service: 'facebook', endpoint: 'static.xx.fbcdn.net', url: 'https://static.xx.fbcdn.net/rsrc.php/yD/r/d4ZIVX-5C-b.ico', category: 'client-cdn' },
  { service: 'gaming', endpoint: 'www.pubgmobile.com', url: 'https://www.pubgmobile.com/favicon.ico', category: 'client-game' },
  { service: 'gaming', endpoint: 'store.steampowered.com', url: 'https://store.steampowered.com/favicon.ico', category: 'client-game' },
  { service: 'gaming', endpoint: 'www.roblox.com', url: 'https://www.roblox.com/favicon.ico', category: 'client-game' }
];

async function runClientTelemetryProbe() {
  if (!state.clientTelemetry) return;
  getOrCreateDeviceInfo();

  const probes = [];
  for (const t of CLIENT_TARGETS) {
    const start = performance.now();
    let success = false;
    let errorMessage = null;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 7000);
      await fetch(`${t.url}?_=${Date.now()}`, { mode: 'no-cors', cache: 'no-store', signal: controller.signal });
      clearTimeout(timer);
      success = true;
    } catch (err) {
      errorMessage = err.name === 'AbortError' ? 'Client probe timeout' : err.message;
    }
    const totalMs = Math.round((performance.now() - start) * 100) / 100;
    probes.push({
      timestamp: Date.now(),
      service: t.service,
      endpoint: t.endpoint,
      category: t.category,
      total_ms: success ? totalMs : null,
      jitter_ms: 0,
      success,
      error_message: errorMessage
    });
  }

  try {
    await fetch('/api/telemetry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...state.deviceInfo, probes })
    });
  } catch (_) {}
}

// Dashboard Load & Rendering
async function loadDashboard() {
  try {
    const res = await fetch(`/api/dashboard?range=${state.range}&service=${state.service}`);
    const data = await res.json();

    renderSlaCard('wa', data.summary.whatsapp);
    renderSlaCard('fb', data.summary.facebook);
    if (data.summary.gaming) renderSlaCard('gm', data.summary.gaming);
    renderCharts(data.timeSeries);
    renderRecentProbes(data.recentProbes);
    renderEndpoints(data.endpoints);
    renderDevices(data.devices);

    document.getElementById('lastUpdatedText').textContent = `Last updated: ${fmtTime(Date.now())} • ${data.dbStats.totalProbes} total records`;
  } catch (err) {
    console.error('Dashboard load error:', err);
  }
}

function renderSlaCard(prefix, s) {
  const ring = document.getElementById(`${prefix}ScoreRing`);
  const badge = document.getElementById(`${prefix}SlaBadge`);
  ring.textContent = Math.round(s.avgQualityScore || 0);
  ring.style.borderColor = s.avgQualityScore >= 85 ? 'var(--ok)' : s.avgQualityScore >= 60 ? 'var(--warn)' : 'var(--crit)';

  badge.textContent = s.slaStatus.toUpperCase();
  badge.className = `status-pill status-${s.slaStatus}`;

  document.getElementById(`${prefix}Avail`).textContent = `${s.availabilityPct}%`;
  document.getElementById(`${prefix}Latency`).textContent = `${s.avgTotalMs} ms`;
  document.getElementById(`${prefix}P95`).textContent = `${s.p95TotalMs} ms`;
  document.getElementById(`${prefix}JitterLoss`).textContent = `${s.avgJitterMs}ms / ${s.avgLossPct}%`;
  document.getElementById(`${prefix}Submetrics`).textContent =
    `DNS: ${s.avgDnsMs}ms | TCP: ${s.avgTcpMs}ms | TLS: ${s.avgTlsMs}ms | TTFB: ${s.avgTtfbMs}ms`;
}

function renderCharts(series) {
  if (typeof Chart === 'undefined') return;

  const labels = series.map((pt) => fmtTime(pt.timestamp));
  const waLat = series.map((pt) => pt.whatsapp_ms);
  const fbLat = series.map((pt) => pt.facebook_ms);
  const gmLat = series.map((pt) => pt.gaming_ms);
  const waScore = series.map((pt) => pt.whatsapp_score);
  const fbScore = series.map((pt) => pt.facebook_score);
  const gmScore = series.map((pt) => pt.gaming_score);
  const jitter = series.map((pt) => pt.jitter_ms);

  const commonOpts = {
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: 'index', intersect: false },
    plugins: { legend: { labels: { color: '#cbd5e1', boxWidth: 12 } } },
    scales: {
      x: { ticks: { color: '#94a3b8', maxTicksLimit: 8 }, grid: { color: 'rgba(148,163,184,0.08)' } },
      y: { ticks: { color: '#94a3b8' }, grid: { color: 'rgba(148,163,184,0.1)' } }
    }
  };

  const latCtx = document.getElementById('latencyChart').getContext('2d');
  if (state.latencyChart) state.latencyChart.destroy();
  state.latencyChart = new Chart(latCtx, {
    type: 'line',
    data: {
      labels,
      datasets: [
        { label: 'WhatsApp (ms)', data: waLat, borderColor: '#25d366', backgroundColor: 'rgba(37,211,102,0.12)', tension: 0.3, spanGaps: true },
        { label: 'Facebook (ms)', data: fbLat, borderColor: '#1877f2', backgroundColor: 'rgba(24,119,242,0.12)', tension: 0.3, spanGaps: true },
        { label: 'Gaming (ms)', data: gmLat, borderColor: '#a855f7', backgroundColor: 'rgba(168,85,247,0.12)', tension: 0.3, spanGaps: true }
      ]
    },
    options: commonOpts
  });

  const qualCtx = document.getElementById('qualityChart').getContext('2d');
  if (state.qualityChart) state.qualityChart.destroy();
  state.qualityChart = new Chart(qualCtx, {
    type: 'line',
    data: {
      labels,
      datasets: [
        { label: 'WhatsApp Score', data: waScore, borderColor: '#10b981', tension: 0.3, spanGaps: true },
        { label: 'Facebook Score', data: fbScore, borderColor: '#60a5fa', tension: 0.3, spanGaps: true },
        { label: 'Gaming Score', data: gmScore, borderColor: '#c084fc', tension: 0.3, spanGaps: true },
        { label: 'Avg Jitter (ms)', data: jitter, borderColor: '#f59e0b', borderDash: [4, 4], tension: 0.3, spanGaps: true }
      ]
    },
    options: commonOpts
  });
}

function serviceBadgeClass(service) {
  if (service === 'whatsapp') return 'wa-badge';
  if (service === 'facebook') return 'fb-badge';
  return 'gm-badge';
}

function renderRecentProbes(probes) {
  document.getElementById('probeCountText').textContent = `${probes.length} latest samples`;
  const tbody = document.getElementById('recentProbesBody');
  tbody.innerHTML = probes
    .map(
      (p) => `
    <tr>
      <td>${fmtTime(p.timestamp)}</td>
      <td>${p.device_type === 'mobile' ? '📱' : p.device_type === 'server' ? '🖥️' : '💻'} ${p.source_name}</td>
      <td><span class="badge ${serviceBadgeClass(p.service)}">${p.service}</span></td>
      <td>${p.endpoint}</td>
      <td>${p.dns_ms ?? '-'} / ${p.tls_ms ?? '-'} / <strong>${p.total_ms ?? 'FAIL'} ms</strong></td>
      <td>${p.jitter_ms ?? 0} ms</td>
      <td><span class="status-pill status-${p.status_label}">${p.quality_score} (${p.status_label})</span></td>
    </tr>`
    )
    .join('');
}

function renderEndpoints(endpoints) {
  const tbody = document.getElementById('endpointsBody');
  tbody.innerHTML = endpoints
    .map(
      (e) => `
    <tr>
      <td><span class="badge ${serviceBadgeClass(e.service)}">${e.service}</span></td>
      <td><strong>${e.endpoint}</strong></td>
      <td>${e.category}</td>
      <td>${e.samples}</td>
      <td>${e.availabilityPct}%</td>
      <td>${e.avgTotalMs} ms</td>
      <td>${e.avgDnsMs} / ${e.avgTlsMs} ms</td>
      <td>${e.sslDaysRemaining != null ? `${e.sslDaysRemaining}d` : 'N/A'}</td>
      <td><span class="status-pill status-${e.latestStatus}">${e.avgScore}</span></td>
    </tr>`
    )
    .join('');
}

function renderDevices(devices) {
  const grid = document.getElementById('devicesGrid');
  grid.innerHTML = devices
    .map(
      (d) => `
    <div class="device-card">
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <strong>${d.device_type === 'mobile' ? '📱' : d.device_type === 'server' ? '🖥️' : '💻'} ${d.source_name}</strong>
        <span class="status-pill">${d.device_type}</span>
      </div>
      <div class="muted-text">${d.os_browser || 'Unknown OS'}</div>
      <div class="muted-text">Network: ${d.network_type || '-'} (${d.effective_type || '-'})</div>
      <div style="margin-top:6px;display:flex;justify-content:space-between;font-size:0.84rem;">
        <span>Reports: <strong>${d.total_reports}</strong></span>
        <span>Avg Score: <strong>${d.avg_quality_score}</strong></span>
      </div>
      <div class="muted-text">Last seen: ${fmtTime(d.last_seen)}</div>
    </div>`
    )
    .join('');
}

// Analysis & Probable Solutions
async function loadAnalysis() {
  const res = await fetch(`/api/analysis?range=${state.range}`);
  const data = await res.json();

  const badge = document.getElementById('overallAnalysisBadge');
  badge.textContent = data.overallStatus.toUpperCase();
  badge.className = `status-pill status-${data.overallStatus}`;

  document.getElementById('findingsContainer').innerHTML = data.findings
    .map(
      (f) => `
    <div class="finding-item ${f.severity}">
      <strong>[${f.area}] ${f.title}</strong>
      <div class="muted-text" style="margin-top:4px;">${f.detail}</div>
    </div>`
    )
    .join('');

  document.getElementById('solutionsContainer').innerHTML = data.probableSolutions
    .map(
      (s) => `
    <div class="solution-card">
      <span class="status-pill status-${s.priority === 'critical' ? 'critical' : s.priority === 'high' ? 'warning' : 'healthy'}">
        Priority: ${s.priority.toUpperCase()} • ${s.category}
      </span>
      <h4>${s.issue}</h4>
      <ul>${s.actions.map((a) => `<li>${a}</li>`).join('')}</ul>
    </div>`
    )
    .join('');

  document.getElementById('incidentsBody').innerHTML = data.incidents.length
    ? data.incidents
        .map(
          (inc) => `
      <tr>
        <td>${fmtDateTime(inc.started_at)}</td>
        <td>${inc.service}</td>
        <td><span class="status-pill status-${inc.severity}">${inc.severity}</span></td>
        <td>${inc.title}</td>
        <td>${inc.status}</td>
      </tr>`
        )
        .join('')
    : '<tr><td colspan="5" class="muted-text">No incidents recorded.</td></tr>';
}

// Reports
async function loadReportPreview() {
  const res = await fetch(`/api/analysis?range=${state.range}`);
  const data = await res.json();
  document.getElementById('reportMetaText').textContent =
    `Generated: ${fmtDateTime(data.generatedAt)} | Window: ${state.range} | SLA Target: ${data.slaTargets.uptimePct}% uptime, <${data.slaTargets.latencyMs}ms`;

  const wa = data.services.whatsapp;
  const fb = data.services.facebook;
  const gm = data.services.gaming || { availabilityPct: 100, slaStatus: 'no-data', avgTotalMs: 0, p95TotalMs: 0, avgDnsMs: 0, avgTlsMs: 0, avgJitterMs: 0, avgQualityScore: 100 };
  document.getElementById('reportSummaryHtml').innerHTML = `
    <div class="sla-grid">
      <div class="card">
        <h3>WhatsApp Service Level</h3>
        <p>Availability: <strong>${wa.availabilityPct}%</strong> (${wa.slaStatus})</p>
        <p>Avg / P95 Latency: <strong>${wa.avgTotalMs} ms / ${wa.p95TotalMs} ms</strong></p>
        <p>DNS: ${wa.avgDnsMs}ms | TLS: ${wa.avgTlsMs}ms | Jitter: ${wa.avgJitterMs}ms | Quality Score: <strong>${wa.avgQualityScore}</strong></p>
      </div>
      <div class="card">
        <h3>Facebook Service Level</h3>
        <p>Availability: <strong>${fb.availabilityPct}%</strong> (${fb.slaStatus})</p>
        <p>Avg / P95 Latency: <strong>${fb.avgTotalMs} ms / ${fb.p95TotalMs} ms</strong></p>
        <p>DNS: ${fb.avgDnsMs}ms | TLS: ${fb.avgTlsMs}ms | Jitter: ${fb.avgJitterMs}ms | Quality Score: <strong>${fb.avgQualityScore}</strong></p>
      </div>
      <div class="card">
        <h3>Gaming Service Level</h3>
        <p>Availability: <strong>${gm.availabilityPct}%</strong> (${gm.slaStatus})</p>
        <p>Avg / P95 Ping: <strong>${gm.avgTotalMs} ms / ${gm.p95TotalMs} ms</strong></p>
        <p>DNS: ${gm.avgDnsMs}ms | TLS: ${gm.avgTlsMs}ms | Jitter: ${gm.avgJitterMs}ms | Quality Score: <strong>${gm.avgQualityScore}</strong></p>
      </div>
    </div>
    <h3>Diagnostic Findings & Probable Solutions</h3>
    ${data.probableSolutions
      .map(
        (s) => `<div style="margin-bottom:12px;"><strong>${s.category}: ${s.issue}</strong><ul>${s.actions.map((a) => `<li>${a}</li>`).join('')}</ul></div>`
      )
      .join('')}
  `;
}

// Backups & Settings
async function loadBackupsAndSettings() {
  const [bRes, sRes] = await Promise.all([fetch('/api/backups'), fetch('/api/settings')]);
  const bData = await bRes.json();
  const sData = await sRes.json();

  const db = bData.dbStats;
  document.getElementById('dbEngineVal').textContent = `SQLite (${db.journalMode.toUpperCase()})`;
  document.getElementById('dbSizeVal').textContent = `${fmtBytes(db.dbSizeBytes)} / ${fmtBytes(db.walSizeBytes)}`;
  document.getElementById('dbProbesVal').textContent = db.totalProbes.toLocaleString();
  document.getElementById('dbDevicesVal').textContent = db.deviceCount;

  document.getElementById('setRegionProfile').value = sData.region_profile || 'bangladesh';
  document.getElementById('setProbeInterval').value = sData.probe_interval_sec;
  document.getElementById('setSlaLatency').value = sData.sla_latency_target_ms;
  document.getElementById('setBackupEnabled').value = sData.backup_enabled;
  document.getElementById('setBackupHours').value = sData.backup_interval_hours;
  document.getElementById('setBackupMaxKeep').value = sData.backup_max_keep;
  document.getElementById('setRetentionDays').value = sData.retention_days;

  const tbody = document.getElementById('backupsBody');
  tbody.innerHTML = bData.backups.length
    ? bData.backups
        .map(
          (b) => `
      <tr>
        <td>${fmtDateTime(b.created_at)}</td>
        <td><code>${b.filename}</code></td>
        <td><span class="status-pill">${b.type}</span></td>
        <td>${fmtBytes(b.size_bytes)}</td>
        <td>${b.probe_count}</td>
        <td>
          <div class="btn-group">
            <a class="btn btn-outline btn-sm" href="/api/backups/${b.id}/download">⬇ Download</a>
            <button class="btn btn-primary btn-sm" onclick="promptRestore(${b.id}, '${b.filename}')">♻ Restore</button>
            <button class="btn btn-danger btn-sm" onclick="deleteBackupItem(${b.id})">🗑</button>
          </div>
        </td>
      </tr>`
        )
        .join('')
    : '<tr><td colspan="6" class="muted-text">No backups yet. Click "Backup Now" to create one.</td></tr>';
}

window.promptRestore = function (id, filename) {
  state.pendingRestoreId = id;
  document.getElementById('restoreModalMsg').textContent =
    `Restore database from "${filename}"? A pre-restore safety snapshot of current data will be created automatically.`;
  document.getElementById('restoreModal').classList.remove('hidden');
};

window.deleteBackupItem = async function (id) {
  if (!confirm('Delete this backup file permanently?')) return;
  await fetch(`/api/backups/${id}`, { method: 'DELETE' });
  showToast('Backup deleted');
  loadBackupsAndSettings();
};

// SSE Live Stream
function connectSSE() {
  const pillText = document.getElementById('sseStatusText');
  const evtSource = new EventSource('/api/stream');
  evtSource.addEventListener('connected', () => {
    pillText.textContent = 'Live Telemetry Active';
  });
  evtSource.addEventListener('probes', () => {
    if (state.view === 'dashboard' || state.view === 'history') {
      loadDashboard();
    }
  });
  evtSource.onerror = () => {
    pillText.textContent = 'Reconnecting...';
  };
}

// Event Listeners
document.addEventListener('DOMContentLoaded', () => {
  getOrCreateDeviceInfo();
  loadDashboard();
  connectSSE();

  // Send client telemetry on startup and every 45s
  setTimeout(runClientTelemetryProbe, 2500);
  setInterval(runClientTelemetryProbe, 45000);

  document.querySelectorAll('[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  document.getElementById('rangeSelect').addEventListener('change', (e) => {
    state.range = e.target.value;
    loadDashboard();
    if (state.view === 'analysis') loadAnalysis();
    if (state.view === 'reports') loadReportPreview();
  });

  document.getElementById('serviceSelect').addEventListener('change', (e) => {
    state.service = e.target.value;
    loadDashboard();
  });

  document.getElementById('clientTelemetryBtn').addEventListener('click', (e) => {
    state.clientTelemetry = !state.clientTelemetry;
    e.target.textContent = `📡 Client Probe: ${state.clientTelemetry ? 'ON' : 'OFF'}`;
    if (state.clientTelemetry) runClientTelemetryProbe();
  });

  document.getElementById('runProbeBtn').addEventListener('click', async () => {
    showToast('Running central & client probes...');
    await Promise.all([
      fetch('/api/probe/run', { method: 'POST' }),
      runClientTelemetryProbe()
    ]);
    await loadDashboard();
    showToast('Probe cycle complete');
  });

  document.getElementById('exportCsvBtn').addEventListener('click', () => {
    window.location.href = `/api/reports/export?format=csv&range=${state.range}&service=${state.service}`;
  });

  document.getElementById('exportJsonBtn').addEventListener('click', () => {
    window.location.href = `/api/reports/export?format=json&range=${state.range}&service=${state.service}`;
  });

  document.getElementById('printReportBtn').addEventListener('click', () => {
    window.print();
  });

  document.getElementById('createBackupBtn').addEventListener('click', async () => {
    const res = await fetch('/api/backups', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notes: 'Manual backup via UI' })
    });
    if (res.ok) {
      showToast('Backup created successfully');
      loadBackupsAndSettings();
    }
  });

  document.getElementById('cancelRestoreBtn').addEventListener('click', () => {
    state.pendingRestoreId = null;
    document.getElementById('restoreModal').classList.add('hidden');
  });

  document.getElementById('confirmRestoreBtn').addEventListener('click', async () => {
    if (!state.pendingRestoreId) return;
    const id = state.pendingRestoreId;
    document.getElementById('restoreModal').classList.add('hidden');
    showToast('Restoring database...');
    const res = await fetch(`/api/backups/${id}/restore`, { method: 'POST' });
    const data = await res.json();
    if (res.ok) {
      showToast(`Restored ${data.restoredProbes} probe records!`);
      loadBackupsAndSettings();
      loadDashboard();
    } else {
      showToast(`Restore failed: ${data.error}`);
    }
  });

  document.getElementById('chooseBackupFileBtn').addEventListener('click', () => {
    document.getElementById('backupFileInput').click();
  });

  document.getElementById('backupFileInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const formData = new FormData();
    formData.append('backupFile', file);
    showToast('Validating & restoring uploaded backup...');
    const res = await fetch('/api/backups/upload-restore', { method: 'POST', body: formData });
    const data = await res.json();
    e.target.value = '';
    if (res.ok) {
      showToast(`Restored ${data.restoredProbes} probes from ${file.name}`);
      loadBackupsAndSettings();
      loadDashboard();
    } else {
      showToast(`Upload restore failed: ${data.error}`);
    }
  });

  document.getElementById('settingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      region_profile: document.getElementById('setRegionProfile').value,
      probe_interval_sec: document.getElementById('setProbeInterval').value,
      sla_latency_target_ms: document.getElementById('setSlaLatency').value,
      backup_enabled: document.getElementById('setBackupEnabled').value,
      backup_interval_hours: document.getElementById('setBackupHours').value,
      backup_max_keep: document.getElementById('setBackupMaxKeep').value,
      retention_days: document.getElementById('setRetentionDays').value
    };
    const res = await fetch('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (res.ok) showToast('Schedule & SLA settings saved');
  });

  document.getElementById('pruneDbBtn').addEventListener('click', async () => {
    const res = await fetch('/api/db/prune', { method: 'POST' });
    const data = await res.json();
    showToast(`Pruned ${data.deletedProbes} old records`);
    loadBackupsAndSettings();
  });
});
