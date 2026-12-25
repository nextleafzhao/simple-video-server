import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { exePath, root, runCli, getFreePort, startServer, makeTempDir, removeTempDir, httpRequest } from './helpers.mjs';

test('exe 存在且构建产物不超过 100,000 字节', () => {
  const st = fs.statSync(exePath);
  assert.ok(st.isFile());
  assert.ok(st.size > 0 && st.size <= 100000, 'size=' + st.size);
});

test('帮助参数返回 0 并输出新 exe 的用法', () => {
  for (const flag of ['-h', '--help']) {
    const r = runCli([flag]);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /用法: simple-video-server\.exe/);
    assert.match(r.stdout, /不带目录时共享 exe 所在目录/);
    assert.equal(r.stderr, '');
  }
});

test('SVS_BIND_ADDR 只接受 127.0.0.1 或 ::1', () => {
  for (const value of ['0.0.0.0', '::', 'localhost', '127.0.0.2', '127.0.0.1 ']) {
    const r = runCli([], { env: { ...process.env, SVS_BIND_ADDR: value } });
    assert.equal(r.status, 1, value);
    assert.match(r.stderr, /SVS_BIND_ADDR 只能是 127\.0\.0\.1 或 ::1/, value);
  }
});

test('无效端口、缺失端口值、未知参数均非零退出并说明原因', () => {
  for (const raw of ['0', '65536', 'abc', '-1', '', '999999999999999999999999', '12x']) {
    const r = runCli(['-p', raw]);
    assert.equal(r.status, 1, 'raw=' + JSON.stringify(raw));
    assert.match(r.stderr, /端口无效/, 'raw=' + JSON.stringify(raw));
    assert.match(r.stderr, /1-65535/);
    assert.equal(r.stdout, '');
  }
  let r = runCli(['-p']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /缺少端口值/);
  r = runCli(['--port']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /缺少端口值/);
  for (const flag of ['-x', '--bogus', '-', '-p9000']) {
    r = runCli([flag]);
    assert.equal(r.status, 1, flag);
    assert.match(r.stderr, /未知参数/);
    assert.ok(r.stderr.includes(flag), flag);
  }
});

test('空 SVS_BIND_ADDR 视作未设置；目录不存在、路径是文件时拒绝启动', () => {
  const dir = makeTempDir();
  try {
    const missing = path.join(dir, '不存在的目录');
    let r = runCli([missing, '-p', '19001']);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /目录不存在或不可访问/);
    assert.ok(r.stderr.includes(missing));
    r = runCli([missing, '-p', '19001'], { env: { ...process.env, SVS_BIND_ADDR: '' } });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /目录不存在或不可访问/);
    assert.doesNotMatch(r.stderr, /SVS_BIND_ADDR/);
    const file = path.join(dir, 'a.txt');
    fs.writeFileSync(file, 'x');
    r = runCli([file, '-p', '19002']);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /目录不存在或不可访问/);
  } finally { removeTempDir(dir); }
});

test('端口被其他进程占用时给出提示并退出 1', async () => {
  const dir = makeTempDir();
  const blocker = net.createServer();
  try {
    const port = await getFreePort();
    await new Promise((resolve, reject) => { blocker.once('error', reject); blocker.listen(port, '127.0.0.1', resolve); });
    const r = runCli([dir, '-p', String(port)]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, new RegExp('端口 ' + port + ' 已被占用'));
    assert.equal(r.stdout, '');
  } finally {
    await new Promise(resolve => blocker.close(resolve));
    removeTempDir(dir);
  }
});

test('参数顺序与原版一致：-p 可放在目录前，重复目录取最后一个', async () => {
  const parent = makeTempDir();
  const first = path.join(parent, 'first');
  const second = path.join(parent, '第二个 目录');
  fs.mkdirSync(first); fs.mkdirSync(second);
  fs.writeFileSync(path.join(first, 'only-first.txt'), 'first');
  fs.writeFileSync(path.join(second, 'only-second.txt'), 'second');
  const port = await getFreePort();
  let srv;
  try {
    srv = await startServer(['-p', String(port), first, second]);
    assert.ok(srv.stdout.includes('共享目录: ' + second));
    assert.match(srv.stdout, new RegExp('监听端口: ' + port));
    const r = await httpRequest(port, { path: '/', headers: { Connection: 'close' } });
    assert.equal(r.statusCode, 200);
    assert.match(r.body.toString('utf8'), /only-second\.txt/);
    assert.doesNotMatch(r.body.toString('utf8'), /only-first\.txt/);
  } finally {
    if (srv) await srv.stop();
    removeTempDir(parent);
  }
});

test('显式相对目录按终端当前目录解析', async () => {
  const parent = makeTempDir();
  const sub = path.join(parent, 'videos');
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, 'marker.txt'), 'relative-ok');
  const port = await getFreePort();
  let srv;
  try {
    srv = await startServer(['videos', '-p', String(port)], { cwd: parent });
    assert.match(srv.stdout, /共享目录: .*videos/);
    const r = await httpRequest(port, { path: '/marker.txt', headers: { Connection: 'close' } });
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.toString(), 'relative-ok');
  } finally {
    if (srv) await srv.stop();
    removeTempDir(parent);
  }
});
