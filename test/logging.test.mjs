import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { exePath, root, getFreePort, startServer, makeTempDir, removeTempDir, httpRequest, rawExchange, parseRawResponse, RawClient } from './helpers.mjs';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function parseLog(line) {
  const m = /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})\] \[(INFO|WARN|ERROR)\] (?:\[conn=(\d+)(?: req=(\d+))?\] )?(?:\[([^\]]+)\] )?(.*)$/.exec(line);
  if (!m) return null;
  let event = 'other';
  if (m[6].startsWith('connection opened')) event = 'opened';
  else if (m[6].startsWith('connection closed')) event = 'closed';
  else if (m[6].startsWith('request ')) event = 'request';
  else if (m[6].startsWith('response ')) event = 'response';
  else if (m[6].startsWith('overload ')) event = 'overload';
  else if (m[6].startsWith('logger dropped')) event = 'dropped';
  return { time: m[1], level: m[2], conn: m[3], req: m[4], peer: m[5], body: m[6], event };
}

function parsedLines(text) {
  return text.split(/\r?\n/).map(parseLog).filter(Boolean);
}

async function waitUntil(check, label, timeout = 5000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error('等待超时：' + label);
    await delay(20);
  }
}

function connEvents(srv, conn) {
  return parsedLines(srv.stdout).filter(e => e.conn === String(conn));
}

async function waitConn(srv, conn, event, req = null, timeout = 5000) {
  return waitUntil(() => connEvents(srv, conn).find(e => e.event === event && (req === null || e.req === String(req))),
    'conn=' + conn + ' ' + event + (req === null ? '' : ' req=' + req), timeout);
}

function getField(body, key) {
  const m = new RegExp('(?:^| )' + key + '=(?:"((?:\\\\.|[^"\\\\])*)"|(\\S+))').exec(body);
  return m ? (m[1] !== undefined ? m[1] : m[2]) : undefined;
}

function spawnCtrlC(pid) {
  const script = [
    '$src = @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class CtrlHelper {',
    '  [DllImport("kernel32.dll", SetLastError=true)] static extern bool FreeConsole();',
    '  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AttachConsole(uint pid);',
    '  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);',
    '  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GenerateConsoleCtrlEvent(uint evt, uint group);',
    '  public static string Send(uint pid) {',
    '    FreeConsole();',
    '    if (!AttachConsole(pid)) return "attach-failed " + Marshal.GetLastWin32Error();',
    '    SetConsoleCtrlHandler(IntPtr.Zero, true);',
    '    bool ok = GenerateConsoleCtrlEvent(0, 0);',
    '    int err = Marshal.GetLastWin32Error();',
    '    FreeConsole();',
    '    return (ok ? "sent" : "send-failed") + " " + err;',
    '  }',
    '}',
    '"@',
    'Add-Type -TypeDefinition $src',
    '[CtrlHelper]::Send([uint32]' + pid + ')'
  ].join('\n');
  return spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

test('详细访问日志：请求头、响应元数据、错误码与关闭原因', async () => {
  const dir = makeTempDir('svs-log-fields-');
  const helloPath = path.join(dir, 'hello.txt');
  fs.writeFileSync(helloPath, '0123456789abcdef');
  fs.writeFileSync(path.join(dir, 'empty.txt'), '');
  const past = new Date(Math.floor(Date.now() / 1000) * 1000 - 5000);
  fs.utimesSync(helloPath, past, past);
  const helloStat = fs.statSync(helloPath);
  const requestEtag = 'W/"' + helloStat.size.toString(16) + '-' + Math.floor(helloStat.mtimeMs).toString(16) + '"';
  const lastModified = past.toUTCString();
  const port = await getFreePort();
  const srv = await startServer([dir, '-p', String(port)]);
  try {
    const r1 = await httpRequest(port, {
      path: '/hello.txt',
      headers: {
        Host: 'media.test:9000',
        'User-Agent': 'TestPlayer/2.0',
        Referer: 'http://alice:secret@media.test/watch?token=hidden#frag',
        Range: 'bytes=2-5',
        'If-Range': lastModified,
        'If-None-Match': '"old", "older"',
        'If-Modified-Since': 'Sun, 06 Nov 1994 08:49:37 GMT',
        Connection: 'close'
      }
    });
    assert.equal(r1.statusCode, 206);
    assert.equal(r1.body.toString(), '2345');
    const etag = r1.headers.etag;
    assert.equal(etag, requestEtag);
    const req1 = await waitConn(srv, 1, 'request');
    assert.equal(req1.level, 'INFO');
    assert.match(req1.peer, /^127\.0\.0\.1:\d+$/);
    assert.equal(getField(req1.body, 'method'), 'GET');
    assert.equal(getField(req1.body, 'path'), '/hello.txt');
    assert.equal(getField(req1.body, 'version'), 'HTTP/1.1');
    assert.equal(getField(req1.body, 'host'), 'media.test:9000');
    assert.equal(getField(req1.body, 'ua'), 'TestPlayer/2.0');
    assert.equal(getField(req1.body, 'referer'), 'http://media.test/watch');
    assert.equal(getField(req1.body, 'range'), 'bytes=2-5');
    assert.equal(getField(req1.body, 'if_range'), lastModified);
    assert.equal(getField(req1.body, 'if_none_match'), '\\"old\\", \\"older\\"');
    assert.equal(getField(req1.body, 'if_modified_since'), 'Sun, 06 Nov 1994 08:49:37 GMT');
    assert.equal(getField(req1.body, 'range_duplicate'), undefined);
    const res1 = await waitConn(srv, 1, 'response');
    assert.equal(getField(res1.body, 'status'), '206');
    assert.equal(getField(res1.body, 'mime'), 'text/plain; charset=utf-8');
    assert.equal(getField(res1.body, 'content_length'), '4');
    assert.equal(getField(res1.body, 'content_range'), 'bytes 2-5/16');
    assert.equal(getField(res1.body, 'keep_alive'), 'no');
    assert.equal(getField(res1.body, 'sent_body'), '4');
    assert.equal(getField(res1.body, 'expected_body'), '4');
    assert.match(getField(res1.body, 'duration_ms'), /^\d+$/);
    assert.equal(getField(res1.body, 'outcome'), 'completed');
    const close1 = await waitConn(srv, 1, 'closed');
    assert.equal(getField(close1.body, 'reason'), 'connection-close');
    assert.equal(getField(close1.body, 'requests'), '1');
    assert.equal(getField(close1.body, 'body_bytes'), '4');
    assert.match(getField(close1.body, 'duration_ms'), /^\d+$/);

    const r2 = await httpRequest(port, { method: 'HEAD', path: '/hello.txt', headers: { Connection: 'close' } });
    assert.equal(r2.statusCode, 200);
    const req2 = await waitConn(srv, 2, 'request');
    assert.equal(getField(req2.body, 'method'), 'HEAD');
    assert.equal(getField(req2.body, 'path'), '/hello.txt');
    const res2 = await waitConn(srv, 2, 'response');
    assert.equal(getField(res2.body, 'status'), '200');
    assert.equal(getField(res2.body, 'content_length'), '16');
    assert.equal(getField(res2.body, 'sent_body'), '0');
    assert.equal(getField(res2.body, 'expected_body'), '0');
    assert.equal(getField(res2.body, 'outcome'), 'completed');
    const close2 = await waitConn(srv, 2, 'closed');
    assert.equal(getField(close2.body, 'body_bytes'), '0');

    const r3 = await httpRequest(port, { path: '/hello.txt', headers: { Range: 'bytes=99-', Connection: 'close' } });
    assert.equal(r3.statusCode, 416);
    const req3 = await waitConn(srv, 3, 'request');
    assert.equal(getField(req3.body, 'range'), 'bytes=99-');
    const res3 = await waitConn(srv, 3, 'response');
    assert.equal(getField(res3.body, 'status'), '416');
    assert.equal(getField(res3.body, 'content_range'), 'bytes */16');
    assert.equal(getField(res3.body, 'content_length'), String(r3.body.length));
    assert.equal(getField(res3.body, 'sent_body'), String(r3.body.length));
    assert.equal(getField(res3.body, 'expected_body'), String(r3.body.length));
    assert.equal(getField(res3.body, 'outcome'), 'completed');
    await waitConn(srv, 3, 'closed');

    const r4 = await httpRequest(port, { path: '/hello.txt', headers: { 'If-None-Match': etag, Connection: 'close' } });
    assert.equal(r4.statusCode, 304);
    const req4 = await waitConn(srv, 4, 'request');
    assert.equal(getField(req4.body, 'if_none_match'), etag.replaceAll('"', '\\"'));
    const res4 = await waitConn(srv, 4, 'response');
    assert.equal(getField(res4.body, 'status'), '304');
    assert.equal(getField(res4.body, 'mime'), '-');
    assert.equal(getField(res4.body, 'content_length'), '-');
    assert.equal(getField(res4.body, 'content_range'), '-');
    assert.equal(getField(res4.body, 'sent_body'), '0');
    assert.equal(getField(res4.body, 'expected_body'), '0');
    assert.equal(getField(res4.body, 'outcome'), 'completed');
    await waitConn(srv, 4, 'closed');

    const r5 = await httpRequest(port, { path: '/', headers: { Connection: 'close' } });
    assert.equal(r5.statusCode, 200);
    const res5 = await waitConn(srv, 5, 'response');
    assert.equal(getField(res5.body, 'mime'), 'text/html; charset=utf-8');
    assert.equal(getField(res5.body, 'content_length'), String(r5.body.length));
    assert.equal(getField(res5.body, 'sent_body'), String(r5.body.length));
    assert.equal(getField(res5.body, 'expected_body'), String(r5.body.length));
    await waitConn(srv, 5, 'closed');

    const r6 = await httpRequest(port, { path: '/empty.txt', headers: { Connection: 'close' } });
    assert.equal(r6.statusCode, 200);
    const res6 = await waitConn(srv, 6, 'response');
    assert.equal(getField(res6.body, 'content_length'), '0');
    assert.equal(getField(res6.body, 'sent_body'), '0');
    assert.equal(getField(res6.body, 'expected_body'), '0');
    assert.equal(getField(res6.body, 'outcome'), 'completed');
    await waitConn(srv, 6, 'closed');

    const r7 = await httpRequest(port, { path: '/missing.txt', headers: { Connection: 'close' } });
    assert.equal(r7.statusCode, 404);
    const res7 = await waitConn(srv, 7, 'response');
    assert.equal(getField(res7.body, 'status'), '404');
    assert.equal(getField(res7.body, 'cause'), 'attributes');
    assert.equal(getField(res7.body, 'winerr'), '2');
    assert.equal(getField(res7.body, 'sent_body'), String(r7.body.length));
    assert.equal(getField(res7.body, 'outcome'), 'completed');
    await waitConn(srv, 7, 'closed');

    const r8 = await httpRequest(port, { method: 'POST', path: '/hello.txt', headers: { Connection: 'close' } });
    assert.equal(r8.statusCode, 405);
    const req8 = await waitConn(srv, 8, 'request');
    assert.equal(getField(req8.body, 'method'), 'POST');
    assert.equal(getField(req8.body, 'path'), '-');
    const res8 = await waitConn(srv, 8, 'response');
    assert.equal(getField(res8.body, 'status'), '405');
    assert.equal(getField(res8.body, 'reason'), 'unsupported-method');
    assert.equal(getField(res8.body, 'sent_body'), String(r8.body.length));
    await waitConn(srv, 8, 'closed');

    await rawExchange(port, 'BAD\r\n\r\n');
    const res9 = await waitConn(srv, 9, 'response');
    assert.equal(connEvents(srv, 9).filter(e => e.event === 'request').length, 0);
    assert.equal(getField(res9.body, 'method'), '-');
    assert.equal(getField(res9.body, 'path'), '-');
    assert.equal(getField(res9.body, 'status'), '400');
    assert.equal(getField(res9.body, 'reason'), 'bad-request-line');
    assert.equal(getField(res9.body, 'outcome'), 'completed');
    const close9 = await waitConn(srv, 9, 'closed');
    assert.equal(getField(close9.body, 'reason'), 'request-rejected');

    await rawExchange(port, 'GET /hello.txt HTTP/1.0\r\n\r\n');
    const req10 = await waitConn(srv, 10, 'request');
    assert.equal(getField(req10.body, 'version'), 'HTTP/1.0');
    assert.equal(getField(req10.body, 'host'), '-');
    assert.equal(getField(req10.body, 'ua'), '-');
    const res10 = await waitConn(srv, 10, 'response');
    assert.equal(getField(res10.body, 'status'), '200');
    assert.equal(getField(res10.body, 'keep_alive'), 'no');
    assert.equal(getField(res10.body, 'outcome'), 'completed');
    const close10 = await waitConn(srv, 10, 'closed');
    assert.equal(getField(close10.body, 'reason'), 'http10-close');

    await rawExchange(port, 'GET /hello.txt HTTP/2.0\r\nHost: test\r\n\r\n');
    const res11 = await waitConn(srv, 11, 'response');
    assert.equal(getField(res11.body, 'status'), '505');
    assert.equal(getField(res11.body, 'reason'), 'unsupported-version');
    assert.equal(connEvents(srv, 11).filter(e => e.event === 'request').length, 0);
    const close11 = await waitConn(srv, 11, 'closed');
    assert.equal(getField(close11.body, 'reason'), 'request-rejected');

    await rawExchange(port, 'GET /hello.txt HTTP/1.1\r\nHost: test\r\nX-Fill: ' + 'x'.repeat(17000) + '\r\n\r\n');
    const res12 = await waitConn(srv, 12, 'response');
    assert.equal(getField(res12.body, 'status'), '431');
    assert.equal(getField(res12.body, 'reason'), 'header-too-large');
    assert.equal(getField(res12.body, 'outcome'), 'completed');
    assert.equal(connEvents(srv, 12).filter(e => e.event === 'request').length, 0);
    const close12 = await waitConn(srv, 12, 'closed');
    assert.equal(getField(close12.body, 'reason'), 'header-too-large');

    await rawExchange(port, 'GET /%ZZ HTTP/1.1\r\nHost: test\r\n\r\n');
    const req13 = await waitConn(srv, 13, 'request');
    assert.equal(getField(req13.body, 'path'), '-');
    const res13 = await waitConn(srv, 13, 'response');
    assert.equal(getField(res13.body, 'status'), '400');
    assert.equal(getField(res13.body, 'reason'), 'invalid-path-encoding');
    assert.equal(getField(res13.body, 'outcome'), 'completed');
    const close13 = await waitConn(srv, 13, 'closed');
    assert.equal(getField(close13.body, 'reason'), 'request-rejected');

    assert.ok(!srv.stdout.includes('hidden'));
    assert.ok(!srv.stdout.includes('secret'));
    assert.equal(srv.stderr, '');
  } finally {
    await srv.stop();
    removeTempDir(dir);
  }
});

test('诊断字段转义、隐私脱敏与长度上界', async () => {
  const dir = makeTempDir('svs-log-escape-');
  fs.writeFileSync(path.join(dir, 'hello.txt'), 'hello');
  const port = await getFreePort();
  const srv = await startServer([dir, '-p', String(port)]);
  try {
    await rawExchange(port, 'GET http://alice:secret@127.0.0.1/hello.txt?token=topsecret HTTP/1.1\r\nHost: test\r\nReferer: http://bob:pw@ref.test/path?x=leak#f\r\nConnection: close\r\n\r\n');
    const req1 = await waitConn(srv, 1, 'request');
    assert.equal(getField(req1.body, 'path'), '/hello.txt');
    assert.equal(getField(req1.body, 'referer'), 'http://ref.test/path');
    for (const hidden of ['topsecret', 'alice', 'secret', 'bob', 'pw', 'x=leak']) {
      assert.ok(!srv.stdout.includes(hidden), '日志泄露：' + hidden);
    }

    const rawUa = Buffer.concat([
      Buffer.from('GET /hello.txt HTTP/1.1\r\nHost: test\r\nUser-Agent: a\t', 'latin1'),
      Buffer.from([0xff, 0xc2, 0x80, 0xe2, 0x80, 0xae]),
      Buffer.from('\r\nConnection: close\r\n\r\n', 'latin1')
    ]);
    await rawExchange(port, rawUa);
    const req2 = await waitConn(srv, 2, 'request');
    assert.equal(getField(req2.body, 'ua'), 'a\\x09\\xff\\u0080\\u202e');
    assert.ok(!req2.body.includes('\u202e'));
    assert.ok(!req2.body.includes('\ufffd'));

    await rawExchange(port, 'GET /a%22b%E2%80%AEc HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n');
    const req3 = await waitConn(srv, 3, 'request');
    assert.equal(getField(req3.body, 'path'), '/a\\"b\\u202ec');
    assert.ok(!req3.body.includes('\u202e'));

    const longPath = '/' + 'a'.repeat(1500);
    const longUa = 'u'.repeat(400);
    await rawExchange(port, 'GET ' + longPath + ' HTTP/1.1\r\nHost: test\r\nUser-Agent: ' + longUa + '\r\nConnection: close\r\n\r\n');
    const req4 = await waitConn(srv, 4, 'request');
    assert.equal(getField(req4.body, 'path'), '/' + 'a'.repeat(1020) + '...');
    assert.equal(getField(req4.body, 'ua'), 'u'.repeat(253) + '...');
    assert.ok(req4.body.length < 1600, 'len=' + req4.body.length);

    await rawExchange(port, Buffer.from('GET /' + '视'.repeat(400) + ' HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n'));
    const req5 = await waitConn(srv, 5, 'request');
    assert.equal(getField(req5.body, 'path'), '/' + '视'.repeat(340) + '...');
    assert.ok(!req5.body.includes('\ufffd'));
    assert.equal(srv.stderr, '');
  } finally {
    await srv.stop();
    removeTempDir(dir);
  }
});

test('管线化逐条记录，并发日志整行不穿插，正常断开记录原因', async () => {
  const dir = makeTempDir('svs-log-flow-');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'AAA');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'BBBB');
  fs.writeFileSync(path.join(dir, 'c.txt'), 'CCCCC');
  const port = await getFreePort();
  const srv = await startServer([dir, '-p', String(port)]);
  try {
    await rawExchange(port,
      'GET /a.txt HTTP/1.1\r\nHost: test\r\n\r\n' +
      'HEAD /b.txt HTTP/1.1\r\nHost: test\r\n\r\n' +
      'GET /c.txt HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n');
    const close1 = await waitConn(srv, 1, 'closed');
    const ev1 = connEvents(srv, 1);
    assert.deepEqual(ev1.filter(e => e.event === 'request').map(e => [e.req, getField(e.body, 'method'), getField(e.body, 'path')]), [
      ['1', 'GET', '/a.txt'], ['2', 'HEAD', '/b.txt'], ['3', 'GET', '/c.txt']
    ]);
    const rs1 = ev1.filter(e => e.event === 'response');
    assert.deepEqual(rs1.map(e => [e.req, getField(e.body, 'status'), getField(e.body, 'sent_body'), getField(e.body, 'expected_body')]), [
      ['1', '200', '3', '3'], ['2', '200', '0', '0'], ['3', '200', '5', '5']
    ]);
    assert.equal(getField(rs1[1].body, 'content_length'), '4');
    assert.equal(getField(close1.body, 'requests'), '3');
    assert.equal(getField(close1.body, 'body_bytes'), '8');
    assert.equal(getField(close1.body, 'reason'), 'connection-close');

    const client = new RawClient(port);
    try {
      await client.waitConnected();
      client.send('GET /a.txt HTTP/1.1\r\nHost: test\r\n\r\n');
      const r = await client.readResponse();
      assert.equal(r.statusCode, 200);
      client.socket.end();
      await client.waitClosed(3000);
    } finally { client.close(); }
    const close2 = await waitConn(srv, 2, 'closed');
    assert.equal(getField(close2.body, 'reason'), 'client-closed');
    assert.equal(getField(close2.body, 'requests'), '1');
    assert.equal(getField(close2.body, 'body_bytes'), '3');

    const conns = Array.from({ length: 24 }, (_, i) => i + 3);
    const results = await Promise.all(conns.map(() => httpRequest(port, { path: '/a.txt', headers: { Connection: 'close' } })));
    for (const r of results) {
      assert.equal(r.statusCode, 200);
      assert.equal(r.body.toString(), 'AAA');
    }
    await waitUntil(() => {
      const ev = parsedLines(srv.stdout);
      return conns.every(id => ev.some(e => e.conn === String(id) && e.event === 'closed'));
    }, '并发连接的全部日志', 6000);
    for (const id of conns) {
      const ev = connEvents(srv, id);
      assert.deepEqual(ev.map(e => e.event), ['opened', 'request', 'response', 'closed'], 'conn=' + id);
      assert.equal(getField(ev[2].body, 'sent_body'), '3');
      assert.equal(getField(ev[2].body, 'outcome'), 'completed');
      assert.equal(getField(ev[3].body, 'reason'), 'connection-close');
    }
    assert.equal(srv.stderr, '');
  } finally {
    await srv.stop();
    removeTempDir(dir);
  }
});

test('大文件响应中断记录实发字节和 Winsock 码，之后服务继续可用', { timeout: 15000 }, async () => {
  const dir = makeTempDir('svs-log-abort-');
  fs.writeFileSync(path.join(dir, 'big.bin'), '');
  fs.truncateSync(path.join(dir, 'big.bin'), 128 * 1024 * 1024);
  fs.writeFileSync(path.join(dir, 'ok.txt'), 'ok');
  const port = await getFreePort();
  const srv = await startServer([dir, '-p', String(port)]);
  let slow;
  try {
    slow = net.connect({ host: '127.0.0.1', port });
    await once(slow, 'connect');
    slow.pause();
    slow.on('error', () => {});
    slow.write('GET /big.bin HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n');
    await waitConn(srv, 1, 'request');
    await delay(120);
    slow.destroy();
    const res = await waitConn(srv, 1, 'response', 1, 5000);
    assert.equal(getField(res.body, 'status'), '200');
    assert.equal(getField(res.body, 'outcome'), 'aborted');
    assert.equal(getField(res.body, 'cause'), 'send');
    assert.match(getField(res.body, 'wsa'), /^\d+$/);
    assert.ok(Number(getField(res.body, 'wsa')) > 0);
    const sent = Number(getField(res.body, 'sent_body'));
    const expected = 128 * 1024 * 1024;
    assert.equal(Number(getField(res.body, 'expected_body')), expected);
    assert.ok(sent > 0 && sent < expected, 'sent=' + sent);
    const close = await waitConn(srv, 1, 'closed');
    assert.equal(getField(close.body, 'reason'), 'response-aborted');
    assert.equal(getField(close.body, 'body_bytes'), String(sent));
    assert.equal(getField(close.body, 'wsa'), getField(res.body, 'wsa'));

    const ok = await httpRequest(port, { path: '/ok.txt', headers: { Connection: 'close' } });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.body.toString(), 'ok');
    const res2 = await waitConn(srv, 2, 'response');
    assert.equal(getField(res2.body, 'status'), '200');
    assert.equal(getField(res2.body, 'outcome'), 'completed');
    await waitConn(srv, 2, 'closed');
    assert.equal(srv.stderr, '');
  } finally {
    if (slow) slow.destroy();
    await srv.stop();
    removeTempDir(dir);
  }
});

test('错误响应发送中断时保留发送主因和原始 Win32 错误', { timeout: 15000 }, async () => {
  const dir = makeTempDir('svs-log-send-error-');
  fs.writeFileSync(path.join(dir, 'ok.txt'), 'ok');
  const port = await getFreePort();
  const srv = await startServer([dir, '-p', String(port)]);
  let client;
  try {
    client = net.connect({ host: '127.0.0.1', port });
    client.on('error', () => {});
    await once(client, 'connect');
    client.pause();
    const request = 'GET /missing.txt HTTP/1.1\r\nHost: test\r\n\r\n';
    client.write(request.repeat(30000));
    await delay(700);
    client.resetAndDestroy();

    const closed = await waitConn(srv, 1, 'closed', null, 8000);
    assert.equal(getField(closed.body, 'reason'), 'response-aborted');
    const aborted = connEvents(srv, 1).filter(e => e.event === 'response' && getField(e.body, 'outcome') === 'aborted');
    assert.equal(aborted.length, 1);
    const res = aborted[0];
    assert.equal(getField(res.body, 'status'), '404');
    assert.equal(getField(res.body, 'cause'), 'send');
    assert.equal(getField(res.body, 'winerr'), '2');
    assert.ok(Number(getField(res.body, 'wsa')) > 0);
    assert.equal(getField(closed.body, 'wsa'), getField(res.body, 'wsa'));
    assert.equal(getField(closed.body, 'winerr'), '2');
    assert.equal(srv.stderr, '');

    const ok = await httpRequest(port, { path: '/ok.txt', headers: { Connection: 'close' } });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.body.toString(), 'ok');
    await waitConn(srv, 2, 'closed');
  } finally {
    if (client) client.destroy();
    await srv.stop();
    removeTempDir(dir);
  }
});

test('128 连接过载返回原 503 并记录含对端信息的警告', { timeout: 15000 }, async () => {
  const dir = makeTempDir('svs-log-overload-');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'ok');
  const port = await getFreePort();
  const srv = await startServer([dir, '-p', String(port)]);
  const idle = [];
  try {
    for (let i = 0; i < 128; i++) {
      const s = net.connect({ host: '127.0.0.1', port });
      s.on('error', () => {});
      await once(s, 'connect');
      idle.push(s);
    }
    await delay(150);
    const extra = parseRawResponse(await rawExchange(port, 'GET /a.txt HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n'));
    assert.equal(extra.statusCode, 503);
    assert.equal(extra.body.toString(), 'Service Unavailable\n');
    const warn = await waitUntil(() => parsedLines(srv.stderr).find(e => e.event === 'overload'), '过载警告');
    assert.equal(warn.level, 'WARN');
    assert.match(warn.peer, /^127\.0\.0\.1:\d+$/);
    assert.equal(getField(warn.body, 'limit'), '128');
    assert.equal(getField(warn.body, 'status'), '503');
    assert.equal(getField(warn.body, 'sent_body'), '20');
    assert.equal(getField(warn.body, 'expected_body'), '20');
    assert.equal(getField(warn.body, 'outcome'), 'completed');

    for (const s of idle) s.destroy();
    idle.length = 0;
    let ok;
    for (let i = 0; i < 30; i++) {
      await delay(30);
      ok = await httpRequest(port, { path: '/a.txt', headers: { Connection: 'close' } });
      if (ok.statusCode === 200) break;
    }
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.body.toString(), 'ok');
  } finally {
    for (const s of idle) s.destroy();
    await srv.stop();
    removeTempDir(dir);
  }
});

test('stdout 暂不读取时请求不被日志阻塞，恢复后报告丢弃条数', { timeout: 30000 }, async () => {
  const dir = makeTempDir('svs-log-backpressure-');
  const port = await getFreePort();
  const child = spawn(exePath, [dir, '-p', String(port)], {
    cwd: root,
    env: { ...process.env, SVS_BIND_ADDR: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  let captured = '';
  let err = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { err += chunk; });
  try {
    child.stdout.setEncoding('utf8');
    const onData = chunk => { captured += chunk; };
    child.stdout.on('data', onData);
    await waitUntil(() => captured.includes('局域网视频服务器已启动'), '服务器启动', 5000);
    child.stdout.off('data', onData);
    child.stdout.pause();

    const started = Date.now();
    let ok = 0;
    for (let i = 0; i < 420; i++) {
      const r = await httpRequest(port, { path: '/', headers: { Connection: 'close' } });
      if (r.statusCode === 200) ok++;
    }
    const elapsed = Date.now() - started;
    assert.equal(ok, 420);
    assert.ok(elapsed < 10000, '请求被日志拖慢：' + elapsed + 'ms');
    assert.ok(!err.includes('logger dropped='), '日志线程不应在 stdout 暂停时写 stderr 丢弃警告');

    let resumed = '';
    child.stdout.on('data', chunk => { resumed += chunk; });
    child.stdout.resume();
    const dropped = await waitUntil(() => {
      const m = /logger dropped=(\d+) lines reason=queue-full/.exec(err);
      return m ? Number(m[1]) : 0;
    }, '队列丢弃汇总警告', 6000);
    assert.ok(dropped > 0);
    await waitUntil(() => resumed.includes('connection opened') && resumed.includes('connection closed'), '恢复后的日志', 5000);
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await new Promise(resolve => child.once('exit', resolve));
    }
    removeTempDir(dir);
  }
});

test('隐藏控制台发送 CTRL_C_EVENT 后先排空最后连接日志和停止提示再退出', { skip: process.platform !== 'win32', timeout: 30000 }, async () => {
  const dir = makeTempDir('svs-log-ctrlc-');
  const port = await getFreePort();
  const srv = await startServer([dir, '-p', String(port)]);
  let helper;
  try {
    srv.child.stdout.pause();
    for (let i = 0; i < 180; i++) {
      const r = await httpRequest(port, { path: '/', headers: { Connection: 'close' } });
      assert.equal(r.statusCode, 200);
    }
    await delay(150);
    helper = spawnCtrlC(srv.child.pid);
    let helperOut = '';
    let helperErr = '';
    helper.stdout.setEncoding('utf8');
    helper.stderr.setEncoding('utf8');
    helper.stdout.on('data', chunk => { helperOut += chunk; });
    helper.stderr.on('data', chunk => { helperErr += chunk; });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待控制台事件发送超时')), 8000);
      helper.stdout.on('data', () => {
        if (helperOut.includes('sent')) { clearTimeout(timer); resolve(); }
      });
      helper.once('exit', code => {
        if (helperOut.includes('sent')) return;
        clearTimeout(timer);
        reject(new Error('控制台事件发送失败，退出码=' + code + ' stdout=' + helperOut + ' stderr=' + helperErr));
      });
    });
    srv.child.stdout.resume();

    const info = await Promise.race([srv.exitPromise, delay(8000).then(() => null)]);
    assert.ok(info, '服务未在 Ctrl+C 后退出');
    assert.equal(info.code, 0);
    assert.equal(info.signal, null);
    await new Promise(resolve => {
      if (srv.child.stdout.destroyed || srv.child.stdout.readableEnded) return resolve();
      const timer = setTimeout(resolve, 1000);
      timer.unref();
      srv.child.stdout.once('close', () => { clearTimeout(timer); resolve(); });
    });

    const lines = srv.stdout.split(/\r?\n/);
    const stopAt = lines.findIndex(line => line.includes('正在停止…'));
    assert.ok(stopAt >= 0, '缺少停止提示');
    const closed = parsedLines(srv.stdout).filter(e => e.event === 'closed');
    assert.equal(closed.length, 180);
    const last = closed.at(-1);
    assert.equal(last.conn, '180');
    assert.equal(getField(last.body, 'reason'), 'connection-close');
    const lastClosedAt = lines.findLastIndex(line => line.includes('connection closed'));
    assert.ok(lastClosedAt >= 0 && lastClosedAt < stopAt, '最后一条 connection closed 应在停止提示之前写出');
    assert.ok(lines.slice(stopAt + 1).join('\n').includes('connection closed') === false);
    assert.equal(srv.stderr, '');
  } finally {
    if (helper && helper.exitCode === null) helper.kill();
    srv.child.stdout.resume();
    await srv.stop();
    removeTempDir(dir);
  }
});
