import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exePath, root, MAX_BYTES, getFreePort, startServer, makeTempDir, removeTempDir, httpRequest } from './helpers.mjs';

let base, appDir, elsewhere, copiedExe, env, mediaBytes;

before(() => {
  base = makeTempDir('svs-portable-');
  appDir = path.join(base, '仅复制 exe 的目录');
  elsewhere = path.join(base, 'unrelated-cwd');
  fs.mkdirSync(appDir); fs.mkdirSync(elsewhere);
  copiedExe = path.join(appDir, 'simple-video-server.exe');
  fs.copyFileSync(exePath, copiedExe);
  mediaBytes = Buffer.allocUnsafe(262211);
  for (let i = 0; i < mediaBytes.length; i++) mediaBytes[i] = (i * 97 + 11) & 255;
  fs.writeFileSync(path.join(appDir, '便携 视频.mp4'), mediaBytes);
  fs.mkdirSync(path.join(appDir, '合集'));
  fs.writeFileSync(path.join(appDir, '合集', '第二集.mkv'), 'second-episode');
  fs.writeFileSync(path.join(elsewhere, 'wrong-cwd.txt'), 'must-not-be-served');
  env = {
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    SystemDrive: process.env.SystemDrive || 'C:',
    PATH: (process.env.SystemRoot || 'C:\\Windows') + '\\System32;' + (process.env.WINDIR || 'C:\\Windows'),
    TEMP: os.tmpdir(),
    TMP: os.tmpdir(),
    USERPROFILE: process.env.USERPROFILE || ''
  };
});

after(() => { if (base) removeTempDir(base); });

test('产物目录只有 exe，x64 PE、无压缩壳、仅导入 Windows 系统 DLL，实测 ≤100,000 字节', () => {
  const entries = fs.readdirSync(path.join(root, 'dist'));
  assert.deepEqual(entries, ['simple-video-server.exe']);
  const st = fs.statSync(exePath);
  assert.ok(st.size <= MAX_BYTES, st.size + ' > ' + MAX_BYTES);
  const headers = spawnSync('objdump', ['-h', exePath], { encoding: 'utf8', windowsHide: true });
  assert.equal(headers.status, 0, headers.stderr);
  assert.doesNotMatch(headers.stdout, /\bUPX[01]?\b/i);
  const raw = fs.readFileSync(exePath);
  assert.equal(raw.subarray(0, 2).toString('latin1'), 'MZ');
  const pe = raw.readUInt32LE(0x3c);
  assert.equal(raw.readUInt32LE(pe), 0x00004550);
  assert.equal(raw.readUInt16LE(pe + 4), 0x8664, 'IMAGE_FILE_MACHINE_AMD64');
  const imports = spawnSync('objdump', ['-p', exePath], { encoding: 'utf8', windowsHide: true });
  assert.equal(imports.status, 0, imports.stderr);
  assert.match(imports.stdout, /file format pei-x86-64/);
  const dlls = [...imports.stdout.matchAll(/^\s*DLL Name:\s*(.+?)\s*$/gm)].map(m => m[1].toLowerCase());
  assert.ok(dlls.length > 0);
  const allowed = new Set(['iphlpapi.dll', 'kernel32.dll', 'msvcrt.dll', 'ucrtbase.dll', 'ws2_32.dll']);
  for (const d of dlls) assert.ok(allowed.has(d) || /^api-ms-win-crt-[a-z0-9-]+\.dll$/.test(d), 'unexpected DLL: ' + d);
  const sha = createHash('sha256').update(raw).digest('hex');
  assert.match(sha, /^[0-9a-f]{64}$/);
});

test('仅复制 exe 到干净目录：无参数、无关工作目录、无 Node/MinGW PATH，默认 9000 端口共享 exe 所在目录', async () => {
  const srv = await startServer([], { exe: copiedExe, cwd: elsewhere, env });
  try {
    assert.ok(srv.stdout.includes('监听端口: 9000'), srv.stdout);
    assert.ok(srv.stdout.toLowerCase().includes('共享目录: ' + appDir.toLowerCase()), srv.stdout);
    assert.ok(srv.stdout.includes('(仅 IPv4 回环)'), srv.stdout);
    assert.ok(srv.stdout.includes('访问地址: http://127.0.0.1:9000/'), srv.stdout);
    assert.equal(srv.stderr, '');

    const rootRes = await httpRequest(9000, { path: '/', headers: { Connection: 'close' } });
    assert.equal(rootRes.statusCode, 200);
    const html = rootRes.body.toString('utf8');
    assert.ok(html.includes('便携 视频.mp4'));
    assert.ok(html.includes('合集/'));
    assert.ok(!html.includes('wrong-cwd.txt'), '不得共享启动进程时的工作目录');
    const wrong = await httpRequest(9000, { path: '/wrong-cwd.txt', headers: { Connection: 'close' } });
    assert.equal(wrong.statusCode, 404);

    const file = await httpRequest(9000, { path: '/' + encodeURIComponent('便携 视频.mp4'), headers: { Connection: 'close' }, timeout: 15000 });
    assert.equal(file.statusCode, 200);
    assert.equal(file.headers['content-type'], 'video/mp4');
    assert.equal(file.headers['content-length'], String(mediaBytes.length));
    assert.ok(file.body.equals(mediaBytes));

    const nested = await httpRequest(9000, { path: '/' + encodeURIComponent('合集') + '/' + encodeURIComponent('第二集.mkv'), headers: { Connection: 'close' } });
    assert.equal(nested.statusCode, 200);
    assert.equal(nested.headers['content-type'], 'video/x-matroska');
    assert.equal(nested.body.toString(), 'second-episode');

    const range = await httpRequest(9000, { path: '/' + encodeURIComponent('便携 视频.mp4'), headers: { Range: 'bytes=100000-199999', Connection: 'close' } });
    assert.equal(range.statusCode, 206);
    assert.equal(range.headers['content-range'], 'bytes 100000-199999/' + mediaBytes.length);
    assert.ok(range.body.equals(mediaBytes.subarray(100000, 200000)));

    assert.equal(srv.exited, false);
  } finally { await srv.stop(); }
});

test('终端式显式目录与自定义端口：干净副本在受限 PATH 下正常工作', async () => {
  const mediaDir = path.join(base, '另一个 媒体目录');
  fs.mkdirSync(mediaDir);
  fs.writeFileSync(path.join(mediaDir, 'movie.mp4'), 'terminal-mode-video');
  const port = await getFreePort();
  const srv = await startServer([mediaDir, '-p', String(port)], { exe: copiedExe, cwd: elsewhere, env });
  try {
    assert.ok(srv.stdout.includes('监听端口: ' + port), srv.stdout);
    assert.ok(srv.stdout.toLowerCase().includes('共享目录: ' + mediaDir.toLowerCase()), srv.stdout);
    const listing = await httpRequest(port, { path: '/', headers: { Connection: 'close' } });
    assert.equal(listing.statusCode, 200);
    assert.ok(listing.body.toString('utf8').includes('movie.mp4'));
    const file = await httpRequest(port, { path: '/movie.mp4', headers: { Connection: 'close' } });
    assert.equal(file.statusCode, 200);
    assert.equal(file.body.toString(), 'terminal-mode-video');
    assert.equal(srv.stderr, '');
  } finally { await srv.stop(); }
});
