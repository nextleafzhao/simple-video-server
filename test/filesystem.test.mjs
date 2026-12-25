import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { getFreePort, startServer, makeTempDir, removeTempDir, httpRequest } from './helpers.mjs';

let base, dir, srv, port, junctionCreated = false;
let longRel, longUrl;

before(async () => {
  base = makeTempDir('svs-fs-');
  dir = path.join(base, 'root');
  fs.mkdirSync(dir);
  const target = path.join(base, 'external-videos');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'linked.mp4'), 'content-through-junction');
  try {
    fs.symlinkSync(target, path.join(dir, 'linked-dir'), 'junction');
    junctionCreated = true;
  } catch (e) {
    console.error('junction fixture unavailable: ' + e.message);
  }
  fs.writeFileSync(path.join(dir, '🎬 影片 😀.mp4'), 'emoji-video');
  longRel = '';
  for (let i = 0; i < 8; i++) longRel += (i ? '\\' : '') + '长目录_' + i + '_' + 'x'.repeat(38);
  const longDir = path.join(dir, longRel);
  fs.mkdirSync(longDir, { recursive: true });
  fs.writeFileSync(path.join(longDir, 'long-leaf.txt'), 'long-path-ok');
  longUrl = '/' + longRel.split('\\').map(encodeURIComponent).join('/') + '/long-leaf.txt';
  assert.ok(longDir.length > 300, 'fixture path length=' + longDir.length);
  port = await getFreePort();
  srv = await startServer([dir, '-p', String(port)]);
});

after(async () => {
  if (srv) await srv.stop();
  if (base) removeTempDir(base);
});

test('非 BMP Unicode 文件名可列出、编码链接并取回', async () => {
  const name = '🎬 影片 😀.mp4';
  const root = await httpRequest(port, { path: '/', headers: { Connection: 'close' } });
  assert.equal(root.statusCode, 200);
  const html = root.body.toString('utf8');
  assert.ok(html.includes('href="/' + encodeURIComponent(name) + '"'));
  assert.ok(html.includes('>' + name + '</a>'));
  const r = await httpRequest(port, { path: '/' + encodeURIComponent(name), headers: { Connection: 'close' } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['content-type'], 'video/mp4');
  assert.equal(r.body.toString(), 'emoji-video');
});

test('超过 MAX_PATH 的目录与文件可通过扩展长度路径浏览和下载', async () => {
  const parts = longRel.split('\\');
  let p = '';
  for (const part of parts) {
    p += '/' + encodeURIComponent(part);
    const d = await httpRequest(port, { path: p + '/', headers: { Connection: 'close' } });
    assert.equal(d.statusCode, 200, 'dir depth ' + p.length);
    assert.equal(d.headers['content-type'], 'text/html; charset=utf-8');
  }
  const r = await httpRequest(port, { path: longUrl, headers: { Connection: 'close' } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.toString(), 'long-path-ok');
});

test('共享目录内的目录联接按原版行为跟随，可浏览并下载链接目标', async (t) => {
  if (!junctionCreated) return t.skip('当前环境无法创建 junction');
  let root = await httpRequest(port, { path: '/', headers: { Connection: 'close' } });
  assert.equal(root.statusCode, 200);
  assert.ok(root.body.toString('utf8').includes('linked-dir/'));
  const listing = await httpRequest(port, { path: '/linked-dir/', headers: { Connection: 'close' } });
  assert.equal(listing.statusCode, 200);
  const html = listing.body.toString('utf8');
  assert.ok(html.includes('<h2>📂 /linked-dir/</h2>'));
  assert.ok(html.includes('href="/linked-dir/linked.mp4"'));
  const file = await httpRequest(port, { path: '/linked-dir/linked.mp4', headers: { Connection: 'close' } });
  assert.equal(file.statusCode, 200);
  assert.equal(file.headers['content-type'], 'video/mp4');
  assert.equal(file.body.toString(), 'content-through-junction');
  const range = await httpRequest(port, { path: '/linked-dir/linked.mp4', headers: { Range: 'bytes=8-15', Connection: 'close' } });
  assert.equal(range.statusCode, 206);
  assert.equal(range.body.toString(), 'through-');
});
