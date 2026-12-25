#include "server.h"

/* ---------- 请求解析与连接线程 ---------- */

static char *find_crlf(char *p, char *end) {
    for (; p + 1 < end; p++) {
        if (p[0] == '\r' && p[1] == '\n') return p;
    }
    return NULL;
}

/* 在逗号分隔的字段值里找 token，大小写不敏感。 */
static int header_has_token(const char *value, const char *token) {
    const char *p = value;
    size_t tl = strlen(token);
    while (*p) {
        while (*p == ' ' || *p == '\t' || *p == ',') p++;
        const char *start = p;
        while (*p && *p != ',') p++;
        const char *end = p;
        while (end > start && (end[-1] == ' ' || end[-1] == '\t')) end--;
        if ((size_t)(end - start) == tl) {
            int same = 1;
            for (size_t i = 0; i < tl; i++) {
                if (ascii_lower((unsigned char)start[i]) != ascii_lower((unsigned char)token[i])) { same = 0; break; }
            }
            if (same) return 1;
        }
    }
    return 0;
}

/* If-Match = "*" / #entity-tag；星号不得与其他内容混用，空元素按列表规则忽略。 */
static int valid_if_match(const char *s) {
    while (*s == ' ' || *s == '\t') s++;
    if (*s == '*') {
        s++;
        while (*s == ' ' || *s == '\t') s++;
        return *s == 0;
    }
    int tags = 0;
    for (;;) {
        while (*s == ' ' || *s == '\t') s++;
        if (*s == 0) break;
        if (*s == ',') { s++; continue; }
        if (*s == 'W' && s[1] == '/') s += 2;
        if (*s != '"') return 0;
        s++;
        while (*s && *s != '"') {
            unsigned char c = (unsigned char)*s;
            if (c < 0x21 || c == 0x7F) return 0;
            s++;
        }
        if (*s != '"') return 0;
        s++;
        tags++;
        while (*s == ' ' || *s == '\t') s++;
        if (*s == 0) break;
        if (*s != ',') return 0;
        s++;
    }
    return tags > 0;
}

/* 就地解析请求行和请求头：拒绝折叠行；If-None-Match/If-Match 按列表合并，
   单值头保留第一条，重复 Range 只记标记，Transfer-Encoding 直接拒绝。
   返回 0 表示成功，否则返回要回给客户端的状态码，并在 why 里写明原因。 */
static int parse_request(char *buf, size_t total, Request *r, char *inm_join, size_t inm_cap,
                         char *ifm_join, const char **why) {
    if (why) *why = "bad-request-line";
    memset(r, 0, sizeof(*r));
    if (total < 4 || inm_cap == 0) return 400;
    inm_join[0] = 0;
    ifm_join[0] = 0;
    char *end = buf + total - 4;
    char *eol = find_crlf(buf, end + 2);
    if (!eol) return 400;
    *eol = 0;
    char *p = buf;
    char *sp1 = (char *)memchr(p, ' ', (size_t)(eol - p));
    if (!sp1 || sp1 == p) return 400;
    char *sp2 = (char *)memchr(sp1 + 1, ' ', (size_t)(eol - (sp1 + 1)));
    if (!sp2 || sp2 == sp1 + 1) return 400;
    size_t mlen = (size_t)(sp1 - p);
    for (size_t i = 0; i < mlen; i++) {
        if (!is_http_tchar((unsigned char)p[i])) { if (why) *why = "bad-method"; return 400; }
    }
    r->method = p;
    r->method_len = mlen;
    r->is_get = mlen == 3 && memcmp(p, "GET", 3) == 0;
    r->is_head = mlen == 4 && memcmp(p, "HEAD", 4) == 0;
    r->target = sp1 + 1;
    r->target_len = (size_t)(sp2 - r->target);
    for (size_t i = 0; i < r->target_len; i++) {
        unsigned c = (unsigned char)r->target[i];
        if (c <= 0x20 || c == 0x7f) { if (why) *why = "bad-target"; return 400; }
    }
    char *ver = sp2 + 1;
    size_t vlen = (size_t)(eol - ver);
    if (vlen == 8 && memcmp(ver, "HTTP/1.1", 8) == 0) { r->is_http11 = 1; }
    else if (vlen == 8 && memcmp(ver, "HTTP/1.0", 8) == 0) { r->is_http11 = 0; }
    else { if (why) *why = "unsupported-version"; return 505; }

    int conn_close = 0, conn_keep = 0, has_inm = 0, has_ifm = 0;
    size_t inm_len = 0, ifm_len = 0;
    char *line = eol + 2;
    while (line < end) {
        char *le = find_crlf(line, end + 2);
        if (!le) { if (why) *why = "bad-header"; return 400; }
        if (le == line) break;
        if (line[0] == ' ' || line[0] == '\t') { if (why) *why = "bad-header"; return 400; }
        char *colon = (char *)memchr(line, ':', (size_t)(le - line));
        if (!colon || colon == line) { if (why) *why = "bad-header"; return 400; }
        for (char *n = line; n < colon; n++) {
            if (!is_http_tchar((unsigned char)*n)) { if (why) *why = "bad-header"; return 400; }
        }
        for (char *v = colon + 1; v < le; v++) {
            unsigned c = (unsigned char)*v;
            if (c == 0 || (c < 0x20 && c != '\t') || c == 0x7f) { if (why) *why = "bad-header"; return 400; }
        }
        *colon = 0;
        *le = 0;
        char *value = colon + 1;
        while (*value == ' ' || *value == '\t') value++;
        char *ve = value + strlen(value);
        while (ve > value && (ve[-1] == ' ' || ve[-1] == '\t')) ve--;
        *ve = 0;
        size_t nl = (size_t)(colon - line);
        if (ascii_ieq_n(line, nl, "connection")) {
            if (header_has_token(value, "close")) conn_close = 1;
            if (header_has_token(value, "keep-alive")) conn_keep = 1;
        } else if (ascii_ieq_n(line, nl, "range")) {
            if (r->range) r->range_duplicate = 1;
            else r->range = value;
        } else if (ascii_ieq_n(line, nl, "if-none-match")) {
            size_t vlen2 = strlen(value);
            if (has_inm) {
                if (inm_len + 1 >= inm_cap) { if (why) *why = "if-none-match-too-large"; return 400; }
                inm_join[inm_len++] = ',';
            }
            if (inm_len + vlen2 >= inm_cap) { if (why) *why = "if-none-match-too-large"; return 400; }
            memcpy(inm_join + inm_len, value, vlen2);
            inm_len += vlen2;
            inm_join[inm_len] = 0;
            has_inm = 1;
            r->inm = inm_join;
        } else if (ascii_ieq_n(line, nl, "if-modified-since")) {
            if (!r->ims) r->ims = value;
        } else if (ascii_ieq_n(line, nl, "if-match")) {
            size_t vlen2 = strlen(value);
            if (has_ifm) ifm_join[ifm_len++] = ',';
            memcpy(ifm_join + ifm_len, value, vlen2);
            ifm_len += vlen2;
            ifm_join[ifm_len] = 0;
            has_ifm = 1;
            r->if_match = ifm_join;
        } else if (ascii_ieq_n(line, nl, "if-unmodified-since")) {
            if (!r->if_unmodified) r->if_unmodified = value;
        } else if (ascii_ieq_n(line, nl, "host")) {
            r->host_count++;
            if (r->host_count == 1) r->host = value;
        } else if (ascii_ieq_n(line, nl, "content-length")) {
            if (r->seen_cl || !*value) { if (why) *why = "invalid-content-length"; return 400; }
            r->seen_cl = 1;
            u64 cl = 0;
            for (const char *q = value; *q; q++) {
                if (*q < '0' || *q > '9') { if (why) *why = "invalid-content-length"; return 400; }
                unsigned d = (unsigned)(*q - '0');
                if (cl > (UINT64_MAX - d) / 10) { if (why) *why = "invalid-content-length"; return 400; }
                cl = cl * 10 + d;
            }
            if (cl > 0) r->has_body = 1;
        } else if (ascii_ieq_n(line, nl, "transfer-encoding")) {
            if (why) *why = "transfer-encoding";
            return 400;
        } else if (ascii_ieq_n(line, nl, "user-agent")) {
            if (!r->user_agent) r->user_agent = value;
        } else if (ascii_ieq_n(line, nl, "referer")) {
            if (!r->referer) r->referer = value;
        } else if (ascii_ieq_n(line, nl, "if-range")) {
            if (!r->if_range) r->if_range = value;
        }
        line = le + 2;
    }
    if (r->if_match && !valid_if_match(r->if_match)) { if (why) *why = "invalid-if-match"; return 400; }
    if (r->host_count > 1) { if (why) *why = "duplicate-host"; return 400; }
    if (r->host_count == 1 && !valid_host_authority(r->host, strlen(r->host), 0)) { if (why) *why = "invalid-host"; return 400; }
    if (r->is_http11 && r->host_count == 0) { if (why) *why = "missing-host"; return 400; }
    r->keep_alive = r->is_http11 ? !conn_close : (conn_keep && !conn_close);
    r->client_keep_alive = r->keep_alive;
    if (why) *why = NULL;
    return 0;
}

/* 发送 FIN 后短暂排空未读数据，避免关闭时用 RST 冲掉刚发出的错误响应。 */
void graceful_close(SOCKET s) {
    shutdown(s, SD_SEND);
    DWORD timeout = CLOSE_DRAIN_TIMEOUT_MS;
    if (setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, (const char *)&timeout, sizeof(timeout)) != 0) {
        closesocket(s);
        return;
    }
    char sink[4096];
    size_t drained = 0;
    ULONGLONG deadline = GetTickCount64() + CLOSE_DRAIN_TIMEOUT_MS;
    while (drained < 1048576 && GetTickCount64() < deadline) {
        int n = recv(s, sink, (int)sizeof(sink), 0);
        if (n <= 0) break;
        drained += (size_t)n;
    }
    closesocket(s);
}

/* 每次接收前设置 SO_RCVTIMEO，超时返回 SOCKET_ERROR。 */
static int recv_with_timeout(SOCKET s, char *buf, int len, DWORD timeout_ms) {
    if (setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, (const char *)&timeout_ms, sizeof(timeout_ms)) != 0)
        return SOCKET_ERROR;
    return recv(s, buf, len, 0);
}

unsigned __stdcall connection_worker(void *arg) {
    ConnCtx *ctx = (ConnCtx *)arg;
    SOCKET s = ctx->s;
    u64 conn_id = ctx->id;
    ULONGLONG accepted_ms = ctx->accepted_ms;
    char peer[160];
    memcpy(peer, ctx->peer, sizeof(peer));
    peer[sizeof(peer) - 1] = 0;
    free(ctx);
    log_connection_opened(conn_id, peer);

    BOOL nodelay = TRUE;
    setsockopt(s, IPPROTO_TCP, TCP_NODELAY, (const char *)&nodelay, sizeof(nodelay));
    DWORD send_timeout = SEND_TIMEOUT_MS;
    setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, (const char *)&send_timeout, sizeof(send_timeout));

    unsigned req_seq = 0;
    unsigned requests = 0;
    u64 total_body = 0;
    const char *close_reason = "client-closed";
    int has_close_wsa = 0, close_wsa = 0, has_close_winerr = 0;
    DWORD close_winerr = 0;

    char *buf = (char *)malloc(REQ_MAX + 1);
    char *inm_join = (char *)malloc(REQ_MAX * 2 + 1);
    /* 请求头总量 ≤ REQ_MAX，2 倍缓冲足以容纳 If-Match 值加每行一个逗号。 */
    char *ifm_join = (char *)malloc(REQ_MAX * 2 + 1);
    if (!buf || !inm_join || !ifm_join) {
        free(buf);
        free(inm_join);
        free(ifm_join);
        log_setup_warning(conn_id, peer, "out-of-memory", 0, 0);
        closesocket(s);
        log_connection_closed(conn_id, peer, accepted_ms, 0, 0, "out-of-memory", 0, 0, 0, 0);
        InterlockedDecrement(&g_active);
        return 0;
    }
    size_t len = 0;
    size_t scan_from = 0;
    ULONGLONG header_deadline = 0;
    int waiting_for_request = 0;
    for (;;) {
        if (InterlockedCompareExchange(&g_stopping, 0, 0) != 0) { close_reason = "server-stop"; break; }
        size_t he = SIZE_MAX;
        /* 从上次扫到的位置继续找 CRLFCRLF，避免重复检查已看过的字节。 */
        for (size_t i = scan_from; i + 3 < len; i++) {
            if (buf[i] == '\r' && buf[i + 1] == '\n' && buf[i + 2] == '\r' && buf[i + 3] == '\n') { he = i; break; }
        }
        if (he == SIZE_MAX) {
            scan_from = len > 3 ? len - 3 : 0;
            if (len >= REQ_MAX) {
                int head_only = len >= 5 && memcmp(buf, "HEAD ", 5) == 0;
                LogMeta meta;
                meta.conn_id = conn_id;
                meta.req_no = ++req_seq;
                meta.peer = peer;
                meta.started_ms = GetTickCount64();
                ReplyInfo ri;
                reply_init(&ri);
                send_status(s, 431, 0, head_only, &ri);
                ri.reason = "header-too-large";
                log_response_event(&meta, &ri, 1);
                log_internal_warning(&meta, &ri);
                requests++;
                total_body += ri.sent_body;
                close_reason = "header-too-large";
                break;
            }
            /* 空闲等待用 keep-alive 超时；已收到部分请求头则用收头截止时间。 */
            DWORD wait_ms;
            if (waiting_for_request && len == 0) {
                wait_ms = KEEPALIVE_TIMEOUT_MS;
            } else {
                ULONGLONG now = GetTickCount64();
                if (header_deadline == 0) header_deadline = now + REQUEST_HEADERS_TIMEOUT_MS;
                if (now >= header_deadline) { close_reason = "request-header-timeout"; break; }
                wait_ms = (DWORD)(header_deadline - now);
            }
            int n = recv_with_timeout(s, buf + len, (int)(REQ_MAX - len), wait_ms);
            if (n > 0) {
                len += (size_t)n;
                if (waiting_for_request) {
                    waiting_for_request = 0;
                    header_deadline = GetTickCount64() + REQUEST_HEADERS_TIMEOUT_MS;
                }
                continue;
            }
            if (n == 0) {
                close_reason = "client-closed";
            } else {
                int e = WSAGetLastError();
                if (e == WSAETIMEDOUT || e == WSAEWOULDBLOCK) {
                    close_reason = (waiting_for_request && len == 0) ? "idle-timeout" : "request-header-timeout";
                } else {
                    close_reason = "recv-error";
                }
                has_close_wsa = 1;
                close_wsa = e;
            }
            break;
        }
        size_t total = he + 4;
        int has_next_byte = total < len;
        char saved = 0;
        if (has_next_byte) saved = buf[total];
        buf[total] = 0;
        LogMeta meta;
        meta.conn_id = conn_id;
        meta.req_no = ++req_seq;
        meta.peer = peer;
        meta.started_ms = GetTickCount64();
        ReplyInfo ri;
        reply_init(&ri);
        Request req;
        const char *why = NULL;
        int st = parse_request(buf, total, &req, inm_join, REQ_MAX * 2 + 1, ifm_join, &why);
        if (st != 0) {
            int rc = send_status(s, st, 0, req.is_head, &ri);
            ri.reason = why ? why : "bad-request";
            log_response_event(&meta, &ri, 1);
            log_internal_warning(&meta, &ri);
            requests++;
            total_body += ri.sent_body;
            close_reason = "request-rejected";
            if (rc < 0) {
                has_close_wsa = ri.has_wsa; close_wsa = ri.wsa;
                has_close_winerr = ri.has_winerr; close_winerr = ri.winerr;
            }
            break;
        }
        if ((req.is_get || req.is_head) && req.has_body) {
            log_request_event(&meta, &req, NULL);
            int rc = send_status(s, 400, 0, req.is_head, &ri);
            ri.reason = "body-not-allowed";
            log_response_event(&meta, &ri, 0);
            log_internal_warning(&meta, &ri);
            requests++;
            total_body += ri.sent_body;
            close_reason = "request-rejected";
            if (rc < 0) {
                has_close_wsa = ri.has_wsa; close_wsa = ri.wsa;
                has_close_winerr = ri.has_winerr; close_winerr = ri.winerr;
            }
            break;
        }
        int rc = serve_request(s, &req, &ri, &meta);
        if (has_next_byte) buf[total] = saved;
        log_response_event(&meta, &ri, 0);
        log_internal_warning(&meta, &ri);
        requests++;
        total_body += ri.sent_body;
        if (rc < 0 || !req.keep_alive) {
            if (rc < 0 && !ri.complete) {
                close_reason = "response-aborted";
                has_close_wsa = ri.has_wsa; close_wsa = ri.wsa;
                has_close_winerr = ri.has_winerr; close_winerr = ri.winerr;
            } else if (rc < 0) {
                close_reason = "request-rejected";
            } else if (!req.client_keep_alive) {
                close_reason = req.is_http11 ? "connection-close" : "http10-close";
            } else {
                close_reason = "request-rejected";
            }
            break;
        }
        /* 把流水线里下一个请求的残留字节移到缓冲区开头。 */
        size_t leftover = len - total;
        if (leftover) memmove(buf, buf + total, leftover);
        len = leftover;
        scan_from = 0;
        if (len) {
            waiting_for_request = 0;
            header_deadline = GetTickCount64() + REQUEST_HEADERS_TIMEOUT_MS;
        } else {
            waiting_for_request = 1;
            header_deadline = 0;
        }
    }
    free(buf);
    free(inm_join);
    free(ifm_join);
    graceful_close(s);
    log_connection_closed(conn_id, peer, accepted_ms, requests, total_body, close_reason,
                          has_close_wsa, close_wsa, has_close_winerr, close_winerr);
    InterlockedDecrement(&g_active);
    return 0;
}

