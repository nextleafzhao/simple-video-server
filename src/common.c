#include "server.h"

/* ---------- 输出与动态缓冲区 ---------- */

/* 循环写入直到写完；单次最多写 16 MiB，避免长度超出 DWORD。 */
void write_handle(HANDLE h, const char *data, size_t len) {
    if (h == NULL || h == INVALID_HANDLE_VALUE) return;
    while (len) {
        DWORD chunk = len > 0x1000000u ? 0x1000000u : (DWORD)len;
        DWORD wrote = 0;
        if (!WriteFile(h, data, chunk, &wrote, NULL) || wrote == 0) return;
        data += wrote;
        len -= wrote;
    }
}

void out_str(const char *s) {
    write_handle(GetStdHandle(STD_OUTPUT_HANDLE), s, strlen(s));
}

void err_str(const char *s) {
    write_handle(GetStdHandle(STD_ERROR_HANDLE), s, strlen(s));
}

void buf_free(Buf *b) {
    free(b->p);
    b->p = NULL;
    b->len = b->cap = 0;
}

/* 按 1.5 倍加 64 扩容；长度溢出或分配失败时置 oom，后续写入全部忽略。 */
static int buf_reserve(Buf *b, size_t extra) {
    if (b->oom) return 0;
    if (extra > SIZE_MAX - b->len - 1) { b->oom = 1; return 0; }
    size_t need = b->len + extra + 1;
    if (need <= b->cap) return 1;
    size_t cap = b->cap ? b->cap : 128;
    while (cap < need) {
        size_t next = cap + cap / 2 + 64;
        if (next < cap || next > SIZE_MAX - 1) { cap = need; break; }
        cap = next;
    }
    char *np = (char *)realloc(b->p, cap);
    if (!np) { b->oom = 1; return 0; }
    b->p = np;
    b->cap = cap;
    return 1;
}

void buf_put(Buf *b, const void *data, size_t n) {
    if (!buf_reserve(b, n)) return;
    if (n) memcpy(b->p + b->len, data, n);
    b->len += n;
    b->p[b->len] = 0;
}

void buf_str(Buf *b, const char *s) { buf_put(b, s, strlen(s)); }
void buf_ch(Buf *b, char c) { buf_put(b, &c, 1); }

static char *put_u64_dec(char *p, u64 v) {
    char tmp[32];
    int n = 0;
    do { tmp[n++] = (char)('0' + (v % 10)); v /= 10; } while (v);
    while (n) *p++ = tmp[--n];
    return p;
}

void buf_u64(Buf *b, u64 v) {
    char out[32];
    buf_put(b, out, (size_t)(put_u64_dec(out, v) - out));
}

/* 生成 Content-Range 值，如 bytes 0-99/100；不可满足时范围部分写成星号。 */
void format_content_range(char out[80], int unsatisfiable, u64 start, u64 end, u64 size) {
    char *p = out;
    memcpy(p, "bytes ", 6); p += 6;
    if (unsatisfiable) {
        *p++ = '*';
    } else {
        p = put_u64_dec(p, start); *p++ = '-';
        p = put_u64_dec(p, end);
    }
    *p++ = '/';
    p = put_u64_dec(p, size);
    *p = 0;
}

/* ---------- UTF-8 / UTF-16 与字符串 ---------- */

size_t wlen(const wchar_t *s) {
    size_t n = 0;
    while (s[n]) n++;
    return n;
}

/* 严格校验 UTF-8 并转成 UTF-16；失败返回 NULL，用 oom 出参区分内存不足和非法输入。 */
wchar_t *u8_to_w_n(const char *s, int len, int *chars, int *oom) {
    if (oom) *oom = 0;
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, len, NULL, 0);
    if (n <= 0) return NULL;
    wchar_t *w = (wchar_t *)malloc(((size_t)n + 1) * sizeof(wchar_t));
    if (!w) { if (oom) *oom = 1; return NULL; }
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, len, w, n) != n) {
        free(w);
        return NULL;
    }
    w[n] = 0;
    if (chars) *chars = n;
    return w;
}

/* len < 0 时按 NUL 结尾计算长度。 */
char *w_to_u8(const wchar_t *s, int len) {
    if (len < 0) len = (int)wlen(s);
    if (len == 0) {
        char *z = (char *)malloc(1);
        if (z) z[0] = 0;
        return z;
    }
    int n = WideCharToMultiByte(CP_UTF8, 0, s, len, NULL, 0, NULL, NULL);
    if (n <= 0) return NULL;
    char *u = (char *)malloc((size_t)n + 1);
    if (!u) return NULL;
    if (WideCharToMultiByte(CP_UTF8, 0, s, len, u, n, NULL, NULL) != n) {
        free(u);
        return NULL;
    }
    u[n] = 0;
    return u;
}

int ascii_lower(int c) {
    return (c >= 'A' && c <= 'Z') ? c + ('a' - 'A') : c;
}

int ascii_ieq_n(const char *a, size_t alen, const char *b) {
    size_t blen = strlen(b);
    if (alen != blen) return 0;
    for (size_t i = 0; i < alen; i++) {
        if (ascii_lower((unsigned char)a[i]) != ascii_lower((unsigned char)b[i])) return 0;
    }
    return 1;
}

/* RFC 9110 的 tchar 集合，用于方法名和字段名校验。 */
int is_http_tchar(unsigned char c) {
    if ((c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')) return 1;
    return c != 0 && strchr("!#$%&'*+-.^_`|~", (int)c) != NULL;
}

/* 只校验十进制语法且不超过 65535；不要求端口非零，:0 也是合法语法。 */
static int valid_port_number(const char *s, size_t n) {
    if (n == 0) return 0;
    unsigned v = 0;
    for (size_t i = 0; i < n; i++) {
        if (s[i] < '0' || s[i] > '9') return 0;
        v = v * 10 + (unsigned)(s[i] - '0');
        if (v > 65535) return 0;
    }
    return 1;
}

/* 校验 host[:port] 或 [IPv6][:port]；allow_userinfo 打开时允许 userinfo@ 前缀。 */
int valid_host_authority(const char *s, size_t n, int allow_userinfo) {
    if (n == 0) return 0;
    if (allow_userinfo) {
        size_t at = n;
        for (size_t i = 0; i < n; i++) {
            if (s[i] != '@') continue;
            if (i == 0 || at != n) return 0;
            at = i;
        }
        if (at != n) {
            for (size_t i = 0; i < at; i++) {
                unsigned c = (unsigned char)s[i];
                if (c <= 0x20 || c == 0x7f || c == '/' || c == '\\' || c == '?' || c == '#' ||
                    c == '[' || c == ']' || c == '@') return 0;
            }
            s += at + 1;
            n -= at + 1;
            if (n == 0) return 0;
        }
    }
    if (s[0] == '[') {
        size_t close = 1;
        while (close < n && s[close] != ']') {
            unsigned c = (unsigned char)s[close];
            if (c <= 0x20 || c == 0x7f || c == '[' || c == '\\') return 0;
            close++;
        }
        if (close <= 1 || close >= n) return 0;
        size_t i = close + 1;
        if (i == n) return 1;
        if (s[i] != ':') return 0;
        return valid_port_number(s + i + 1, n - i - 1);
    }
    size_t colon = n;
    for (size_t i = 0; i < n; i++) {
        unsigned c = (unsigned char)s[i];
        if (c == ':') {
            if (colon != n) return 0;
            colon = i;
            continue;
        }
        if (c <= 0x20 || c == 0x7f || c == '/' || c == '\\' || c == '[' || c == ']' ||
            c == '@' || c == '?' || c == '#') return 0;
    }
    if (colon == 0) return 0;
    if (colon == n) return 1;
    return valid_port_number(s + colon + 1, n - colon - 1);
}

