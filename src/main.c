#include "server.h"

wchar_t *g_root = NULL;
wchar_t *g_root_display = NULL;
SOCKET g_listen = INVALID_SOCKET;
volatile LONG g_stopping = 0;
volatile LONG g_active = 0;
HANDLE g_cleanup_done = NULL;
volatile LONG g_next_conn_id = 0;

/* ---------- 目录解析、命令行与入口 ---------- */

static wchar_t *wdupn(const wchar_t *s, size_t n) {
    wchar_t *p = (wchar_t *)malloc((n + 1) * sizeof(wchar_t));
    if (!p) return NULL;
    if (n) memcpy(p, s, n * sizeof(wchar_t));
    p[n] = 0;
    return p;
}

static int wstarts(const wchar_t *s, const wchar_t *prefix) {
    while (*prefix) {
        if (*s++ != *prefix++) return 0;
    }
    return 1;
}

/* 缓冲区不够时按返回的长度扩容重试；input 为空取当前目录。 */
static wchar_t *get_full_path_w(const wchar_t *input) {
    if (!input || !*input) {
        DWORD cap = 260;
        for (;;) {
            wchar_t *b = (wchar_t *)malloc((size_t)cap * sizeof(wchar_t));
            if (!b) return NULL;
            DWORD n = GetCurrentDirectoryW(cap, b);
            if (n == 0) { free(b); return NULL; }
            if (n < cap) return b;
            free(b);
            cap = n + 1;
        }
    }
    DWORD cap = 260;
    for (;;) {
        wchar_t *b = (wchar_t *)malloc((size_t)cap * sizeof(wchar_t));
        if (!b) return NULL;
        DWORD n = GetFullPathNameW(input, cap, b, NULL);
        if (n == 0) { free(b); return NULL; }
        if (n < cap) return b;
        free(b);
        cap = n + 1;
    }
}

/* 截掉 exe 文件名只留目录；盘符根目录（如 C:\）保留反斜杠。 */
static wchar_t *get_exe_directory(void) {
    DWORD cap = 260;
    wchar_t *b = NULL;
    for (;;) {
        b = (wchar_t *)malloc((size_t)cap * sizeof(wchar_t));
        if (!b) return NULL;
        DWORD n = GetModuleFileNameW(NULL, b, cap);
        if (n == 0) { free(b); return NULL; }
        if (n < cap) break;
        free(b);
        if (cap > 32768) return NULL;
        cap *= 2;
    }
    size_t n = wlen(b);
    size_t cut = n;
    while (cut > 0 && b[cut - 1] != L'\\' && b[cut - 1] != L'/') cut--;
    if (cut == 0) { free(b); return get_full_path_w(L"."); }
    if (cut == 1 || (cut == 3 && b[1] == L':')) {
        b[cut] = 0;
    } else {
        b[cut - 1] = 0;
    }
    wchar_t *full = get_full_path_w(b);
    free(b);
    return full;
}

/* 生成 \\?\ 扩展长度路径供 Win32 API 使用；display 保存去掉前缀的可读形式，UNC 转成 \\?\UNC\。 */
static wchar_t *make_extended(const wchar_t *full_in, wchar_t **display_out) {
    *display_out = NULL;
    wchar_t *full = wdupn(full_in, wlen(full_in));
    if (!full) return NULL;
    size_t n = wlen(full);
    for (size_t i = 0; i < n; i++) if (full[i] == L'/') full[i] = L'\\';
    while (n > 1 && full[n - 1] == L'\\' && !(n == 3 && full[1] == L':')) full[--n] = 0;

    wchar_t *ext = NULL, *disp = NULL;
    if (wstarts(full, L"\\\\?\\UNC\\")) {
        ext = full; full = NULL;
        size_t rest = wlen(ext + 8);
        disp = (wchar_t *)malloc((rest + 3) * sizeof(wchar_t));
        if (disp) { disp[0] = L'\\'; disp[1] = L'\\'; memcpy(disp + 2, ext + 8, (rest + 1) * sizeof(wchar_t)); }
    } else if (wstarts(full, L"\\\\?\\")) {
        ext = full; full = NULL;
        disp = wdupn(ext + 4, wlen(ext + 4));
    } else if (full[0] == L'\\' && full[1] == L'\\') {
        static const wchar_t prefix[] = L"\\\\?\\UNC\\";
        size_t pl = sizeof(prefix) / sizeof(prefix[0]) - 1;
        size_t rest = n - 2;
        ext = (wchar_t *)malloc((pl + rest + 1) * sizeof(wchar_t));
        if (ext) { memcpy(ext, prefix, pl * sizeof(wchar_t)); memcpy(ext + pl, full + 2, (rest + 1) * sizeof(wchar_t)); }
        disp = full; full = NULL;
    } else {
        static const wchar_t prefix[] = L"\\\\?\\";
        size_t pl = sizeof(prefix) / sizeof(prefix[0]) - 1;
        ext = (wchar_t *)malloc((pl + n + 1) * sizeof(wchar_t));
        if (ext) { memcpy(ext, prefix, pl * sizeof(wchar_t)); memcpy(ext + pl, full, (n + 1) * sizeof(wchar_t)); }
        disp = full; full = NULL;
    }
    free(full);
    if (!ext || !disp) { free(ext); free(disp); return NULL; }
    *display_out = disp;
    return ext;
}

static const char USAGE_TEXT[] =
    "用法: simple-video-server.exe \"目录\" -p 9000\n"
    "      不带目录时共享 exe 所在目录；-p / --port 可指定 1-65535 的端口\n";

enum { CLI_RUN = 0, CLI_HELP = 1, CLI_ERROR = 2 };

/* 后一个目录参数或端口参数覆盖前一个；端口必须是 1-65535 的十进制整数。 */
static int parse_cli(int argc, wchar_t **argv, const wchar_t **dir_out, int *port_out) {
    const wchar_t *dir = NULL;
    int port = 9000;
    for (int i = 1; i < argc; i++) {
        wchar_t *a = argv[i];
        if (wstarts(a, L"-h") && a[2] == 0) {
            out_str(USAGE_TEXT);
            return CLI_HELP;
        }
        if (wstarts(a, L"--help") && a[6] == 0) {
            out_str(USAGE_TEXT);
            return CLI_HELP;
        }
        if ((a[0] == L'-' && a[1] == L'p' && a[2] == 0) || (wstarts(a, L"--port") && a[6] == 0)) {
            if (i + 1 >= argc) {
                err_str("端口无效：缺少端口值，应为 1-65535 的整数\n");
                err_str(USAGE_TEXT);
                return CLI_ERROR;
            }
            const wchar_t *raw = argv[++i];
            u64 p = 0;
            int ok = raw && raw[0];
            for (const wchar_t *q = raw; ok && *q; q++) {
                if (*q < L'0' || *q > L'9') { ok = 0; break; }
                p = p * 10 + (u64)(*q - L'0');
                if (p > 65535) ok = 0;
            }
            if (!ok || p < 1 || p > 65535) {
                char *u = w_to_u8(raw ? raw : L"", -1);
                err_str("端口无效：");
                if (u) { err_str(u); free(u); }
                err_str("，应为 1-65535 的整数\n");
                err_str(USAGE_TEXT);
                return CLI_ERROR;
            }
            port = (int)p;
        } else if (a[0] == L'-') {
            char *u = w_to_u8(a, -1);
            err_str("未知参数：");
            if (u) { err_str(u); free(u); }
            err_str("\n");
            err_str(USAGE_TEXT);
            return CLI_ERROR;
        } else {
            dir = a;
        }
    }
    *dir_out = dir;
    *port_out = port;
    return CLI_RUN;
}

int wmain(int argc, wchar_t **argv) {
    SetConsoleOutputCP(CP_UTF8);
    const wchar_t *dir_arg = NULL;
    int port = 9000;
    int cli = parse_cli(argc, argv, &dir_arg, &port);
    if (cli == CLI_HELP) return 0;
    if (cli == CLI_ERROR) return 1;
    int bind_mode = read_bind_mode();
    if (bind_mode < 0) {
        err_str("环境变量 SVS_BIND_ADDR 只能是 127.0.0.1 或 ::1\n");
        return 1;
    }

    wchar_t *full = dir_arg ? get_full_path_w(dir_arg) : get_exe_directory();
    if (!full) {
        err_str("无法解析共享目录\n");
        return 1;
    }
    wchar_t *display = NULL;
    wchar_t *extended = make_extended(full, &display);
    free(full);
    if (!extended || !display) {
        err_str("无法解析共享目录\n");
        free(extended); free(display);
        return 1;
    }
    DWORD attr = GetFileAttributesW(extended);
    if (attr == INVALID_FILE_ATTRIBUTES || !(attr & FILE_ATTRIBUTE_DIRECTORY)) {
        char *u = w_to_u8(display, -1);
        err_str("目录不存在或不可访问：");
        if (u) { err_str(u); free(u); }
        err_str("\n");
        free(extended); free(display);
        return 1;
    }
    g_root = extended;
    g_root_display = display;

    WSADATA wsa;
    int wr = WSAStartup(MAKEWORD(2, 2), &wsa);
    if (wr != 0) {
        err_str("服务启动失败：无法初始化 Winsock\n");
        free(g_root); g_root = NULL;
        free(g_root_display); g_root_display = NULL;
        return 1;
    }
    int werr = 0;
    int actual_family = AF_INET;
    SOCKET ls = create_listener(port, &werr, bind_mode, &actual_family);
    if (ls == INVALID_SOCKET) {
        if (werr == WSAEADDRINUSE) {
            Buf b = {0}; buf_str(&b, "端口 "); buf_u64(&b, (u64)port); buf_str(&b, " 已被占用，请换一个 -p 端口\n");
            if (b.p) err_str(b.p);
            buf_free(&b);
        } else if (werr == WSAEACCES) {
            Buf b = {0}; buf_str(&b, "端口 "); buf_u64(&b, (u64)port); buf_str(&b, " 无权限监听，请换一个 -p 端口或用管理员运行\n");
            if (b.p) err_str(b.p);
            buf_free(&b);
        } else {
            Buf b = {0}; buf_str(&b, "服务启动失败：Winsock 错误 "); buf_u64(&b, (u64)werr); buf_str(&b, "\n");
            if (b.p) err_str(b.p);
            buf_free(&b);
        }
        WSACleanup();
        free(g_root); g_root = NULL;
        free(g_root_display); g_root_display = NULL;
        return 1;
    }
    g_listen = ls;
    g_cleanup_done = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!g_cleanup_done || !SetConsoleCtrlHandler(console_handler, TRUE)) {
        err_str("服务启动失败：无法注册停止处理\n");
        if (g_cleanup_done) { CloseHandle(g_cleanup_done); g_cleanup_done = NULL; }
        g_listen = INVALID_SOCKET;
        closesocket(ls);
        WSACleanup();
        free(g_root); free(g_root_display);
        return 1;
    }
    print_banner(port, bind_mode, actual_family);
    log_init();

    int exit_code = 0;
    for (;;) {
        if (InterlockedCompareExchange(&g_stopping, 0, 0) != 0) break;
        /* 用 100ms 超时的 select 轮询，既能及时响应停止，也不必忙等。 */
        fd_set readfds;
        FD_ZERO(&readfds);
        FD_SET(g_listen, &readfds);
        struct timeval tv;
        tv.tv_sec = 0;
        tv.tv_usec = 100000;
        int ready = select(0, &readfds, NULL, NULL, &tv);
        if (ready == SOCKET_ERROR) {
            if (InterlockedCompareExchange(&g_stopping, 0, 0) != 0) break;
            int e = WSAGetLastError();
            if (e == WSAEINTR) continue;
            log_listener_error("select", (DWORD)e);
            exit_code = 1;
            break;
        }
        if (ready == 0) continue;
        struct sockaddr_storage peer_addr;
        int peer_len = (int)sizeof(peer_addr);
        SOCKET c = accept(g_listen, (struct sockaddr *)&peer_addr, &peer_len);
        if (c == INVALID_SOCKET) {
            if (InterlockedCompareExchange(&g_stopping, 0, 0) != 0) break;
            int e = WSAGetLastError();
            if (e == WSAEINTR || e == WSAECONNRESET || e == WSAEWOULDBLOCK) continue;
            log_listener_error("accept", (DWORD)e);
            exit_code = 1;
            break;
        }
        char endpoint[160];
        format_peer_endpoint(&peer_addr, peer_len, endpoint);
        u64 conn_id = (u64)(ULONG)InterlockedIncrement(&g_next_conn_id);
        /* 超过并发上限时不再分配上下文，非阻塞地回 503 并关闭。 */
        if (InterlockedIncrement(&g_active) > MAX_ACTIVE_CONNECTIONS) {
            InterlockedDecrement(&g_active);
            ReplyInfo ri;
            reply_init(&ri);
            u_long nonblocking = 1;
            if (ioctlsocket(c, FIONBIO, &nonblocking) == 0) {
                send_overload_response(c, &ri);
                log_overload_warning(endpoint, &ri);
                graceful_close(c);
            } else {
                ri.status = 503;
                ri.cause = "nonblocking";
                ri.has_wsa = 1;
                ri.wsa = (int)WSAGetLastError();
                log_overload_warning(endpoint, &ri);
                closesocket(c);
            }
            continue;
        }
        ConnCtx *ctx = (ConnCtx *)malloc(sizeof(ConnCtx));
        if (!ctx) {
            log_setup_warning(conn_id, endpoint, "out-of-memory", 0, 0);
            InterlockedDecrement(&g_active);
            closesocket(c);
            continue;
        }
        ctx->s = c;
        ctx->id = conn_id;
        ctx->accepted_ms = GetTickCount64();
        size_t endpoint_len = strlen(endpoint);
        if (endpoint_len >= sizeof(ctx->peer)) endpoint_len = sizeof(ctx->peer) - 1;
        memcpy(ctx->peer, endpoint, endpoint_len);
        ctx->peer[endpoint_len] = 0;
        errno = 0;
        uintptr_t th = _beginthreadex(NULL, 0, connection_worker, ctx, 0, NULL);
        if (th == 0) {
            int te = errno;
            log_setup_warning(conn_id, endpoint, "thread-create", 1, te);
            InterlockedDecrement(&g_active);
            closesocket(c);
            free(ctx);
            continue;
        }
        CloseHandle((HANDLE)th);
    }

    InterlockedExchange(&g_stopping, 1);
    SOCKET ls_to_close = g_listen;
    g_listen = INVALID_SOCKET;
    if (ls_to_close != INVALID_SOCKET) closesocket(ls_to_close);
    /* 最多等 500ms 让在途连接收尾；超时直接结束进程。 */
    ULONGLONG deadline = GetTickCount64() + 500;
    while (InterlockedCompareExchange(&g_active, 0, 0) > 0 && GetTickCount64() < deadline) Sleep(10);
    if (InterlockedCompareExchange(&g_active, 0, 0) > 0) { log_shutdown(); ExitProcess((UINT)exit_code); }
    WSACleanup();
    free(g_root); g_root = NULL;
    free(g_root_display); g_root_display = NULL;
    log_shutdown();
    if (g_cleanup_done) SetEvent(g_cleanup_done);
    return exit_code;
}

