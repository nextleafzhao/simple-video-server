#include "server.h"

/* ---------- HTTP 响应与路径 ---------- */

/* 503 只由 send_overload_response 的固定响应发出，不经过本表。 */
static const char *reason_phrase(int code) {
    switch (code) {
        case 200: return "OK";
        case 206: return "Partial Content";
        case 304: return "Not Modified";
        case 400: return "Bad Request";
        case 403: return "Forbidden";
        case 404: return "Not Found";
        case 405: return "Method Not Allowed";
        case 412: return "Precondition Failed";
        case 416: return "Range Not Satisfiable";
        case 431: return "Request Header Fields Too Large";
        case 500: return "Internal Server Error";
        case 505: return "HTTP Version Not Supported";
        default: return "Error";
    }
}

void reply_init(ReplyInfo *ri) {
    memset(ri, 0, sizeof(*ri));
}

void reply_set_cause(ReplyInfo *ri, const char *cause, int internal_error) {
    if (!ri->cause) ri->cause = cause;
    if (internal_error) ri->internal_error = 1;
}

void reply_set_winerr(ReplyInfo *ri, const char *cause, DWORD e, int internal_error) {
    reply_set_cause(ri, cause, internal_error);
    ri->has_winerr = e != 0;
    ri->winerr = e;
}

void reply_set_send_failure(ReplyInfo *ri, DWORD wsa) {
    ri->cause = "send";
    ri->has_wsa = wsa != 0;
    ri->wsa = (int)wsa;
}

/* 处理部分发送和 WSAEINTR，返回实际写出的字节数。 */
int send_all_count(SOCKET s, const char *data, size_t len, size_t *sent_out, DWORD *wsa_out) {
    size_t total = 0;
    if (sent_out) *sent_out = 0;
    if (wsa_out) *wsa_out = 0;
    while (len) {
        size_t want = len > 65536 ? 65536 : len;
        int n = send(s, data, (int)want, 0);
        if (n <= 0) {
            DWORD e = n < 0 ? (DWORD)WSAGetLastError() : 0;
            if (n < 0 && e == WSAEINTR) continue;
            if (wsa_out) *wsa_out = e;
            if (sent_out) *sent_out = total;
            return -1;
        }
        total += (size_t)n;
        data += n;
        len -= (size_t)n;
    }
    if (sent_out) *sent_out = total;
    return 0;
}

void buf_common_head(Buf *b, int code) {
    char date[30];
    current_http_date(date);
    buf_str(b, "HTTP/1.1 ");
    buf_u64(b, (u64)code);
    buf_ch(b, ' ');
    buf_str(b, reason_phrase(code));
    buf_str(b, "\r\nDate: ");
    buf_str(b, date);
    buf_str(b, "\r\n");
}

void buf_connection(Buf *b, int keep_alive) {
    if (keep_alive) buf_str(b, "Connection: keep-alive\r\nKeep-Alive: timeout=5\r\n");
    else buf_str(b, "Connection: close\r\n");
}

/* 正文是 text 加一个换行，Content-Length 已包含它；HEAD 只发头但仍带长度。 */
int send_text_response(SOCKET s, int code, const char *text, const char *extra,
                              int keep_alive, int head_only, ReplyInfo *ri, const char *content_range) {
    Buf out = {0};
    size_t tlen = strlen(text);
    buf_common_head(&out, code);
    buf_str(&out, "Content-Type: text/plain; charset=utf-8\r\nContent-Length: ");
    buf_u64(&out, (u64)(tlen + 1));
    buf_str(&out, "\r\n");
    if (extra) buf_str(&out, extra);
    buf_connection(&out, keep_alive);
    buf_str(&out, "\r\n");
    size_t header_len = out.len;
    if (!head_only) {
        buf_str(&out, text);
        buf_ch(&out, '\n');
    }
    reply_init(ri);
    ri->status = code;
    ri->mime = "text/plain; charset=utf-8";
    ri->has_content_length = 1;
    ri->content_length = (u64)(tlen + 1);
    if (content_range) {
        size_t crlen = strlen(content_range);
        if (crlen < sizeof(ri->content_range)) {
            memcpy(ri->content_range, content_range, crlen + 1);
            ri->has_content_range = 1;
        }
    }
    ri->keep_alive = keep_alive;
    ri->expected_body = head_only ? 0 : (u64)(tlen + 1);
    int rc;
    size_t sent = 0;
    DWORD wsa = 0;
    if (out.oom) {
        rc = -1;
        ri->cause = "out-of-memory";
        ri->internal_error = 1;
    } else {
        rc = send_all_count(s, out.p, out.len, &sent, &wsa);
        if (sent > header_len) {
            u64 body_sent = (u64)(sent - header_len);
            if (body_sent > ri->expected_body) body_sent = ri->expected_body;
            ri->sent_body = body_sent;
        }
        ri->complete = rc == 0;
        if (rc < 0) reply_set_send_failure(ri, wsa);
    }
    buf_free(&out);
    return rc;
}

int send_status(SOCKET s, int code, int keep_alive, int head_only, ReplyInfo *ri) {
    const char *extra = NULL;
    if (code == 405) extra = "Allow: GET, HEAD\r\n";
    return send_text_response(s, code, reason_phrase(code), extra, keep_alive, head_only, ri, NULL);
}

/* 过载时使用固定响应，避免在连接数已满的路径上再分配内存。 */
void send_overload_response(SOCKET s, ReplyInfo *ri) {
    static const char response[] =
        "HTTP/1.1 503 Service Unavailable\r\n"
        "Content-Type: text/plain; charset=utf-8\r\n"
        "Content-Length: 20\r\n"
        "Connection: close\r\n\r\n"
        "Service Unavailable\n";
    const size_t total = sizeof(response) - 1;
    const size_t body_len = 20;
    const size_t header_len = total - body_len;
    reply_init(ri);
    ri->status = 503;
    ri->mime = "text/plain; charset=utf-8";
    ri->has_content_length = 1;
    ri->content_length = body_len;
    ri->keep_alive = 0;
    ri->expected_body = body_len;
    size_t sent = 0;
    DWORD wsa = 0;
    int rc = send_all_count(s, response, total, &sent, &wsa);
    if (sent > header_len) {
        u64 body_sent = (u64)(sent - header_len);
        if (body_sent > body_len) body_sent = body_len;
        ri->sent_body = body_sent;
    }
    ri->complete = rc == 0;
    if (rc < 0) reply_set_send_failure(ri, wsa);
}

static int hex_value(int c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

/* 只保留 RFC 3986 unreserved 和少量 sub-delims，其余字节逐个百分号编码。 */
void encode_component(Buf *b, const unsigned char *s, size_t n) {
    static const char hex[] = "0123456789ABCDEF";
    for (size_t i = 0; i < n; i++) {
        unsigned c = s[i];
        int plain = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
                    (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' ||
                    c == '!' || c == '~' || c == '*' || c == '\'' || c == '(' || c == ')';
        if (plain) buf_ch(b, (char)c);
        else {
            char e[3] = { '%', hex[c >> 4], hex[c & 15] };
            buf_put(b, e, 3);
        }
    }
}

void buf_html(Buf *b, const char *s, size_t n) {
    for (size_t i = 0; i < n; i++) {
        switch (s[i]) {
            case '&': buf_str(b, "&amp;"); break;
            case '<': buf_str(b, "&lt;"); break;
            case '>': buf_str(b, "&gt;"); break;
            case '"': buf_str(b, "&quot;"); break;
            case '\'': buf_str(b, "&#39;"); break;
            default: buf_ch(b, s[i]); break;
        }
    }
}

void reqpath_free(ReqPath *p) {
    free(p->decoded); free(p->rel); free(p->display); free(p->href);
    memset(p, 0, sizeof(*p));
}

static int path_reject(const char **why, const char *reason, int code) {
    if (why) *why = reason;
    return code;
}

/* 把请求目标规范化：decoded 是解码后的绝对路径，rel 是 Windows 相对路径，
   display/href 供目录页展示。点段分两遍处理：先按原始 URL（%2e 视为点），
   再解码 %2f 等分隔符后重新规范化，两遍都拒绝越根。 */
int parse_request_path(const char *target, size_t tlen, ReqPath *out, const char **why) {
    if (why) *why = NULL;
    memset(out, 0, sizeof(*out));
    const char *path = target;
    size_t plen = 0;
    int absolute = 0;
    if (tlen >= 7 && ascii_ieq_n(target, 7, "http://")) absolute = 7;
    else if (tlen >= 8 && ascii_ieq_n(target, 8, "https://")) absolute = 8;
    if (absolute) {
        size_t auth = (size_t)absolute;
        size_t start = auth;
        while (start < tlen && target[start] != '/' && target[start] != '?' && target[start] != '#') start++;
        if (!valid_host_authority(target + auth, start - auth, 1)) return path_reject(why, "invalid-target-authority", 400);
        if (start < tlen && target[start] == '/') {
            path = target + start;
            while (start + plen < tlen && path[plen] != '?' && path[plen] != '#') plen++;
        } else {
            path = "/";
            plen = 1;
        }
    } else {
        while (plen < tlen && path[plen] != '?' && path[plen] != '#') plen++;
    }
    if (plen == 0 || path[0] != '/') return path_reject(why, "invalid-path", 400);

    /* 先解码整条路径并校验字节，被点段消去的段也要检查，避免非法编码借规范化绕过校验。 */
    char *all = (char *)malloc(plen + 1);
    if (!all) return path_reject(why, "out-of-memory", 500);
    size_t all_n = 0;
    for (size_t i = 0; i < plen; i++) {
        int c = (unsigned char)path[i];
        if (c == '%') {
            if (i + 2 >= plen) { free(all); return path_reject(why, "invalid-path-encoding", 400); }
            int hi = hex_value((unsigned char)path[i + 1]);
            int lo = hex_value((unsigned char)path[i + 2]);
            if (hi < 0 || lo < 0) { free(all); return path_reject(why, "invalid-path-encoding", 400); }
            c = (hi << 4) | lo;
            i += 2;
        }
        if (c == 0) { free(all); return path_reject(why, "invalid-path-control", 400); }
        all[all_n++] = (char)c;
    }
    for (size_t i = 0; i < all_n; i++) {
        unsigned c = (unsigned char)all[i];
        if (c == '\\' || c == ':') { free(all); return path_reject(why, "forbidden-path", 403); }
        if (c < 0x20 || c == 0x7f) { free(all); return path_reject(why, "invalid-path-control", 400); }
    }
    int all_oom = 0;
    wchar_t *all_w = u8_to_w_n(all, (int)all_n, NULL, &all_oom);
    free(all);
    if (!all_w) {
        return all_oom ? path_reject(why, "out-of-memory", 500) : path_reject(why, "invalid-utf8", 400);
    }
    free(all_w);

    typedef struct { size_t start; size_t len; } Segment;

    /* 第一遍只处理 URL 的原始点段：%2e 算点，%2f 此时仍只是普通字节。 */
    Segment *raw = (Segment *)malloc((plen ? plen : 1) * sizeof(Segment));
    if (!raw) return path_reject(why, "out-of-memory", 500);
    size_t rdepth = 0;
    size_t ri = 0;
    while (ri < plen) {
        while (ri < plen && path[ri] == '/') ri++;
        size_t rj = ri;
        while (rj < plen && path[rj] != '/') rj++;
        size_t len = rj - ri;
        if (len) {
            int dots = 0, only_dots = 1;
            for (size_t k = ri; k < rj;) {
                if (path[k] == '.') { dots++; k++; }
                else if (k + 2 < rj && path[k] == '%' && path[k + 1] == '2' &&
                         (path[k + 2] == 'e' || path[k + 2] == 'E')) { dots++; k += 3; }
                else { only_dots = 0; break; }
                if (dots > 2) { only_dots = 0; break; }
            }
            if (only_dots && dots == 1) {
                /* 当前目录段直接丢掉。 */
            } else if (only_dots && dots == 2) {
                if (rdepth == 0) { free(raw); return path_reject(why, "forbidden-path", 403); }
                rdepth--;
            } else {
                raw[rdepth].start = ri;
                raw[rdepth].len = len;
                rdepth++;
            }
        }
        ri = rj;
    }

    char *raw_norm = (char *)malloc(plen + 2);
    if (!raw_norm) { free(raw); return path_reject(why, "out-of-memory", 500); }
    size_t rn = 0;
    if (rdepth == 0) raw_norm[rn++] = '/';
    for (size_t k = 0; k < rdepth; k++) {
        raw_norm[rn++] = '/';
        memcpy(raw_norm + rn, path + raw[k].start, raw[k].len);
        rn += raw[k].len;
    }
    raw_norm[rn] = 0;
    free(raw);

    char *dec = (char *)malloc(rn + 1);
    if (!dec) { free(raw_norm); return path_reject(why, "out-of-memory", 500); }
    size_t n = 0;
    for (size_t i = 0; i < rn; i++) {
        int c = (unsigned char)raw_norm[i];
        if (c == '%') {
            if (i + 2 >= rn) { free(raw_norm); free(dec); return path_reject(why, "invalid-path-encoding", 400); }
            int hi = hex_value((unsigned char)raw_norm[i + 1]);
            int lo = hex_value((unsigned char)raw_norm[i + 2]);
            if (hi < 0 || lo < 0) { free(raw_norm); free(dec); return path_reject(why, "invalid-path-encoding", 400); }
            c = (hi << 4) | lo;
            i += 2;
        }
        if (c == 0) { free(raw_norm); free(dec); return path_reject(why, "invalid-path-control", 400); }
        dec[n++] = (char)c;
    }
    free(raw_norm);
    dec[n] = 0;
    if (n == 0 || dec[0] != '/') { free(dec); return path_reject(why, "invalid-path", 400); }
    for (size_t i = 0; i < n; i++) {
        unsigned c = (unsigned char)dec[i];
        if (c == '\\' || c == ':') { free(dec); return path_reject(why, "forbidden-path", 403); }
        if (c < 0x20 || c == 0x7f) { free(dec); return path_reject(why, "invalid-path-control", 400); }
    }

    /* 第二遍处理解码后才出现的分隔符和点段；两遍都拒绝越根。 */
    Segment *stack = (Segment *)malloc((n ? n : 1) * sizeof(Segment));
    if (!stack) { free(dec); return path_reject(why, "out-of-memory", 500); }
    size_t depth = 0;
    size_t i = 0;
    while (i < n) {
        while (i < n && dec[i] == '/') i++;
        size_t j = i;
        while (j < n && dec[j] != '/') j++;
        size_t len = j - i;
        if (len == 0) { i = j; continue; }
        if (len == 1 && dec[i] == '.') { i = j; continue; }
        if (len == 2 && dec[i] == '.' && dec[i + 1] == '.') {
            if (depth == 0) { free(stack); free(dec); return path_reject(why, "forbidden-path", 403); }
            depth--;
            i = j;
            continue;
        }
        stack[depth].start = i;
        stack[depth].len = len;
        depth++;
        i = j;
    }

    char *norm = (char *)malloc(n + 2);
    if (!norm) { free(stack); free(dec); return path_reject(why, "out-of-memory", 500); }
    size_t nn = 0;
    if (depth == 0) norm[nn++] = '/';
    for (size_t k = 0; k < depth; k++) {
        norm[nn++] = '/';
        memcpy(norm + nn, dec + stack[k].start, stack[k].len);
        nn += stack[k].len;
    }
    norm[nn] = 0;

    Buf disp = {0}, href = {0};
    for (size_t k = 0; k < depth; k++) {
        const char *seg = dec + stack[k].start;
        size_t slen = stack[k].len;
        buf_ch(&disp, '/');
        buf_put(&disp, seg, slen);
        buf_ch(&href, '/');
        encode_component(&href, (const unsigned char *)seg, slen);
    }
    buf_ch(&disp, '/');
    buf_ch(&href, '/');
    if (disp.oom || href.oom || !disp.p || !href.p) {
        buf_free(&disp); buf_free(&href); free(norm); free(stack); free(dec);
        return path_reject(why, "out-of-memory", 500);
    }

    int wn = 0, w_oom = 0;
    wchar_t *wpath = u8_to_w_n(norm, (int)nn, &wn, &w_oom);
    if (!wpath) {
        buf_free(&disp); buf_free(&href); free(norm); free(stack); free(dec);
        return w_oom ? path_reject(why, "out-of-memory", 500) : path_reject(why, "invalid-utf8", 400);
    }
    wchar_t *rel = (wchar_t *)malloc(((size_t)wn + 1) * sizeof(wchar_t));
    if (!rel) {
        free(wpath); buf_free(&disp); buf_free(&href); free(norm); free(stack); free(dec);
        return path_reject(why, "out-of-memory", 500);
    }
    size_t rl = 0;
    for (int k = 0; k < wn; k++) {
        if (wpath[k] == L'/') {
            if (rl > 0) rel[rl++] = L'\\';
        } else {
            rel[rl++] = wpath[k];
        }
    }
    rel[rl] = 0;
    free(wpath);
    free(stack);
    free(dec);
    out->decoded = norm;
    out->decoded_len = nn;
    out->rel = rel;
    out->rel_len = rl;
    out->display = disp.p;
    out->display_len = disp.len;
    out->href = href.p;
    out->href_len = href.len;
    out->seg_count = (int)depth;
    return 0;
}

/* 拼接扩展长度根目录与相对路径，根目录不以反斜杠结尾时补一个。 */
wchar_t *join_root(const wchar_t *rel) {
    size_t rl = wlen(g_root);
    size_t ll = wlen(rel);
    int sep = ll > 0 && rl > 0 && g_root[rl - 1] != L'\\';
    wchar_t *p = (wchar_t *)malloc((rl + ll + (size_t)sep + 1) * sizeof(wchar_t));
    if (!p) return NULL;
    memcpy(p, g_root, rl * sizeof(wchar_t));
    size_t pos = rl;
    if (sep) p[pos++] = L'\\';
    if (ll) memcpy(p + pos, rel, ll * sizeof(wchar_t));
    p[pos + ll] = 0;
    return p;
}

