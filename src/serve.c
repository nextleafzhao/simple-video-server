#include "server.h"

/* ---------- 文件、Range 与条件请求 ---------- */

/* 常见文件与权限错误统一映射 404，其余按 500 处理，避免泄露具体原因。 */
static int status_for_winerror(DWORD e) {
    switch (e) {
        case ERROR_FILE_NOT_FOUND:
        case ERROR_PATH_NOT_FOUND:
        case ERROR_ACCESS_DENIED:
        case ERROR_INVALID_DRIVE:
        case ERROR_SHARING_VIOLATION:
        case ERROR_LOCK_VIOLATION:
        case ERROR_BAD_NETPATH:
        case ERROR_INVALID_NAME:
        case ERROR_FILENAME_EXCED_RANGE:
        case ERROR_INVALID_PARAMETER:
        case ERROR_NOT_READY:
        case ERROR_BAD_PATHNAME:
            return 404;
        default:
            return 500;
    }
}

/* 去掉 W/ 前缀，返回不透明标签部分。 */
static const char *etag_opaque(const char *tag) {
    return tag[0] == 'W' && tag[1] == '/' ? tag + 2 : tag;
}

/* 弱比较：双方都忽略 W/ 前缀，支持星号；用于 If-None-Match。 */
static int etag_match(const char *value, const char *etag) {
    const char *p = value;
    const char *opaque = etag_opaque(etag);
    size_t elen = strlen(opaque);
    while (*p) {
        while (*p == ' ' || *p == '\t' || *p == ',') p++;
        if (!*p) break;
        const char *start = p;
        int quoted = 0;
        while (*p) {
            if (*p == '"') quoted = !quoted;
            else if (*p == ',' && !quoted) break;
            p++;
        }
        if (quoted) return 0;
        const char *end = p;
        while (end > start && (end[-1] == ' ' || end[-1] == '\t')) end--;
        if (end - start == 1 && *start == '*') return 1;
        if (end - start >= 2 && start[0] == 'W' && start[1] == '/') start += 2;
        if ((size_t)(end - start) == elen && memcmp(start, opaque, elen) == 0) return 1;
    }
    return 0;
}

/* 强比较：服务端弱 ETag 与客户端 W/ 标签都不匹配，星号匹配任意现有表示。 */
static int etag_match_strong(const char *value, const char *etag) {
    const char *p = value;
    const char *opaque = etag_opaque(etag);
    int server_weak = opaque != etag;
    size_t elen = strlen(opaque);
    while (*p) {
        while (*p == ' ' || *p == '\t' || *p == ',') p++;
        if (!*p) break;
        const char *start = p;
        int quoted = 0;
        while (*p) {
            if (*p == '"') quoted = !quoted;
            else if (*p == ',' && !quoted) break;
            p++;
        }
        if (quoted) return 0;
        const char *end = p;
        while (end > start && (end[-1] == ' ' || end[-1] == '\t')) end--;
        if (end - start == 1 && *start == '*') return 1;
        if (server_weak) continue;
        if (end - start >= 2 && start[0] == 'W' && start[1] == '/') continue;
        if ((size_t)(end - start) == elen && memcmp(start, opaque, elen) == 0) return 1;
    }
    return 0;
}

static int if_range_matches(const char *value, const char *etag, i64 mtime, i64 now) {
    i64 t = 0;
    /* 标签只比较不透明部分，W/ 前缀不影响；日期需与修改时间一致且已过去至少 1 秒。 */
    if (parse_http_date(value, &t)) return t == mtime && now - t >= 1;
    return strcmp(etag_opaque(value), etag_opaque(etag)) == 0;
}

enum { RANGE_NONE = 0, RANGE_OK = 1, RANGE_UNSAT = 2 };

static int parse_u64_digits(const char *start, const char *end, u64 *out) {
    u64 v = 0;
    for (const char *p = start; p < end; p++) {
        unsigned d = (unsigned)(*p - '0');
        if (v > (UINT64_MAX - d) / 10) return 0;
        v = v * 10 + d;
    }
    *out = v;
    return 1;
}

static int is_ows(char c) { return c == ' ' || c == '\t'; }

/* 支持 bytes=a-b、bytes=a-、bytes=-n 三种形式；语法无效返回 RANGE_NONE（丢弃 Range），
   a 超出文件大小返回 RANGE_UNSAT（416），结束位置会截断到 size-1。 */
static int parse_range_header(const char *s, u64 size, u64 *out_start, u64 *out_end) {
    const char *p = s;
    while (is_ows(*p)) p++;
    if ((unsigned char)ascii_lower((unsigned char)p[0]) != 'b' ||
        (unsigned char)ascii_lower((unsigned char)p[1]) != 'y' ||
        (unsigned char)ascii_lower((unsigned char)p[2]) != 't' ||
        (unsigned char)ascii_lower((unsigned char)p[3]) != 'e' ||
        (unsigned char)ascii_lower((unsigned char)p[4]) != 's') return RANGE_NONE;
    p += 5;
    while (is_ows(*p)) p++;
    if (*p != '=') return RANGE_NONE;
    p++;
    while (is_ows(*p)) p++;
    const char *a0 = p;
    while (*p >= '0' && *p <= '9') p++;
    const char *a1 = p;
    while (is_ows(*p)) p++;
    if (*p != '-') return RANGE_NONE;
    p++;
    while (is_ows(*p)) p++;
    const char *b0 = p;
    while (*p >= '0' && *p <= '9') p++;
    const char *b1 = p;
    while (is_ows(*p)) p++;
    if (*p != 0) return RANGE_NONE;
    int has_a = a1 > a0, has_b = b1 > b0;
    if (!has_a && !has_b) return RANGE_NONE;
    u64 a = 0, b = 0;
    if (has_a && !parse_u64_digits(a0, a1, &a)) return RANGE_NONE;
    if (has_b && !parse_u64_digits(b0, b1, &b)) return RANGE_NONE;
    if (!has_a && b == 0) return RANGE_NONE;
    if (size == 0) return RANGE_UNSAT;
    if (!has_a) {
        *out_start = b >= size ? 0 : size - b;
        *out_end = size - 1;
        return RANGE_OK;
    }
    if (a >= size) return RANGE_UNSAT;
    u64 end = has_b ? b : size - 1;
    if (end >= size) end = size - 1;
    if (end < a) return RANGE_NONE;
    *out_start = a;
    *out_end = end;
    return RANGE_OK;
}

/* 目录页固定 200、没有 ETag/Last-Modified；If-Match 只有星号能通过，HEAD 只发头。 */
static int serve_directory_page(SOCKET s, const wchar_t *full, ReqPath *rp, const Request *rq, int keep, int head, ReplyInfo *ri) {
    if (rq->if_match && rq->if_match[0] && strcmp(rq->if_match, "*") != 0) {
        /* 目录页没有 ETag，If-Match 只有 * 能通过强比较。 */
        return send_status(s, 412, keep, head, ri);
    }
    Buf html = {0};
    const char *cause = NULL;
    DWORD werr = 0;
    if (!render_directory(full, rp, &html, &cause, &werr)) {
        int rc = send_status(s, 500, 0, head, ri);
        reply_set_winerr(ri, cause ? cause : "directory", werr, 1);
        return rc < 0 ? rc : -1;
    }
    Buf h = {0};
    buf_common_head(&h, 200);
    buf_str(&h, "Content-Type: text/html; charset=utf-8\r\nContent-Length: ");
    buf_u64(&h, (u64)html.len);
    buf_str(&h, "\r\nCache-Control: no-cache\r\n");
    buf_connection(&h, keep);
    buf_str(&h, "\r\n");
    if (h.oom) {
        buf_free(&h); buf_free(&html);
        int rc = send_status(s, 500, 0, head, ri);
        reply_set_cause(ri, "out-of-memory", 1);
        return rc < 0 ? rc : -1;
    }
    reply_init(ri);
    ri->status = 200;
    ri->mime = "text/html; charset=utf-8";
    ri->has_content_length = 1;
    ri->content_length = (u64)html.len;
    ri->keep_alive = keep;
    ri->expected_body = head ? 0 : (u64)html.len;
    size_t sent = 0;
    DWORD wsa = 0;
    int rc = send_all_count(s, h.p, h.len, &sent, &wsa);
    buf_free(&h);
    if (rc < 0) {
        reply_set_send_failure(ri, wsa);
        ri->complete = 0;
    } else if (!head) {
        size_t body_sent = 0;
        rc = send_all_count(s, html.p, html.len, &body_sent, &wsa);
        ri->sent_body = (u64)body_sent;
        if (rc < 0) {
            reply_set_send_failure(ri, wsa);
            ri->complete = 0;
        } else {
            ri->complete = 1;
        }
    } else {
        ri->complete = 1;
    }
    buf_free(&html);
    return rc;
}

/* 处理顺序：方法校验 → 路径解析 → 属性/打开 → 前置条件 → 304 → Range → 发送响应。 */
int serve_request(SOCKET s, Request *rq, ReplyInfo *ri, const LogMeta *meta) {
    int keep = rq->keep_alive;
    int head = rq->is_head;
    if (!rq->is_get && !rq->is_head) {
        log_request_event(meta, rq, NULL);
        rq->keep_alive = 0;
        int rc = send_status(s, 405, 0, 0, ri);
        ri->reason = "unsupported-method";
        return rc;
    }

    ReqPath rp;
    const char *path_why = NULL;
    int pe = parse_request_path(rq->target, rq->target_len, &rp, &path_why);
    log_request_event(meta, rq, pe == 0 ? rp.decoded : NULL);
    if (pe) {
        if (pe == 400 || pe == 500) rq->keep_alive = 0;
        int rc = send_status(s, pe, rq->keep_alive, head, ri);
        ri->reason = path_why ? path_why : "invalid-path";
        if (pe == 500) reply_set_cause(ri, ri->reason, 1);
        return rc;
    }

    wchar_t *full = join_root(rp.rel);
    if (!full) {
        reqpath_free(&rp);
        rq->keep_alive = 0;
        int rc = send_status(s, 500, 0, head, ri);
        reply_set_cause(ri, "out-of-memory", 1);
        return rc;
    }

    WIN32_FILE_ATTRIBUTE_DATA fad;
    if (!GetFileAttributesExW(full, GetFileExInfoStandard, &fad)) {
        DWORD e = GetLastError();
        int st = status_for_winerror(e);
        free(full);
        reqpath_free(&rp);
        if (st != 404) rq->keep_alive = 0;
        int rc = send_status(s, st, rq->keep_alive, head, ri);
        reply_set_winerr(ri, "attributes", e, st == 500);
        return rc;
    }
    if (fad.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
        int rc = serve_directory_page(s, full, &rp, rq, keep, head, ri);
        if (rc < 0) rq->keep_alive = 0;
        free(full);
        reqpath_free(&rp);
        return rc;
    }

    HANDLE hfile = CreateFileW(full, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                               NULL, OPEN_EXISTING, FILE_FLAG_SEQUENTIAL_SCAN, NULL);
    if (hfile == INVALID_HANDLE_VALUE) {
        DWORD e = GetLastError();
        int st = status_for_winerror(e);
        free(full);
        reqpath_free(&rp);
        if (st != 404) rq->keep_alive = 0;
        int rc = send_status(s, st, rq->keep_alive, head, ri);
        reply_set_winerr(ri, "open", e, st == 500);
        return rc;
    }
    BY_HANDLE_FILE_INFORMATION fi;
    if (!GetFileInformationByHandle(hfile, &fi)) {
        DWORD e = GetLastError();
        CloseHandle(hfile);
        free(full);
        reqpath_free(&rp);
        rq->keep_alive = 0;
        int rc = send_status(s, 500, 0, head, ri);
        reply_set_winerr(ri, "stat", e, 1);
        return rc;
    }
    if (fi.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
        CloseHandle(hfile);
        int rc = serve_directory_page(s, full, &rp, rq, keep, head, ri);
        if (rc < 0) rq->keep_alive = 0;
        free(full);
        reqpath_free(&rp);
        return rc;
    }

    u64 size = ((u64)fi.nFileSizeHigh << 32) | fi.nFileSizeLow;
    i64 mtime = filetime_ms(&fi.ftLastWriteTime);
    i64 mtime_s = filetime_seconds(&fi.ftLastWriteTime);
    char etag[64];
    char last_mod[30];
    make_etag(size, mtime, etag, sizeof(etag));
    http_date_from_filetime(&fi.ftLastWriteTime, last_mod);

    int precond_failed = 0;
    /* If-Match 优先于 If-Unmodified-Since。 */
    if (rq->if_match && rq->if_match[0]) {
        precond_failed = !etag_match_strong(rq->if_match, etag);
    } else if (rq->if_unmodified && rq->if_unmodified[0]) {
        i64 t = 0;
        if (parse_http_date(rq->if_unmodified, &t) && mtime_s > t) precond_failed = 1;
    }
    if (precond_failed) {
        Buf extra = {0};
        buf_str(&extra, "ETag: "); buf_str(&extra, etag);
        buf_str(&extra, "\r\nLast-Modified: "); buf_str(&extra, last_mod);
        buf_str(&extra, "\r\n");
        int rc;
        if (extra.oom) {
            rq->keep_alive = 0;
            rc = send_status(s, 500, 0, head, ri);
            reply_set_cause(ri, "out-of-memory", 1);
        } else {
            rc = send_text_response(s, 412, "Precondition Failed", extra.p, keep, head, ri, NULL);
        }
        if (rc < 0) rq->keep_alive = 0;
        buf_free(&extra);
        CloseHandle(hfile);
        free(full);
        reqpath_free(&rp);
        return rc;
    }

    int fresh = 0;
    /* If-None-Match 优先于 If-Modified-Since。 */
    if (rq->inm && rq->inm[0]) {
        fresh = etag_match(rq->inm, etag);
    } else if (rq->ims && rq->ims[0]) {
        i64 t = 0;
        if (parse_http_date(rq->ims, &t) && mtime_s <= t) fresh = 1;
    }
    if (fresh) {
        /* 304 只带验证器和 Connection，没有正文和 Content-Length。 */
        Buf h = {0};
        buf_common_head(&h, 304);
        buf_str(&h, "ETag: "); buf_str(&h, etag);
        buf_str(&h, "\r\nLast-Modified: "); buf_str(&h, last_mod);
        buf_str(&h, "\r\n");
        buf_connection(&h, keep);
        buf_str(&h, "\r\n");
        reply_init(ri);
        ri->status = 304;
        ri->keep_alive = keep;
        int rc;
        if (h.oom) {
            rc = -1;
            ri->cause = "out-of-memory";
            ri->internal_error = 1;
        } else {
            size_t sent = 0;
            DWORD wsa = 0;
            rc = send_all_count(s, h.p, h.len, &sent, &wsa);
            ri->complete = rc == 0;
            if (rc < 0) reply_set_send_failure(ri, wsa);
        }
        if (rc < 0) rq->keep_alive = 0;
        buf_free(&h);
        CloseHandle(hfile);
        free(full);
        reqpath_free(&rp);
        return rc;
    }

    u64 range_start = 0, range_end = 0;
    int range = RANGE_NONE;
    FILETIME now_ft;
    GetSystemTimeAsFileTime(&now_ft);
    i64 now_s = filetime_seconds(&now_ft);
    if (rq->is_get && rq->range && rq->range[0] && !rq->range_duplicate &&
        (!rq->if_range || if_range_matches(rq->if_range, etag, mtime_s, now_s)))
        range = parse_range_header(rq->range, size, &range_start, &range_end);
    if (range == RANGE_UNSAT) {
        /* 416 回 Content-Range，范围部分用星号表示不可满足。 */
        Buf extra = {0};
        char cr[80];
        format_content_range(cr, 1, 0, 0, size);
        buf_str(&extra, "Content-Range: ");
        buf_str(&extra, cr);
        buf_str(&extra, "\r\nAccept-Ranges: bytes\r\n");
        int rc;
        if (extra.oom) {
            rq->keep_alive = 0;
            rc = send_status(s, 500, 0, head, ri);
            reply_set_cause(ri, "out-of-memory", 1);
        } else {
            rc = send_text_response(s, 416, "Range Not Satisfiable", extra.p, keep, head, ri, cr);
        }
        if (rc < 0) rq->keep_alive = 0;
        buf_free(&extra);
        CloseHandle(hfile);
        free(full);
        reqpath_free(&rp);
        return rc;
    }

    int status = range == RANGE_OK ? 206 : 200;
    u64 length = range == RANGE_OK ? range_end - range_start + 1 : size;
    char *io = NULL;
    if (!head && length > 0) {
        io = (char *)malloc(IO_CHUNK);
        if (!io) {
            CloseHandle(hfile);
            free(full);
            reqpath_free(&rp);
            rq->keep_alive = 0;
            int rc = send_status(s, 500, 0, head, ri);
            reply_set_cause(ri, "out-of-memory", 1);
            return rc;
        }
        LARGE_INTEGER pos;
        pos.QuadPart = range == RANGE_OK ? (LONGLONG)range_start : 0;
        if (!SetFilePointerEx(hfile, pos, NULL, FILE_BEGIN)) {
            DWORD e = GetLastError();
            free(io);
            CloseHandle(hfile);
            free(full);
            reqpath_free(&rp);
            rq->keep_alive = 0;
            int rc = send_status(s, 500, 0, head, ri);
            reply_set_winerr(ri, "seek", e, 1);
            return rc;
        }
    }

    char cr[80];
    if (status == 206) format_content_range(cr, 0, range_start, range_end, size);
    Buf h = {0};
    buf_common_head(&h, status);
    buf_str(&h, "Content-Type: ");
    buf_str(&h, mime_for(rp.decoded, rp.decoded_len));
    buf_str(&h, "\r\nAccept-Ranges: bytes\r\nLast-Modified: ");
    buf_str(&h, last_mod);
    buf_str(&h, "\r\nETag: ");
    buf_str(&h, etag);
    buf_str(&h, "\r\n");
    if (status == 206) {
        buf_str(&h, "Content-Range: ");
        buf_str(&h, cr);
        buf_str(&h, "\r\n");
    }
    buf_str(&h, "Content-Length: ");
    buf_u64(&h, length);
    buf_str(&h, "\r\n");
    buf_connection(&h, keep);
    buf_str(&h, "\r\n");
    if (h.oom) {
        buf_free(&h); free(io); CloseHandle(hfile); free(full); reqpath_free(&rp);
        rq->keep_alive = 0;
        int rc = send_status(s, 500, 0, head, ri);
        reply_set_cause(ri, "out-of-memory", 1);
        return rc;
    }

    reply_init(ri);
    ri->status = status;
    ri->mime = mime_for(rp.decoded, rp.decoded_len);
    ri->has_content_length = 1;
    ri->content_length = length;
    if (status == 206) {
        size_t crlen = strlen(cr);
        if (crlen < sizeof(ri->content_range)) {
            memcpy(ri->content_range, cr, crlen + 1);
            ri->has_content_range = 1;
        }
    }
    ri->keep_alive = keep;
    ri->expected_body = head ? 0 : length;
    size_t header_sent = 0;
    DWORD wsa = 0;
    int rc = send_all_count(s, h.p, h.len, &header_sent, &wsa);
    buf_free(&h);
    if (rc < 0) {
        reply_set_send_failure(ri, wsa);
        ri->complete = 0;
    } else if (!head) {
        /* 按 IO_CHUNK 分块读写，累计实际发送的正文字节供日志。 */
        u64 remaining = length;
        while (remaining > 0) {
            DWORD want = remaining > IO_CHUNK ? IO_CHUNK : (DWORD)remaining;
            DWORD got = 0;
            SetLastError(0);
            BOOL read_ok = ReadFile(hfile, io, want, &got, NULL);
            DWORD read_err = GetLastError();
            if (!read_ok || got == 0) {
                ri->cause = "read";
                ri->has_winerr = read_err != 0;
                ri->winerr = read_err;
                ri->internal_error = 1;
                rc = -1;
                break;
            }
            size_t chunk_sent = 0;
            DWORD chunk_wsa = 0;
            if (send_all_count(s, io, got, &chunk_sent, &chunk_wsa) < 0) {
                ri->sent_body += (u64)chunk_sent;
                reply_set_send_failure(ri, chunk_wsa);
                rc = -1;
                break;
            }
            ri->sent_body += (u64)chunk_sent;
            remaining -= got;
        }
        ri->complete = rc == 0;
    } else {
        rc = 0;
        ri->complete = 1;
    }
    free(io);
    CloseHandle(hfile);
    free(full);
    reqpath_free(&rp);
    if (rc < 0) rq->keep_alive = 0;
    return rc;
}

