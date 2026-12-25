import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const buildDir = path.join(root, 'build');
const distDir = path.join(root, 'dist');
const sources = [
  'common.c', 'date_mime.c', 'log.c', 'http.c', 'directory.c',
  'serve.c', 'connection.c', 'net.c', 'main.c'
].map(name => path.join(root, 'src', name));
const staging = path.join(buildDir, 'simple-video-server.staging.exe');
const finalPath = path.join(distDir, 'simple-video-server.exe');
const MAX_BYTES = 100000;
const ALLOWED_DLLS = new Set([
  'kernel32.dll', 'msvcrt.dll', 'ucrtbase.dll', 'ws2_32.dll', 'iphlpapi.dll',
  'advapi32.dll', 'shell32.dll', 'user32.dll', 'api-ms-win-crt-runtime-l1-1-0.dll'
]);
const isSystemDll = name => {
  const dll = name.toLowerCase();
  return ALLOWED_DLLS.has(dll) || /^api-ms-win-crt-[a-z0-9-]+\.dll$/.test(dll);
};

fs.mkdirSync(buildDir, { recursive: true });
fs.mkdirSync(distDir, { recursive: true });
fs.rmSync(staging, { force: true });

const compiler = process.env.CC || 'gcc';
const compilerArgs = [
  '-std=c11', '-Os', '-s', '-Wall', '-Wextra', '-Werror',
  '-fno-ident', '-ffunction-sections', '-fdata-sections',
  '-Wl,--gc-sections', '-Wl,--no-insert-timestamp', '-municode',
  '-o', staging, ...sources,
  '-lws2_32', '-liphlpapi', '-lkernel32'
];
const built = spawnSync(compiler, compilerArgs, { cwd: root, encoding: 'utf8' });
if (built.error) {
  console.error('无法启动 C 编译器：' + built.error.message);
  process.exit(1);
}
if (built.stdout) process.stdout.write(built.stdout);
if (built.stderr) process.stderr.write(built.stderr);
if (built.status !== 0) {
  fs.rmSync(staging, { force: true });
  console.error('编译失败，退出码：' + built.status);
  process.exit(1);
}

const stat = fs.statSync(staging);
if (stat.size > MAX_BYTES) {
  fs.rmSync(staging, { force: true });
  console.error('产物 ' + stat.size + ' 字节，超过上限 ' + MAX_BYTES + ' 字节');
  process.exit(1);
}

const objdump = process.env.OBJDUMP || 'objdump';
const inspected = spawnSync(objdump, ['-p', staging], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
if (inspected.error || inspected.status !== 0) {
  fs.rmSync(staging, { force: true });
  console.error('无法检查 PE 导入表：' + (inspected.error ? inspected.error.message : inspected.stderr));
  process.exit(1);
}
if (!inspected.stdout.includes('file format pei-x86-64')) {
  fs.rmSync(staging, { force: true });
  console.error('产物不是 x86-64 PE 文件');
  process.exit(1);
}
const dlls = [...inspected.stdout.matchAll(/^\s*DLL Name:\s*(.+?)\s*$/gm)].map(m => m[1]);
if (dlls.length === 0) {
  fs.rmSync(staging, { force: true });
  console.error('未发现导入表，拒绝发布');
  process.exit(1);
}
const disallowed = dlls.filter(name => !isSystemDll(name));
if (disallowed.length) {
  fs.rmSync(staging, { force: true });
  console.error('产物依赖非系统白名单 DLL：' + disallowed.join(', '));
  process.exit(1);
}

fs.rmSync(finalPath, { force: true });
fs.renameSync(staging, finalPath);
const data = fs.readFileSync(finalPath);
const sha256 = createHash('sha256').update(data).digest('hex');
console.log('构建成功：' + finalPath);
console.log('体积：' + stat.size + ' 字节（上限 ' + MAX_BYTES + '）');
console.log('系统 DLL：' + dlls.join(', '));
console.log('SHA-256：' + sha256);
