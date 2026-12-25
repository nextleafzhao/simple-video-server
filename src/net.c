#include "server.h"

/* ---------- 网卡枚举与监听 ---------- */

typedef struct {
    char ip[16];
    char *name;
    int virtual_if;
} AddrEntry;

static int wide_prefix_ci(const wchar_t *s, const wchar_t *prefix) {
    while (*prefix) {
        wchar_t a = *s++, b = *prefix++;
        if (!a) return 0;
        if (a >= L'A' && a <= L'Z') a += L'a' - L'A';
        if (b >= L'A' && b <= L'Z') b += L'a' - L'A';
        if (a != b) return 0;
    }
    return 1;
}

/* 常见虚拟/隧道网卡名前缀，用于启动横幅优先显示物理网卡。 */
static int is_virtual_name(const wchar_t *name) {
    static const wchar_t *const prefixes[] = {
        L"vEthernet", L"VBOX", L"VirtualBox", L"VMware", L"vmnet", L"Hyper-V",
        L"veth", L"docker", L"br-", L"Loopback", L"Bluetooth", L"TAP", L"VPN",
        L"Wintun", L"Tailscale", L"ZeroTier"
    };
    for (size_t i = 0; i < sizeof(prefixes) / sizeof(prefixes[0]); i++) {
        if (wide_prefix_ci(name, prefixes[i])) return 1;
    }
    return 0;
}

static char *append_octet(char *p, unsigned v) {
    if (v >= 100) {
        *p++ = (char)('0' + v / 100);
        v %= 100;
        *p++ = (char)('0' + v / 10);
        *p++ = (char)('0' + v % 10);
    } else if (v >= 10) {
        *p++ = (char)('0' + v / 10);
        *p++ = (char)('0' + v % 10);
    } else {
        *p++ = (char)('0' + v);
    }
    return p;
}

static void format_ipv4(const u8 *b, char out[16]) {
    char *p = out;
    for (int i = 0; i < 4; i++) {
        if (i) *p++ = '.';
        p = append_octet(p, b[i]);
    }
    *p = 0;
}

void format_peer_endpoint(const struct sockaddr_storage *ss, int addr_len, char out[160]) {
    char host[128];
    char serv[16];
    host[0] = 0;
    serv[0] = 0;
    int ipv6 = 0;
    if (getnameinfo((const struct sockaddr *)ss, (socklen_t)addr_len, host, (DWORD)sizeof(host),
                    serv, (DWORD)sizeof(serv), NI_NUMERICHOST | NI_NUMERICSERV) != 0) {
        memcpy(out, "unknown:0", 10);
        return;
    }
    if (ss->ss_family == AF_INET6) {
        const struct sockaddr_in6 *a6 = (const struct sockaddr_in6 *)ss;
        if (IN6_IS_ADDR_V4MAPPED(&a6->sin6_addr)) {
            format_ipv4((const u8 *)&a6->sin6_addr.s6_addr[12], host);
        } else {
            ipv6 = 1;
        }
    }
    size_t pos = 0;
    size_t hl = strlen(host);
    size_t sl = strlen(serv);
    if (ipv6) out[pos++] = '[';
    if (pos + hl + (ipv6 ? 3u : 1u) + sl >= 160) { memcpy(out, "unknown:0", 10); return; }
    memcpy(out + pos, host, hl); pos += hl;
    if (ipv6) out[pos++] = ']';
    out[pos++] = ':';
    memcpy(out + pos, serv, sl); pos += sl;
    out[pos] = 0;
}

static void free_addrs(AddrEntry *a, int n) {
    if (!a) return;
    for (int i = 0; i < n; i++) free(a[i].name);
    free(a);
}

/* 只收集已启用、地址就绪、非环回/APIPA 的 IPv4；结果由调用方用 free_addrs 释放。 */
static int collect_ipv4(AddrEntry **out, int *out_n) {
    *out = NULL;
    *out_n = 0;
    ULONG size = 0;
    DWORD r = GetAdaptersAddresses(AF_INET, GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER, NULL, NULL, &size);
    if (r != ERROR_BUFFER_OVERFLOW || size == 0) return 0;
    IP_ADAPTER_ADDRESSES *buf = (IP_ADAPTER_ADDRESSES *)malloc(size);
    if (!buf) return 0;
    r = GetAdaptersAddresses(AF_INET, GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER, NULL, buf, &size);
    if (r != NO_ERROR) { free(buf); return 0; }

    AddrEntry *arr = NULL;
    int n = 0, cap = 0;
    int ok = 1;
    for (IP_ADAPTER_ADDRESSES *a = buf; a && ok; a = a->Next) {
        if (a->OperStatus != IfOperStatusUp) continue;
        const wchar_t *friendly = a->FriendlyName ? a->FriendlyName : L"";
        for (IP_ADAPTER_UNICAST_ADDRESS *u = a->FirstUnicastAddress; u; u = u->Next) {
            if (u->DadState != IpDadStatePreferred) continue;
            if (!u->Address.lpSockaddr || u->Address.lpSockaddr->sa_family != AF_INET) continue;
            struct sockaddr_in *sin = (struct sockaddr_in *)u->Address.lpSockaddr;
            const u8 *b = (const u8 *)&sin->sin_addr.S_un.S_addr;
            if (b[0] == 127 || b[0] == 0 || (b[0] == 169 && b[1] == 254)) continue;
            if (n == cap) {
                int nc = cap ? cap * 2 : 8;
                AddrEntry *na = (AddrEntry *)realloc(arr, (size_t)nc * sizeof(AddrEntry));
                if (!na) { ok = 0; break; }
                arr = na;
                cap = nc;
            }
            memset(&arr[n], 0, sizeof(arr[n]));
            format_ipv4(b, arr[n].ip);
            arr[n].name = w_to_u8(friendly, -1);
            if (!arr[n].name) { ok = 0; break; }
            arr[n].virtual_if = is_virtual_name(friendly);
            n++;
        }
    }
    free(buf);
    if (!ok) { free_addrs(arr, n); return 0; }
    *out = arr;
    *out_n = n;
    return 1;
}

/* SVS_BIND_ADDR 仅供测试或本机使用：127.0.0.1 或 ::1，不设置时监听全部接口。 */
int read_bind_mode(void) {
    wchar_t value[32];
    DWORD n = GetEnvironmentVariableW(L"SVS_BIND_ADDR", value, 32);
    if (n == 0) return 0;
    if (n >= 32) return -1;
    if (n == 9 && memcmp(value, L"127.0.0.1", 9 * sizeof(wchar_t)) == 0) return 1;
    if (n == 3 && memcmp(value, L"::1", 3 * sizeof(wchar_t)) == 0) return 2;
    return -1;
}

/* 有物理网卡时只列物理网卡，否则列全部；一个地址都没有就回退 127.0.0.1。 */
void print_banner(int port, int bind_mode, int actual_family) {
    Buf b = {0};
    buf_str(&b, "========================================================\n局域网视频服务器已启动\n共享目录: ");
    char *root8 = w_to_u8(g_root_display, -1);
    if (root8) { buf_str(&b, root8); free(root8); }
    buf_str(&b, "\n监听端口: ");
    buf_u64(&b, (u64)port);
    if (bind_mode != 0) {
        buf_str(&b, bind_mode == 1 ? " (仅 IPv4 回环)\n访问地址: http://127.0.0.1:" : " (仅 IPv6 回环)\n访问地址: http://[::1]:");
        buf_u64(&b, (u64)port);
        buf_str(&b, "/\n");
    } else {
        buf_str(&b, actual_family == AF_INET6 ? " (IPv4/IPv6)\n" : " (仅 IPv4)\n");

        AddrEntry *addrs = NULL;
        int n = 0;
        collect_ipv4(&addrs, &n);
        int physical = 0;
        for (int i = 0; i < n; i++) if (!addrs[i].virtual_if) physical++;
        int use_physical = physical > 0;
        int printed = 0;
        if (n > 0) buf_str(&b, "访问地址:\n");
        for (int i = 0; i < n; i++) {
            if (use_physical && addrs[i].virtual_if) continue;
            buf_str(&b, "  http://");
            buf_str(&b, addrs[i].ip);
            buf_ch(&b, ':');
            buf_u64(&b, (u64)port);
            buf_str(&b, "/   [");
            buf_str(&b, addrs[i].name);
            buf_str(&b, "]\n");
            printed++;
        }
        if (!printed) {
            buf_str(&b, "访问地址: http://127.0.0.1:");
            buf_u64(&b, (u64)port);
            buf_str(&b, "/\n");
        }
        free_addrs(addrs, n);
    }
    buf_str(&b, "--------------------------------------------------------\n手机浏览器打开上面的地址浏览目录\n复制视频链接 → MX Player 网络串流；或直接输入该地址\n========================================================\n按 Ctrl+C 停止\n\n");
    if (!b.oom && b.p) out_str(b.p);
    buf_free(&b);
}

/* 先试 IPv6（bind_mode 0 为双栈，2 为仅 ::1），失败且不要求仅 IPv6 时回退 IPv4；
   SO_EXCLUSIVEADDRUSE 防止端口被其他进程共享。 */
SOCKET create_listener(int port, int *werr, int bind_mode, int *actual_family) {
    *werr = 0;
    *actual_family = AF_INET;
    if (bind_mode != 1) {
        SOCKET s = socket(AF_INET6, SOCK_STREAM, IPPROTO_TCP);
        if (s == INVALID_SOCKET) {
            *werr = WSAGetLastError();
        } else {
            BOOL exclusive = TRUE;
            BOOL only = bind_mode == 2 ? TRUE : FALSE;
            if (setsockopt(s, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, (const char *)&exclusive, sizeof(exclusive)) != 0 ||
                setsockopt(s, IPPROTO_IPV6, IPV6_V6ONLY, (const char *)&only, sizeof(only)) != 0) {
                *werr = WSAGetLastError();
                closesocket(s);
            } else {
                struct sockaddr_in6 a6;
                memset(&a6, 0, sizeof(a6));
                a6.sin6_family = AF_INET6;
                a6.sin6_addr = bind_mode == 2 ? in6addr_loopback : in6addr_any;
                a6.sin6_port = htons((u_short)port);
                if (bind(s, (struct sockaddr *)&a6, sizeof(a6)) == 0 && listen(s, SOMAXCONN) == 0) {
                    *actual_family = AF_INET6;
                    return s;
                }
                *werr = WSAGetLastError();
                closesocket(s);
            }
        }
        if (bind_mode == 2) return INVALID_SOCKET;
    }
    SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s == INVALID_SOCKET) {
        *werr = WSAGetLastError();
        return INVALID_SOCKET;
    }
    BOOL exclusive4 = TRUE;
    if (setsockopt(s, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, (const char *)&exclusive4, sizeof(exclusive4)) != 0) {
        *werr = WSAGetLastError();
        closesocket(s);
        return INVALID_SOCKET;
    }
    struct sockaddr_in a4;
    memset(&a4, 0, sizeof(a4));
    a4.sin_family = AF_INET;
    a4.sin_addr.s_addr = htonl(bind_mode == 1 ? INADDR_LOOPBACK : INADDR_ANY);
    a4.sin_port = htons((u_short)port);
    if (bind(s, (struct sockaddr *)&a4, sizeof(a4)) == 0 && listen(s, SOMAXCONN) == 0) {
        *actual_family = AF_INET;
        return s;
    }
    *werr = WSAGetLastError();
    closesocket(s);
    return INVALID_SOCKET;
}

/* Ctrl+C 只置停止标志；关闭窗口、注销或关机时等待清理最多 4.5 秒后退出。 */
BOOL WINAPI console_handler(DWORD type) {
    if (type == CTRL_C_EVENT || type == CTRL_BREAK_EVENT || type == CTRL_CLOSE_EVENT ||
        type == CTRL_LOGOFF_EVENT || type == CTRL_SHUTDOWN_EVENT) {
        if (InterlockedExchange(&g_stopping, 1) == 0) log_control_message("\n正在停止…\n");
        if (type == CTRL_CLOSE_EVENT || type == CTRL_LOGOFF_EVENT || type == CTRL_SHUTDOWN_EVENT) {
            HANDLE done = g_cleanup_done;
            if (done) WaitForSingleObject(done, 4500);
            ExitProcess(0);
        }
        return TRUE;
    }
    return FALSE;
}

