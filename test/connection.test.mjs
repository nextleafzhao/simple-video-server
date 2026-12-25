import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { once } from 'node:events';
import { getFreePort, startServer, makeTempDir, removeTempDir, httpRequest, rawExchange, parseRawResponse, RawClient } from './helpers.mjs';

let dir, srv, port, large, slow;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

before(async () => {
  dir = makeTempDir('svs-conn-');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'AAA-content');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'BBB-second-response');
  fs.writeFileSync(path.join(dir, 'empty.txt'), '');
  large = Buffer.allocUnsafe(2500123);
  for (let i = 0; i < large.length; i++) large[i] = (i * 73 + 29) & 255;
  fs.writeFileSync(path.join(dir, 'large.bin'), large);
  slow = Buffer.alloc(16 * 1024 * 1024, 0x5a);
  fs.writeFileSync(path.join(dir, 'slow.bin'), slow);
  port = await getFreePort();
  srv = await startServer([dir, '-p', String(port)]);
});

after(async () => {
  if (srv) await srv.stop();
  if (dir) removeTempDir(dir);
});

test('HTTP/1.1 默认持久连接：同一 socket 连续 GET、HEAD、关闭请求', async () => {
  const c = new RawClient(port);
  try {
    c.send('GET /a.txt HTTP/1.1\r\nHost: test\r\n\r\n');
    let r = await c.readResponse();
    assert.equal(r.statusCode, 200);
    assert.equal(r.headers.connection, 'keep-alive');
    assert.match(r.headers['keep-alive'], /timeout=5/);
    assert.equal(r.body.toString(), 'AAA-content');
    assert.equal(c.ended, false);
    await delay(150);
    assert.equal(c.ended, false);

    c.send('HEAD /a.txt HTTP/1.1\r\nHost: test\r\n\r\n');
    r = await c.readResponse({ head: true });
    assert.equal(r.statusCode, 200);
    assert.equal(r.headers.connection, 'keep-alive');
    assert.equal(r.headers['content-length'], '11');
    assert.equal(r.body.length, 0);
    assert.equal(c.ended, false);

    c.send('GET /b.txt HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n');
    r = await c.readResponse();
    assert.equal(r.statusCode, 200);
    assert.equal(r.headers.connection, 'close');
    assert.equal(r.body.toString(), 'BBB-second-response');
    await c.waitClosed(3000);
  } finally { c.close(); }
});

test('HTTP/1.1 管线化：一次发送三个请求仍按顺序得到三个完整响应', async () => {
  const c = new RawClient(port);
  try {
    c.send('GET /a.txt HTTP/1.1\r\nHost: test\r\n\r\n' +
           'HEAD /b.txt HTTP/1.1\r\nHost: test\r\n\r\n' +
           'GET /b.txt HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n');
    let r = await c.readResponse();
    assert.equal(r.body.toString(), 'AAA-content');
    r = await c.readResponse({ head: true });
    assert.equal(r.statusCode, 200);
    assert.equal(r.headers['content-length'], String(Buffer.byteLength('BBB-second-response')));
    assert.equal(r.body.length, 0);
    r = await c.readResponse();
    assert.equal(r.body.toString(), 'BBB-second-response');
    assert.equal(r.headers.connection, 'close');
    await c.waitClosed(3000);
  } finally { c.close(); }
});

test('HTTP/1.0 默认关闭；带 keep-alive 可复用；close 优先', async () => {
  let c = new RawClient(port);
  try {
    c.send('GET /a.txt HTTP/1.0\r\n\r\n');
    let r = await c.readResponse();
    assert.equal(r.statusCode, 200);
    assert.equal(r.headers.connection, 'close');
    assert.equal(r.body.toString(), 'AAA-content');
    await c.waitClosed(3000);
  } finally { c.close(); }

  c = new RawClient(port);
  try {
    c.send('GET /a.txt HTTP/1.0\r\nConnection: keep-alive\r\n\r\n');
    let r = await c.readResponse();
    assert.equal(r.headers.connection, 'keep-alive');
    assert.equal(r.body.toString(), 'AAA-content');
    assert.equal(c.ended, false);
    c.send('GET /b.txt HTTP/1.0\r\nConnection: keep-alive\r\n\r\n');
    r = await c.readResponse();
    assert.equal(r.headers.connection, 'keep-alive');
    assert.equal(r.body.toString(), 'BBB-second-response');
    c.send('GET /a.txt HTTP/1.1\r\nConnection: keep-alive, close\r\n\r\n');
    r = await c.readResponse();
    assert.equal(r.headers.connection, 'close');
    await c.waitClosed(3000);
  } finally { c.close(); }
});

test('应用层 404、416 不打断持久连接；请求头错误才关闭', async () => {
  const c = new RawClient(port);
  try {
    c.send('GET /missing HTTP/1.1\r\nHost: test\r\n\r\n');
    let r = await c.readResponse();
    assert.equal(r.statusCode, 404);
    assert.equal(r.headers.connection, 'keep-alive');
    assert.equal(c.ended, false);
    c.send('GET /a.txt HTTP/1.1\r\nHost: test\r\nRange: bytes=99-\r\n\r\n');
    r = await c.readResponse();
    assert.equal(r.statusCode, 416);
    assert.equal(r.headers.connection, 'keep-alive');
    c.send('GET /a.txt HTTP/1.1\r\nHost: test\r\nRange: bytes=0-2\r\n\r\n');
    r = await c.readResponse();
    assert.equal(r.statusCode, 206);
    assert.equal(r.body.toString(), 'AAA');
    c.send('GET /%ZZ HTTP/1.1\r\nHost: test\r\n\r\n');
    r = await c.readResponse();
    assert.equal(r.statusCode, 400);
    assert.equal(r.headers.connection, 'close');
    await c.waitClosed(3000);
  } finally { c.close(); }
});

test('持久连接空闲约 5 秒后由服务器关闭', async () => {
  const c = new RawClient(port);
  try {
    c.send('GET /a.txt HTTP/1.1\r\nHost: test\r\n\r\n');
    const r = await c.readResponse();
    assert.equal(r.statusCode, 200);
    const started = Date.now();
    await c.waitClosed(8000);
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 4500, 'elapsed=' + elapsed);
    assert.ok(elapsed < 8000, 'elapsed=' + elapsed);
    let closedLog = '';
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      closedLog = srv.stdout.split(/\r?\n/).find(line => line.includes('reason=idle-timeout')) || '';
      if (closedLog) break;
      await delay(20);
    }
    assert.match(closedLog, /connection closed .*reason=idle-timeout wsa=10060/);
  } finally { c.close(); }
});

test('并发完整下载：多个客户端各自得到正确的大文件字节', async () => {
  const tasks = [];
  for (let i = 0; i < 8; i++) {
    tasks.push(httpRequest(port, { path: '/large.bin', headers: { Connection: 'close' }, timeout: 20000 }));
  }
  const results = await Promise.all(tasks);
  for (const r of results) {
    assert.equal(r.statusCode, 200);
    assert.equal(r.headers['content-length'], String(large.length));
    assert.equal(r.body.length, large.length);
    assert.ok(r.body.equals(large));
  }
});

test('并发 Range：交错区间的状态、长度和内容互不串扰', async () => {
  const tasks = [];
  for (let i = 0; i < 20; i++) {
    const start = 137 + i * 7919;
    const end = start + 4095;
    tasks.push(httpRequest(port, { path: '/large.bin', headers: { Range: 'bytes=' + start + '-' + end, Connection: 'close' }, timeout: 15000 })
      .then(r => ({ r, start, end })));
  }
  const results = await Promise.all(tasks);
  for (const { r, start, end } of results) {
    assert.equal(r.statusCode, 206);
    assert.equal(r.headers['content-range'], 'bytes ' + start + '-' + end + '/' + large.length);
    assert.equal(r.body.length, 4096);
    assert.ok(r.body.equals(large.subarray(start, end + 1)));
  }
});

test('一个不读取数据的慢客户端不阻塞其他请求，断开后服务继续', async () => {
  const slowClient = net.connect({ host: '127.0.0.1', port });
  await once(slowClient, 'connect');
  slowClient.pause();
  slowClient.write('GET /slow.bin HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n');
  await delay(250);
  const started = Date.now();
  const r = await httpRequest(port, { path: '/a.txt', headers: { Connection: 'close' }, timeout: 3000 });
  const elapsed = Date.now() - started;
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.toString(), 'AAA-content');
  assert.ok(elapsed < 1500, 'healthy request was delayed ' + elapsed + 'ms');
  slowClient.destroy();
  await delay(150);
  const again = await httpRequest(port, { path: '/b.txt', headers: { Connection: 'close' } });
  assert.equal(again.statusCode, 200);
  assert.equal(again.body.toString(), 'BBB-second-response');
});

test('客户端下载中途多次断开不会带走服务', async () => {
  for (let i = 0; i < 6; i++) {
    const s = net.connect({ host: '127.0.0.1', port });
    await once(s, 'connect');
    s.write('GET /slow.bin HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n');
    await once(s, 'data');
    s.destroy();
    await once(s, 'close');
  }
  await delay(150);
  const r = await httpRequest(port, { path: '/large.bin', headers: { Range: 'bytes=2499999-2500122', Connection: 'close' }, timeout: 10000 });
  assert.equal(r.statusCode, 206);
  assert.ok(r.body.equals(large.subarray(2499999)));
});

test('测试用回环模式：指定 ::1 时仅通过 IPv6 回环监听', async () => {
  const p6 = await getFreePort('::1');
  const s6 = await startServer([dir, '-p', String(p6)], { bind: '::1' });
  try {
    assert.ok(s6.stdout.includes('(仅 IPv6 回环)'), s6.stdout);
    assert.ok(s6.stdout.includes('http://[::1]:' + p6 + '/'), s6.stdout);
    const r = await httpRequest(p6, { host: '::1', path: '/a.txt', headers: { Connection: 'close' } });
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.toString(), 'AAA-content');
    let opened6 = '';
    const deadline6 = Date.now() + 2000;
    while (Date.now() < deadline6) {
      opened6 = s6.stdout.split(/\r?\n/).find(line => line.includes('connection opened') && line.includes('[::1]:')) || '';
      if (opened6) break;
      await delay(20);
    }
    assert.ok(opened6, 'IPv6 客户端端点应写入日志：' + s6.stdout);
    await assert.rejects(httpRequest(p6, { host: '127.0.0.1', path: '/a.txt', headers: { Connection: 'close' }, timeout: 1500 }));
  } finally { await s6.stop(); }
});

test('最多同时处理 128 个连接：超出时回 503 并关闭，已有请求不受影响', { timeout: 15000 }, async () => {
  const p = await getFreePort();
  const dedicated = await startServer([dir, '-p', String(p)]);
  const idle = [];
  try {
    for (let i = 0; i < 128; i++) {
      const s = net.connect({ host: '127.0.0.1', port: p });
      s.on('error', () => {});
      await once(s, 'connect');
      idle.push(s);
    }
    await delay(150);
    const extra = parseRawResponse(await rawExchange(p, 'GET /a.txt HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n'));
    assert.equal(extra.statusCode, 503);
    assert.equal(extra.headers.connection, 'close');
    assert.equal(extra.body.toString(), 'Service Unavailable\n');

    for (const s of idle) s.destroy();
    idle.length = 0;
    let ok;
    for (let i = 0; i < 30; i++) {
      await delay(30);
      ok = await httpRequest(p, { path: '/a.txt', headers: { Connection: 'close' } });
      if (ok.statusCode === 200) break;
    }
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.body.toString(), 'AAA-content');
    assert.equal(dedicated.exited, false);
  } finally {
    for (const s of idle) s.destroy();
    await dedicated.stop();
  }
});

test('关闭测试服务器后同一端口可立即重新监听', async () => {
  const p = await getFreePort();
  let one = await startServer([dir, '-p', String(p)]);
  assert.match(one.stdout, new RegExp('监听端口: ' + p));
  await one.stop();
  const two = await startServer([dir, '-p', String(p)]);
  try {
    assert.match(two.stdout, new RegExp('监听端口: ' + p));
    const r = await httpRequest(p, { path: '/a.txt', headers: { Connection: 'close' } });
    assert.equal(r.statusCode, 200);
  } finally { await two.stop(); }
});
