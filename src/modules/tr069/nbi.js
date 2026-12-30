'use strict';

const http = require('node:http');
const { URL } = require('node:url');
const { CONFIG, resolveRequestHost } = require('./config');
const {
  stmts,
  addLog,
  queueProbeTasks,
  getAllSettings,
  saveSettings,
  listVirtualParams,
  createVirtualParam,
  updateVirtualParam,
  deleteVirtualParam,
} = require('./db');
const { getDefaultProbePaths, formatDeviceForNbi } = require('./virtual');
const { triggerConnectionRequest, readBody } = require('./cwmp');

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  });
  res.end(JSON.stringify(data));
}

function checkNbiAuth(req, token) {
  if (!token) return true;
  const auth = req.headers.authorization || '';
  return auth === `Bearer ${token}`;
}

async function parseJsonBody(req) {
  const raw = await readBody(req);
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

function createNbiServer() {
  return http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      });
      return res.end();
    }

    const settings = getAllSettings();
    const publicIpOverride = String(settings.public_ip || '').trim();
    const host = publicIpOverride || resolveRequestHost(req, CONFIG.DETECTED_IP);
    const timeoutSec = Math.max(60, parseInt(settings.online_timeout_sec || CONFIG.ONLINE_TIMEOUT_SEC, 10) || 1800);
    const informInterval = Math.max(30, parseInt(settings.inform_interval || CONFIG.INFORM_INTERVAL, 10) || 300);

    const u = new URL(req.url || '/', `http://${host}:${CONFIG.NBI_PORT}`);
    const pathname = u.pathname.replace(/\/+$/, '') || '/';

    if (pathname === '/health' || pathname === '/info') {
      const devCount = stmts.allDevices.all().length;
      const pend = stmts.countPendingTasks.get()?.cnt || 0;
      return sendJson(res, 200, {
        ok: true,
        service: 'tr069-sqlite-acs',
        engine: 'node:sqlite',
        db: CONFIG.DB_PATH,
        server_ip: host,
        detected_ip: CONFIG.DETECTED_IP,
        cwmp_port: CONFIG.CWMP_PORT,
        nbi_port: CONFIG.NBI_PORT,
        ui_port: CONFIG.UI_PORT,
        cwmp_url: `http://${host}:${CONFIG.CWMP_PORT}`,
        nbi_url: `http://${host}:${CONFIG.NBI_PORT}`,
        ui_url: `http://${host}:${CONFIG.UI_PORT}`,
        devices: devCount,
        pending_tasks: pend,
        online_timeout_sec: timeoutSec,
        inform_interval: informInterval,
      });
    }

    if (!checkNbiAuth(req, settings.nbi_token || CONFIG.NBI_TOKEN)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }

    // -----------------------------------------------------------------------
    // Settings CRUD
    // -----------------------------------------------------------------------
    if (pathname === '/settings') {
      if (req.method === 'GET') {
        return sendJson(res, 200, {
          ...settings,
          detected_ip: CONFIG.DETECTED_IP,
          server_ip: host,
          cwmp_port: CONFIG.CWMP_PORT,
          nbi_port: CONFIG.NBI_PORT,
          ui_port: CONFIG.UI_PORT,
        });
      }
      if (req.method === 'PUT' || req.method === 'POST') {
        let body = {};
        try { body = await parseJsonBody(req); } catch (_) {
          return sendJson(res, 400, { error: 'Invalid JSON' });
        }
        const saved = saveSettings(body);
        addLog('SETTINGS_SAVED', `interval=${saved.inform_interval}s timeout=${saved.online_timeout_sec}s public_ip=${saved.public_ip || 'auto'}`);
        return sendJson(res, 200, { ok: true, settings: saved });
      }
    }

    // -----------------------------------------------------------------------
    // Virtual Parameters CRUD
    // -----------------------------------------------------------------------
    if (pathname === '/virtual-params') {
      if (req.method === 'GET') {
        return sendJson(res, 200, listVirtualParams());
      }
      if (req.method === 'POST') {
        let body = {};
        try { body = await parseJsonBody(req); } catch (_) {
          return sendJson(res, 400, { error: 'Invalid JSON' });
        }
        try {
          const created = createVirtualParam(body);
          addLog('VIRTUAL_ADD', `${created.name} (${created.paths.length} paths)`);
          return sendJson(res, 201, created);
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }
    }

    const vpMatch = pathname.match(/^\/virtual-params\/(\d+)$/);
    if (vpMatch) {
      const vpId = Number(vpMatch[1]);
      if (req.method === 'PUT' || req.method === 'POST') {
        let body = {};
        try { body = await parseJsonBody(req); } catch (_) {
          return sendJson(res, 400, { error: 'Invalid JSON' });
        }
        try {
          const updated = updateVirtualParam(vpId, body);
          addLog('VIRTUAL_EDIT', `${updated.name} (${updated.paths.length} paths)`);
          return sendJson(res, 200, updated);
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }
      if (req.method === 'DELETE') {
        const deleted = deleteVirtualParam(vpId);
        if (!deleted) return sendJson(res, 404, { error: 'Virtual Parameter not found' });
        addLog('VIRTUAL_DEL', deleted.name);
        return sendJson(res, 200, { ok: true, deleted });
      }
    }

    // -----------------------------------------------------------------------
    // Devices / Stats / Logs
    // -----------------------------------------------------------------------
    const vDefs = listVirtualParams();

    if (req.method === 'GET' && pathname === '/devices') {
      const rows = stmts.allDevices.all();
      const q = u.searchParams.get('query');
      const devices = rows.map((r) => formatDeviceForNbi(r, vDefs));
      if (q) {
        try {
          const filter = JSON.parse(q);
          const filtered = devices.filter((d) => {
            for (const [k, v] of Object.entries(filter)) {
              if (typeof v === 'string' && String(d[k] ?? '') !== v) return false;
            }
            return true;
          });
          return sendJson(res, 200, filtered);
        } catch (_) {}
      }
      return sendJson(res, 200, devices);
    }

    if (req.method === 'GET' && pathname === '/stats') {
      const rows = stmts.allDevices.all();
      const nowSec = Math.floor(Date.now() / 1000);
      let online = 0, offline = 0, badRx = 0;
      for (const r of rows) {
        const isOnline = r.last_inform_ts > 0 && (nowSec - r.last_inform_ts) < timeoutSec;
        if (isOnline) online++; else offline++;
        const d = formatDeviceForNbi(r, vDefs);
        const rx = parseFloat(d.VirtualParameters.rx_power?._value);
        if (Number.isFinite(rx) && rx <= -27.0) badRx++;
      }
      return sendJson(res, 200, {
        total: rows.length,
        online,
        offline,
        low_rx: badRx,
        pending_tasks: stmts.countPendingTasks.get()?.cnt || 0,
        inform_interval: informInterval,
        online_timeout_sec: timeoutSec,
        server_ip: host,
      });
    }

    if (req.method === 'GET' && pathname === '/logs') {
      return sendJson(res, 200, stmts.recentLogs.all());
    }

    // /devices/:id and /devices/:id/tasks
    const devMatch = pathname.match(/^\/devices\/([^/]+)(\/tasks)?$/);
    if (devMatch) {
      const devId = decodeURIComponent(devMatch[1]);
      const isTasks = Boolean(devMatch[2]);
      const row = stmts.getDevice.get(devId);

      if (isTasks) {
        if (req.method === 'GET') {
          return sendJson(res, 200, stmts.allTasksForDevice.all(devId));
        }
        if (req.method === 'POST') {
          if (!row) return sendJson(res, 404, { error: 'Device not found' });
          let body = {};
          try { body = await parseJsonBody(req); } catch (_) {
            return sendJson(res, 400, { error: 'Invalid JSON' });
          }
          const taskName = String(body.name || 'refreshObject');
          const nowIso = new Date().toISOString();
          let taskId = 0;

          if (taskName === 'refreshObject' && !body.objectName) {
            const cnt = queueProbeTasks(devId, getDefaultProbePaths(vDefs));
            addLog('TASK_QUEUED', `refreshObject (${cnt} safe probes)`, devId);
          } else if (taskName === 'getParameterValues' && Array.isArray(body.parameterNames) && body.parameterNames.length > 1) {
            const cnt = queueProbeTasks(devId, body.parameterNames);
            addLog('TASK_QUEUED', `getParameterValues (${cnt} safe probes)`, devId);
          } else if (taskName === 'setParameterValues' && Array.isArray(body.parameterValues) && body.parameterValues.length > 1) {
            for (const pv of body.parameterValues) {
              if (!Array.isArray(pv) || pv.length < 2) continue;
              stmts.insertTask.run(
                devId,
                'setParameterValues',
                JSON.stringify({ name: 'setParameterValues', parameterValues: [pv] }),
                'pending',
                nowIso,
                nowIso
              );
            }
            addLog('TASK_QUEUED', `setParameterValues (${body.parameterValues.length} safe steps)`, devId);
          } else {
            const result = stmts.insertTask.run(devId, taskName, JSON.stringify(body), 'pending', nowIso, nowIso);
            taskId = Number(result.lastInsertRowid);
            addLog('TASK_QUEUED', `${taskName} (id=${taskId})`, devId);
          }

          let poked = { ok: false, reason: 'skipped' };
          if (u.searchParams.has('connection_request')) {
            poked = await triggerConnectionRequest(row);
          }
          const code = poked.ok ? 200 : 202;
          return sendJson(res, code, { _id: taskId, name: taskName, device: devId, status: 'pending', connection_request: poked });
        }
      } else {
        if (req.method === 'GET') {
          if (!row) return sendJson(res, 404, { error: 'Device not found' });
          return sendJson(res, 200, formatDeviceForNbi(row, vDefs));
        }
        if (req.method === 'DELETE') {
          if (!row) return sendJson(res, 404, { error: 'Device not found' });
          stmts.deleteDeviceTasks.run(devId);
          stmts.deleteDevice.run(devId);
          addLog('DEVICE_DELETED', 'Removed via NBI', devId);
          return sendJson(res, 200, { ok: true, deleted: devId });
        }
      }
    }

    return sendJson(res, 404, { error: 'Not found' });
  });
}

module.exports = {
  createNbiServer,
};
