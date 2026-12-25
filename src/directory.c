#include "server.h"

/* ---------- 目录浏览页面 ---------- */

/* 渲染目录页 HTML 到 result；失败返回 0 并通过 cause/winerr 说明原因。
   条目数达到 DIRECTORY_ENTRY_CAP 时截断，并在页面末尾提示还有更多。 */
int render_directory(const wchar_t *dir_path, const ReqPath *rp, Buf *result, const char **cause, DWORD *winerr) {
    *cause = NULL;
    *winerr = 0;
    Buf h = {0};
    buf_str(&h, "<!DOCTYPE html><html><head><meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>");
    buf_html(&h, rp->display, rp->display_len);
    buf_str(&h, "</title>\n<style>body{font-family:sans-serif;background:#1e1e1e;color:#ddd;padding:16px}\na{color:#4fc3f7;text-decoration:none}a:hover{text-decoration:underline}\nul{list-style:none;padding:0}li{padding:8px 0;border-bottom:1px solid #333}</style></head>\n<body><h2>📂 ");
    buf_html(&h, rp->display, rp->display_len);
    buf_str(&h, "</h2><ul>");
    /* 去掉 href 的最后一段，得到上级目录链接。 */
    if (rp->seg_count > 0) {
        size_t cut = rp->href_len - 1;
        while (cut > 0 && rp->href[cut - 1] != '/') cut--;
        buf_str(&h, "<li>⬆️ <a href=\"");
        buf_put(&h, rp->href, cut);
        buf_str(&h, "\">上级目录</a></li>\n");
    }

    size_t dl = wlen(dir_path);
    wchar_t *pattern = (wchar_t *)malloc((dl + 3) * sizeof(wchar_t));
    if (!pattern) { *cause = "out-of-memory"; buf_free(&h); return 0; }
    memcpy(pattern, dir_path, dl * sizeof(wchar_t));
    size_t pl = dl;
    if (pl == 0 || pattern[pl - 1] != L'\\') pattern[pl++] = L'\\';
    pattern[pl++] = L'*';
    pattern[pl] = 0;

    WIN32_FIND_DATAW fd;
    HANDLE find = FindFirstFileW(pattern, &fd);
    DWORD find_err = GetLastError();
    free(pattern);
    /* 空目录会让 FindFirstFileW 返回 ERROR_FILE_NOT_FOUND，按空列表处理。 */
    int empty = find == INVALID_HANDLE_VALUE && (find_err == ERROR_FILE_NOT_FOUND || find_err == ERROR_NO_MORE_FILES);
    if (find == INVALID_HANDLE_VALUE && !empty) { *cause = "directory"; *winerr = find_err; buf_free(&h); return 0; }
    int ok = 1;
    int listed = 0;
    int truncated = 0;
    if (find != INVALID_HANDLE_VALUE) {
        for (;;) {
            if (listed >= DIRECTORY_ENTRY_CAP) {
                /* 能走到这里说明 fd 里已取到一条未列出的条目，直接标记截断。 */
                truncated = 1;
                break;
            }
            if (!(fd.cFileName[0] == L'.' && (fd.cFileName[1] == 0 || (fd.cFileName[1] == L'.' && fd.cFileName[2] == 0)))) {
                int is_dir = (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
                int n = 0;
                char *name8 = w_to_u8(fd.cFileName, -1);
                if (!name8) { *cause = "directory-name"; ok = 0; break; }
                n = (int)strlen(name8);
                buf_str(&h, "<li>");
                buf_str(&h, is_dir ? "📁" : "🎬");
                buf_str(&h, " <a href=\"");
                buf_str(&h, rp->href);
                encode_component(&h, (const unsigned char *)name8, (size_t)n);
                if (is_dir) buf_ch(&h, '/');
                buf_str(&h, "\">");
                buf_html(&h, name8, (size_t)n);
                if (is_dir) buf_ch(&h, '/');
                buf_str(&h, "</a></li>\n");
                free(name8);
                if (h.oom) { ok = 0; break; }
                listed++;
            }
            if (!FindNextFileW(find, &fd)) {
                DWORD e = GetLastError();
                if (e != ERROR_NO_MORE_FILES) { *cause = "directory"; *winerr = e; ok = 0; }
                break;
            }
        }
        FindClose(find);
    }
    if (truncated) buf_str(&h, "<li>… 还有更多条目未显示</li>");
    if (ok && !h.oom) buf_str(&h, "</ul></body></html>");
    if (!ok || h.oom || !h.p) {
        if (h.oom) *cause = "out-of-memory";
        else if (!*cause) *cause = "directory";
        buf_free(&h);
        return 0;
    }
    *result = h;
    return 1;
}

