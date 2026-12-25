#include "server.h"

/* ---------- 日期、ETag 与 MIME ---------- */

static const char *const DAY_NAMES[7] = { "Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat" };
static const char *const MONTH_NAMES[12] = { "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec" };
/* 1601-01-01 到 1970-01-01 之间的 100ns 数。 */
#define FILETIME_UNIX_EPOCH 116444736000000000ULL

char *put_dec_pad(char *p, unsigned v, int width) {
    for (int i = width - 1; i >= 0; i--) { p[i] = (char)('0' + v % 10); v /= 10; }
    return p + width;
}

/* 输出 IMF-fixdate；传入的 SYSTEMTIME 必须是 UTC。 */
static void format_systemtime(const SYSTEMTIME *st, char out[30]) {
    char *p = out;
    unsigned wd = st->wDayOfWeek < 7 ? st->wDayOfWeek : 0;
    memcpy(p, DAY_NAMES[wd], 3); p += 3;
    *p++ = ','; *p++ = ' ';
    p = put_dec_pad(p, st->wDay, 2); *p++ = ' ';
    unsigned mon = st->wMonth >= 1 && st->wMonth <= 12 ? st->wMonth - 1 : 0;
    memcpy(p, MONTH_NAMES[mon], 3); p += 3; *p++ = ' ';
    p = put_dec_pad(p, st->wYear, 4); *p++ = ' ';
    p = put_dec_pad(p, st->wHour, 2); *p++ = ':';
    p = put_dec_pad(p, st->wMinute, 2); *p++ = ':';
    p = put_dec_pad(p, st->wSecond, 2);
    memcpy(p, " GMT", 4); p += 4;
    *p = 0;
}

void current_http_date(char out[30]) {
    SYSTEMTIME st;
    GetSystemTime(&st);
    format_systemtime(&st, out);
}

void http_date_from_filetime(const FILETIME *ft, char out[30]) {
    SYSTEMTIME st;
    if (!FileTimeToSystemTime(ft, &st)) {
        memcpy(out, "Thu, 01 Jan 1970 00:00:00 GMT", 30);
        return;
    }
    format_systemtime(&st, out);
}

/* 转成 Unix 毫秒/秒；负值向下取整，避免 1970 年前的时间被截向 0。 */
i64 filetime_ms(const FILETIME *ft) {
    u64 ticks = ((u64)ft->dwHighDateTime << 32) | ft->dwLowDateTime;
    i64 diff = (i64)ticks - (i64)FILETIME_UNIX_EPOCH;
    i64 q = diff / 10000;
    if (diff < 0 && diff % 10000) q--;
    return q;
}

i64 filetime_seconds(const FILETIME *ft) {
    u64 ticks = ((u64)ft->dwHighDateTime << 32) | ft->dwLowDateTime;
    i64 diff = (i64)ticks - (i64)FILETIME_UNIX_EPOCH;
    i64 q = diff / 10000000;
    if (diff < 0 && diff % 10000000) q--;
    return q;
}

/* 大小和修改时间无法保证内容变化必改 ETag，因此统一标记为弱验证器。 */
void make_etag(u64 size, i64 mtime_ms, char *out, size_t cap) {
    static const char digits[] = "0123456789abcdef";
    char tmp[64];
    size_t n = 0;
    tmp[n++] = 'W';
    tmp[n++] = '/';
    tmp[n++] = '"';
    char h[24]; int hn = 0;
    u64 v = size;
    do { h[hn++] = digits[v & 15]; v >>= 4; } while (v);
    while (hn) tmp[n++] = h[--hn];
    tmp[n++] = '-';
    if (mtime_ms < 0) tmp[n++] = '-';
    u64 mag = mtime_ms < 0 ? (u64)(-(mtime_ms + 1)) + 1 : (u64)mtime_ms;
    hn = 0;
    do { h[hn++] = digits[mag & 15]; mag >>= 4; } while (mag);
    while (hn) tmp[n++] = h[--hn];
    tmp[n++] = '"';
    tmp[n] = 0;
    if (n + 1 <= cap) memcpy(out, tmp, n + 1);
    else if (cap) out[0] = 0;
}

static int parse_digits(const char *s, int n, unsigned *out) {
    unsigned v = 0;
    for (int i = 0; i < n; i++) {
        if (s[i] < '0' || s[i] > '9') return 0;
        v = v * 10 + (unsigned)(s[i] - '0');
    }
    *out = v;
    return 1;
}

static int parse_month_name(const char *s) {
    for (int i = 0; i < 12; i++) {
        if (memcmp(s, MONTH_NAMES[i], 3) == 0) return i + 1;
    }
    return 0;
}

static int make_http_time(unsigned year, unsigned month, unsigned day,
                          unsigned hour, unsigned minute, unsigned second, i64 *out) {
    if (month < 1 || month > 12 || day < 1 || day > 31 || year < 1601 || year > 9999 ||
        hour > 23 || minute > 59 || second > 59) return 0;
    SYSTEMTIME st;
    memset(&st, 0, sizeof(st));
    st.wYear = (WORD)year; st.wMonth = (WORD)month; st.wDay = (WORD)day;
    st.wHour = (WORD)hour; st.wMinute = (WORD)minute; st.wSecond = (WORD)second;
    FILETIME ft;
    if (!SystemTimeToFileTime(&st, &ft)) return 0;
    *out = filetime_seconds(&ft);
    return 1;
}

static int valid_day_name(const char *s) {
    for (size_t i = 0; i < sizeof(DAY_NAMES) / sizeof(DAY_NAMES[0]); i++) {
        if (memcmp(s, DAY_NAMES[i], 3) == 0) return 1;
    }
    return 0;
}

/* HTTP-date 的三种标准形式：IMF-fixdate、RFC 850 与 asctime，均按 GMT/UTC。 */
int parse_http_date(const char *s, i64 *out) {
    size_t n = strlen(s);
    if (n == 29) {
        if (!valid_day_name(s) || s[3] != ',' || s[4] != ' ' || s[7] != ' ' || s[11] != ' ' || s[16] != ' ' ||
            s[19] != ':' || s[22] != ':' || memcmp(s + 25, " GMT", 4) != 0) return 0;
        unsigned day, year, hour, minute, second;
        if (!parse_digits(s + 5, 2, &day) || !parse_digits(s + 12, 4, &year) ||
            !parse_digits(s + 17, 2, &hour) || !parse_digits(s + 20, 2, &minute) ||
            !parse_digits(s + 23, 2, &second)) return 0;
        int month = parse_month_name(s + 8);
        if (!month) return 0;
        return make_http_time(year, (unsigned)month, day, hour, minute, second, out);
    }
    if (n == 24) {
        if (!valid_day_name(s) || s[3] != ' ' || s[7] != ' ' || s[10] != ' ' || s[19] != ' ') return 0;
        int month = parse_month_name(s + 4);
        unsigned day, hour, minute, second, year;
        if (!month) return 0;
        if (s[8] == ' ') {
            if (!parse_digits(s + 9, 1, &day)) return 0;
        } else if (!parse_digits(s + 8, 2, &day)) return 0;
        if (!parse_digits(s + 11, 2, &hour) || !parse_digits(s + 14, 2, &minute) ||
            !parse_digits(s + 17, 2, &second) || s[13] != ':' || s[16] != ':' ||
            !parse_digits(s + 20, 4, &year)) return 0;
        return make_http_time(year, (unsigned)month, day, hour, minute, second, out);
    }
    static const char *const WEEKDAYS[] = {
        "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"
    };
    size_t comma = 0;
    while (comma < n && s[comma] != ',') comma++;
    if (comma == 0 || comma + 24 != n) return 0;
    int weekday_ok = 0;
    for (size_t i = 0; i < sizeof(WEEKDAYS) / sizeof(WEEKDAYS[0]); i++) {
        if (strlen(WEEKDAYS[i]) == comma && memcmp(s, WEEKDAYS[i], comma) == 0) { weekday_ok = 1; break; }
    }
    if (!weekday_ok || s[comma + 1] != ' ') return 0;
    const char *d = s + comma + 2;
    if (d[2] != '-' || d[6] != '-' || d[9] != ' ' || d[12] != ':' || d[15] != ':' ||
        d[18] != ' ' || memcmp(d + 19, "GMT", 3) != 0) return 0;
    unsigned day, yy, hour, minute, second;
    if (!parse_digits(d, 2, &day) || !parse_digits(d + 7, 2, &yy) ||
        !parse_digits(d + 10, 2, &hour) || !parse_digits(d + 13, 2, &minute) ||
        !parse_digits(d + 16, 2, &second)) return 0;
    int month = parse_month_name(d + 3);
    if (!month) return 0;
    unsigned year = yy < 50 ? 2000 + yy : 1900 + yy;
    return make_http_time(year, (unsigned)month, day, hour, minute, second, out);
}

typedef struct { const char *ext; const char *type; } MimeEntry;

static const MimeEntry MIME_TABLE[] = {
    {".mp4","video/mp4"},{".m4v","video/mp4"},{".mkv","video/x-matroska"},{".avi","video/x-msvideo"},
    {".mov","video/quicktime"},{".webm","video/webm"},{".flv","video/x-flv"},{".wmv","video/x-ms-wmv"},
    {".mpg","video/mpeg"},{".mpeg","video/mpeg"},{".vob","video/mpeg"},{".3gp","video/3gpp"},
    {".3g2","video/3gpp2"},{".ogv","video/ogg"},{".f4v","video/x-f4v"},{".asf","video/x-ms-asf"},
    {".rmvb","application/vnd.rn-realmedia-vbr"},{".rm","application/vnd.rn-realmedia"},{".ts","video/mp2t"},
    {".m2ts","video/mp2t"},{".mts","video/mp2t"},{".m3u8","application/vnd.apple.mpegurl"},
    {".m3u","audio/x-mpegurl"},{".mpd","application/dash+xml"},{".mp3","audio/mpeg"},{".flac","audio/flac"},
    {".wav","audio/wav"},{".m4a","audio/mp4"},{".aac","audio/aac"},{".ogg","audio/ogg"},{".oga","audio/ogg"},
    {".opus","audio/ogg"},{".wma","audio/x-ms-wma"},{".ape","audio/x-ape"},{".weba","audio/webm"},
    {".jpg","image/jpeg"},{".jpeg","image/jpeg"},{".png","image/png"},{".gif","image/gif"},
    {".webp","image/webp"},{".bmp","image/bmp"},{".avif","image/avif"},{".ico","image/x-icon"},
    {".srt","text/plain; charset=utf-8"},{".ass","text/plain; charset=utf-8"},{".ssa","text/plain; charset=utf-8"},
    {".sub","text/plain; charset=utf-8"},{".vtt","text/vtt"},{".html","text/html; charset=utf-8"},
    {".txt","text/plain; charset=utf-8"}
};

/* 按最后一个扩展名查表；无扩展名、纯点文件名或扩展名超过 15 字节时返回 application/octet-stream。 */
const char *mime_for(const char *path, size_t len) {
    size_t base = len;
    while (base > 0 && path[base - 1] != '/' && path[base - 1] != '\\') base--;
    size_t last = len;
    while (last > base && path[last - 1] != '.') last--;
    if (last == base) return "application/octet-stream";
    size_t dot = last - 1;
    if (dot == base) return "application/octet-stream";
    size_t extlen = len - dot;
    if (extlen == 0 || extlen > 15) return "application/octet-stream";
    char ext[16];
    for (size_t j = 0; j < extlen; j++) ext[j] = (char)ascii_lower((unsigned char)path[dot + j]);
    ext[extlen] = 0;
    for (size_t k = 0; k < sizeof(MIME_TABLE) / sizeof(MIME_TABLE[0]); k++) {
        if (strcmp(ext, MIME_TABLE[k].ext) == 0) return MIME_TABLE[k].type;
    }
    return "application/octet-stream";
}

