'use strict';

/**
 * DOiTWiFi Node.js Server Entrypoint
 * Lightweight zero-bloat HTTP server designed for MikroTik RouterOS Containers.
 */

const http = require('node:http');
const store = require('./lib/db');
const { Router } = require('./lib/http');
const { APP_VERSION, nowIsoWib } = require('./lib/utils');

const { registerAuthRoutes } = require('./modules/auth');
const { registerServiceRoutes } = require('./modules/register');
const { registerShopRoutes } = require('./modules/shop');
const { registerRpcRoutes } = require('./modules/rpc');
const { registerAdminCoreRoutes } = require('./modules/adminCore');
const { registerAdminHotspotRoutes } = require('./modules/adminHotspot');
const { registerAdminClientRoutes } = require('./modules/adminClient');
const { registerAdminPaymentSellerRoutes } = require('./modules/adminPaymentSeller');
const { registerBillingInvoiceRoutes } = require('./modules/billingInvoice');
const { registerNetmapTeknisiRoutes } = require('./modules/netmapTeknisi');
const { registerAdminPhase2Routes } = require('./modules/adminPhase2');
const { registerAdminBackupRoutes } = require('./modules/adminBackup');
const { registerAdminUpdateRoutes } = require('./modules/adminUpdate');
const { registerHotspotConnectorRoutes } = require('./modules/hotspotConnector');
const { registerSellerRoutes } = require('./modules/seller');
const { registerCoffeeRoutes } = require('./modules/coffee');
const { registerBotRoutes, startBotPolling, stopBotPolling, getBotRuntimeStatus } = require('./modules/bot');
const { registerAdminRadiusRoutes } = require('./modules/adminRadius');
const { registerAdminWaGatewayRoutes } = require('./modules/adminWaGateway');
const { startRadiusServers, stopRadiusServers, closeDb: closeRadiusDb, getRadiusStatus } = require('./lib/radiusSqlite');
const { getWaStatus } = require('./lib/waGateway');
const { startTr069Servers, stopTr069Servers, getTr069Status } = require('./modules/tr069');
const { startBackupDaemon, stopBackupDaemon } = require('./lib/backupEngine');
const { startTelegramAutoClean, stopTelegramAutoClean } = require('./lib/telegram');

const PORT = Number(process.env.PORT || 8000);
const HOST = process.env.HOST || '0.0.0.0';

// Initialize SQLite databases (app.sqlite & order.sqlite)
store.init();

const router = new Router();

// Healthcheck endpoint
router.all('/health', (req, res) => {
  const mem = process.memoryUsage();
  res.json({
    ok: true,
    service: 'doitwifi-node',
    version: APP_VERSION,
    node: process.version,
    uptime_s: Math.floor(process.uptime()),
    rss_mb: Number((mem.rss / 1048576).toFixed(1)),
    bot: getBotRuntimeStatus(),
    tr069: getTr069Status(),
    radius: getRadiusStatus(),
    wa_gateway: getWaStatus(),
    time: nowIsoWib(),
  });
});

// Register all Phase 1 + Phase 2 route modules
registerAuthRoutes(router);
registerServiceRoutes(router);
registerShopRoutes(router);
registerRpcRoutes(router);
registerAdminCoreRoutes(router);
registerAdminHotspotRoutes(router);
registerAdminClientRoutes(router);
registerAdminPaymentSellerRoutes(router);
registerBillingInvoiceRoutes(router);
registerNetmapTeknisiRoutes(router);
registerAdminPhase2Routes(router);
registerAdminBackupRoutes(router);
registerAdminUpdateRoutes(router);
registerHotspotConnectorRoutes(router);
registerSellerRoutes(router);
registerCoffeeRoutes(router);
registerBotRoutes(router);
registerAdminRadiusRoutes(router);
registerAdminWaGatewayRoutes(router);

// Periodic 5-minute sweep for expired pending orders
const sweepTimer = setInterval(() => {
  try { store.orderSweepExpired(900); } catch {}
}, 5 * 60 * 1000);
sweepTimer.unref();

const server = http.createServer((req, res) => {
  router.handle(req, res).catch((err) => {
    console.error('[FATAL REQ]', err);
    if (!res.writableEnded) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Internal Server Error');
    }
  });
});

server.listen(PORT, HOST, () => {
  console.log(`[DOiTWiFi-Node v${APP_VERSION}] listening on http://${HOST}:${PORT}`);
  startBotPolling();
  startTr069Servers();
  startRadiusServers();
  if (process.env.INFO_SERVER !== 'true') startBackupDaemon(); // instance info: backup dijalankan hanya oleh server utama
  startTelegramAutoClean();
});

function shutdown(sig) {
  console.log(`[DOiTWiFi-Node] received ${sig}, shutting down...`);
  stopBotPolling();
  stopTr069Servers();
  stopRadiusServers();
  stopBackupDaemon();
  stopTelegramAutoClean();
  clearInterval(sweepTimer);
  server.close(() => {
    closeRadiusDb();
    store.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
