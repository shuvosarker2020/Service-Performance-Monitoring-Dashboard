# Service Performance Monitoring Dashboard

Centralized, mobile- and web-ready (PWA) **Service-Level Performance Monitoring Dashboard** for **WhatsApp**, **Facebook**, and **Gaming** platforms (`PUBG Mobile`, `Free Fire`, `Valorant`, `Steam`, `Epic Games`, `Roblox`), with automated root-cause analysis, probable solutions, historical analytics, and graphical SQLite backup/restore.

## Features
- **Continuous Service-Level Probing:** Measures DNS lookup, TCP handshake, TLS handshake + SSL certificate expiry, TTFB, total latency, jitter, packet/probe loss, throughput, and Quality Score (`0–100`).
- **Multi-Device Telemetry (Mobile & Laptop → Central Server):** Any mobile or laptop browser with **Client Probe: ON** measures real client-side reachability and network metadata (`effectiveType`, `downlink`, `rtt`) and streams it to `POST /api/telemetry`.
- **Bangladesh (`bangladesh`) & Global Region Profiles:** Calibrated diagnostics for local Dhaka Meta Edge caches vs. international IIG/submarine cable routes, ISP DNS/DoH, and mobile carrier congestion.
- **Automated Analysis & Probable Solutions:** Detects DNS, TLS/firewall, CDN/media peering, jitter/bufferbloat, last-mile client, and upstream outages with actionable remediation steps.
- **Optimized SQLite WAL Database + Graphical Backup/Restore:** Uses Node.js built-in `node:sqlite` in `WAL` mode, scheduled `VACUUM INTO` hot backups, one-click restore with pre-restore safety snapshots, and `.sqlite` file upload restore.
- **Reporting:** Live SSE dashboard, historical trends (`15m`–`30d`), and **CSV / JSON / Printable PDF** SLA reports.

## Requirements
- **Node.js `>= 22.5` (tested on `v24.15.0`)** — uses built-in `node:sqlite` (no native C++ build tools required).

## Quick Start (Local or Live Server)
```bash
npm install
npm start
```
The server listens on `0.0.0.0:3000` by default (override with `PORT=8080 HOST=0.0.0.0 npm start`).

## Live Server Hosting Notes
1. **Process Manager (PM2):**
   ```bash
   npm install -g pm2
   PORT=3000 pm2 start server.js --name service-perf-monitor
   pm2 save
   ```
2. **HTTPS Reverse Proxy (Nginx / Caddy):**
   - Put Nginx or Caddy with SSL/TLS in front of port `3000` so Mobile PWA installation (`manifest.json` + `sw.js`) and `EventSource` SSE work seamlessly over HTTPS.
3. **Persistent Storage:**
   - Ensure `data/` (SQLite WAL database) and `backups/` (`.sqlite` snapshots) reside on persistent disk storage.
