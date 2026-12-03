const { getDb, getSettings } = require('../db/database');

function percentile(sortedArr, p) {
  if (!sortedArr.length) return 0;
  const idx = Math.ceil((p / 100) * sortedArr.length) - 1;
  return sortedArr[Math.max(0, Math.min(sortedArr.length - 1, idx))];
}

function round2(n) {
  return Math.round((n || 0) * 100) / 100;
}

function summarizeService(rows, slaUptimeTarget, slaLatencyTarget) {
  if (!rows.length) {
    return {
      sampleCount: 0,
      availabilityPct: 100,
      avgTotalMs: 0,
      p95TotalMs: 0,
      avgDnsMs: 0,
      avgTcpMs: 0,
      avgTlsMs: 0,
      avgTtfbMs: 0,
      avgJitterMs: 0,
      avgLossPct: 0,
      avgQualityScore: 100,
      slaStatus: 'no-data'
    };
  }

  let successCount = 0;
  const totals = [];
  let sumDns = 0, cntDns = 0;
  let sumTcp = 0, cntTcp = 0;
  let sumTls = 0, cntTls = 0;
  let sumTtfb = 0, cntTtfb = 0;
  let sumJitter = 0, cntJitter = 0;
  let sumLoss = 0;
  let sumScore = 0;

  for (const r of rows) {
    if (r.success) successCount++;
    if (r.total_ms != null) totals.push(r.total_ms);
    if (r.dns_ms != null) { sumDns += r.dns_ms; cntDns++; }
    if (r.tcp_ms != null) { sumTcp += r.tcp_ms; cntTcp++; }
    if (r.tls_ms != null) { sumTls += r.tls_ms; cntTls++; }
    if (r.ttfb_ms != null) { sumTtfb += r.ttfb_ms; cntTtfb++; }
    if (r.jitter_ms != null) { sumJitter += r.jitter_ms; cntJitter++; }
    sumLoss += r.packet_loss_pct || 0;
    sumScore += r.quality_score || 0;
  }

  totals.sort((a, b) => a - b);
  const availabilityPct = round2((successCount / rows.length) * 100);
  const avgTotalMs = totals.length ? round2(totals.reduce((a, b) => a + b, 0) / totals.length) : 0;
  const p95TotalMs = round2(percentile(totals, 95));
  const avgQualityScore = round2(sumScore / rows.length);

  let slaStatus = 'compliant';
  if (availabilityPct < slaUptimeTarget - 1 || avgTotalMs > slaLatencyTarget * 1.5) {
    slaStatus = 'breach';
  } else if (availabilityPct < slaUptimeTarget || avgTotalMs > slaLatencyTarget) {
    slaStatus = 'at-risk';
  }

  return {
    sampleCount: rows.length,
    successCount,
    availabilityPct,
    avgTotalMs,
    p95TotalMs,
    avgDnsMs: cntDns ? round2(sumDns / cntDns) : 0,
    avgTcpMs: cntTcp ? round2(sumTcp / cntTcp) : 0,
    avgTlsMs: cntTls ? round2(sumTls / cntTls) : 0,
    avgTtfbMs: cntTtfb ? round2(sumTtfb / cntTtfb) : 0,
    avgJitterMs: cntJitter ? round2(sumJitter / cntJitter) : 0,
    avgLossPct: round2(sumLoss / rows.length),
    avgQualityScore,
    slaStatus
  };
}

function generateAnalysisReport(rangeMs = 24 * 60 * 60 * 1000) {
  const conn = getDb();
  const settings = getSettings();
  const slaUptimeTarget = parseFloat(settings.sla_uptime_target) || 99.9;
  const slaLatencyTarget = parseFloat(settings.sla_latency_target_ms) || 400;
  const regionProfile = settings.region_profile || 'bangladesh';
  const isBD = regionProfile === 'bangladesh';
  const since = Date.now() - rangeMs;

  const rows = conn
    .prepare('SELECT * FROM probes WHERE timestamp >= ? ORDER BY timestamp DESC')
    .all(since);

  const waRows = rows.filter((r) => r.service === 'whatsapp');
  const fbRows = rows.filter((r) => r.service === 'facebook');
  const gmRows = rows.filter((r) => r.service === 'gaming');

  const waSummary = summarizeService(waRows, slaUptimeTarget, slaLatencyTarget);
  const fbSummary = summarizeService(fbRows, slaUptimeTarget, slaLatencyTarget);
  const gmSummary = summarizeService(gmRows, slaUptimeTarget, slaLatencyTarget);

  const findings = [];
  const probableSolutions = [];

  if (!rows.length) {
    return {
      generatedAt: Date.now(),
      rangeMs,
      slaTargets: { uptimePct: slaUptimeTarget, latencyMs: slaLatencyTarget },
      services: { whatsapp: waSummary, facebook: fbSummary, gaming: gmSummary },
      overallStatus: 'initializing',
      findings: [
        {
          severity: 'info',
          area: 'System',
          title: 'Collecting initial baseline telemetry',
          detail: 'Waiting for probe samples from central server and connected mobile/laptop clients.'
        }
      ],
      probableSolutions: [],
      incidents: []
    };
  }

  // 1. Check DNS Bottleneck
  const dnsValues = rows.filter((r) => r.dns_ms != null).map((r) => r.dns_ms);
  const avgDns = dnsValues.length ? dnsValues.reduce((a, b) => a + b, 0) / dnsValues.length : 0;
  const dnsFailures = rows.filter((r) => r.error_message && /ENOTFOUND|EAI_AGAIN|DNS/i.test(r.error_message)).length;

  if (avgDns > 80 || dnsFailures > 0) {
    findings.push({
      severity: dnsFailures > 0 || avgDns > 180 ? 'critical' : 'warning',
      area: 'DNS Resolution',
      title: `Elevated DNS lookup latency (${round2(avgDns)} ms, ${dnsFailures} failures)`,
      detail: 'Slow or failing DNS resolution delays initial connection setup for WhatsApp Web, media CDN, and Facebook.'
    });
    probableSolutions.push({
      priority: 'high',
      category: 'DNS / Resolver',
      issue: 'Slow or failing DNS resolution to Meta domains',
      actions: [
        'Configure primary/secondary DNS to Cloudflare (1.1.1.1 / 1.0.0.1) or Google (8.8.8.8 / 8.8.4.4).',
        'Enable DNS-over-HTTPS (DoH) or DNS-over-TLS (DoT) on routers and mobile devices to bypass ISP DNS throttling.',
        'Flush local DNS cache on affected laptops (ipconfig /flushdns) and verify local DHCP DNS settings.'
      ]
    });
  }

  // 2. Check TLS / Firewall / Proxy Interference
  const tlsValues = rows.filter((r) => r.tls_ms != null).map((r) => r.tls_ms);
  const avgTls = tlsValues.length ? tlsValues.reduce((a, b) => a + b, 0) / tlsValues.length : 0;
  const sslInvalidCount = rows.filter((r) => r.ssl_valid === 0).length;
  const tlsErrors = rows.filter((r) => r.error_message && /TLS|SSL|ECONNRESET|CERT/i.test(r.error_message)).length;

  if (avgTls > 200 || sslInvalidCount > 0 || tlsErrors > 0) {
    findings.push({
      severity: sslInvalidCount > 0 || tlsErrors > 0 ? 'critical' : 'warning',
      area: 'TLS / Security',
      title: `TLS handshake overhead or certificate anomaly (${round2(avgTls)} ms avg TLS)`,
      detail: `${sslInvalidCount} certificate validation warnings and ${tlsErrors} TLS/connection resets detected.`
    });
    probableSolutions.push({
      priority: 'high',
      category: 'Firewall / Proxy / TLS',
      issue: 'TLS handshake slowdown or SSL inspection interference',
      actions: [
        'Check if a corporate firewall, DPI appliance, or antivirus HTTPS-scanning proxy is intercepting *.whatsapp.net or *.facebook.com.',
        'Whitelist WhatsApp/Facebook domains from SSL decryption (WhatsApp WebSocket & media connections are sensitive to MITM proxies).',
        'Ensure outbound TCP ports 443, 5222, and UDP 3478 (WhatsApp Voice/Video) are permitted without throttling.'
      ]
    });
  }

  // 3. Check CDN & Media Delivery vs Web (with Bangladesh Dhaka Meta Edge vs IIG awareness)
  const cdnRows = rows.filter((r) => r.category === 'cdn' || r.category === 'media');
  const webRows = rows.filter((r) => r.category === 'web');
  const avgCdn = cdnRows.filter((r) => r.total_ms != null).reduce((a, b, _, arr) => a + b.total_ms / arr.length, 0);
  const avgWeb = webRows.filter((r) => r.total_ms != null).reduce((a, b, _, arr) => a + b.total_ms / arr.length, 0);

  if (avgCdn > slaLatencyTarget || (avgWeb > 0 && avgCdn > avgWeb * 1.6 && avgCdn > 250)) {
    findings.push({
      severity: 'warning',
      area: 'CDN & Media Edge',
      title: `Media/CDN endpoints slower than main web (${round2(avgCdn)} ms vs ${round2(avgWeb)} ms)`,
      detail: isBD
        ? 'In Bangladesh, local Meta Edge CDN (fbcdn.net / static.whatsapp.net) should typically respond in 20–120 ms. Elevated latency indicates traffic is bypassing Dhaka Edge PoPs via international IIG/Singapore.'
        : 'Image, voice note, and video loading on WhatsApp & Facebook will experience buffering.'
    });
    probableSolutions.push({
      priority: 'medium',
      category: isBD ? 'BD IIG / Meta Edge Peering' : 'CDN / Peering',
      issue: isBD
        ? 'Traffic bypassing local Bangladesh Meta Edge Cache (routing via Singapore/India)'
        : 'Suboptimal routing to Meta Edge CDN (fbcdn.net / static.whatsapp.net)',
      actions: isBD
        ? [
            'Check if a VPN or Cloudflare WARP is active, which forces Bangladesh traffic out to Singapore/Europe instead of local Dhaka Meta Edge caches.',
            'Verify with your ISP whether their IIG upstream has active local Meta Edge/BDIX peering or is suffering SEA-ME-WE 4/5 submarine cable congestion.',
            'Compare on a secondary BD mobile carrier (GP / Robi / Banglalink) to confirm if the peering issue is ISP-specific.'
          ]
        : [
            'Check if a VPN or tunnel is routing traffic to a distant geographic region, bypassing local Meta Edge PoPs.',
            'Run traceroute/MTR to static.xx.fbcdn.net and static.whatsapp.net to identify ISP peering congestion.',
            'Temporarily test on an alternate ISP or mobile carrier to confirm if ISP-to-Meta peering is saturated.'
          ]
    });
  } else if (isBD && avgWeb > 350 && avgCdn > 0 && avgCdn < 150) {
    findings.push({
      severity: 'warning',
      area: 'BD International IIG Route',
      title: `Local CDN fast (${round2(avgCdn)} ms) but Web/API slow (${round2(avgWeb)} ms)`,
      detail: 'Local Bangladesh Meta Edge cache is healthy, while international IIG transit to Singapore/Meta core is congested (common during 8 PM–12 AM BDT peak hours).'
    });
    probableSolutions.push({
      priority: 'medium',
      category: 'BD International Transit (IIG)',
      issue: 'International gateway (IIG) peak-hour congestion affecting WhatsApp Web & Graph API',
      actions: [
        'Expect slower initial WhatsApp Web / API sync while local cached media stays fast.',
        'Switch to an ISP using redundant ITC (terrestrial India) + SEA-ME-WE 5 paths if evening congestion persists.',
        'Use Cloudflare (1.1.1.1) or Google (8.8.8.8) DoH so DNS resolves to the nearest optimal regional Meta PoP.'
      ]
    });
  }

  // 4. Check Jitter & Packet Loss (Real-Time Voice/Video & Gaming Ping Stability)
  const avgJitter = Math.max(waSummary.avgJitterMs, fbSummary.avgJitterMs, gmSummary.avgJitterMs);
  const avgLoss = Math.max(waSummary.avgLossPct, fbSummary.avgLossPct, gmSummary.avgLossPct);
  if (avgJitter > 25 || avgLoss > 1.5) {
    findings.push({
      severity: avgLoss > 5 || avgJitter > 60 ? 'critical' : 'warning',
      area: 'Real-Time Quality (Calls & Gaming)',
      title: `Elevated jitter (${avgJitter} ms) or probe loss (${avgLoss}%)`,
      detail: 'High jitter and packet loss directly cause WhatsApp call stuttering, FB Live buffering, and Gaming rubber-banding / hit-registration lag.'
    });
    probableSolutions.push({
      priority: 'high',
      category: 'Wi-Fi / QoS / Gaming Ping Stability',
      issue: 'Packet loss or latency jitter affecting real-time calls and online gaming',
      actions: [
        'Switch Wi-Fi clients from congested 2.4 GHz band to 5 GHz / 6 GHz, or use wired Ethernet for PC/console gaming.',
        'Enable QoS / SQM (Smart Queue Management) on the gateway router to eliminate bufferbloat during background uploads.',
        'For Gaming (PUBG Mobile, Free Fire, Valorant, Steam): select Singapore (SEA) or India/Mumbai game servers and pause cloud backups.'
      ]
    });
  }

  // 4b. Gaming-Specific Latency / Routing Check
  if (gmSummary.sampleCount > 0 && gmSummary.avgTotalMs > (isBD ? 220 : 180)) {
    findings.push({
      severity: gmSummary.avgTotalMs > 400 ? 'critical' : 'warning',
      area: 'Gaming Server Latency',
      title: `Elevated Gaming endpoint latency (${gmSummary.avgTotalMs} ms avg, ${gmSummary.p95TotalMs} ms P95)`,
      detail: isBD
        ? 'In Bangladesh, optimal Singapore/SEA game server routing should stay below 80–180 ms. High latency indicates suboptimal IIG routing or mobile 4G congestion.'
        : 'High ping to game auth/CDN servers degrades matchmaking and in-game responsiveness.'
    });
    probableSolutions.push({
      priority: 'high',
      category: isBD ? 'BD Gaming Routing (SEA / Singapore)' : 'Gaming Network Optimization',
      issue: 'High ping to PUBG Mobile, Free Fire, Valorant, Steam, or Roblox servers',
      actions: isBD
        ? [
            'Verify your ISP routes Singapore game servers directly via SEA-ME-WE 4/5 instead of Europe/US detour.',
            'Test with a gaming-optimized DNS (1.1.1.1 / 8.8.8.8) or a low-latency Singapore GPN/ExitLag route if ISP peering is congested.',
            'On mobile data (GP / Robi / Banglalink), lock LTE/4G mode and avoid playing during 8 PM–12 AM IIG peak if packet loss spikes.'
          ]
        : [
            'Connect via wired Ethernet or 5 GHz Wi-Fi and close background downloads/streams.',
            'Select the geographically closest game region/shard in-game.',
            'Check router NAT type (enable UPnP or port forwarding) for peer-to-peer and lobby stability.'
          ]
    });
  }

  // 5. Compare Mobile / Laptop client telemetry vs Central Server
  const serverRows = rows.filter((r) => r.device_type === 'server');
  const clientRows = rows.filter((r) => r.device_type !== 'server');
  if (serverRows.length && clientRows.length) {
    const srvAvg = serverRows.filter((r) => r.total_ms != null).reduce((a, b, _, arr) => a + b.total_ms / arr.length, 0);
    const cliAvg = clientRows.filter((r) => r.total_ms != null).reduce((a, b, _, arr) => a + b.total_ms / arr.length, 0);
    if (cliAvg > srvAvg * 1.75 && cliAvg > 300) {
      findings.push({
        severity: 'warning',
        area: 'Client / Last-Mile Network',
        title: `Mobile/Laptop clients experiencing higher latency (${round2(cliAvg)} ms) than Central Server (${round2(srvAvg)} ms)`,
        detail: 'Central server connectivity is healthy; degradation is isolated to client last-mile Wi-Fi or cellular links.'
      });
      probableSolutions.push({
        priority: 'medium',
        category: 'Client / Mobile Link',
        issue: 'Last-mile Wi-Fi or 4G/5G signal degradation on end-user devices',
        actions: [
          'Verify cellular signal strength (RSRP/SINR) or move mobile device closer to Wi-Fi access point.',
          'Disable battery-saver / data-saver modes on mobile devices that throttle background sockets.',
          'Switch between Wi-Fi and Mobile Data to isolate local router vs carrier issues.'
        ]
      });
    }
  }

  // 6. Upstream Outage Check
  if (waSummary.availabilityPct < 90 || fbSummary.availabilityPct < 90) {
    findings.push({
      severity: 'critical',
      area: 'Service Availability',
      title: `SLA Availability Breach (WhatsApp: ${waSummary.availabilityPct}%, Facebook: ${fbSummary.availabilityPct}%)`,
      detail: 'Multiple consecutive probe failures detected across monitored endpoints.'
    });
    probableSolutions.push({
      priority: 'critical',
      category: 'Upstream / ISP Outage',
      issue: 'Major connectivity loss to WhatsApp / Facebook infrastructure',
      actions: [
        'Verify local internet gateway connectivity to non-Meta endpoints (e.g., 1.1.1.1) to rule out total WAN outage.',
        'Check Meta Platform Status (metastatus.com) for confirmed WhatsApp/Facebook service incidents.',
        'Activate backup ISP link or failover communication channels if business-critical.'
      ]
    });
  }

  // Healthy state
  if (findings.length === 0) {
    findings.push({
      severity: 'healthy',
      area: 'Overall Service Level',
      title: 'WhatsApp & Facebook operating within SLA targets',
      detail: `Availability and latency meet configured SLA (${slaUptimeTarget}% uptime, <${slaLatencyTarget} ms latency).`
    });
    probableSolutions.push({
      priority: 'low',
      category: 'Proactive Optimization',
      issue: 'No active bottlenecks detected',
      actions: [
        'Keep scheduled database backups enabled to preserve long-term SLA trend baselines.',
        'Run periodic telemetry from both Mobile and Laptop clients to monitor last-mile Wi-Fi/4G health.'
      ]
    });
  }

  const recentIncidents = conn
    .prepare('SELECT * FROM incidents ORDER BY started_at DESC LIMIT 20')
    .all()
    .map((inc) => ({
      ...inc,
      probable_solutions: JSON.parse(inc.probable_solutions_json || '[]')
    }));

  // Record incident if critical finding exists and no active incident for that service
  const hasCritical = findings.some((f) => f.severity === 'critical');
  const hasWarning = findings.some((f) => f.severity === 'warning');
  const overallStatus = hasCritical ? 'critical' : hasWarning ? 'degraded' : 'healthy';

  if (hasCritical) {
    const activeCount = conn.prepare("SELECT COUNT(*) as cnt FROM incidents WHERE status = 'active'").get().cnt;
    if (activeCount === 0) {
      const topFinding = findings.find((f) => f.severity === 'critical');
      const affectedService = waSummary.slaStatus === 'breach' && fbSummary.slaStatus !== 'breach'
        ? 'whatsapp'
        : fbSummary.slaStatus === 'breach' && waSummary.slaStatus !== 'breach'
          ? 'facebook'
          : 'both';
      conn.prepare(`
        INSERT INTO incidents (started_at, service, severity, title, root_cause, probable_solutions_json, affected_sources, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'active')
      `).run(
        Date.now(),
        affectedService,
        'critical',
        topFinding.title,
        topFinding.detail,
        JSON.stringify(probableSolutions.slice(0, 3)),
        'central-server'
      );
    }
  } else if (!hasWarning) {
    // Auto-resolve active incidents when healthy
    conn.prepare("UPDATE incidents SET status = 'resolved', resolved_at = ? WHERE status = 'active'").run(Date.now());
  }

  return {
    generatedAt: Date.now(),
    rangeMs,
    regionProfile,
    slaTargets: { uptimePct: slaUptimeTarget, latencyMs: slaLatencyTarget },
    services: { whatsapp: waSummary, facebook: fbSummary, gaming: gmSummary },
    overallStatus,
    findings,
    probableSolutions,
    incidents: recentIncidents
  };
}

module.exports = {
  summarizeService,
  generateAnalysisReport
};
