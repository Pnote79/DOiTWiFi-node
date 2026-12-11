'use strict';

/**
 * Lightweight zero-dependency HTTP router, body parser (JSON, urlencoded, binary multipart/form-data),
 * file download helper, and static file server (with gzip for text assets).
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const querystring = require('node:querystring');
const { attachSession } = require('./session');

const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
const STORAGE_DIR = process.env.STORAGE_DIR || path.join(__dirname, '..', '..', 'storage');
const MEDIA_DIR = path.join(STORAGE_DIR, 'media');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.xsd': 'application/xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
};

function parseMultipart(rawBuf, boundary) {
  const fields = {};
  const files = {};
  const delim = Buffer.from(`--${boundary}`);
  const crlf2 = Buffer.from('\r\n\r\n');

  let pos = rawBuf.indexOf(delim);
  while (pos !== -1) {
    const start = pos + delim.length;
    if (rawBuf[start] === 0x2d && rawBuf[start + 1] === 0x2d) break; // -- closing
    const nextPos = rawBuf.indexOf(delim, start);
    if (nextPos === -1) break;

    let partStart = start;
    if (rawBuf[partStart] === 0x0d && rawBuf[partStart + 1] === 0x0a) partStart += 2;
    let partEnd = nextPos;
    if (rawBuf[partEnd - 2] === 0x0d && rawBuf[partEnd - 1] === 0x0a) partEnd -= 2;

    const part = rawBuf.subarray(partStart, partEnd);
    const hdrEnd = part.indexOf(crlf2);
    if (hdrEnd !== -1) {
      const hdrStr = part.subarray(0, hdrEnd).toString('utf8');
      const content = part.subarray(hdrEnd + 4);
      const nameMatch = hdrStr.match(/name="([^"]+)"/i);
      const fileMatch = hdrStr.match(/filename="([^"]*)"/i);
      const ctMatch = hdrStr.match(/Content-Type:\s*([^\r\n]+)/i);
      if (nameMatch) {
        const key = nameMatch[1];
        if (fileMatch) {
          files[key] = {
            filename: fileMatch[1],
            contentType: ctMatch ? ctMatch[1].trim() : 'application/octet-stream',
            buffer: Buffer.from(content),
          };
        } else {
          fields[key] = content.toString('utf8');
        }
      }
    }
    pos = nextPos;
  }

  return { fields, files };
}

function readRawBody(req, maxBytes = 12 * 1024 * 1024) {
  return new Promise((resolve) => {
    if (req.method !== 'POST' && req.method !== 'PUT' && req.method !== 'PATCH') {
      return resolve({ raw: '', body: {}, files: {} });
    }
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size <= maxBytes) chunks.push(chunk);
    });
    req.on('end', () => {
      const buf = Buffer.concat(chunks);
      const ct = String(req.headers['content-type'] || '').toLowerCase();

      if (ct.includes('multipart/form-data')) {
        const bm = String(req.headers['content-type'] || '').match(/boundary=([^;\s]+)/i);
        if (bm) {
          const { fields, files } = parseMultipart(buf, bm[1].replace(/^"|"$/g, ''));
          return resolve({ raw: '', body: fields, files });
        }
      }

      const raw = buf.toString('utf8');
      if (ct.includes('application/json')) {
        try { return resolve({ raw, body: JSON.parse(raw || '{}'), files: {} }); }
        catch { return resolve({ raw, body: {}, files: {} }); }
      }
      if (raw.trim().startsWith('{') || raw.trim().startsWith('[')) {
        try { return resolve({ raw, body: JSON.parse(raw), files: {} }); } catch {}
      }
      return resolve({ raw, body: querystring.parse(raw), files: {} });
    });
    req.on('error', () => resolve({ raw: '', body: {}, files: {} }));
  });
}

function getOrigin(req) {
  if (process.env.BASE_URL) return process.env.BASE_URL.replace(/\/+$/, '');
  const proto =
    String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() ||
    (req.socket && req.socket.encrypted ? 'https' : 'http');
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
  return `${proto}://${host}`;
}

function getClientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const raw = xff || req.socket?.remoteAddress || '';
  return raw.replace(/^::ffff:/, '');
}

function enhanceResponse(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');

  res.html = (body, status = 200) => {
    if (res.writableEnded) return;
    const rawBuf = Buffer.from(String(body), 'utf8');
    const acceptEnc = String(req.headers['accept-encoding'] || '');
    if (acceptEnc.includes('gzip') && rawBuf.length > 1024) {
      const gz = zlib.gzipSync(rawBuf, { level: 6 });
      res.writeHead(status, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Encoding': 'gzip',
        'Content-Length': gz.length,
      });
      res.end(gz);
    } else {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': rawBuf.length });
      res.end(rawBuf);
    }
  };

  res.json = (data, status = 200) => {
    if (res.writableEnded) return;
    const buf = Buffer.from(JSON.stringify(data), 'utf8');
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': buf.length,
      'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
    });
    res.end(buf);
  };

  res.text = (body, status = 200) => {
    if (res.writableEnded) return;
    const buf = Buffer.from(String(body), 'utf8');
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': buf.length });
    res.end(buf);
  };

  res.download = (bufOrPath, filename, contentType = 'application/octet-stream') => {
    if (res.writableEnded) return;
    const safeName = String(filename || 'download.bin').replace(/[^a-zA-Z0-9._-]/g, '_');
    if (Buffer.isBuffer(bufOrPath)) {
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Disposition': `attachment; filename="${safeName}"`,
        'Content-Length': bufOrPath.length,
        'Cache-Control': 'no-store',
      });
      res.end(bufOrPath);
    } else {
      const stat = fs.statSync(bufOrPath);
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Disposition': `attachment; filename="${safeName}"`,
        'Content-Length': stat.size,
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(bufOrPath).pipe(res);
    }
  };

  res.redirect = (location, status = 302) => {
    if (res.writableEnded) return;
    res.writeHead(status, { Location: location });
    res.end();
  };
}

function serveFileIfExists(fullPath, allowedRoot, res) {
  const resolved = path.resolve(fullPath);
  const root = path.resolve(allowedRoot);
  if (!resolved.startsWith(root)) return false;
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) return false;
    const ext = path.extname(resolved).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': stat.size,
      'Cache-Control': 'public, max-age=3600',
    });
    fs.createReadStream(resolved).pipe(res);
    return true;
  } catch {
    return false;
  }
}

function tryServeStatic(pathname, req, res) {
  if (pathname.endsWith('.php')) return false;

  // Serve uploaded media files from persistent STORAGE_DIR/media
  if (pathname.startsWith('/uploads/media/')) {
    const fname = path.basename(pathname);
    if (!fname || fname.includes('..')) return false;
    return serveFileIfExists(path.join(MEDIA_DIR, fname), MEDIA_DIR, res);
  }

  const staticAllowed =
    pathname.startsWith('/assets/') ||
    pathname.startsWith('/hotspot/') ||
    pathname === '/sw-notif.js' ||
    pathname === '/error.html' ||
    pathname === '/favicon.ico';

  if (!staticAllowed) return false;
  const safePath = path.normalize(pathname).replace(/^(\.\.(\/|\\|$))+/, '');
  return serveFileIfExists(path.join(PUBLIC_DIR, safePath), PUBLIC_DIR, res);
}

class Router {
  constructor() {
    this.routes = new Map();
  }

  all(pathname, handler) {
    this.routes.set(pathname.toLowerCase(), handler);
  }

  async handle(req, res) {
    const parsedUrl = new URL(req.url, 'http://localhost');
    const rawPath = parsedUrl.pathname;
    const normPath = (rawPath.replace(/\/+$/, '') || '/').toLowerCase();

    if (tryServeStatic(rawPath, req, res)) return;

    req.pathname = rawPath.replace(/\/+$/, '') || '/';
    req.query = Object.fromEntries(parsedUrl.searchParams.entries());
    req.origin = getOrigin(req);
    req.clientIp = getClientIp(req);

    const { raw, body, files } = await readRawBody(req);
    req.rawBody = raw;
    req.body = body;
    req.files = files;

    attachSession(req, res);
    enhanceResponse(req, res);

    const handler = this.routes.get(normPath);
    if (!handler) {
      return res.html(`<h3>404 Not Found</h3><p>Halaman tidak ditemukan: <b>${req.pathname}</b></p>`, 404);
    }

    try {
      await handler(req, res);
    } catch (err) {
      console.error(`[HTTP ERROR] ${req.method} ${req.pathname}:`, err);
      if (!res.writableEnded) {
        if (normPath.includes('/api') || normPath.includes('/rpc') || normPath.includes('webhook')) {
          res.json({ ok: false, error: true, message: err.message }, 500);
        } else {
          res.html(`<h3>500 Internal Server Error</h3><pre>${err.message}</pre>`, 500);
        }
      }
    }
  }
}

module.exports = { Router, PUBLIC_DIR, STORAGE_DIR, MEDIA_DIR };
