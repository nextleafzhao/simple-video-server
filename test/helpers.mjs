import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const exePath = path.join(root, 'dist', 'simple-video-server.exe');
export const MAX_BYTES = 100000;

export function runCli(args = [], options = {}) {
  return spawnSync(options.exe || exePath, args, {
    cwd: options.cwd || root,
    env: options.env || process.env,
    encoding: 'utf8',
    timeout: options.timeout || 8000,
    windowsHide: true
  });
}

export function getFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, host, () => {
      const port = s.address().port;
      s.close(err => err ? reject(err) : resolve(port));
    });
  });
}

export async function startServer(args = [], options = {}) {
  const exe = options.exe || exePath;
  const env = { ...(options.env || process.env) };
  if (options.bind === undefined) {
    if (env.SVS_BIND_ADDR === undefined) env.SVS_BIND_ADDR = '127.0.0.1';
  } else if (options.bind !== null) {
    env.SVS_BIND_ADDR = options.bind;
  } else {
    delete env.SVS_BIND_ADDR;
  }
  const child = spawn(exe, args, {
    cwd: options.cwd || root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  let stdout = '';
  let stderr = '';
  let exited = false;
  let exitInfo = null;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exitPromise = new Promise(resolve => {
    child.once('exit', (code, signal) => {
      exited = true;
      exitInfo = { code, signal };
      resolve(exitInfo);
    });
  });
  const deadline = Date.now() + (options.readyTimeout || 6000);
  while (!stdout.includes('局域网视频服务器已启动')) {
    if (exited) throw new Error('server exited before ready: ' + JSON.stringify(exitInfo) + '\n' + stderr);
    if (Date.now() > deadline) {
      child.kill();
      await exitPromise;
      throw new Error('server start timeout\nstdout=' + stdout + '\nstderr=' + stderr);
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return {
    child,
    get stdout() { return stdout; },
    get stderr() { return stderr; },
    get exited() { return exited; },
    exitPromise,
    async stop() {
      if (exited) return exitInfo;
      child.kill();
      const timer = new Promise(resolve => setTimeout(() => resolve({ code: null, signal: 'TIMEOUT' }), 4000));
      const info = await Promise.race([exitPromise, timer]);
      if (!exited) child.kill();
      return info;
    }
  };
}

export function makeTempDir(prefix = 'svs-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function removeTempDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
}

export function httpRequest(port, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: options.host || '127.0.0.1',
      port,
      path: options.path || '/',
      method: options.method || 'GET',
      headers: options.headers || {},
      agent: options.agent === undefined ? false : options.agent,
      timeout: options.timeout || 10000
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ statusCode: res.statusCode, statusMessage: res.statusMessage, headers: res.headers, rawHeaders: res.rawHeaders, body: Buffer.concat(chunks), socket: res.socket }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

export function rawExchange(port, payload, options = {}) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: options.host || '127.0.0.1', port });
    const chunks = [];
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; s.destroy(); reject(new Error('raw exchange timeout')); } }, options.timeout || 8000);
    s.on('connect', () => s.write(payload));
    s.on('data', c => chunks.push(c));
    s.on('error', err => { if (!done) { done = true; clearTimeout(timer); reject(err); } });
    s.on('close', () => { if (!done) { done = true; clearTimeout(timer); resolve(Buffer.concat(chunks)); } });
  });
}

export function parseRawResponse(buffer) {
  const idx = buffer.indexOf(Buffer.from('\r\n\r\n'));
  if (idx < 0) throw new Error('no header terminator: ' + buffer.subarray(0, 200).toString('latin1'));
  const lines = buffer.subarray(0, idx).toString('latin1').split('\r\n');
  const m = /^HTTP\/1\.1 (\d{3}) (.*)$/.exec(lines[0]);
  if (!m) throw new Error('bad status line: ' + lines[0]);
  const headers = {};
  for (const line of lines.slice(1)) {
    const p = line.indexOf(':');
    if (p < 0) continue;
    const name = line.slice(0, p).toLowerCase();
    const value = line.slice(p + 1).trim();
    headers[name] = headers[name] === undefined ? value : headers[name] + ', ' + value;
  }
  return { statusCode: Number(m[1]), statusMessage: m[2], headers, body: buffer.subarray(idx + 4), raw: buffer };
}

export class RawClient {
  constructor(port, host = '127.0.0.1') {
    this.socket = net.connect({ host, port });
    this.buffer = Buffer.alloc(0);
    this.ended = false;
    this.error = null;
    this.waiters = [];
    this.socket.on('data', c => { this.buffer = Buffer.concat([this.buffer, c]); this._wake(); });
    this.socket.on('end', () => { this.ended = true; this._wake(); });
    this.socket.on('close', () => { this.ended = true; this._wake(); });
    this.socket.on('error', e => { this.error = e; this.ended = true; this._wake(); });
  }
  _wake() {
    const ws = this.waiters.splice(0);
    for (const w of ws) w();
  }
  _wait(ms = 5000) {
    return new Promise((resolve, reject) => {
      if (this.error) return reject(this.error);
      if (this.ended) return resolve();
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(done);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new Error('socket wait timeout; buffered=' + this.buffer.toString('latin1').slice(0, 300)));
      }, ms);
      const done = () => { clearTimeout(timer); resolve(); };
      this.waiters.push(done);
    });
  }
  async waitConnected() {
    if (this.socket.connecting) {
      await new Promise((resolve, reject) => {
        this.socket.once('connect', resolve);
        this.socket.once('error', reject);
      });
    }
  }
  send(data) { this.socket.write(data); }
  async readResponse({ head = false, timeout = 5000 } = {}) {
    const deadline = Date.now() + timeout;
    for (;;) {
      const idx = this.buffer.indexOf(Buffer.from('\r\n\r\n'));
      if (idx >= 0) {
        const parsed = parseRawResponse(this.buffer);
        const status = parsed.statusCode;
        let need = 0;
        if (!head && status !== 304 && status !== 204 && status >= 200) {
          if (parsed.headers['content-length'] !== undefined) need = Number(parsed.headers['content-length']);
          else throw new Error('response lacks content-length: ' + parsed.raw.toString('latin1').slice(0, 300));
        }
        const total = idx + 4 + need;
        if (this.buffer.length >= total) {
          const raw = this.buffer.subarray(0, total);
          this.buffer = this.buffer.subarray(total);
          return parseRawResponse(raw);
        }
      }
      if (this.ended) {
        if (this.error) throw this.error;
        throw new Error('connection closed before complete response; buffered=' + this.buffer.toString('latin1').slice(0, 400));
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('readResponse timeout');
      await this._wait(remaining);
    }
  }
  async waitClosed(timeout = 5000) {
    if (this.ended) return;
    const deadline = Date.now() + timeout;
    while (!this.ended) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('connection did not close');
      await this._wait(remaining);
    }
  }
  close() { this.socket.destroy(); }
}
