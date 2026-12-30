'use strict';

/**
 * XML / SOAP helpers for TR-069 CWMP (zero external dependencies).
 */

function xmlEscape(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function xmlUnescape(s) {
  return String(s ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#([0-9]+);/g, (_, d) => String.fromCharCode(parseInt(d, 10)))
    .replace(/&amp;/g, '&');
}

function tagText(xml, tagName) {
  const re = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[a-zA-Z0-9_-]+:)?${tagName}>`, 'i');
  const m = xml.match(re);
  return m ? xmlUnescape(m[1].trim()) : '';
}

function parseParameterList(xml) {
  const params = {};
  const re = /<(?:[a-zA-Z0-9_-]+:)?ParameterValueStruct(?:\s[^>]*)?>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?ParameterValueStruct>/gi;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const block = m[1];
    const name = tagText(block, 'Name');
    const valMatch = block.match(/<(?:[a-zA-Z0-9_-]+:)?Value(?:\s+[^>]*)?>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?Value>/i);
    const value = valMatch ? xmlUnescape(valMatch[1].trim()) : '';
    const typeMatch = block.match(/xsi:type\s*=\s*["']([^"']+)["']/i);
    const type = typeMatch ? typeMatch[1] : 'xsd:string';
    if (name) {
      params[name] = { _value: value, _type: type };
    }
  }
  return params;
}

function parseInform(xml) {
  const idHeader = tagText(xml, 'ID') || '1';
  const devBlockMatch = xml.match(/<(?:[a-zA-Z0-9_-]+:)?DeviceId(?:\s[^>]*)?>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?DeviceId>/i);
  const devBlock = devBlockMatch ? devBlockMatch[1] : '';
  const manufacturer = tagText(devBlock, 'Manufacturer');
  const oui = tagText(devBlock, 'OUI');
  const productClass = tagText(devBlock, 'ProductClass');
  const serialNumber = tagText(devBlock, 'SerialNumber');

  const events = [];
  const evRe = /<(?:[a-zA-Z0-9_-]+:)?EventCode(?:\s[^>]*)?>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?EventCode>/gi;
  let em;
  while ((em = evRe.exec(xml)) !== null) {
    events.push(xmlUnescape(em[1].trim()));
  }

  const params = parseParameterList(xml);
  const safePart = (s) => String(s || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  const deviceId = [safePart(oui) || '000000', safePart(productClass) || 'ONT', safePart(serialNumber) || 'UNKNOWN'].join('-');

  return { idHeader, deviceId, manufacturer, oui, productClass, serialNumber, events, params };
}

function soapEnvelope(cwmpId, bodyInner) {
  return `<?xml version="1.0" encoding="UTF-8"?>` +
    `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" ` +
    `xmlns:soap-enc="http://schemas.xmlsoap.org/soap/encoding/" ` +
    `xmlns:xsd="http://www.w3.org/2001/XMLSchema" ` +
    `xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ` +
    `xmlns:cwmp="urn:dslforum-org:cwmp-1-0">` +
    `<soap:Header><cwmp:ID soap:mustUnderstand="1">${xmlEscape(cwmpId)}</cwmp:ID></soap:Header>` +
    `<soap:Body>${bodyInner}</soap:Body>` +
    `</soap:Envelope>`;
}

function buildTaskSoap(task, defaultRefreshParams = []) {
  const cwmpId = `task-${task.id}`;
  let payload = {};
  try { payload = JSON.parse(task.payload_json || '{}'); } catch (_) {}

  if (task.name === 'reboot') {
    return {
      cwmpId,
      xml: soapEnvelope(cwmpId, `<cwmp:Reboot><CommandKey>reboot-${task.id}</CommandKey></cwmp:Reboot>`),
    };
  }

  if (task.name === 'setParameterValues') {
    const list = Array.isArray(payload.parameterValues) ? payload.parameterValues : [];
    const items = list.map(([name, value, type]) => (
      `<ParameterValueStruct>` +
      `<Name>${xmlEscape(name)}</Name>` +
      `<Value xsi:type="${xmlEscape(type || 'xsd:string')}">${xmlEscape(value)}</Value>` +
      `</ParameterValueStruct>`
    )).join('');
    return {
      cwmpId,
      xml: soapEnvelope(
        cwmpId,
        `<cwmp:SetParameterValues>` +
        `<ParameterList soap-enc:arrayType="cwmp:ParameterValueStruct[${list.length}]">${items}</ParameterList>` +
        `<ParameterKey>set-${task.id}</ParameterKey>` +
        `</cwmp:SetParameterValues>`
      ),
    };
  }

  if (task.name === 'getParameterNames') {
    const pp = String(payload.parameterPath || 'InternetGatewayDevice.WANDevice.1.');
    const nl = payload.nextLevel === false ? '0' : '1';
    return {
      cwmpId,
      xml: soapEnvelope(
        cwmpId,
        `<cwmp:GetParameterNames><ParameterPath>${xmlEscape(pp)}</ParameterPath><NextLevel>${nl}</NextLevel></cwmp:GetParameterNames>`
      ),
    };
  }

  // Default: getParameterValues / refreshObject
  const names = Array.isArray(payload.parameterNames) && payload.parameterNames.length
    ? payload.parameterNames
    : (payload.objectName ? [payload.objectName] : defaultRefreshParams);
  const items = names.map((n) => `<string>${xmlEscape(n)}</string>`).join('');
  return {
    cwmpId,
    xml: soapEnvelope(
      cwmpId,
      `<cwmp:GetParameterValues>` +
      `<ParameterNames soap-enc:arrayType="xsd:string[${names.length}]">${items}</ParameterNames>` +
      `</cwmp:GetParameterValues>`
    ),
  };
}

module.exports = {
  xmlEscape,
  xmlUnescape,
  tagText,
  parseParameterList,
  parseInform,
  soapEnvelope,
  buildTaskSoap,
};
