#ifndef SIMPLE_VIDEO_SERVER_H
#define SIMPLE_VIDEO_SERVER_H

#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0601
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <iphlpapi.h>
#include <process.h>
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>
#include <errno.h>

typedef uint64_t u64;
typedef int64_t i64;
typedef uint32_t u32;
typedef unsigned char u8;

/* 请求头缓冲上限、正文读写块大小、连接空闲/收头/发送超时、并发连接数、关闭排空时长、单目录条目上限。 */
#define REQ_MAX 16384
#define IO_CHUNK 65536
#define KEEPALIVE_TIMEOUT_MS 5000
#define REQUEST_HEADERS_TIMEOUT_MS 60000
#define SEND_TIMEOUT_MS 60000
#define MAX_ACTIVE_CONNECTIONS 128
#define CLOSE_DRAIN_TIMEOUT_MS 100
#define DIRECTORY_ENTRY_CAP 1000

/* 跨模块共享的服务器状态，定义在 main.c。 */
extern wchar_t *g_root;
extern wchar_t *g_root_display;
extern SOCKET g_listen;
extern volatile LONG g_stopping;
extern volatile LONG g_active;
extern HANDLE g_cleanup_done;
extern volatile LONG g_next_conn_id;

/* 可增长字节缓冲；oom 置位后所有写入静默忽略。 */
typedef struct {
    char *p;
    size_t len;
    size_t cap;
    int oom;
} Buf;

/* 一条日志事件的连接与请求标识。 */
typedef struct {
    u64 conn_id;
    unsigned req_no;
    const char *peer;
    ULONGLONG started_ms;
} LogMeta;

/* 一次响应的最终状态与实际发送字节，供日志输出。 */
typedef struct {
    int status;
    const char *mime;
    int has_content_length;
    u64 content_length;
    int has_content_range;
    char content_range[80];
    int keep_alive;
    u64 expected_body;
    u64 sent_body;
    int complete;
    const char *cause;
    int has_winerr;
    DWORD winerr;
    int has_wsa;
    int wsa;
    const char *reason;
    int internal_error;
} ReplyInfo;

/* 解析后的请求路径：decoded 是解码后的绝对路径，rel 是 Windows 相对路径，display/href 供目录页展示。 */
typedef struct {
    char *decoded;
    size_t decoded_len;
    wchar_t *rel;
    size_t rel_len;
    char *display;
    size_t display_len;
    char *href;
    size_t href_len;
    int seg_count;
} ReqPath;

/* 解析后的请求头，只保留处理需要的字段。 */
typedef struct {
    int is_get;
    int is_head;
    int is_http11;
    int keep_alive;
    int client_keep_alive;
    int has_body;
    int range_duplicate;
    int seen_cl;
    int host_count;
    const char *method;
    size_t method_len;
    const char *target;
    size_t target_len;
    const char *range;
    const char *inm;
    const char *ims;
    const char *if_match;
    const char *if_unmodified;
    const char *host;
    const char *user_agent;
    const char *referer;
    const char *if_range;
} Request;

/* 交给连接线程的已 accept 套接字与对端信息。 */
typedef struct {
    SOCKET s;
    u64 id;
    ULONGLONG accepted_ms;
    char peer[160];
} ConnCtx;

/* common.c */
void write_handle(HANDLE h, const char *data, size_t len);
void out_str(const char *s);
void err_str(const char *s);
void buf_free(Buf *b);
void buf_put(Buf *b, const void *data, size_t n);
void buf_str(Buf *b, const char *s);
void buf_ch(Buf *b, char c);
void buf_u64(Buf *b, u64 v);
void format_content_range(char out[80], int unsatisfiable, u64 start, u64 end, u64 size);
size_t wlen(const wchar_t *s);
wchar_t *u8_to_w_n(const char *s, int len, int *chars, int *oom);
char *w_to_u8(const wchar_t *s, int len);
int ascii_lower(int c);
int ascii_ieq_n(const char *a, size_t alen, const char *b);
int is_http_tchar(unsigned char c);
int valid_host_authority(const char *s, size_t n, int allow_userinfo);

/* date_mime.c */
char *put_dec_pad(char *p, unsigned v, int width);
void current_http_date(char out[30]);
void http_date_from_filetime(const FILETIME *ft, char out[30]);
i64 filetime_ms(const FILETIME *ft);
i64 filetime_seconds(const FILETIME *ft);
void make_etag(u64 size, i64 mtime_ms, char *out, size_t cap);
int parse_http_date(const char *s, i64 *out);
const char *mime_for(const char *path, size_t len);

/* log.c */
int log_init(void);
void log_shutdown(void);
void log_control_message(const char *s);
void log_response_event(const LogMeta *meta, const ReplyInfo *ri, int rejected_without_request);
void log_internal_warning(const LogMeta *meta, const ReplyInfo *ri);
void log_request_event(const LogMeta *meta, const Request *r, const char *path);
void log_connection_opened(u64 conn, const char *peer);
void log_connection_closed(u64 conn, const char *peer, ULONGLONG accepted_ms, unsigned requests, u64 body_bytes,
                           const char *reason, int has_wsa, int wsa, int has_winerr, DWORD winerr);
void log_setup_warning(u64 conn, const char *peer, const char *cause, int has_errno, int err_no);
void log_listener_error(const char *operation, DWORD wsa);
void log_overload_warning(const char *peer, const ReplyInfo *ri);

/* http.c */
void reply_init(ReplyInfo *ri);
void reply_set_cause(ReplyInfo *ri, const char *cause, int internal_error);
void reply_set_winerr(ReplyInfo *ri, const char *cause, DWORD e, int internal_error);
void reply_set_send_failure(ReplyInfo *ri, DWORD wsa);
int send_all_count(SOCKET s, const char *data, size_t len, size_t *sent_out, DWORD *wsa_out);
void buf_common_head(Buf *b, int code);
void buf_connection(Buf *b, int keep_alive);
int send_text_response(SOCKET s, int code, const char *text, const char *extra,
                       int keep_alive, int head_only, ReplyInfo *ri, const char *content_range);
int send_status(SOCKET s, int code, int keep_alive, int head_only, ReplyInfo *ri);
void send_overload_response(SOCKET s, ReplyInfo *ri);
void encode_component(Buf *b, const unsigned char *s, size_t n);
void buf_html(Buf *b, const char *s, size_t n);
void reqpath_free(ReqPath *p);
int parse_request_path(const char *target, size_t tlen, ReqPath *out, const char **why);
wchar_t *join_root(const wchar_t *rel);

/* directory.c */
int render_directory(const wchar_t *dir_path, const ReqPath *rp, Buf *result, const char **cause, DWORD *winerr);

/* serve.c；返回 0 表示连接可继续复用，返回 -1 表示发送失败、连接需要关闭。 */
int serve_request(SOCKET s, Request *rq, ReplyInfo *ri, const LogMeta *meta);

/* connection.c */
void graceful_close(SOCKET s);
unsigned __stdcall connection_worker(void *arg);

/* net.c */
void format_peer_endpoint(const struct sockaddr_storage *ss, int addr_len, char out[160]);
int read_bind_mode(void);
void print_banner(int port, int bind_mode, int actual_family);
SOCKET create_listener(int port, int *werr, int bind_mode, int *actual_family);
BOOL WINAPI console_handler(DWORD type);

#endif
