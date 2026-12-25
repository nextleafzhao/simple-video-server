import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { getFreePort, startServer, makeTempDir, removeTempDir, httpRequest, rawExchange, parseRawResponse, RawClient } from './helpers.mjs';

let base, dir, srv, port;
let big, rangeBytes;
const specialName = "A&B 'quotes' #100% +plus.txt";
const dirName = '子目录 空格';
const deepName = '深一层';
const mimeCases = [
  ['mp4','video/mp4'],['m4v','video/mp4'],['mkv','video/x-matroska'],['avi','video/x-msvideo'],
  ['mov','video/quicktime'],['webm','video/webm'],['flv','video/x-flv'],['wmv','video/x-ms-wmv'],
  ['mpg','video/mpeg'],['mpeg','video/mpeg'],['vob','video/mpeg'],['3gp','video/3gpp'],
  ['3g2','video/3gpp2'],['ogv','video/ogg'],['f4v','video/x-f4v'],['asf','video/x-ms-asf'],
  ['rmvb','application/vnd.rn-realmedia-vbr'],['rm','application/vnd.rn-realmedia'],['ts','video/mp2t'],
  ['m2ts','video/mp2t'],['mts','video/mp2t'],['m3u8','application/vnd.apple.mpegurl'],
  ['m3u','audio/x-mpegurl'],['mpd','application/dash+xml'],['mp3','audio/mpeg'],['flac','audio/flac'],
  ['wav','audio/wav'],['m4a','audio/mp4'],['aac','audio/aac'],['ogg','audio/ogg'],['oga','audio/ogg'],
  ['opus','audio/ogg'],['wma','audio/x-ms-wma'],['ape','audio/x-ape'],['weba','audio/webm'],
  ['jpg','image/jpeg'],['jpeg','image/jpeg'],['png','image/png'],['gif','image/gif'],
  ['webp','image/webp'],['bmp','image/bmp'],['avif','image/avif'],['ico','image/x-icon'],
  ['srt','text/plain; charset=utf-8'],['ass','text/plain; charset=utf-8'],['ssa','text/plain; charset=utf-8'],
  ['sub','text/plain; charset=utf-8'],['vtt','text/vtt'],['html','text/html; charset=utf-8'],
  ['txt','text/plain; charset=utf-8']
];

before(async () => {
  base = makeTempDir('svs-http-');
  dir = path.join(base, 'root');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(base, 'secret-outside.txt'), 'TOP-SECRET-OUTSIDE');
  fs.writeFileSync(path.join(dir, 'hello 世界.txt'), '你好, LAN!');
  fs.writeFileSync(path.join(dir, specialName), 'special-ok');
  fs.writeFileSync(path.join(dir, '.hidden.txt'), 'dotfile');
  fs.writeFileSync(path.join(dir, 'empty.txt'), '');
  fs.writeFileSync(path.join(dir, 'page.html'), '<h1>hi</h1>');
  fs.writeFileSync(path.join(dir, 'unknown.xyz'), 'unknown-type');
  fs.writeFileSync(path.join(dir, 'sample.MKV'), 'mkv-data');
  fs.writeFileSync(path.join(dir, 'a+b.txt'), 'plus-literal');
  rangeBytes = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz', 'ascii');
  fs.writeFileSync(path.join(dir, 'range.bin'), rangeBytes);
  big = Buffer.allocUnsafe(300123);
  for (let i = 0; i < big.length; i++) big[i] = (i * 131 + 17) & 255;
  fs.writeFileSync(path.join(dir, 'video.mp4'), big);
  fs.mkdirSync(path.join(dir, dirName));
  fs.mkdirSync(path.join(dir, dirName, deepName));
  fs.writeFileSync(path.join(dir, dirName, 'nested.mp4'), Buffer.from('nested-video'));
  fs.writeFileSync(path.join(dir, dirName, deepName, 'leaf.txt'), 'deep-leaf');
  fs.mkdirSync(path.join(dir, 'empty-folder'));
  fs.mkdirSync(path.join(dir, 'A&B dir'));
  fs.writeFileSync(path.join(dir, 'A&B dir', "x'y.txt"), 'escaped-dir');
  fs.mkdirSync(path.join(dir, 'mime'));
  for (const [ext] of mimeCases) fs.writeFileSync(path.join(dir, 'mime', 'f.' + ext), ext);
  fs.writeFileSync(path.join(dir, 'mime', 'noext'), 'noext');
  const attrib = spawnSync('attrib', ['+H', path.join(dir, '.hidden.txt')], { windowsHide: true });
  assert.equal(attrib.status, 0);
  port = await getFreePort();
  srv = await startServer([dir, '-p', String(port)]);
});

after(async () => {
  if (srv) await srv.stop();
  if (base) removeTempDir(base);
});

test('根目录页面：状态、缓存头、HTML 转义、URL 编码、目录与文件图标、隐藏文件', async () => {
  const r = await httpRequest(port, { path: '/', headers: { Connection: 'close' } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.statusMessage, 'OK');
  assert.equal(r.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(r.headers['cache-control'], 'no-cache');
  assert.equal(Number(r.headers['content-length']), r.body.length);
  assert.equal(r.headers.connection, 'close');
  assert.ok(!Number.isNaN(Date.parse(r.headers.date)));
  const html = r.body.toString('utf8');
  assert.match(html, /^<!DOCTYPE html><html>/);
  assert.ok(html.includes('<title>/</title>'));
  assert.ok(html.includes('<h2>📂 /</h2>'));
  assert.ok(html.includes('href="/hello%20%E4%B8%96%E7%95%8C.txt"'));
  assert.ok(html.includes('>hello 世界.txt</a>'));
  assert.ok(html.includes('href="/' + encodeURIComponent(specialName) + '"'));
  assert.ok(html.includes('>A&amp;B &#39;quotes&#39; #100% +plus.txt</a>'));
  assert.ok(html.includes('href="/' + encodeURIComponent(dirName) + '/"'));
  assert.ok(html.includes('📁 <a'));
  assert.ok(html.includes('🎬 <a'));
  assert.ok(html.includes('>子目录 空格/</a>'));
  assert.ok(html.includes('>mime/</a>'));
  assert.ok(html.includes('>empty-folder/</a>'));
  assert.ok(html.includes('>.hidden.txt</a>'), '带隐藏属性的文件也应列出');
  assert.ok(!html.includes('上级目录'));
  assert.ok(!html.includes('secret-outside'));
});

test('嵌套目录、无尾斜杠访问、上级链接与特殊字符目录转义', async () => {
  let r = await httpRequest(port, { path: '/' + encodeURIComponent(dirName) + '/', headers: { Connection: 'close' } });
  assert.equal(r.statusCode, 200);
  let html = r.body.toString('utf8');
  assert.ok(html.includes('<title>/' + dirName + '/</title>'));
  assert.ok(html.includes('<h2>📂 /' + dirName + '/</h2>'));
  assert.ok(html.includes('href="/">上级目录</a>'));
  assert.ok(html.includes('href="/' + encodeURIComponent(dirName) + '/nested.mp4"'));
  assert.ok(html.includes('href="/' + encodeURIComponent(dirName) + '/' + encodeURIComponent(deepName) + '/"'));

  r = await httpRequest(port, { path: '/' + encodeURIComponent(dirName), headers: { Connection: 'close' } });
  assert.equal(r.statusCode, 200);
  html = r.body.toString('utf8');
  assert.ok(html.includes('<h2>📂 /' + dirName + '/</h2>'));
  assert.ok(html.includes('href="/' + encodeURIComponent(dirName) + '/nested.mp4"'));

  r = await httpRequest(port, { path: '/' + encodeURIComponent(dirName) + '/' + encodeURIComponent(deepName) + '/', headers: { Connection: 'close' } });
  assert.equal(r.statusCode, 200);
  html = r.body.toString('utf8');
  assert.ok(html.includes('<title>/' + dirName + '/' + deepName + '/</title>'));
  assert.ok(html.includes('href="/' + encodeURIComponent(dirName) + '/">上级目录</a>'));
  assert.ok(html.includes('href="/' + encodeURIComponent(dirName) + '/' + encodeURIComponent(deepName) + '/leaf.txt"'));

  r = await httpRequest(port, { path: '/A%26B%20dir/', headers: { Connection: 'close' } });
  assert.equal(r.statusCode, 200);
  html = r.body.toString('utf8');
  assert.ok(html.includes('<title>/A&amp;B dir/</title>'));
  assert.ok(html.includes('<h2>📂 /A&amp;B dir/</h2>'));
  assert.ok(html.includes('href="/A%26B%20dir/x\'y.txt"'));
  assert.ok(html.includes('>x&#39;y.txt</a>'));

  r = await httpRequest(port, { path: '/empty-folder/', headers: { Connection: 'close' } });
  assert.equal(r.statusCode, 200);
  html = r.body.toString('utf8');
  assert.ok(html.includes('上级目录'));
  assert.ok(html.includes('</ul></body></html>'));
  assert.ok(!html.includes('🎬'));

  r = await httpRequest(port, { path: '/' + encodeURIComponent(dirName) + '/' + encodeURIComponent(deepName) + '/leaf.txt', headers: { Connection: 'close' } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.toString(), 'deep-leaf');
});

test('目录 HEAD 只发头且 Content-Length 等于 GET 正文字节数', async () => {
  const get = await httpRequest(port, { path: '/', headers: { Connection: 'close' } });
  const head = await httpRequest(port, { method: 'HEAD', path: '/', headers: { Connection: 'close' } });
  assert.equal(head.statusCode, 200);
  assert.equal(head.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(Number(head.headers['content-length']), get.body.length);
  assert.equal(head.body.length, 0);
});

test('文本、二进制、空文件 GET 与 HEAD：内容与响应头正确', async () => {
  const txt = await httpRequest(port, { path: '/hello%20%E4%B8%96%E7%95%8C.txt', headers: { Connection: 'close' } });
  assert.equal(txt.statusCode, 200);
  assert.equal(txt.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(txt.headers['accept-ranges'], 'bytes');
  assert.equal(txt.headers['content-length'], String(Buffer.byteLength('你好, LAN!')));
  assert.match(txt.headers.etag, /^W\/"[0-9a-f]+-[0-9a-f]+"$/);
  assert.match(txt.headers['last-modified'], /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat), \d\d (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d\d:\d\d:\d\d GMT$/);
  assert.ok(!Number.isNaN(Date.parse(txt.headers['last-modified'])));
  assert.equal(txt.body.toString('utf8'), '你好, LAN!');

  const video = await httpRequest(port, { path: '/video.mp4', headers: { Connection: 'close' }, timeout: 20000 });
  assert.equal(video.statusCode, 200);
  assert.equal(video.headers['content-type'], 'video/mp4');
  assert.equal(Number(video.headers['content-length']), big.length);
  assert.equal(video.body.length, big.length);
  assert.ok(video.body.equals(big));

  const mkv = await httpRequest(port, { path: '/sample.MKV', headers: { Connection: 'close' } });
  assert.equal(mkv.statusCode, 200);
  assert.equal(mkv.headers['content-type'], 'video/x-matroska');
  assert.equal(mkv.body.toString(), 'mkv-data');

  const html = await httpRequest(port, { path: '/page.html', headers: { Connection: 'close' } });
  assert.equal(html.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(html.body.toString(), '<h1>hi</h1>');

  const unknown = await httpRequest(port, { path: '/unknown.xyz', headers: { Connection: 'close' } });
  assert.equal(unknown.headers['content-type'], 'application/octet-stream');

  const empty = await httpRequest(port, { path: '/empty.txt', headers: { Connection: 'close' } });
  assert.equal(empty.statusCode, 200);
  assert.equal(empty.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(empty.headers['content-length'], '0');
  assert.equal(empty.body.length, 0);

  const head = await httpRequest(port, { method: 'HEAD', path: '/video.mp4', headers: { Connection: 'close' } });
  assert.equal(head.statusCode, 200);
  assert.equal(head.headers['content-type'], 'video/mp4');
  assert.equal(head.headers['content-length'], String(big.length));
  assert.equal(head.headers.etag, video.headers.etag);
  assert.equal(head.body.length, 0);
});

test('MIME 表逐项与无扩展名回退', async () => {
  for (const [ext, type] of mimeCases) {
    const r = await httpRequest(port, { method: 'HEAD', path: '/mime/f.' + ext, headers: { Connection: 'close' } });
    assert.equal(r.statusCode, 200, ext);
    assert.equal(r.headers['content-type'], type, ext);
  }
  const r = await httpRequest(port, { path: '/mime/noext', headers: { Connection: 'close' } });
  assert.equal(r.headers['content-type'], 'application/octet-stream');
});

test('URL 路径：加号字面量、查询串、重复斜杠、编码斜杠和点段', async () => {
  let r = await httpRequest(port, { path: '/a+b.txt', headers: { Connection: 'close' } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.toString(), 'plus-literal');
  r = await httpRequest(port, { path: '/a%2Bb.txt', headers: { Connection: 'close' } });
  assert.equal(r.statusCode, 200);
  r = await httpRequest(port, { path: '/range.bin?download=1&x=2', headers: { Connection: 'close' } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['content-type'], 'application/octet-stream');
  assert.ok(r.body.equals(rangeBytes));
  r = await httpRequest(port, { path: '//' + encodeURIComponent(dirName) + '%2F' + encodeURIComponent(deepName) + '/%2e/leaf.txt', headers: { Connection: 'close' } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.toString(), 'deep-leaf');
  r = await httpRequest(port, { path: '/' + encodeURIComponent(specialName), headers: { Connection: 'close' } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.toString(), 'special-ok');
});

test('单段 Range：闭区间、开放结尾、后缀、越界截断与 HEAD 忽略 Range', async () => {
  const getRange = (range, method = 'GET') => httpRequest(port, { method, path: '/range.bin', headers: { Range: range, Connection: 'close' } });
  const cases = [
    ['bytes=0-9', 0, 9],
    ['bytes=10-19', 10, 19],
    ['bytes=30-', 30, 35],
    ['bytes=-5', 31, 35],
    ['bytes=-100', 0, 35],
    ['bytes=20-999', 20, 35],
    ['bytes=35-35', 35, 35],
    ['bytes=0-0', 0, 0],
    ['Bytes = 0 - 3', 0, 3],
    ['bytes= 4-7 ', 4, 7]
  ];
  for (const [range, start, end] of cases) {
    const r = await getRange(range);
    assert.equal(r.statusCode, 206, range);
    assert.equal(r.statusMessage, 'Partial Content');
    assert.equal(r.headers['content-range'], 'bytes ' + start + '-' + end + '/36', range);
    assert.equal(r.headers['content-length'], String(end - start + 1), range);
    assert.equal(r.headers['accept-ranges'], 'bytes');
    assert.equal(r.headers['content-type'], 'application/octet-stream');
    assert.match(r.headers.etag, /^W\/"[0-9a-f]+-[0-9a-f]+"$/);
    assert.ok(r.headers['last-modified']);
    assert.ok(r.body.equals(rangeBytes.subarray(start, end + 1)), range);
  }
  const head = await getRange('bytes=2-5', 'HEAD');
  assert.equal(head.statusCode, 200);
  assert.equal(head.headers['content-range'], undefined);
  assert.equal(head.headers['content-length'], '36');
  assert.equal(head.body.length, 0);

  for (const range of ['bytes=36-', 'bytes=100-200', 'bytes=36-40']) {
    const r = await getRange(range);
    assert.equal(r.statusCode, 416, range);
    assert.equal(r.headers['content-range'], 'bytes */36', range);
    assert.equal(r.headers['accept-ranges'], 'bytes');
    assert.equal(r.headers['content-type'], 'text/plain; charset=utf-8');
    assert.equal(r.body.toString(), 'Range Not Satisfiable\n');
    assert.equal(Number(r.headers['content-length']), r.body.length);
  }
  const headOut = await getRange('bytes=36-', 'HEAD');
  assert.equal(headOut.statusCode, 200);
  assert.equal(headOut.headers['content-range'], undefined);
  assert.equal(headOut.headers['content-length'], '36');
  assert.equal(headOut.body.length, 0);

  for (const range of ['bytes=5-3', 'bytes=abc', 'items=0-1', 'bytes=0-1,3-4', 'bytes=10-20,30-40', 'bytes=-0', 'bytes=', 'bytes=--', 'bytes=1.5-2', 'bytes=999999999999999999999999-']) {
    const r = await getRange(range);
    assert.equal(r.statusCode, 200, range);
    assert.equal(r.headers['content-range'], undefined, range);
    assert.equal(r.headers['content-length'], '36', range);
    assert.ok(r.body.equals(rangeBytes), range);
  }
});

test('空文件 Range 返回 416，普通 GET 返回 200 空正文', async () => {
  let r = await httpRequest(port, { path: '/empty.txt', headers: { Range: 'bytes=0-0', Connection: 'close' } });
  assert.equal(r.statusCode, 416);
  assert.equal(r.headers['content-range'], 'bytes */0');
  assert.equal(r.body.toString(), 'Range Not Satisfiable\n');
  r = await httpRequest(port, { method: 'HEAD', path: '/empty.txt', headers: { Range: 'bytes=-1', Connection: 'close' } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['content-length'], '0');
  assert.equal(r.body.length, 0);
  r = await httpRequest(port, { path: '/empty.txt', headers: { Range: 'bytes=-0', Connection: 'close' } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['content-length'], '0');
  assert.equal(r.headers['content-range'], undefined);
  r = await httpRequest(port, { path: '/empty.txt', headers: { Range: 'bytes=-1', Connection: 'close' } });
  assert.equal(r.statusCode, 416);
  assert.equal(r.headers['content-range'], 'bytes */0');
});

test('ETag 与 Last-Modified 条件请求：304、弱标签、列表、星号及优先级', async () => {
  const first = await httpRequest(port, { path: '/range.bin', headers: { Connection: 'close' } });
  assert.equal(first.statusCode, 200);
  const etag = first.headers.etag;
  assert.match(etag, /^W\/"[0-9a-f]+-[0-9a-f]+"$/);
  const lm = first.headers['last-modified'];
  const cond = headers => httpRequest(port, { path: '/range.bin', headers: { ...headers, Connection: 'close' } });
  for (const value of [etag, etag.slice(2), '"nope", ' + etag, '*', ' "nope" , ' + etag + ' ']) {
    const r = await cond({ 'If-None-Match': value });
    assert.equal(r.statusCode, 304, value);
    assert.equal(r.body.length, 0);
    assert.equal(r.headers.etag, etag);
    assert.equal(r.headers['last-modified'], lm);
    assert.equal(r.headers['content-length'], undefined);
    assert.ok(r.headers.date);
  }
  for (const value of ['"a,b", ' + etag, etag + ', "a,b"']) {
    const r = await cond({ 'If-None-Match': value });
    assert.equal(r.statusCode, 304, value);
  }
  for (const value of ['"a,b"', 'W/"a,b"', '"unterminated, ' + etag]) {
    const r = await cond({ 'If-None-Match': value });
    assert.equal(r.statusCode, 200, value);
    assert.ok(r.body.equals(rangeBytes), value);
  }
  let r = await cond({ 'If-None-Match': '"different"' });
  assert.equal(r.statusCode, 200);
  assert.ok(r.body.equals(rangeBytes));
  r = await cond({ 'If-None-Match': '"different"', 'If-Modified-Since': 'Fri, 01 Jan 2100 00:00:00 GMT' });
  assert.equal(r.statusCode, 200, 'If-None-Match 存在时不回退到 If-Modified-Since');
  assert.ok(r.body.equals(rangeBytes));
  for (const value of [lm, 'Fri, 01 Jan 2100 00:00:00 GMT']) {
    r = await cond({ 'If-Modified-Since': value });
    assert.equal(r.statusCode, 304, value);
    assert.equal(r.body.length, 0);
  }
  r = await cond({ 'If-Modified-Since': 'Thu, 01 Jan 1970 00:00:00 GMT' });
  assert.equal(r.statusCode, 200);
  assert.ok(r.body.equals(rangeBytes));
  r = await cond({ 'If-Modified-Since': 'not-a-date' });
  assert.equal(r.statusCode, 200);
  for (const value of ['"nope"', 'W/' + etag.slice(2)]) {
    r = await cond({ 'If-Match': value });
    assert.equal(r.statusCode, 412, value);
    assert.equal(r.headers.etag, etag);
    assert.equal(r.headers['last-modified'], lm);
    assert.equal(r.body.toString(), 'Precondition Failed\n');
  }
  for (const value of [etag, etag.slice(2)]) {
    r = await cond({ 'If-Match': value });
    assert.equal(r.statusCode, 412, '弱 ETag 不参与强比较：' + value);
  }
  r = await cond({ 'If-Match': '*' });
  assert.equal(r.statusCode, 200);
  r = await cond({ 'If-Unmodified-Since': 'Thu, 01 Jan 1970 00:00:00 GMT' });
  assert.equal(r.statusCode, 412);
  r = await cond({ 'If-Unmodified-Since': lm });
  assert.equal(r.statusCode, 200);
  r = await cond({ 'If-None-Match': '', 'If-Modified-Since': lm });
  assert.equal(r.statusCode, 304, '空 If-None-Match 等同未提供');
  r = await httpRequest(port, { method: 'HEAD', path: '/range.bin', headers: { 'If-None-Match': etag, Connection: 'close' } });
  assert.equal(r.statusCode, 304);
  assert.equal(r.body.length, 0);
  r = await cond({ 'If-None-Match': etag, Range: 'bytes=0-1' });
  assert.equal(r.statusCode, 304, '条件命中先于 Range');
  assert.equal(r.body.length, 0);
});

test('目录请求的 If-Match 先决条件', async () => {
  let r = await httpRequest(port, { path: '/', headers: { 'If-Match': '"x"', Connection: 'close' } });
  assert.equal(r.statusCode, 412);
  assert.equal(r.body.toString(), 'Precondition Failed\n');
  r = await httpRequest(port, { path: '/', headers: { 'If-Match': '*', Connection: 'close' } });
  assert.equal(r.statusCode, 200);
  r = await httpRequest(port, { method: 'HEAD', path: '/', headers: { 'If-Match': '"x"', Connection: 'close' } });
  assert.equal(r.statusCode, 412);
  assert.equal(r.body.length, 0);
});

test('If-Range 按标签不透明部分比较，W/ 前缀不影响；日期需至少早于当前 1 秒', async () => {
  const getRange = headers => httpRequest(port, { path: '/range.bin', headers: { Range: 'bytes=2-5', ...headers, Connection: 'close' } });
  const future = new Date(Date.now() + 60000);
  fs.utimesSync(path.join(dir, 'range.bin'), future, future);
  let first = await httpRequest(port, { path: '/range.bin', headers: { Connection: 'close' } });
  const futureLm = first.headers['last-modified'];
  let r = await getRange({ 'If-Range': futureLm });
  assert.equal(r.statusCode, 200, '修改不足 1 秒的日期不具备强验证语义');
  assert.ok(r.body.equals(rangeBytes));
  const past = new Date(Math.floor(Date.now() / 1000) * 1000 - 5000);
  fs.utimesSync(path.join(dir, 'range.bin'), past, past);
  first = await httpRequest(port, { path: '/range.bin', headers: { Connection: 'close' } });
  const etag = first.headers.etag;
  const lm = first.headers['last-modified'];
  r = await getRange({ 'If-Range': lm });
  assert.equal(r.statusCode, 206);
  assert.equal(r.headers['content-range'], 'bytes 2-5/36');
  assert.equal(r.headers['content-length'], '4');
  assert.equal(r.body.toString(), '2345');
  for (const value of [etag, etag.slice(2), 'W/' + etag.slice(2)]) {
    const rr = await getRange({ 'If-Range': value });
    assert.equal(rr.statusCode, 206, value);
    assert.equal(rr.headers['content-range'], 'bytes 2-5/36', value);
    assert.equal(rr.headers['content-length'], '4', value);
    assert.equal(rr.body.toString(), '2345', value);
  }
  for (const value of ['"old", ' + etag, '*', 'not-a-date', 'Thu, 01 Jan 1970 00:00:00 GMT', 'Fri, 01 Jan 2100 00:00:00 GMT', '']) {
    const rr = await getRange({ 'If-Range': value });
    assert.equal(rr.statusCode, 200, value);
    assert.equal(rr.headers['content-range'], undefined, value);
    assert.equal(rr.headers['content-length'], '36', value);
    assert.ok(rr.body.equals(rangeBytes), value);
  }
  r = await getRange({ 'If-Range': '"old-tag"', 'If-None-Match': etag });
  assert.equal(r.statusCode, 304);
  assert.equal(r.body.length, 0);
  r = await httpRequest(port, { method: 'HEAD', path: '/range.bin', headers: { Range: 'bytes=2-5', 'If-Range': '"old-tag"', Connection: 'close' } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['content-range'], undefined);
  assert.equal(r.headers['content-length'], '36');
  assert.equal(r.body.length, 0);
});

test('不支持的方法返回 405、Allow 和关闭连接', async () => {
  for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH']) {
    const r = await httpRequest(port, { method, path: '/', headers: { Connection: 'keep-alive' } });
    assert.equal(r.statusCode, 405, method);
    assert.equal(r.headers.allow, 'GET, HEAD', method);
    assert.equal(r.headers.connection, 'close', method);
    assert.equal(r.body.toString(), 'Method Not Allowed\n', method);
  }
  const withBody = await httpRequest(port, { method: 'POST', path: '/', headers: { 'Content-Length': '3', Connection: 'close' }, body: 'abc' });
  assert.equal(withBody.statusCode, 405);
  assert.equal(withBody.headers.allow, 'GET, HEAD');
  const getBody = await httpRequest(port, { method: 'GET', path: '/range.bin', headers: { 'Content-Length': '3', Connection: 'close' }, body: 'abc' });
  assert.equal(getBody.statusCode, 400);
  assert.equal(getBody.body.toString(), 'Bad Request\n');
  const getChunked = await httpRequest(port, { method: 'GET', path: '/range.bin', headers: { 'Transfer-Encoding': 'chunked', Connection: 'close' }, body: 'abc' });
  assert.equal(getChunked.statusCode, 400);
});

test('无效 URL 编码、控制字符与空字节返回 400', async () => {
  const targets = ['/%ZZ', '/%2', '/%FF', '/%C3%28', '/%00', '/%01', '/%7f', '/hello%00.txt', '/a%ZZ/../range.bin'];
  for (const target of targets) {
    const raw = await rawExchange(port, 'GET ' + target + ' HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n');
    const r = parseRawResponse(raw);
    assert.equal(r.statusCode, 400, target);
    assert.equal(r.headers.connection, 'close', target);
    assert.equal(r.body.toString(), 'Bad Request\n', target);
  }
});

test('路径穿越、备用数据流与反斜杠均被拒绝，不泄露共享目录外文件', async () => {
  for (const target of ['/../secret-outside.txt', '/%2e%2e/secret-outside.txt', '/sub/../../secret-outside.txt']) {
    const raw = await rawExchange(port, 'GET ' + target + ' HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n');
    const r = parseRawResponse(raw);
    assert.equal(r.statusCode, 403, target);
    assert.equal(r.body.toString(), 'Forbidden\n', target);
    assert.ok(!r.body.includes(Buffer.from('TOP-SECRET-OUTSIDE')), target);
  }
  const targets = ['/%2E%2E%2fsecret-outside.txt', '/..%2fsecret-outside.txt', '/..%5csecret-outside.txt', '/%2e%2e%5csecret-outside.txt', '/C:%5cWindows%5cwin.ini', '/hello%20%E4%B8%96%E7%95%8C.txt::$DATA', '/%5c..%5csecret-outside.txt'];
  for (const target of targets) {
    const raw = await rawExchange(port, 'GET ' + target + ' HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n');
    const r = parseRawResponse(raw);
    assert.equal(r.statusCode, 403, target);
    assert.equal(r.body.toString(), 'Forbidden\n', target);
    assert.ok(!r.body.includes(Buffer.from('TOP-SECRET-OUTSIDE')), target);
  }
  for (const target of ['/%252e%252e/secret-outside.txt', '/..%252fsecret-outside.txt']) {
    const raw = await rawExchange(port, 'GET ' + target + ' HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n');
    const r = parseRawResponse(raw);
    assert.equal(r.statusCode, 404, target);
    assert.ok(!r.body.includes(Buffer.from('TOP-SECRET-OUTSIDE')), target);
  }
});

test('不存在路径与把文件当目录访问返回 404，HEAD 错误无正文', async () => {
  for (const p of ['/no-such-file', '/no/such/dir/', '/hello%20%E4%B8%96%E7%95%8C.txt/child', '/%E4%B8%8D%E5%AD%98%E5%9C%A8.mp4']) {
    const r = await httpRequest(port, { path: p, headers: { Connection: 'close' } });
    assert.equal(r.statusCode, 404, p);
    assert.equal(r.headers['content-type'], 'text/plain; charset=utf-8');
    assert.equal(r.body.toString(), 'Not Found\n');
  }
  const h = await httpRequest(port, { method: 'HEAD', path: '/no-such-file', headers: { Connection: 'close' } });
  assert.equal(h.statusCode, 404);
  assert.equal(h.headers['content-length'], '10');
  assert.equal(h.body.length, 0);
});

test('畸形请求返回 400/431/505 并关闭连接，不影响后续正常请求', async () => {
  const malformed = [
    ['GARBAGE\r\n\r\n', 400],
    ['GET /\r\n\r\n', 400],
    ['GET / HTTP/2.0\r\n\r\n', 505],
    ['GET / HTTP/1.1\r\nHost: x\r\nBadHeader\r\n\r\n', 400],
    ['GET / HTTP/1.1\r\nHost: x\r\n folded\r\n\r\n', 400],
    ['GET / HTTP/1.1\r\nHost: x\r\nContent-Length: abc\r\n\r\n', 400],
    ['GET / HTTP/1.1\r\nHost: x\r\nContent-Length: 1\r\n\r\nx', 400],
    ['GET / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n', 400],
    ['GET / HTTP/1.1\r\nHost: x\r\n: value\r\n\r\n', 400]
  ];
  for (const [payload, code] of malformed) {
    const raw = await rawExchange(port, payload);
    const r = parseRawResponse(raw);
    assert.equal(r.statusCode, code, JSON.stringify(payload));
    assert.equal(r.headers.connection, 'close', JSON.stringify(payload));
    assert.match(r.body.toString(), /\n$/);
  }
  const huge = await rawExchange(port, 'GET / HTTP/1.1\r\nX-Pad: ' + 'a'.repeat(17000) + '\r\n\r\n');
  const h = parseRawResponse(huge);
  assert.equal(h.statusCode, 431);
  assert.equal(h.headers.connection, 'close');
  const ok = await httpRequest(port, { path: '/range.bin', headers: { Connection: 'close' } });
  assert.equal(ok.statusCode, 200);
  assert.ok(ok.body.equals(rangeBytes));
});

test('严格校验 Host、字段名和值、Content-Length 与 Transfer-Encoding', async () => {
  const bad = [
    'GET /range.bin HTTP/1.1\r\nConnection: close\r\n\r\n',
    'GET /range.bin HTTP/1.1\r\nHost:\r\nConnection: close\r\n\r\n',
    'GET /range.bin HTTP/1.1\r\nHost: x\r\nHost: y\r\nConnection: close\r\n\r\n',
    'GET /range.bin HTTP/1.1\r\nHost: x y\r\nConnection: close\r\n\r\n',
    'GET /range.bin HTTP/1.1\r\nHost: x\r\nBad(name: v\r\nConnection: close\r\n\r\n',
    'GET /range.bin HTTP/1.1\r\nHost: x\r\nContent-Length: 0\0junk\r\nConnection: close\r\n\r\n',
    'GET /range.bin HTTP/1.1\r\nHost: x\r\nX-Test: a\0b\r\nConnection: close\r\n\r\n',
    'GET /range.bin HTTP/1.1\r\nHost: x\r\nTransfer-Encoding:\r\nConnection: close\r\n\r\n',
    'GET /range.bin HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
    'GET /range.bin HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n',
    'GET http://example.com:abc/range.bin HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n',
    'GET http:///range.bin HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n',
    'GET http://example.com/range.bin HTTP/1.1\r\nConnection: close\r\n\r\n'
  ];
  for (const payload of bad) {
    const r = parseRawResponse(await rawExchange(port, payload));
    assert.equal(r.statusCode, 400, JSON.stringify(payload));
    assert.equal(r.headers.connection, 'close', JSON.stringify(payload));
    assert.equal(r.body.toString(), 'Bad Request\n', JSON.stringify(payload));
  }
  const old = parseRawResponse(await rawExchange(port, 'GET /range.bin HTTP/1.0\r\nConnection: close\r\n\r\n'));
  assert.equal(old.statusCode, 200);
  assert.ok(old.body.equals(rangeBytes));
  const absolute = parseRawResponse(await rawExchange(port, 'GET http://[::1]:9000/range.bin HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
  assert.equal(absolute.statusCode, 200);
  assert.ok(absolute.body.equals(rangeBytes));
});

test('重复条件头与原版语义一致：合并列表头、保留首个单值头、忽略重复 Range', async () => {
  const past = new Date(Math.floor(Date.now() / 1000) * 1000 - 5000);
  fs.utimesSync(path.join(dir, 'range.bin'), past, past);
  const st = fs.statSync(path.join(dir, 'range.bin'));
  const etag = 'W/"' + st.size.toString(16) + '-' + Math.floor(st.mtimeMs).toString(16) + '"';
  const lm = new Date(Math.floor(st.mtimeMs / 1000) * 1000).toUTCString();
  const send = headers => rawExchange(port, 'GET /range.bin HTTP/1.1\r\nHost: test\r\n' + headers + 'Connection: close\r\n\r\n').then(parseRawResponse);
  for (const tags of [etag + '\r\nIf-None-Match: "other"', '"other"\r\nIf-None-Match: ' + etag]) {
    const r = await send('If-None-Match: ' + tags + '\r\n');
    assert.equal(r.statusCode, 304, tags);
    assert.equal(r.body.length, 0, tags);
  }
  const ranges = await send('Range: bytes=0-2\r\nRange: bytes=5-6\r\n');
  assert.equal(ranges.statusCode, 200);
  assert.ok(ranges.body.equals(rangeBytes));
  let r = await send('If-Modified-Since: Thu, 01 Jan 2099 00:00:00 GMT\r\nIf-Modified-Since: Thu, 01 Jan 1970 00:00:00 GMT\r\n');
  assert.equal(r.statusCode, 304);
  r = await send('If-Modified-Since: Thu, 01 Jan 1970 00:00:00 GMT\r\nIf-Modified-Since: Thu, 01 Jan 2099 00:00:00 GMT\r\n');
  assert.equal(r.statusCode, 200);
  assert.ok(r.body.equals(rangeBytes));
  r = await send('If-Match: "a"\r\nIf-Match: "b"\r\n');
  assert.equal(r.statusCode, 412, '重复 If-Match 按列表合并后仍为弱标签');
  for (const value of ['*, "a"', '"a", *', 'nope', '"unterminated', '']) {
    r = await send('If-Match: ' + value + '\r\n');
    assert.equal(r.statusCode, 400, '非法 If-Match：' + value);
  }
  r = await send('If-Unmodified-Since: Thu, 01 Jan 2099 00:00:00 GMT\r\nIf-Unmodified-Since: Thu, 01 Jan 1970 00:00:00 GMT\r\n');
  assert.equal(r.statusCode, 200);
  r = await send('If-Unmodified-Since: Thu, 01 Jan 1970 00:00:00 GMT\r\nIf-Unmodified-Since: Thu, 01 Jan 2099 00:00:00 GMT\r\n');
  assert.equal(r.statusCode, 412);
  r = await send('Range: bytes=0-2\r\nIf-Range: ' + lm + '\r\nIf-Range: "old"\r\n');
  assert.equal(r.statusCode, 206);
  assert.equal(r.body.toString(), '012');
  r = await send('Range: bytes=0-2\r\nIf-Range: "old"\r\nIf-Range: ' + lm + '\r\n');
  assert.equal(r.statusCode, 200);
  assert.ok(r.body.equals(rangeBytes));
});

test('HEAD 的解析错误、带正文声明及超大头均不发送正文', async () => {
  for (const payload of [
    'HEAD /range.bin HTTP/1.1\r\nHost: x\r\nBad name: v\r\nConnection: close\r\n\r\n',
    'HEAD /range.bin HTTP/1.1\r\nHost: x\r\nContent-Length: 1\r\nConnection: close\r\n\r\n'
  ]) {
    const r = parseRawResponse(await rawExchange(port, payload));
    assert.equal(r.statusCode, 400, payload);
    assert.equal(r.headers['content-length'], '12');
    assert.equal(r.body.length, 0, payload);
  }
  const huge = parseRawResponse(await rawExchange(port, 'HEAD / HTTP/1.1\r\nHost: x\r\nX-Pad: ' + 'a'.repeat(17000) + '\r\n\r\n'));
  assert.equal(huge.statusCode, 431);
  assert.equal(huge.headers.connection, 'close');
  assert.equal(huge.body.length, 0);
});


test('目录条目上限：超过上限时截断并提示', async () => {
  const capDir = makeTempDir('svs-cap-');
  const capRoot = path.join(capDir, 'root');
  fs.mkdirSync(capRoot);
  const total = 1001;
  for (let i = 0; i < total; i++) {
    fs.writeFileSync(path.join(capRoot, 'f' + String(i).padStart(4, '0') + '.txt'), 'x');
  }
  const capPort = await getFreePort();
  const capSrv = await startServer([capRoot, '-p', String(capPort)]);
  try {
    const r = await httpRequest(capPort, { path: '/', headers: { Connection: 'close' }, timeout: 15000 });
    assert.equal(r.statusCode, 200);
    assert.equal(Number(r.headers['content-length']), r.body.length);
    const html = r.body.toString('utf8');
    const listed = (html.match(/<\/a><\/li>/g) || []).length;
    assert.equal(listed, 1000, '应只列出上限内的条目');
    assert.ok(html.includes('还有更多条目未显示'), '应显示截断提示');
    assert.ok(listed < total, '确认发生了截断');
  } finally {
    await capSrv.stop();
    removeTempDir(capDir);
  }
});