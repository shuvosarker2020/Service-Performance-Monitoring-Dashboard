const express = require('express');
const cors = require('cors');
const compression = require('compression');
const path = require('node:path');
const os = require('node:os');

const { initDb } = require('./src/db/database');
const { syncBackupsTableWithDisk, startBackupScheduler } = require('./src/db/backupManager');
const { startProbeScheduler } = require('./src/services/probeEngine');
const apiRouter = require('./src/routes/api');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const HOST = process.env.HOST || '0.0.0.0';

const app = express();
app.use(cors());
app.use(compression());
app.use(express.json({ limit: '5mb' }));

// Static PWA Frontend
app.use(express.static(path.join(__dirname, 'public')));

// API Routes
app.use('/api', apiRouter);

// SPA fallback
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

function getLanUrls(port) {
  const ifaces = os.networkInterfaces();
  const urls = [];
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        urls.push(`http://${iface.address}:${port}`);
      }
    }
  }
  return urls;
}

// Initialize DB, Sync Backups, Start Schedulers
initDb();
syncBackupsTableWithDisk();
startProbeScheduler();
startBackupScheduler();

app.listen(PORT, HOST, () => {
  console.log(`\n=== Service Performance Monitoring Dashboard ===`);
  console.log(`Local Web:   http://localhost:${PORT}`);
  const lanUrls = getLanUrls(PORT);
  for (const url of lanUrls) {
    console.log(`Mobile/LAN:  ${url}`);
  }
  console.log(`===============================================\n`);
});
