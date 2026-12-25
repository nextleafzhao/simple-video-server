#include "server.h"

/* 队列容量，以及为 WARN/ERROR 等优先级消息保留的槽位数；LOG_FLUSH_WAIT_MS 是停机刷新上限。 */
#define LOG_QUEUE_CAP 1024
#define LOG_RESERVED_SLOTS 64
#define LOG_FLUSH_WAIT_MS 2000
#define LOG_METHOD_MAX 32
#define LOG_PATH_MAX 1024
#define LOG_HEADER_MAX 256

typedef struct {
    HANDLE stream;
    char *line;
    size_t len;
} LogItem;

static SRWLOCK g_log_lock = SRWLOCK_INIT;
static SRWLOCK g_direct_output_lock = SRWLOCK_INIT;
static CONDITION_VARIABLE g_log_cv;
static LogItem g_log_queue[LOG_QUEUE_CAP];
static size_t g_log_head = 0;
static size_t g_log_count = 0;
static int g_log_stopping = 0;
static HANDLE g_log_thread = NULL;
static u64 g_log_dropped = 0;
static volatile LONG g_log_ready = 0;

static void log_begin(Buf *b, const char *level, u64 conn, unsigned req, const char *peer) {
    SYSTEMTIME st;
    char t[32];
    char *p = t;
    GetLocalTime(&st);
    *p++ = '[';
    p = put_dec_pad(p, st.wYear, 4); *p++ = '-';
    p = put_dec_pad(p, st.wMonth, 2); *p++ = '-';
    p = put_dec_pad(p, st.wDay, 2); *p++ = ' ';
    p = put_dec_pad(p, st.wHour, 2); *p++ = ':';
    p = put_dec_pad(p, st.wMinute, 2); *p++ = ':';
    p = put_dec_pad(p, st.wSecond, 2); *p++ = '.';
    p = put_dec_pad(p, st.wMilliseconds, 3); *p++ = ']';
    buf_put(b, t, (size_t)(p - t));
    buf_str(b, " ["); buf_str(b, level); buf_ch(b, ']');
    if (conn) {
        buf_str(b, " [conn="); buf_u64(b, conn);
        if (req) { buf_str(b, " req="); buf_u64(b, (u64)req); }
        buf_ch(b, ']');
    }
    if (peer && *peer) { buf_str(b, " ["); buf_str(b, peer); buf_ch(b, ']'); }
    buf_ch(b, ' ');
}

/* 校验并解码一条 UTF-8 序列，返回字节数；非法序列返回 0。 */
static int log_utf8_seq(const unsigned char *s, size_t n, u32 *cp_out) {
    unsigned c = s[0];
    if (c < 0x80) { *cp_out = c; return 1; }
    size_t need;
    u32 cp;
    if (c >= 0xC2 && c <= 0xDF) { need = 2; cp = c & 0x1Fu; }
    else if (c >= 0xE0 && c <= 0xEF) { need = 3; cp = c & 0x0Fu; }
    else if (c >= 0xF0 && c <= 0xF4) { need = 4; cp = c & 0x07u; }
    else return 0;
    if (need > n) return 0;
    for (size_t i = 1; i < need; i++) {
        unsigned d = s[i];
        if ((d & 0xC0u) != 0x80u) return 0;
        cp = (cp << 6) | (d & 0x3Fu);
    }
    if (need == 3 && (cp < 0x800u || (cp >= 0xD800u && cp <= 0xDFFFu))) return 0;
    if (need == 4 && (cp < 0x10000u || cp > 0x10FFFFu)) return 0;
    *cp_out = cp;
    return (int)need;
}

/* 双向文本控制符会让终端重排显示、伪造日志行，统一转义。 */
static int log_is_bidi(u32 cp) {
    return cp == 0x061Cu || cp == 0x200Eu || cp == 0x200Fu ||
           (cp >= 0x202Au && cp <= 0x202Eu) || (cp >= 0x2066u && cp <= 0x2069u);
}

static void log_quote_n(Buf *b, const char *s, size_t len, size_t max_out) {
    static const char hex[] = "0123456789abcdef";
    /* max_out 只约束转义内容（含省略号），两侧引号另计，整个字段最多 max_out + 2 字节。
       控制字符、无效 UTF-8 与双向字符都会转义，防止换行或终端控制序列注入。 */
    size_t budget = max_out > 4 ? max_out - 3 : 1;
    size_t used = 0;
    size_t i = 0;
    int truncated = 0;
    buf_ch(b, '"');
    while (i < len) {
        char enc[8];
        size_t elen = 0;
        unsigned c = (unsigned char)s[i];
        if (c == '"') { enc[0] = '\\'; enc[1] = '"'; elen = 2; i++; }
        else if (c == '\\') { enc[0] = '\\'; enc[1] = '\\'; elen = 2; i++; }
        else if (c < 0x20 || c == 0x7F) {
            enc[0] = '\\'; enc[1] = 'x'; enc[2] = hex[c >> 4]; enc[3] = hex[c & 15]; elen = 4; i++;
        } else if (c < 0x80) { enc[0] = (char)c; elen = 1; i++; }
        else {
            u32 cp = 0;
            int n = log_utf8_seq((const unsigned char *)s + i, len - i, &cp);
            if (n == 0) {
                enc[0] = '\\'; enc[1] = 'x'; enc[2] = hex[c >> 4]; enc[3] = hex[c & 15]; elen = 4; i++;
            } else if ((cp >= 0x80u && cp <= 0x9Fu) || log_is_bidi(cp)) {
                enc[0] = '\\'; enc[1] = 'u';
                enc[2] = hex[(cp >> 12) & 15]; enc[3] = hex[(cp >> 8) & 15];
                enc[4] = hex[(cp >> 4) & 15]; enc[5] = hex[cp & 15]; elen = 6; i += (size_t)n;
            } else {
                for (int k = 0; k < n; k++) enc[k] = s[i + (size_t)k];
                elen = (size_t)n; i += (size_t)n;
            }
        }
        if (used + elen > budget) { truncated = 1; break; }
        buf_put(b, enc, elen); used += elen;
        if (b->oom) break;
    }
    if (i < len) truncated = 1;
    if (truncated) buf_str(b, "...");
    buf_ch(b, '"');
}

static void log_quote_cstr(Buf *b, const char *s, size_t max_out) {
    log_quote_n(b, s, strlen(s), max_out);
}

/* Referer 只保留 scheme/authority/path，不输出用户信息、查询串和片段。 */
static void log_referer_value(Buf *b, const char *s, size_t max_out) {
    size_t len = strlen(s);
    size_t end = len;
    for (size_t i = 0; i < len; i++) {
        if (s[i] == '?' || s[i] == '#') { end = i; break; }
    }
    const char *scheme = strstr(s, "://");
    if (scheme && (size_t)(scheme - s) < end) {
        size_t prefix = (size_t)(scheme - s) + 3;
        int valid = prefix > 3 && ((s[0] >= 'A' && s[0] <= 'Z') || (s[0] >= 'a' && s[0] <= 'z'));
        for (size_t i = 1; valid && i < prefix - 3; i++) {
            char c = s[i];
            if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '+' || c == '-' || c == '.')) valid = 0;
        }
        if (valid && prefix <= end) {
            size_t auth_end = prefix;
            while (auth_end < end && s[auth_end] != '/') auth_end++;
            size_t user_end = prefix;
            for (size_t i = prefix; i < auth_end; i++) if (s[i] == '@') user_end = i + 1;
            Buf clean = {0};
            buf_put(&clean, s, prefix);
            buf_put(&clean, s + user_end, auth_end - user_end);
            if (auth_end < end) buf_put(&clean, s + auth_end, end - auth_end);
            if (!clean.oom && clean.p) log_quote_n(b, clean.p, clean.len, max_out);
            else buf_str(b, "\"-\"");
            buf_free(&clean);
            return;
        }
    }
    log_quote_n(b, s, end, max_out);
}

/* 优先级消息可占用保留槽位；日志线程未就绪时优先级消息直接写，常规事件丢弃。 */
static void log_enqueue_buf(Buf *b, HANDLE stream, int priority) {
    if (b->oom || !b->p) { buf_free(b); return; }
    if (InterlockedCompareExchange(&g_log_ready, 0, 0) != 1) {
        if (priority) {
            AcquireSRWLockExclusive(&g_direct_output_lock);
            write_handle(stream, b->p, b->len);
            ReleaseSRWLockExclusive(&g_direct_output_lock);
        }
        buf_free(b);
        return;
    }
    int accepted = 0;
    AcquireSRWLockExclusive(&g_log_lock);
    size_t limit = priority ? LOG_QUEUE_CAP : (LOG_QUEUE_CAP - LOG_RESERVED_SLOTS);
    if (!g_log_stopping && g_log_count < limit) {
        size_t tail = (g_log_head + g_log_count) % LOG_QUEUE_CAP;
        g_log_queue[tail].stream = stream;
        g_log_queue[tail].line = b->p;
        g_log_queue[tail].len = b->len;
        g_log_count++;
        accepted = 1;
        WakeConditionVariable(&g_log_cv);
    } else if (!g_log_stopping) {
        g_log_dropped++;
    }
    ReleaseSRWLockExclusive(&g_log_lock);
    if (accepted) { b->p = NULL; b->len = b->cap = 0; }
    else buf_free(b);
}

static void log_finish(Buf *b, HANDLE stream, int priority) {
    buf_ch(b, '\n');
    log_enqueue_buf(b, stream, priority);
}

static void log_write_dropped_count(u64 dropped) {
    Buf b = {0};
    log_begin(&b, "WARN", 0, 0, NULL);
    buf_str(&b, "logger dropped="); buf_u64(&b, dropped); buf_str(&b, " lines reason=queue-full\n");
    if (!b.oom && b.p) write_handle(GetStdHandle(STD_ERROR_HANDLE), b.p, b.len);
    buf_free(&b);
}

/* 队列空时等待条件变量；有丢弃计数就补写到 stderr，停机时清空队列后退出。 */
static unsigned __stdcall log_worker(void *arg) {
    (void)arg;
    for (;;) {
        LogItem item;
        u64 dropped = 0;
        AcquireSRWLockExclusive(&g_log_lock);
        for (;;) {
            if (g_log_count > 0) break;
            if (g_log_stopping) {
                dropped = g_log_dropped;
                g_log_dropped = 0;
                ReleaseSRWLockExclusive(&g_log_lock);
                if (dropped) log_write_dropped_count(dropped);
                return 0;
            }
            SleepConditionVariableSRW(&g_log_cv, &g_log_lock, INFINITE, 0);
        }
        item = g_log_queue[g_log_head];
        g_log_head = (g_log_head + 1) % LOG_QUEUE_CAP;
        g_log_count--;
        if (g_log_dropped) { dropped = g_log_dropped; g_log_dropped = 0; }
        ReleaseSRWLockExclusive(&g_log_lock);
        if (dropped) log_write_dropped_count(dropped);
        write_handle(item.stream, item.line, item.len);
        free(item.line);
    }
}

int log_init(void) {
    InitializeConditionVariable(&g_log_cv);
    errno = 0;
    HANDLE th = (HANDLE)_beginthreadex(NULL, 0, log_worker, NULL, 0, NULL);
    if (!th) {
        int e = errno;
        InterlockedExchange(&g_log_ready, -1);
        Buf b = {0};
        log_begin(&b, "WARN", 0, 0, NULL);
        buf_str(&b, "logger unavailable cause=thread-create errno="); buf_u64(&b, (u64)(unsigned)e); buf_ch(&b, '\n');
        if (!b.oom && b.p) write_handle(GetStdHandle(STD_ERROR_HANDLE), b.p, b.len);
        buf_free(&b);
        return 0;
    }
    g_log_thread = th;
    InterlockedExchange(&g_log_ready, 1);
    return 1;
}

/* 最多等待 2 秒刷新队列；超时就不再等，剩余日志可能丢失。 */
void log_shutdown(void) {
    if (InterlockedCompareExchange(&g_log_ready, 0, 0) != 1 || !g_log_thread) return;
    AcquireSRWLockExclusive(&g_log_lock);
    g_log_stopping = 1;
    WakeAllConditionVariable(&g_log_cv);
    ReleaseSRWLockExclusive(&g_log_lock);
    WaitForSingleObject(g_log_thread, LOG_FLUSH_WAIT_MS);
    CloseHandle(g_log_thread);
    g_log_thread = NULL;
    InterlockedExchange(&g_log_ready, 0);
}

void log_control_message(const char *s) {
    if (InterlockedCompareExchange(&g_log_ready, 0, 0) != 1) { out_str(s); return; }
    Buf b = {0};
    buf_str(&b, s);
    log_enqueue_buf(&b, GetStdHandle(STD_OUTPUT_HANDLE), 1);
}

void log_response_event(const LogMeta *meta, const ReplyInfo *ri, int rejected_without_request) {
    Buf b = {0};
    log_begin(&b, "INFO", meta->conn_id, meta->req_no, meta->peer);
    buf_str(&b, "response ");
    if (rejected_without_request) buf_str(&b, "method=- path=- ");
    buf_str(&b, "status="); buf_u64(&b, (u64)ri->status);
    buf_str(&b, " mime=");
    if (ri->mime) log_quote_cstr(&b, ri->mime, LOG_HEADER_MAX); else buf_ch(&b, '-');
    buf_str(&b, " content_length=");
    if (ri->has_content_length) buf_u64(&b, ri->content_length); else buf_ch(&b, '-');
    buf_str(&b, " content_range=");
    if (ri->has_content_range) log_quote_n(&b, ri->content_range, strlen(ri->content_range), LOG_HEADER_MAX); else buf_ch(&b, '-');
    buf_str(&b, " keep_alive="); buf_str(&b, ri->keep_alive ? "yes" : "no");
    buf_str(&b, " sent_body="); buf_u64(&b, ri->sent_body);
    buf_str(&b, " expected_body="); buf_u64(&b, ri->expected_body);
    buf_str(&b, " duration_ms="); buf_u64(&b, GetTickCount64() - meta->started_ms);
    buf_str(&b, " outcome="); buf_str(&b, ri->complete ? "completed" : "aborted");
    if (ri->reason) { buf_str(&b, " reason="); buf_str(&b, ri->reason); }
    if (ri->cause) { buf_str(&b, " cause="); buf_str(&b, ri->cause); }
    if (ri->has_winerr) { buf_str(&b, " winerr="); buf_u64(&b, (u64)ri->winerr); }
    if (ri->has_wsa) { buf_str(&b, " wsa="); buf_u64(&b, (u64)(unsigned)ri->wsa); }
    log_finish(&b, GetStdHandle(STD_OUTPUT_HANDLE), 0);
}

void log_internal_warning(const LogMeta *meta, const ReplyInfo *ri) {
    if (!ri->internal_error) return;
    Buf b = {0};
    log_begin(&b, "WARN", meta->conn_id, meta->req_no, meta->peer);
    buf_str(&b, "internal failure status="); buf_u64(&b, (u64)ri->status);
    if (ri->cause) { buf_str(&b, " cause="); buf_str(&b, ri->cause); }
    if (ri->has_winerr) { buf_str(&b, " winerr="); buf_u64(&b, (u64)ri->winerr); }
    if (ri->has_wsa) { buf_str(&b, " wsa="); buf_u64(&b, (u64)(unsigned)ri->wsa); }
    log_finish(&b, GetStdHandle(STD_ERROR_HANDLE), 1);
}

void log_request_event(const LogMeta *meta, const Request *r, const char *path) {
    Buf b = {0};
    log_begin(&b, "INFO", meta->conn_id, meta->req_no, meta->peer);
    buf_str(&b, "request method=");
    size_t mlen = r->method_len > LOG_METHOD_MAX ? LOG_METHOD_MAX : r->method_len;
    buf_put(&b, r->method, mlen);
    if (r->method_len > mlen) buf_str(&b, "...");
    buf_str(&b, " path=");
    if (path) log_quote_cstr(&b, path, LOG_PATH_MAX); else buf_ch(&b, '-');
    buf_str(&b, " version="); buf_str(&b, r->is_http11 ? "HTTP/1.1" : "HTTP/1.0");
    buf_str(&b, " host="); if (r->host) log_quote_cstr(&b, r->host, LOG_HEADER_MAX); else buf_ch(&b, '-');
    buf_str(&b, " ua="); if (r->user_agent) log_quote_cstr(&b, r->user_agent, LOG_HEADER_MAX); else buf_ch(&b, '-');
    buf_str(&b, " referer="); if (r->referer) log_referer_value(&b, r->referer, LOG_HEADER_MAX); else buf_ch(&b, '-');
    buf_str(&b, " range="); if (r->range) log_quote_cstr(&b, r->range, LOG_HEADER_MAX); else buf_ch(&b, '-');
    buf_str(&b, " if_range="); if (r->if_range) log_quote_cstr(&b, r->if_range, LOG_HEADER_MAX); else buf_ch(&b, '-');
    buf_str(&b, " if_none_match="); if (r->inm) log_quote_cstr(&b, r->inm, LOG_HEADER_MAX); else buf_ch(&b, '-');
    buf_str(&b, " if_modified_since="); if (r->ims) log_quote_cstr(&b, r->ims, LOG_HEADER_MAX); else buf_ch(&b, '-');
    if (r->range_duplicate) buf_str(&b, " range_duplicate=yes");
    log_finish(&b, GetStdHandle(STD_OUTPUT_HANDLE), 0);
}

void log_connection_opened(u64 conn, const char *peer) {
    Buf b = {0};
    log_begin(&b, "INFO", conn, 0, peer);
    buf_str(&b, "connection opened");
    log_finish(&b, GetStdHandle(STD_OUTPUT_HANDLE), 0);
}

void log_connection_closed(u64 conn, const char *peer, ULONGLONG accepted_ms, unsigned requests, u64 body_bytes,
                                  const char *reason, int has_wsa, int wsa, int has_winerr, DWORD winerr) {
    Buf b = {0};
    log_begin(&b, "INFO", conn, 0, peer);
    buf_str(&b, "connection closed duration_ms="); buf_u64(&b, GetTickCount64() - accepted_ms);
    buf_str(&b, " requests="); buf_u64(&b, (u64)requests);
    buf_str(&b, " body_bytes="); buf_u64(&b, body_bytes);
    buf_str(&b, " reason="); buf_str(&b, reason);
    if (has_wsa) { buf_str(&b, " wsa="); buf_u64(&b, (u64)(unsigned)wsa); }
    if (has_winerr) { buf_str(&b, " winerr="); buf_u64(&b, (u64)winerr); }
    log_finish(&b, GetStdHandle(STD_OUTPUT_HANDLE), 0);
}

void log_setup_warning(u64 conn, const char *peer, const char *cause, int has_errno, int err_no) {
    Buf b = {0};
    log_begin(&b, "WARN", conn, 0, peer);
    buf_str(&b, "connection setup failed cause="); buf_str(&b, cause);
    if (has_errno) { buf_str(&b, " errno="); buf_u64(&b, (u64)(unsigned)err_no); }
    log_finish(&b, GetStdHandle(STD_ERROR_HANDLE), 1);
}

void log_listener_error(const char *operation, DWORD wsa) {
    Buf b = {0};
    log_begin(&b, "ERROR", 0, 0, NULL);
    buf_str(&b, "listener failure operation="); buf_str(&b, operation);
    buf_str(&b, " wsa="); buf_u64(&b, (u64)wsa);
    buf_str(&b, " exit_code=1");
    log_finish(&b, GetStdHandle(STD_ERROR_HANDLE), 1);
}

void log_overload_warning(const char *peer, const ReplyInfo *ri) {
    Buf b = {0};
    log_begin(&b, "WARN", 0, 0, peer);
    buf_str(&b, "overload limit=128 status=503 sent_body="); buf_u64(&b, ri->sent_body);
    buf_str(&b, " expected_body="); buf_u64(&b, ri->expected_body);
    buf_str(&b, " outcome="); buf_str(&b, ri->complete ? "completed" : "aborted");
    if (ri->cause) { buf_str(&b, " cause="); buf_str(&b, ri->cause); }
    if (ri->has_wsa) { buf_str(&b, " wsa="); buf_u64(&b, (u64)(unsigned)ri->wsa); }
    log_finish(&b, GetStdHandle(STD_ERROR_HANDLE), 1);
}

