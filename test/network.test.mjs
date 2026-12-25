import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getFreePort, startServer, makeTempDir, removeTempDir, httpRequest } from './helpers.mjs';

test('真实网卡验收：默认全接口监听，局域网 IPv4、IPv6 回环与 IPv4 映射地址可用', { timeout: 20000 }, async () => {
  const dir = makeTempDir('svs-network-');
  const port = await getFreePort();
  let srv;
  try {
    fs.writeFileSync(path.join(dir, 'lan.txt'), 'lan-ok');
    // 只有这个显式启用的网络验收会撤销测试默认的回环限制，使用已加白的最终 exe 路径。
    srv = await startServer([dir, '-p', String(port)], { bind: null });
    assert.equal(srv.exited, false);
    assert.ok(srv.stdout.includes('(IPv4/IPv6)'), srv.stdout);
    assert.ok(srv.stdout.includes('监听端口: ' + port), srv.stdout);
    assert.ok(!srv.stdout.includes('仅 IPv4 回环'), srv.stdout);

    let r = await httpRequest(port, { path: '/lan.txt', headers: { Connection: 'close' } });
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.toString(), 'lan-ok');

    const listed = [...srv.stdout.matchAll(/http:\/\/(\d+\.\d+\.\d+\.\d+):\d+\//g)]
      .map(m => m[1]).filter(ip => !ip.startsWith('127.'));
    assert.ok(listed.length > 0, '启动信息应列出局域网 IPv4 地址：' + srv.stdout);
    const VIRTUAL = /^(vEthernet|VBOX|VirtualBox|VMware|vmnet|Hyper-V|veth|docker|br-|Loopback|Bluetooth|TAP|VPN|Wintun|Tailscale|ZeroTier)/i;
    const all = [];
    for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
      for (const a of addrs || []) {
        if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) all.push({ ip: a.address, virtual: VIRTUAL.test(name) });
      }
    }
    const physical = all.filter(a => !a.virtual);
    const expected = (physical.length ? physical : all).map(a => a.ip).sort();
    assert.deepEqual([...listed].sort(), expected, '只应列出已启用且地址就绪的网卡：' + srv.stdout);
    const lan = listed[0];

    r = await httpRequest(port, { host: lan, path: '/lan.txt', headers: { Range: 'bytes=0-2', Connection: 'close' } });
    assert.equal(r.statusCode, 206);
    assert.equal(r.headers['content-range'], 'bytes 0-2/6');
    assert.equal(r.body.toString(), 'lan');

    r = await httpRequest(port, { host: '::1', path: '/lan.txt', headers: { Connection: 'close' } });
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.toString(), 'lan-ok');

    r = await httpRequest(port, { host: '::ffff:127.0.0.1', path: '/lan.txt', headers: { Connection: 'close' } });
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.toString(), 'lan-ok');
  } finally {
    if (srv) await srv.stop();
    removeTempDir(dir);
  }
});

test('IPv6 端口被占用时退回仅 IPv4，显示与实际监听一致', { timeout: 20000 }, async () => {
  const dir = makeTempDir('svs-network-conflict-');
  const port = await getFreePort('::1');
  let blocker, srv;
  try {
    fs.writeFileSync(path.join(dir, 'lan.txt'), 'lan-ok');
    blocker = await startServer([dir, '-p', String(port)], { bind: '::1' });
    assert.ok(blocker.stdout.includes('(仅 IPv6 回环)'), blocker.stdout);
    srv = await startServer([dir, '-p', String(port)], { bind: null });
    assert.equal(srv.exited, false);
    assert.ok(srv.stdout.includes('(仅 IPv4)'), srv.stdout);
    assert.ok(!srv.stdout.includes('(IPv4/IPv6)'), srv.stdout);
    let r = await httpRequest(port, { path: '/lan.txt', headers: { Connection: 'close' } });
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.toString(), 'lan-ok');
    await blocker.stop();
    blocker = null;
    await assert.rejects(httpRequest(port, { host: '::1', path: '/lan.txt', headers: { Connection: 'close' }, timeout: 1500 }));
    r = await httpRequest(port, { path: '/lan.txt', headers: { Connection: 'close' } });
    assert.equal(r.statusCode, 200);
  } finally {
    if (srv) await srv.stop();
    if (blocker) await blocker.stop();
    removeTempDir(dir);
  }
});
