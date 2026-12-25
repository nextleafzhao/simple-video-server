import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { once } from 'node:events';
import { getFreePort, startServer, makeTempDir, removeTempDir, httpRequest, rawExchange, parseRawResponse, RawClient } from './helpers.mjs';

let base, dir, srv, port;
let pauseBody;
const PAUSE_BYTES = 32 * 1024 * 1024;
const oldDate = new Date(Date.UTC(1994, 10, 6, 8, 49, 37));

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function withTimeout(promise, ms, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })
    ]);
  } finally { clearTimeout(timer); }
}
async function raw(payload) {
  return parseRawResponse(await rawExchange(port, payload));
}
function getClose(target, extraHeaders = '') {
  return raw('GET ' + target + ' HTTP/1.1\r\nHost: test\r\n' + extraHeaders + 'Connection: close\r\n\r\n');
}

before(async () => {
  base = makeTempDir('svs-compat-');
  dir = path.join(base, '共享 root');
  fs.mkdirSync(dir);
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(base, 'outside.txt'), 'TOP-SECRET-OUTSIDE');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'AAA');
  fs.writeFileSync(path.join(dir, 'sub', 'b.txt'), 'BBB');
  fs.writeFileSync(path.join(dir, 'old.txt'), 'OLD');
  fs.utimesSync(path.join(dir, 'old.txt'), oldDate, oldDate);
  fs.writeFileSync(path.join(dir, '.mp4'), 'dotfile');
  fs.writeFileSync(path.join(dir, '.hidden.mp4'), 'hidden-video');
  fs.writeFileSync(path.join(dir, '..mp4'), 'double-dot-video');
  fs.writeFileSync(path.join(dir, 'normal.mp4'), 'normal-video');
  pauseBody = Buffer.alloc(PAUSE_BYTES, 0x5a);
  fs.writeFileSync(path.join(dir, 'pause.bin'), pauseBody);
  port = await getFreePort();
  srv = await startServer([dir, '-p', String(port)]);
});

after(async () => {
  if (srv) await srv.stop();
  if (base) removeTempDir(base);
});

test('修复1：暂停读取 32 秒后恢复，仍收完整个 32 MiB 正文', { timeout: 70000 }, async () => {
  const s = net.connect({ host: '127.0.0.1', port });
  try {
    await once(s, 'connect');
    s.pause();
    s.write('GET /pause.bin HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n');
    await delay(32000);

    const chunks = [];
    let streamError = null;
    const finished = new Promise(resolve => {
      s.on('data', chunk => chunks.push(chunk));
      s.on('end', () => resolve());
      s.on('close', () => resolve());
      s.on('error', err => { streamError = err; resolve(); });
    });
    s.resume();
    await withTimeout(finished, 20000, '恢复读取后未在 20 秒内收完下载');
    assert.equal(streamError, null);
    const r = parseRawResponse(Buffer.concat(chunks));
    assert.equal(r.statusCode, 200);
    assert.equal(r.headers['content-length'], String(PAUSE_BYTES));
    assert.equal(r.body.length, PAUSE_BYTES, '正文在暂停恢复后不完整');
    assert.ok(r.body.equals(pauseBody));
  } finally { s.destroy(); }
  assert.equal(srv.exited, false);
  const after = await getClose('/a.txt');
  assert.equal(after.statusCode, 200);
  assert.equal(after.body.toString(), 'AAA');
});

test('修复2a：请求头中间停顿 6 秒后补发，仍返回 200 和完整正文', { timeout: 20000 }, async () => {
  const c = new RawClient(port);
  try {
    c.send('GET /a.txt HTTP/1.1\r\nHost: test\r\n');
    await delay(6000);
    assert.equal(c.ended, false, '请求头未收完就断开');
    c.send('Connection: close\r\n\r\n');
    const r = await c.readResponse({ timeout: 3000 });
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.toString(), 'AAA');
  } finally { c.close(); }
});

test('修复2b：新连接先沉默 6 秒再发完整请求，仍返回 200', { timeout: 20000 }, async () => {
  const c = new RawClient(port);
  try {
    await c.waitConnected();
    await delay(6000);
    assert.equal(c.ended, false, '新连接在等待首个请求时提前断开');
    c.send('GET /a.txt HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n');
    const r = await c.readResponse({ timeout: 3000 });
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.toString(), 'AAA');
  } finally { c.close(); }
});

test('修复2c：请求头约 60 秒仍未收完才关闭，之后服务继续可用', { timeout: 75000 }, async () => {
  const c = new RawClient(port);
  try {
    c.send('GET /a.txt HTTP/1.1\r\nHost: test\r\n');
    const started = Date.now();
    await c.waitClosed(67000);
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 59000, '请求头过早关闭：' + elapsed + 'ms');
    assert.ok(elapsed <= 66000, '请求头超时过长：' + elapsed + 'ms');
    let timeoutLog = '';
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      timeoutLog = srv.stdout.split(/\r?\n/).find(line => line.includes('reason=request-header-timeout')) || '';
      if (timeoutLog) break;
      await delay(20);
    }
    assert.match(timeoutLog, /connection closed .*reason=request-header-timeout wsa=10060/);
  } finally { c.close(); }
  assert.equal(srv.exited, false);
  const after = await getClose('/a.txt');
  assert.equal(after.statusCode, 200);
  assert.equal(after.body.toString(), 'AAA');
});

test('修复3a：IMF-fixdate、RFC 850、asctime 命中文件时间都返回 304', async () => {
  const base = await getClose('/old.txt');
  assert.equal(base.statusCode, 200);
  assert.equal(base.headers['last-modified'], 'Sun, 06 Nov 1994 08:49:37 GMT');
  const cases = [
    ['IMF-fixdate 同一秒', 'Sun, 06 Nov 1994 08:49:37 GMT'],
    ['RFC 850 同一秒', 'Sunday, 06-Nov-94 08:49:37 GMT'],
    ['asctime 同一秒（按 UTC）', 'Sun Nov  6 08:49:37 1994'],
    ['asctime 未来日期', 'Fri Jan  1 00:00:00 2100'],
    ['RFC 850 两位年 00 → 2000', 'Sunday, 06-Nov-00 08:49:37 GMT'],
    ['asctime 较晚一年', 'Sun Nov  6 08:49:37 1995']
  ];
  for (const [label, value] of cases) {
    const r = await getClose('/old.txt', 'If-Modified-Since: ' + value + '\r\n');
    assert.equal(r.statusCode, 304, label);
    assert.equal(r.body.length, 0, label);
    assert.equal(r.headers.etag, base.headers.etag, label);
  }
});

test('修复3b：更早日期、两位年 68 → 1968、非法日期仍返回完整 200', async () => {
  const cases = [
    ['RFC 850 两位年 68 → 1968', 'Sunday, 06-Nov-68 08:49:37 GMT'],
    ['asctime 早一天', 'Sun Nov  5 08:49:37 1994'],
    ['非日期', 'not-a-date'],
    ['错误时区名', 'Sun, 06 Nov 1994 08:49:37 UTC'],
    ['非法小时', 'Sun Nov  6 24:49:37 1994'],
    ['错误的世界标准时拼写', 'Sunday, 06-Nov-94 08:49:37 UTC'],
    ['IMF-fixdate 错误星期名', 'Xxx, 06 Nov 1994 08:49:37 GMT'],
    ['RFC 850 错误星期名', 'Xyzday, 06-Nov-94 08:49:37 GMT'],
    ['asctime 错误星期名', 'Xyz Nov  6 08:49:37 1994'],
    ['错误长度', 'Sun, 06 Nov 1994 08:49:37 GM']
  ];
  for (const [label, value] of cases) {
    const r = await getClose('/old.txt', 'If-Modified-Since: ' + value + '\r\n');
    assert.equal(r.statusCode, 200, label);
    assert.equal(r.headers['content-length'], '3', label);
    assert.equal(r.body.toString(), 'OLD', label);
  }
});

test('修复4a：http/https 绝对 URL 请求目标按路径和查询提供文件', async () => {
  const targets = [
    ['http://localhost/a.txt', 'AAA'],
    ['HTTP://LOCALHOST/a.txt', 'AAA'],
    ['https://example.com/a.txt?download=1', 'AAA'],
    ['http://user@localhost:' + port + '/a.txt?next=/sub/b.txt', 'AAA'],
    ['http://localhost/sub/b.txt', 'BBB'],
    ['http://localhost/sub/../a.txt', 'AAA']
  ];
  for (const [target, body] of targets) {
    const r = await raw('GET ' + target + ' HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n');
    assert.equal(r.statusCode, 200, target);
    assert.equal(r.body.toString(), body, target);
  }
});

test('修复4b：无路径、仅查询串的绝对 URL 返回根目录；越根点段严格拒绝', async () => {
  for (const target of ['http://localhost', 'http://localhost:' + port + '?x=1', 'https://example.com#top']) {
    const r = await raw('GET ' + target + ' HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n');
    assert.equal(r.statusCode, 200, target);
    assert.equal(r.headers['content-type'], 'text/html; charset=utf-8', target);
    assert.ok(r.body.toString('utf8').includes('href="/a.txt"'), target);
  }
  for (const target of ['http://localhost/../a.txt', 'http://localhost/sub/../../a.txt', 'http://localhost/../outside.txt', 'http://localhost/sub/../../outside.txt']) {
    const r = await raw('GET ' + target + ' HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n');
    assert.equal(r.statusCode, 403, target);
    assert.equal(r.body.toString(), 'Forbidden\n', target);
    assert.ok(!r.body.includes(Buffer.from('TOP-SECRET-OUTSIDE')), target);
  }
});

test('修复5a：目录内普通、编码及混合点段规范化后取回正确文件', async () => {
  const cases = [
    ['/sub/../a.txt', 'AAA'],
    ['/sub/%2e%2e/a.txt', 'AAA'],
    ['/sub/./b.txt', 'BBB'],
    ['/sub/../sub/b.txt', 'BBB'],
    ['/sub/./../a.txt', 'AAA'],
    ['/sub%2f..%2fa.txt', 'AAA'],
    ['//sub//./b.txt', 'BBB']
  ];
  for (const [target, expected] of cases) {
    const r = await getClose(target);
    assert.equal(r.statusCode, 200, target);
    assert.equal(r.headers['content-type'], 'text/plain; charset=utf-8', target);
    assert.equal(r.body.toString(), expected, target);
  }
});

test('修复5b：越根点段严格拒绝；编码分隔符、反斜杠等仍拒绝', async () => {
  let r = await getClose('/sub/..');
  assert.equal(r.statusCode, 200);
  let html = r.body.toString('utf8');
  assert.ok(html.includes('<title>/</title>'));
  assert.ok(html.includes('<h2>📂 /</h2>'));
  assert.ok(html.includes('href="/a.txt"'));
  assert.ok(!html.includes('上级目录'));

  r = await getClose('/sub/../sub/');
  assert.equal(r.statusCode, 200);
  html = r.body.toString('utf8');
  assert.ok(html.includes('<title>/sub/</title>'));
  assert.ok(html.includes('<h2>📂 /sub/</h2>'));
  assert.ok(html.includes('href="/">上级目录</a>'));
  assert.ok(html.includes('href="/sub/b.txt"'));

  for (const target of ['/../a.txt', '/%2e%2e/a.txt', '/sub/../../a.txt', '/sub/%2e%2e/%2e%2e/a.txt', '/.%2e/a.txt', '/../outside.txt']) {
    const bad = await getClose(target);
    assert.equal(bad.statusCode, 403, target);
    assert.equal(bad.body.toString(), 'Forbidden\n', target);
    assert.ok(!bad.body.includes(Buffer.from('TOP-SECRET-OUTSIDE')), target);
  }
  for (const target of ['/sub/..%5c..%5ca.txt', '/sub%2f..%2f..%2foutside.txt', '/sub/..%2f..%2fa.txt']) {
    const bad = await getClose(target);
    assert.equal(bad.statusCode, 403, target);
    assert.ok(!bad.body.includes(Buffer.from('TOP-SECRET-OUTSIDE')), target);
  }
});

test('修复6：纯扩展名点文件使用默认 MIME，其他点文件仍按最后扩展名', async () => {
  const cases = [
    ['/.mp4', 'application/octet-stream', 'dotfile'],
    ['/.hidden.mp4', 'video/mp4', 'hidden-video'],
    ['/..mp4', 'video/mp4', 'double-dot-video'],
    ['/normal.mp4', 'video/mp4', 'normal-video']
  ];
  for (const [target, type, body] of cases) {
    const r = await getClose(target);
    assert.equal(r.statusCode, 200, target);
    assert.equal(r.headers['content-type'], type, target);
    assert.equal(r.body.toString(), body, target);
  }
});
