import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { getFreePort, startServer, makeTempDir, removeTempDir, httpRequest } from './helpers.mjs';

let dir, srv, port;

before(async () => {
  dir = makeTempDir('svs-fuzz-');
  fs.writeFileSync(path.join(dir, 'ok.txt'), 'still-healthy');
  port = await getFreePort();
  srv = await startServer([dir, '-p', String(port)]);
});
after(async () => {
  if (srv) await srv.stop();
  if (dir) removeTempDir(dir);
});

function mutateOnce(seed, payload, done) {
  const s = net.connect({ host: '127.0.0.1', port });
  let settled = false;
  const finish = err => { if (settled) return; settled = true; clearTimeout(timer); s.destroy(); done(err); };
  const timer = setTimeout(() => finish(), 1500);
  s.on('error', e => { if (e.code !== 'ECONNRESET' && e.code !== 'EPIPE') finish(e); });
  s.on('data', () => {});
  s.on('close', () => finish());
  s.on('connect', () => s.end(payload));
}

test('随机畸形字节与变异请求不会使服务崩溃，之后仍正常响应', async () => {
  let state = 0x12345678;
  const rnd = () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return state >>> 0; };
  const payloads = [];
  for (let i = 0; i < 120; i++) {
    const len = rnd() % 300;
    const b = Buffer.allocUnsafe(len);
    for (let j = 0; j < len; j++) b[j] = rnd() & 255;
    payloads.push(b);
  }
  const seeds = [
    'GET /ok.txt HTTP/1.1\r\nHost: x\r\n\r\n',
    'GET /ok.txt HTTP/1.1\r\nRange: bytes=0-2\r\n\r\n',
    'GET / HTTP/1.1\r\nConnection: close\r\n\r\n'
  ];
  for (let i = 0; i < 80; i++) {
    const b = Buffer.from(seeds[rnd() % seeds.length], 'latin1');
    const changes = 1 + (rnd() % 4);
    for (let k = 0; k < changes; k++) {
      const op = rnd() % 3;
      if (op === 0 && b.length) b[rnd() % b.length] = rnd() & 255;
      else if (op === 1 && b.length) b[rnd() % b.length] = [0, 13, 10, 32, 58, 37][rnd() % 6];
      else if (op === 2 && b.length < 700) { const at = rnd() % (b.length + 1); b[at] = 65 + (rnd() % 26); }
    }
    payloads.push(b);
  }
  for (const p of payloads) {
    await new Promise((resolve, reject) => mutateOnce(0, p, e => e ? reject(e) : resolve()));
  }
  assert.equal(srv.exited, false);
  const r = await httpRequest(port, { path: '/ok.txt', headers: { Connection: 'close' } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.toString(), 'still-healthy');
});

test('连续 100 次短连接请求全部成功，服务线程正常回收', async () => {
  for (let batch = 0; batch < 5; batch++) {
    const tasks = [];
    for (let i = 0; i < 20; i++) tasks.push(httpRequest(port, { path: '/ok.txt', headers: { Connection: 'close' }, timeout: 5000 }));
    const rs = await Promise.all(tasks);
    for (const r of rs) {
      assert.equal(r.statusCode, 200);
      assert.equal(r.body.toString(), 'still-healthy');
    }
  }
  assert.equal(srv.exited, false);
});
