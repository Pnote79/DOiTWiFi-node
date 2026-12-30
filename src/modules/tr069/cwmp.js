'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const { CONFIG } = require('./config');
const { stmts, addLog, queueProbeTasks, mergeDeviceParams, getAllSettings, listVirtualParams } = require('./db');
const { tagText, parseParameterList, parseInform, soapEnvelope, buildTaskSoap } = require('./xml');
const { getDefaultProbePaths, firstParam } = require('./virtual');

const sessions = new Map();

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
    }
  }
  return out;
}

function readBody(req, limitBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > limitBytes) {
        req.destroy();
        return reject(new Error('Body too large'));
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function checkBasicAuth(req, user, pass) {
  if (!user) return true;
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Basic ')) return false;
  const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
  const idx = decoded.indexOf(':');
  if (idx < 0) return false;
  return decoded.slice(0, idx) === user && decoded.slice(idx + 1) === pass;
}

function triggerConnectionRequest(deviceRow) {
  return new Promise((resolve) => {
    const rawUrl = deviceRow?.conn_req_url;
    if (!rawUrl) return resolve({ ok: false, reason: 'no_url' });
    let u;
    try { u = new URL(rawUrl); } catch (_) { return resolve({ ok: false, reason: 'bad_url' }); }
    const mod = u.protocol === 'https:' ? require('node:https') : http;
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'GET',
      timeout: 3500,
    }, (res) => {
      res.resume();
      resolve({ ok: res.statusCode >= 200 && res.statusCode < 400, status: res.statusCode });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, reason: 'timeout' }); });
    req.on('error', (err) => resolve({ ok: false, reason: err.message }));
    req.end();
  });
}

function createCwmpServer() {
  return http.createServer(async (req, res) => {
    if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        ok: true,
        service: 'tr069-sqlite-acs-cwmp',
        port: CONFIG.CWMP_PORT,
        server_ip: CONFIG.DETECTED_IP,
      }));
    }

    const curSettings = getAllSettings();
    const cwmpUser = curSettings.cwmp_user ?? CONFIG.CWMP_USER;
    const cwmpPass = curSettings.cwmp_pass ?? CONFIG.CWMP_PASS;
    if (!checkBasicAuth(req, cwmpUser, cwmpPass)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="TR069 ACS"' });
      return res.end('Unauthorized');
    }

    const remoteIp = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')
      .replace(/^::ffff:/, '')
      .split(',')[0]
      .trim();
    const cookies = parseCookies(req.headers.cookie);
    let sid = cookies.ACSSESSION || '';
    let session = sid ? sessions.get(sid) : null;

    let body = '';
    try {
      body = await readBody(req);
    } catch (err) {
      res.writeHead(413);
      return res.end(err.message);
    }

    const trimmed = body.trim();

    // Case A: Empty POST -> dispatch next pending task or end session (204)
    if (trimmed === '') {
      if (!session) {
        res.writeHead(204);
        return res.end();
      }
      const nextTasks = stmts.pendingTasks.all(session.deviceId);
      if (!nextTasks.length) {
        sessions.delete(sid);
        res.writeHead(204);
        return res.end();
      }
      const task = nextTasks[0];
      const nowIso = new Date().toISOString();
      stmts.updateTask.run('sent', '', '', nowIso, task.id);
      session.activeTaskId = task.id;
      const { xml } = buildTaskSoap(task, getDefaultProbePaths(listVirtualParams()));
      addLog('TASK_SEND', `${task.name} (id=${task.id})`, session.deviceId);
      res.writeHead(200, {
        'Content-Type': 'text/xml; charset=utf-8',
        'Set-Cookie': `ACSSESSION=${sid}; Path=/; HttpOnly`,
      });
      return res.end(xml);
    }

    // Case B: Inform
    if (/cwmp:Inform\b|<Inform\b/i.test(trimmed)) {
      const info = parseInform(trimmed);
      const existing = stmts.getDevice.get(info.deviceId);
      const now = Date.now();
      const nowIso = new Date(now).toISOString();

      let flat = {};
      if (existing) {
        try { flat = JSON.parse(existing.params_json || '{}'); } catch (_) {}
      }
      for (const [k, v] of Object.entries(info.params)) {
        flat[k] = { _value: v._value, _type: v._type || 'xsd:string', _ts: nowIso };
      }

      const sw = firstParam(flat, ['InternetGatewayDevice.DeviceInfo.SoftwareVersion', 'Device.DeviceInfo.SoftwareVersion']);
      const hw = firstParam(flat, ['InternetGatewayDevice.DeviceInfo.HardwareVersion', 'Device.DeviceInfo.HardwareVersion']);
      const crUrl = firstParam(flat, ['InternetGatewayDevice.ManagementServer.ConnectionRequestURL', 'Device.ManagementServer.ConnectionRequestURL']);
      const crUser = firstParam(flat, ['InternetGatewayDevice.ManagementServer.ConnectionRequestUsername', 'Device.ManagementServer.ConnectionRequestUsername']);
      const crPass = firstParam(flat, ['InternetGatewayDevice.ManagementServer.ConnectionRequestPassword', 'Device.ManagementServer.ConnectionRequestPassword']);

      stmts.upsertDevice.run(
        info.deviceId,
        info.oui,
        info.manufacturer,
        info.productClass,
        info.serialNumber,
        sw,
        hw,
        crUrl,
        crUser,
        crPass,
        remoteIp,
        JSON.stringify(flat),
        nowIso,
        Math.floor(now / 1000),
        existing?.first_seen || nowIso
      );

      const vDefs = listVirtualParams();
      const probeList = getDefaultProbePaths(vDefs);
      const ssidDef = vDefs.find((v) => v.name === 'ssid');
      const rxDef = vDefs.find((v) => v.name === 'rx_power');
      const needsDiscovery = !existing || (
        (!ssidDef || !firstParam(flat, ssidDef.paths, ssidDef.skip_values)) &&
        (!rxDef || !firstParam(flat, rxDef.paths, rxDef.skip_values))
      );

      if (!existing) {
        queueProbeTasks(info.deviceId, probeList);
        addLog('DEVICE_NEW', `${info.manufacturer} ${info.productClass} SN=${info.serialNumber} IP=${remoteIp} (queued ${probeList.length} probes)`, info.deviceId);
      } else {
        addLog('INFORM', `events=[${info.events.join(',')}] IP=${remoteIp}`, info.deviceId);
        const recentTasks = stmts.allTasksForDevice.all(info.deviceId);
        const lastProbeTs = recentTasks.length ? Date.parse(recentTasks[0].created_at || '') : 0;
        const cooldownOk = !lastProbeTs || (now - lastProbeTs) > 600000;
        if (needsDiscovery && stmts.pendingTasks.all(info.deviceId).length === 0 && cooldownOk) {
          queueProbeTasks(info.deviceId, probeList);
          addLog('DISCOVERY', `Auto-queued ${probeList.length} safe probes (SSID/RX)`, info.deviceId);
        }
      }

      sid = crypto.randomBytes(12).toString('hex');
      sessions.set(sid, { deviceId: info.deviceId, activeTaskId: null, ts: now });

      const respXml = soapEnvelope(info.idHeader, `<cwmp:InformResponse><MaxEnvelopes>1</MaxEnvelopes></cwmp:InformResponse>`);
      res.writeHead(200, {
        'Content-Type': 'text/xml; charset=utf-8',
        'Set-Cookie': `ACSSESSION=${sid}; Path=/; HttpOnly`,
      });
      return res.end(respXml);
    }

    // Case C: Task responses
    if (session) {
      const nowIso = new Date().toISOString();
      if (/GetParameterValuesResponse/i.test(trimmed)) {
        const params = parseParameterList(trimmed);
        mergeDeviceParams(session.deviceId, params);
        if (session.activeTaskId) {
          stmts.updateTask.run('done', '', '', nowIso, session.activeTaskId);
          addLog('TASK_DONE', `GetParameterValues (${Object.keys(params).length} params)`, session.deviceId);
          session.activeTaskId = null;
        }
      } else if (/GetParameterNamesResponse/i.test(trimmed)) {
        const names = [];
        const reN = /<(?:[a-zA-Z0-9_-]+:)?Name(?:\s[^>]*)?>([^<]+)<\/(?:[a-zA-Z0-9_-]+:)?Name>/gi;
        let mn;
        while ((mn = reN.exec(trimmed)) !== null) {
          names.push(mn[1].trim());
        }
        if (session.activeTaskId) {
          stmts.updateTask.run('done', '', names.join(', ').slice(0, 900), nowIso, session.activeTaskId);
          addLog('TASK_DONE', `GetParameterNames (${names.length}): ${names.slice(0, 20).join(', ')}`, session.deviceId);
          session.activeTaskId = null;
        }
      } else if (/SetParameterValuesResponse/i.test(trimmed)) {
        if (session.activeTaskId) {
          try {
            const allT = stmts.allTasksForDevice.all(session.deviceId);
            const curT = allT.find((t) => t.id === session.activeTaskId);
            if (curT) {
              const p = JSON.parse(curT.payload_json || '{}');
              const list = Array.isArray(p.parameterValues) ? p.parameterValues : [];
              const merged = {};
              const verifyNames = [];
              for (const item of list) {
                if (Array.isArray(item) && item.length >= 2) {
                  const [k, v, ty] = item;
                  if (!/passphrase|password/i.test(k)) {
                    merged[k] = { _value: String(v), _type: ty || 'xsd:string' };
                    verifyNames.push(k);
                  }
                }
              }
              if (Object.keys(merged).length) {
                mergeDeviceParams(session.deviceId, merged);
              }
              if (verifyNames.length) {
                stmts.insertTask.run(
                  session.deviceId,
                  'getParameterValues',
                  JSON.stringify({ parameterNames: verifyNames }),
                  'pending',
                  nowIso,
                  nowIso
                );
              }
            }
          } catch (_) {}
          stmts.updateTask.run('done', '', '', nowIso, session.activeTaskId);
          addLog('TASK_DONE', 'SetParameterValues OK', session.deviceId);
          session.activeTaskId = null;
        }
      } else if (/RebootResponse/i.test(trimmed)) {
        if (session.activeTaskId) {
          stmts.updateTask.run('done', '', '', nowIso, session.activeTaskId);
          addLog('TASK_DONE', 'Reboot OK', session.deviceId);
          session.activeTaskId = null;
        }
      } else if (/TransferComplete/i.test(trimmed)) {
        const cid = tagText(trimmed, 'ID') || '1';
        res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
        return res.end(soapEnvelope(cid, '<cwmp:TransferCompleteResponse/>'));
      } else if (/Fault/i.test(trimmed)) {
        const fCode = tagText(trimmed, 'FaultCode') || tagText(trimmed, 'faultcode');
        const fStr = tagText(trimmed, 'FaultString') || tagText(trimmed, 'faultstring');
        if (session.activeTaskId) {
          stmts.updateTask.run('fault', fCode, fStr, nowIso, session.activeTaskId);
          session.activeTaskId = null;
        }
        addLog('CWMP_FAULT', `${fCode}: ${fStr}`, session.deviceId, 'WARN');
      }

      const nextTasks = stmts.pendingTasks.all(session.deviceId);
      if (nextTasks.length) {
        const task = nextTasks[0];
        stmts.updateTask.run('sent', '', '', nowIso, task.id);
        session.activeTaskId = task.id;
        const { xml } = buildTaskSoap(task, getDefaultProbePaths(listVirtualParams()));
        addLog('TASK_SEND', `${task.name} (id=${task.id})`, session.deviceId);
        res.writeHead(200, {
          'Content-Type': 'text/xml; charset=utf-8',
          'Set-Cookie': `ACSSESSION=${sid}; Path=/; HttpOnly`,
        });
        return res.end(xml);
      }
      sessions.delete(sid);
    }

    res.writeHead(204);
    res.end();
  });
}

module.exports = {
  createCwmpServer,
  triggerConnectionRequest,
  readBody,
};
