'use strict';

/**
 * Embedded TR-069 SQLite3 Micro-ACS lifecycle manager for DOiTWiFi-Node.
 * Runs inside the same single container alongside DOiTWiFi-Node.
 */

const { CONFIG } = require('./config');

let cwmpServer = null;
let nbiServer = null;
let uiServer = null;
let running = false;

function startTr069Servers() {
  if (running) return getTr069Status();
  if (!CONFIG.ENABLED) {
    console.log('[TR-069] Disabled (ENABLE_TR069=false or INFO_SERVER=true)');
    return getTr069Status();
  }

  try {
    const { addLog } = require('./db');
    const { createCwmpServer } = require('./cwmp');
    const { createNbiServer } = require('./nbi');
    const { createUiServer } = require('./view');

    cwmpServer = createCwmpServer();
    nbiServer = createNbiServer();
    uiServer = createUiServer();

    cwmpServer.on('error', (err) => console.error('[TR-069 CWMP ERR]', err.message));
    nbiServer.on('error', (err) => console.error('[TR-069 NBI ERR]', err.message));
    uiServer.on('error', (err) => console.error('[TR-069 UI ERR]', err.message));

    cwmpServer.listen(CONFIG.CWMP_PORT, '0.0.0.0', () =>
      addLog('BOOT', `Embedded CWMP listening on :${CONFIG.CWMP_PORT} (ip=${CONFIG.DETECTED_IP}, db=${CONFIG.DB_PATH})`)
    );
    nbiServer.listen(CONFIG.NBI_PORT, '0.0.0.0', () =>
      addLog('BOOT', `Embedded NBI API listening on :${CONFIG.NBI_PORT}`)
    );
    uiServer.listen(CONFIG.UI_PORT, '0.0.0.0', () =>
      addLog('BOOT', `Embedded Web UI listening on :${CONFIG.UI_PORT}`)
    );
    running = true;
  } catch (err) {
    console.error('[TR-069] Failed to start embedded ACS:', err.message);
    running = false;
  }
  return getTr069Status();
}

function stopTr069Servers() {
  if (cwmpServer) { try { cwmpServer.close(); } catch (_) {} cwmpServer = null; }
  if (nbiServer) { try { nbiServer.close(); } catch (_) {} nbiServer = null; }
  if (uiServer) { try { uiServer.close(); } catch (_) {} uiServer = null; }
  running = false;
}

function getTr069Status() {
  return {
    enabled: CONFIG.ENABLED,
    running,
    ip: CONFIG.DETECTED_IP,
    db: CONFIG.DB_PATH,
    cwmp_port: CONFIG.CWMP_PORT,
    nbi_port: CONFIG.NBI_PORT,
    ui_port: CONFIG.UI_PORT,
  };
}

module.exports = {
  startTr069Servers,
  stopTr069Servers,
  getTr069Status,
};
