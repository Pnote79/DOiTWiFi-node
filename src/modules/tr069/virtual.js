'use strict';

/**
 * Virtual Parameters & vendor-specific TR-069 OID mapping/normalization.
 * Supports dynamic definitions stored in SQLite3 (table: virtual_params).
 */

function firstParam(params, keys, skipValues = []) {
  const skips = new Set((skipValues || []).map((x) => String(x).trim().toLowerCase()));
  for (const k of keys) {
    if (params[k] && params[k]._value !== undefined) {
      const val = String(params[k]._value).trim();
      if (val !== '' && !skips.has(val.toLowerCase())) {
        return val;
      }
    }
  }
  return '';
}

function normalizeRxDbm(raw) {
  if (!raw) return '';
  const s = String(raw).trim();
  const n = parseFloat(s.replace(/[^\d.-]/g, ''));
  if (!Number.isFinite(n) || n === 0) return '';
  // ZTE / CT-COM often reports RX power as integer 0.1 uW (e.g. 1..10000)
  if (n > 0 && n < 10000 && !s.includes('.')) {
    const dbm = 10 * Math.log10(n / 10000);
    return Number.isFinite(dbm) && dbm > -50 && dbm < 10 ? dbm.toFixed(2) : '';
  }
  // 0.01 dBm (e.g. -1950 -> -19.50 dBm)
  if (n <= -100 && n > -5000) {
    return (n / 100).toFixed(2);
  }
  if (n > -50 && n < 10) {
    return n.toFixed(2);
  }
  return n.toFixed(2);
}

function normalizeTempC(raw) {
  if (!raw) return '';
  const n = parseFloat(String(raw).replace(/[^\d.-]/g, ''));
  if (!Number.isFinite(n) || n === 0) return '';
  // SFP/GPON DDM 1/256 °C raw integer (e.g. 10688 -> 41.8 °C)
  if (n > 2000 && n < 30000) return (n / 256).toFixed(1);
  // 0.01 °C
  if (n > 200 && n <= 2000) return (n / 100).toFixed(1);
  return String(Math.round(n * 10) / 10);
}

function applyNormalizer(value, normalizer) {
  if (!value) return '';
  switch (String(normalizer || 'none').toLowerCase()) {
    case 'rx_dbm': return normalizeRxDbm(value);
    case 'temp_c': return normalizeTempC(value);
    case 'trim':
    case 'none':
    case 'ip':
    default:
      return String(value).trim();
  }
}

function buildNestedTree(flatParams) {
  const root = {};
  for (const [fullKey, entry] of Object.entries(flatParams)) {
    const parts = fullKey.split('.').filter(Boolean);
    if (!parts.length) continue;
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const p = parts[i];
      if (!cur[p] || typeof cur[p] !== 'object' || cur[p]._value !== undefined) {
        cur[p] = {};
      }
      cur = cur[p];
    }
    const leaf = parts[parts.length - 1];
    cur[leaf] = {
      _object: false,
      _value: entry._value,
      _type: entry._type || 'xsd:string',
      _timestamp: entry._ts || undefined,
    };
  }
  return root;
}

const DEFAULT_VIRTUAL_DEFS = [
  {
    name: 'get_active_ip',
    label: 'IP Aktif / PPPoE IP',
    normalizer: 'ip',
    skip_values: ['0.0.0.0', '-'],
    is_default_probe: 1,
    enabled: 1,
    paths: [
      'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANPPPConnection.1.ExternalIPAddress',
      'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.3.WANPPPConnection.1.ExternalIPAddress',
      'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.4.WANPPPConnection.1.ExternalIPAddress',
      'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.2.ExternalIPAddress',
      'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.ExternalIPAddress',
      'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.3.ExternalIPAddress',
      'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.ExternalIPAddress',
      'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANIPConnection.2.ExternalIPAddress',
      'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANIPConnection.1.ExternalIPAddress',
      'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.4.WANIPConnection.1.ExternalIPAddress',
      'Device.PPP.Interface.1.IPv4Address.1.IPAddress',
      'Device.IP.Interface.1.IPv4Address.1.IPAddress',
    ],
  },
  {
    name: 'ssid',
    label: 'SSID Wi-Fi',
    normalizer: 'none',
    skip_values: [],
    is_default_probe: 1,
    enabled: 1,
    paths: [
      'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID',
      'InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.SSID',
      'Device.WiFi.SSID.1.SSID',
    ],
  },
  {
    name: 'wifi_pass',
    label: 'Password Wi-Fi',
    normalizer: 'none',
    skip_values: [],
    is_default_probe: 1,
    enabled: 1,
    paths: [
      'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.KeyPassphrase',
      'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.KeyPassphrase',
      'InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.PreSharedKey.1.KeyPassphrase',
      'Device.WiFi.AccessPoint.1.Security.KeyPassphrase',
    ],
  },
  {
    name: 'pppoeUsername',
    label: 'Username PPPoE',
    normalizer: 'none',
    skip_values: [],
    is_default_probe: 1,
    enabled: 1,
    paths: [
      'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.2.Username',
      'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username',
      'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANPPPConnection.1.Username',
      'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.3.WANPPPConnection.1.Username',
      'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.4.WANPPPConnection.1.Username',
      'Device.PPP.Interface.1.Username',
    ],
  },
  {
    name: 'rx_power',
    label: 'Redaman / RX Power (dBm)',
    normalizer: 'rx_dbm',
    skip_values: ['0', 'N/A', 'NA', '-'],
    is_default_probe: 1,
    enabled: 1,
    paths: [
      'InternetGatewayDevice.WANDevice.1.X_ZTE-COM_WANPONInterfaceConfig.RXPower',
      'InternetGatewayDevice.WANDevice.1.X_CT-COM_GponInterfaceConfig.RXPower',
      'InternetGatewayDevice.WANDevice.1.X_CT-COM_EponInterfaceConfig.RXPower',
      'InternetGatewayDevice.WANDevice.1.X_ZTE-COM_GponInterfaceConfig.RXPower',
      'InternetGatewayDevice.WANDevice.1.X_ZTE-COM_PONInterfaceConfig.RXPower',
      'InternetGatewayDevice.WANDevice.1.WANGponInterfaceConfig.RXPower',
      'InternetGatewayDevice.WANDevice.1.X_GponInterafceConfig.RXPower',
      'InternetGatewayDevice.WANDevice.1.X_ZTE-COM_OpticalInfo.RxPower',
      'InternetGatewayDevice.WANDevice.1.X_FH_GponInterfaceConfig.RXPower',
      'InternetGatewayDevice.WANDevice.1.X_CMCC_GponInterfaceConfig.RXPower',
      'InternetGatewayDevice.WANDevice.1.X_HW_GponInterfaceConfig.RXPower',
      'Device.Optical.Interface.1.OpticalSignalLevel',
    ],
  },
  {
    name: 'temp',
    label: 'Suhu Optik (°C)',
    normalizer: 'temp_c',
    skip_values: ['0'],
    is_default_probe: 1,
    enabled: 1,
    paths: [
      'InternetGatewayDevice.WANDevice.1.X_ZTE-COM_WANPONInterfaceConfig.TransceiverTemperature',
      'InternetGatewayDevice.WANDevice.1.X_CT-COM_GponInterfaceConfig.TransceiverTemperature',
      'InternetGatewayDevice.WANDevice.1.X_CT-COM_EponInterfaceConfig.TransceiverTemperature',
      'InternetGatewayDevice.WANDevice.1.X_ZTE-COM_GponInterfaceConfig.TransceiverTemperature',
      'InternetGatewayDevice.WANDevice.1.X_GponInterafceConfig.TransceiverTemperature',
      'InternetGatewayDevice.WANDevice.1.X_ZTE-COM_OpticalInfo.Temperature',
      'InternetGatewayDevice.WANDevice.1.X_FH_GponInterfaceConfig.TransceiverTemperature',
      'Device.Optical.Interface.1.TransceiverTemperature',
    ],
  },
];

// Backward-compatible static map
const PATHS = Object.fromEntries(DEFAULT_VIRTUAL_DEFS.map((d) => [d.name, d.paths]));

function getDefaultProbePaths(virtualDefs) {
  const defs = Array.isArray(virtualDefs) && virtualDefs.length ? virtualDefs : DEFAULT_VIRTUAL_DEFS;
  const seen = new Set();
  const out = [];
  for (const def of defs) {
    if (!def.enabled || !def.is_default_probe) continue;
    const paths = Array.isArray(def.paths) ? def.paths : [];
    for (const p of paths) {
      const clean = String(p || '').trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    }
  }
  return out;
}

const DEFAULT_REFRESH_PARAMS = getDefaultProbePaths(DEFAULT_VIRTUAL_DEFS);

function extractVirtualParameters(flatParams, remoteIp = '', virtualDefs = null) {
  const defs = Array.isArray(virtualDefs) && virtualDefs.length ? virtualDefs : DEFAULT_VIRTUAL_DEFS;
  const vp = {};

  for (const def of defs) {
    if (!def.enabled) continue;
    const paths = Array.isArray(def.paths) ? def.paths : [];
    const skips = Array.isArray(def.skip_values) ? def.skip_values : [];
    let val = firstParam(flatParams, paths, skips);
    if (def.name === 'get_active_ip' && !val && remoteIp) {
      val = remoteIp;
    }
    val = applyNormalizer(val, def.normalizer);
    vp[def.name] = { _value: val, _type: 'xsd:string' };
  }

  return vp;
}

function formatDeviceForNbi(row, virtualDefs = null) {
  let flatParams = {};
  try { flatParams = JSON.parse(row.params_json || '{}'); } catch (_) {}

  const tree = buildNestedTree(flatParams);
  const vp = extractVirtualParameters(flatParams, row.remote_ip || '', virtualDefs);

  return {
    _id: row.id,
    _deviceId: {
      _Manufacturer: row.manufacturer || '',
      _OUI: row.oui || '',
      _ProductClass: row.product_class || '',
      _SerialNumber: row.serial_number || row.id,
    },
    _lastInform: row.last_inform || '',
    _registered: row.first_seen || row.last_inform || '',
    _productClass: row.product_class || '',
    _connReqUrl: row.conn_req_url || '',
    _remoteIp: row.remote_ip || '',
    VirtualParameters: vp,
    ...tree,
  };
}

module.exports = {
  PATHS,
  DEFAULT_VIRTUAL_DEFS,
  DEFAULT_REFRESH_PARAMS,
  firstParam,
  normalizeRxDbm,
  normalizeTempC,
  applyNormalizer,
  getDefaultProbePaths,
  buildNestedTree,
  extractVirtualParameters,
  formatDeviceForNbi,
};
