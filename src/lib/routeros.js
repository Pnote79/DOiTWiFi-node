'use strict';

/**
 * Zero-dependency pure-JS RouterOS API client (v6 & v7 compatible).
 */

const net = require('node:net');
const tls = require('node:tls');
const crypto = require('node:crypto');

function encodeLength(len) {
  if (len < 0x80) return Buffer.from([len]);
  if (len < 0x4000) {
    const v = len | 0x8000;
    return Buffer.from([(v >> 8) & 0xff, v & 0xff]);
  }
  if (len < 0x200000) {
    const v = len | 0xc00000;
    return Buffer.from([(v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff]);
  }
  if (len < 0x10000000) {
    const v = (len | 0xe0000000) >>> 0;
    return Buffer.from([(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
  }
  return Buffer.from([0xf0, (len >>> 24) & 0xff, (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff]);
}

function encodeSentence(words) {
  const parts = words.map((w) => {
    const buf = Buffer.from(String(w), 'utf8');
    return Buffer.concat([encodeLength(buf.length), buf]);
  });
  parts.push(Buffer.from([0x00]));
  return Buffer.concat(parts);
}

class RouterOSAPI {
  constructor(opts = {}) {
    this.port = Number(opts.port) || 8728;
    this.ssl = Boolean(opts.ssl);
    this.timeout = Number(opts.timeout) || 5000;
    this.connected = false;
    this.errorStr = '';
    this.socket = null;
    this._buffer = Buffer.alloc(0);
    this._pending = null;
    this._closed = false;
    this._queue = Promise.resolve();
  }

  static fastCheck(host, port = 8728, timeoutMs = 2000) {
    return new Promise((resolve) => {
      if (!host || host === '0.0.0.0') return resolve(false);
      let settled = false;
      const done = (ok) => {
        if (!settled) {
          settled = true;
          sock.destroy();
          resolve(ok);
        }
      };
      const sock = net.createConnection({ host: String(host).trim(), port: Number(port) || 8728 });
      sock.setTimeout(timeoutMs);
      sock.on('connect', () => done(true));
      sock.on('timeout', () => done(false));
      sock.on('error', () => done(false));
    });
  }

  async connect(host, user, password, port = null) {
    if (!host) { this.errorStr = 'Host kosong'; return false; }
    if (port) this.port = Number(port) || 8728;

    let cleanHost = String(host).trim();
    if (cleanHost.includes(':') && !cleanHost.startsWith('[')) {
      const [h, p] = cleanHost.split(':');
      cleanHost = h;
      if (p && !port) this.port = Number(p) || this.port;
    }

    try {
      await this._openSocket(cleanHost, this.port);
      const sentences = await this._sendRaw(['/login', `=name=${user || ''}`, `=password=${password || ''}`]);
      if (sentences.length > 0 && sentences[0][0] === '!done') {
        const retWord = sentences[0].find((w) => w.startsWith('=ret='));
        if (!retWord) {
          this.connected = true;
          return true;
        }
        const challengeHex = retWord.slice(5);
        const md5 = crypto.createHash('md5');
        md5.update(Buffer.from([0x00]));
        md5.update(Buffer.from(String(password || ''), 'utf8'));
        md5.update(Buffer.from(challengeHex, 'hex'));
        const res2 = await this._sendRaw(['/login', `=name=${user || ''}`, `=response=00${md5.digest('hex')}`]);
        if (res2.length > 0 && res2[0][0] === '!done') {
          this.connected = true;
          return true;
        }
      }
      this.errorStr = 'Username atau password MikroTik ditolak';
      this.disconnect();
      return false;
    } catch (err) {
      this.errorStr = err.message || 'Koneksi gagal';
      this.disconnect();
      return false;
    }
  }

  _openSocket(host, port) {
    return new Promise((resolve, reject) => {
      this._buffer = Buffer.alloc(0);
      this._closed = false;
      const cleanup = () => {
        sock.removeListener('error', onError);
        sock.removeListener('timeout', onTimeout);
        sock.removeListener('connect', onConnect);
        sock.removeListener('secureConnect', onConnect);
      };
      const onError = (err) => { cleanup(); reject(err); };
      const onTimeout = () => { cleanup(); reject(new Error('RouterOS connection timeout')); };
      const onConnect = () => { cleanup(); this._attachListeners(); resolve(); };

      const sock = this.ssl
        ? tls.connect({ host, port, rejectUnauthorized: false })
        : net.createConnection({ host, port });

      this.socket = sock;
      sock.setTimeout(this.timeout);
      sock.once('error', onError);
      sock.once('timeout', onTimeout);
      sock.once(this.ssl ? 'secureConnect' : 'connect', onConnect);
    });
  }

  _attachListeners() {
    if (!this.socket) return;
    this.socket.on('data', (chunk) => {
      this._buffer = Buffer.concat([this._buffer, chunk]);
      this._drain();
    });
    this.socket.on('timeout', () => {
      if (this._pending) { const p = this._pending; this._pending = null; p.reject(new Error('RouterOS read timeout')); }
      this.disconnect();
    });
    this.socket.on('error', (err) => {
      if (this._pending) { const p = this._pending; this._pending = null; p.reject(err); }
      this.disconnect();
    });
    this.socket.on('close', () => {
      this._closed = true;
      this.connected = false;
      if (this._pending) { const p = this._pending; this._pending = null; p.reject(new Error('RouterOS socket closed')); }
    });
  }

  _tryReadWord() {
    const buf = this._buffer;
    if (buf.length === 0) return null;
    const b0 = buf[0];
    let len = 0, headerLen = 0;
    if ((b0 & 0x80) === 0x00) { len = b0; headerLen = 1; }
    else if ((b0 & 0xc0) === 0x80) { if (buf.length < 2) return null; len = ((b0 & 0x3f) << 8) | buf[1]; headerLen = 2; }
    else if ((b0 & 0xe0) === 0xc0) { if (buf.length < 3) return null; len = ((b0 & 0x1f) << 16) | (buf[1] << 8) | buf[2]; headerLen = 3; }
    else if ((b0 & 0xf0) === 0xe0) { if (buf.length < 4) return null; len = (((b0 & 0x0f) << 24) | (buf[1] << 16) | (buf[2] << 8) | buf[3]) >>> 0; headerLen = 4; }
    else if (b0 === 0xf0) { if (buf.length < 5) return null; len = ((buf[1] << 24) | (buf[2] << 16) | (buf[3] << 8) | buf[4]) >>> 0; headerLen = 5; }
    else throw new Error(`Invalid word length prefix: 0x${b0.toString(16)}`);
    if (buf.length < headerLen + len) return null;
    return { word: buf.subarray(headerLen, headerLen + len).toString('utf8'), bytesConsumed: headerLen + len };
  }

  _drain() {
    if (!this._pending) return;
    while (this._pending) {
      let res;
      try { res = this._tryReadWord(); } catch (err) {
        const p = this._pending; this._pending = null; p.reject(err); return;
      }
      if (!res) break;
      this._buffer = this._buffer.subarray(res.bytesConsumed);
      if (res.word === '') {
        const sentence = this._pending.currentSentence;
        this._pending.currentSentence = [];
        if (sentence.length > 0) {
          this._pending.sentences.push(sentence);
          if (sentence[0] === '!done' || sentence[0] === '!fatal') {
            const p = this._pending; this._pending = null; p.resolve(p.sentences); return;
          }
        }
      } else {
        this._pending.currentSentence.push(res.word);
      }
    }
  }

  _sendRaw(words) {
    return new Promise((resolve, reject) => {
      if (!this.socket || this._closed) return reject(new Error('RouterOS not connected'));
      this._pending = { resolve, reject, sentences: [], currentSentence: [] };
      this.socket.write(encodeSentence(words));
    });
  }

  comm(command, params = {}) {
    const run = () => this._commSerial(command, params);
    const next = this._queue.then(run, run);
    this._queue = next.catch(() => {});
    return next;
  }

  async _commSerial(command, params = {}) {
    if (!this.connected || !this.socket) return [];
    const words = [command];
    if (Array.isArray(params)) {
      for (const w of params) words.push(String(w));
    } else if (params && typeof params === 'object') {
      for (const [k, v] of Object.entries(params)) {
        const val = v === null || v === undefined ? '' : String(v);
        if (k.startsWith('?')) words.push(val === '' ? k : `${k}=${val}`);
        else words.push(`=${k}=${val}`);
      }
    }
    try {
      const sentences = await this._sendRaw(words);
      const rows = [], traps = [];
      for (const s of sentences) {
        if (s[0] === '!re') {
          const obj = {};
          for (let i = 1; i < s.length; i++) {
            const w = s[i];
            if (w.startsWith('=')) {
              const eq = w.indexOf('=', 1);
              obj[eq !== -1 ? w.slice(1, eq) : w.slice(1)] = eq !== -1 ? w.slice(eq + 1) : '';
            }
          }
          rows.push(obj);
        } else if (s[0] === '!trap' || s[0] === '!fatal') {
          const obj = {};
          for (let i = 1; i < s.length; i++) {
            const w = s[i];
            if (w.startsWith('=')) {
              const eq = w.indexOf('=', 1);
              if (eq !== -1) obj[w.slice(1, eq)] = w.slice(eq + 1);
            }
          }
          traps.push(obj);
        }
      }
      if (traps.length > 0 && rows.length === 0) {
        const r = [];
        r['!trap'] = traps;
        return r;
      }
      return rows;
    } catch {
      return [];
    }
  }

  disconnect() {
    this.connected = false;
    this._closed = true;
    if (this.socket) {
      try { this.socket.destroy(); } catch {}
      this.socket = null;
    }
  }
}

module.exports = RouterOSAPI;
