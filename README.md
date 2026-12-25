# 局域网视频服务器 · 原生单文件 exe

简单局域网视频服务器。一个 exe， C + Win32/Winsock 原生程序。

跑一次 `npm run build`，成品会生成在 `dist/simple-video-server.exe`。

## 实测结果

| 项目 | 结果 |
| --- | --- |
| 文件大小 | **77,824 字节** |
| SHA-256 | `b3c25a827e6873f240be256d1f25b3d788cf026e5317296bf4d0177ad199260e` |
| 文件格式 | x86-64 Windows PE，未加壳、未使用 UPX |
| 导入的 DLL | `IPHLPAPI.DLL`、`KERNEL32.dll`、`WS2_32.dll`，外加 UCRT 的一组 `api-ms-win-crt-*.dll`（heap、locale、math、stdio、string 等），全部是 Windows 系统组件 |
| 支持系统 | Windows 10 / 11 64 位 |


## 双击使用

1. 把 `simple-video-server.exe` 丢进你想共享的视频文件夹。
2. 双击运行。
3. 手机或电脑连在同一个局域网，用浏览器/播放器打开窗口里列出的地址，比如 `http://192.168.1.100:9000/`。
4. 想停服务就按 `Ctrl+C`，或者直接关窗口，端口会一起释放。

不带目录参数时，它共享的是 exe 自己所在的目录。注意整个目录和子目录都能被访问到这个端口的人读到，所以最好把 exe 放进专门的共享目录，别扔在桌面、用户目录这种装着私人文件的地方。

> 第一次监听时，Windows 防火墙可能会问允不允许。只放行你实际在用的网络类型就行。

## 终端使用

```powershell
# 共享指定目录，默认端口 9000
.\simple-video-server.exe "D:\Videos"

# 指定端口；-p 和 --port 等价
.\simple-video-server.exe "D:\Videos" -p 9000
.\simple-video-server.exe --port 8080 "D:\Videos"

# 共享当前终端目录
.\simple-video-server.exe .

# 不带目录：共享 exe 所在目录
.\simple-video-server.exe

# 查看帮助
.\simple-video-server.exe --help
```


## 功能

- 带一个目录浏览页。
- 支持 GET 和 HEAD，常见视频、音频、图片、字幕的 MIME ，大文件边读边发。
- ETag 用 `W/` 标成弱验证器，值由文件大小和修改时间生成，不保证内容一改值就一定变。
- 用宽字符路径和扩展长度路径，超过 260 字符的深层目录也能访问；隐藏文件会列出来。共享目录里的符号链接和目录联接会跟过去，**链接指向的内容也算在可访问范围里**。

## 构建与测试

只用成品的话不需要 Node。只有重新构建或者跑测试，才需要下面这些开发机工具：

- Node.js v26.15.1 及以上，只用来跑构建脚本和测试驱动。不用 `npm install`。
- MinGW-w64 GCC x86_64 和 objdump。上面表格里的数字来自 MSYS2 UCRT64 的 GCC 16.2.0；换用其他 MinGW 版本，产物体积和哈希会不一样。

```powershell
cd simple-video-server-exe
npm run build           # 编译到暂存文件，检查 x64 PE、DLL 白名单、≤100,000 字节，再更新 dist
npm test                # 默认回归：只走回环，不触发 Windows 防火墙询问；约 160 秒、67 项
npm run test:network    # 单独的真实网卡与回退验收，会默认监听全部接口
```

```
gcc -std=c11 -Os -s -Wall -Wextra -Werror -fno-ident -ffunction-sections -fdata-sections -Wl,--gc-sections -Wl,--no-insert-timestamp -municode -o dist\simple-video-server.exe src\common.c src\date_mime.c src\log.c src\http.c src\directory.c src\serve.c src\connection.c src\net.c src\main.c -lws2_32 -liphlpapi -lkernel32
```

- 测试直接运行 `dist/simple-video-server.exe`，新克隆的仓库要先 `npm run build`，再跑测试。
- 测试内部靠环境变量 `SVS_BIND_ADDR` 控制绑定：`127.0.0.1` 只监听 IPv4 回环，`::1` 只监听 IPv6 回环，不设置或者留空才是正常的全接口监听。填别的非空值会在启动时报错退出。这个开关没有新增命令行参数，程序也不会自己去改防火墙。
- `npm test` 的启动器默认会注入 `SVS_BIND_ADDR=127.0.0.1`，所以就算验收测试把 exe 复制到临时目录去跑，也只监听回环，不会多出防火墙规则或者弹窗。IPv6 回环的用例单独用 `::1` 启动。`npm run test:network` 不在默认测试里，只有你显式跑，它才会用正常的全接口模式，从已加白的最终 exe 路径去验真实局域网的 IPv4、IPv6 回环和 IPv4 映射地址。换到没加白的新路径或者另一台机器，先把那条路径的防火墙授权做完再跑。

测试覆盖这些东西：命令行和错误退出；目录页面、转义、编码和 MIME；GET/HEAD；Range、If-Range 和条件请求；重复条件头；畸形请求、Host/字段校验和路径遍历；持久连接、管线化、空闲超时；并发完整下载和交错 Range；慢客户端、中途断开、128 连接上限、随机畸形字节；IPv4/IPv6 回环；非 BMP 的 Unicode 文件名、超过 MAX_PATH 的长路径、目录联接；诊断日志的请求/响应字段、原生错误码、脱敏转义和长度上界、管线化与并发时整行不穿插、客户端中断（包括错误响应发到一半时保留 `cause=send` 和原始错误码）、IPv6 端点、过载警告、stdout 背压时丢弃汇总，以及 `Ctrl+C` 正常停止时先排空尾部日志再退出；最后还有只把 exe 复制到干净目录、从无关工作目录启动、把 Node/MinGW 从 PATH 里去掉之后再无参数启动，确认默认的 9000 端口共享的确实是 exe 所在目录。真实网卡的局域网 IPv4、双栈 IPv6 回环、IPv4 映射和 IPv6 冲突回退，放在单独的网络验收里。

兼容性回归还专门盯这些：暂停读取 32 秒后把 32 MiB 收完；请求头停 6 秒，以及新连接一声不吭 6 秒；要拖到约 60 秒还没收完请求头才关闭；三种 HTTP 日期（包括星期名校验和两位年份边界）；http/https 绝对 URL 目标以及不带路径的形式；目录内的普通点段、编码点段，还有原始路径和解码后越根这两种拒绝；纯扩展名点文件的 MIME。

## 授权

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)：除 Anthropic, PBC 及其关联方外，任何人可以自由使用、修改、分发和销售本项目。全文见 `LICENSE`。

## 项目结构

```text
simple-video-server-exe/
├─ dist/simple-video-server.exe  构建生成的单文件程序
├─ src/
│  ├─ server.h                   共享类型、常量和模块接口
│  ├─ common.c                   输出、动态缓冲区、编码与字符串校验
│  ├─ date_mime.c                HTTP 日期、ETag 与 MIME
│  ├─ log.c                      诊断日志队列与事件格式化
│  ├─ http.c                     HTTP 响应、路径解析、URL 编码与 HTML 转义
│  ├─ directory.c                目录浏览页面渲染
│  ├─ serve.c                    文件发送、Range 与条件请求
│  ├─ connection.c               请求解析与连接线程
│  ├─ net.c                      网卡枚举、监听、启动提示与停止处理
│  └─ main.c                     命令行解析、目录解析、入口与共享状态
├─ scripts/build.mjs              原生构建、体积门槛和导入检查
├─ .github/workflows/build.yml   GitHub Actions：构建、回归测试、产物与 Release
├─ test/                          Node 内置测试驱动的黑盒测试
├─ package.json                   仅含构建与测试脚本
├─ .gitignore                     Git 忽略规则；
├─ LICENSE                        MIT + NO CLAUDE License (MITNC-1.0)
└─ README.md
```
