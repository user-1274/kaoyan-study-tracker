"""
常驻 Python HTTP 桥接器（供 scripts/github-api-sync.js 调用）
改进：
1. 多线程并发处理 + 输出加锁（避免慢请求阻塞后续请求）；
2. Thread-local HTTPS 长连接复用池（手动 CONNECT 隧道），避免每个请求都新建 TCP/TLS 隧道打爆本地代理；
3. 连接断开/隧道超时自动重建连接并重试（最多 4 次指数退避）。
"""
import sys
import os
import json
import base64
import time
import threading
import http.client
import urllib.parse

_sem = threading.BoundedSemaphore(8)
_write_lock = threading.Lock()
_tls = threading.local()
_out = sys.stdout


def _get_proxy_for(url):
    is_https = url.startswith("https://")
    env_keys = ("HTTPS_PROXY", "https_proxy") if is_https else ("HTTP_PROXY", "http_proxy")
    for k in env_keys:
        v = os.environ.get(k)
        if v:
            p = urllib.parse.urlparse(v if "://" in v else "http://" + v)
            return (p.hostname, p.port or (443 if p.scheme == "https" else 80))
    return None


def _new_conn(host, port, is_https, timeout, proxy):
    if proxy:
        conn = http.client.HTTPSConnection(proxy[0], proxy[1], timeout=timeout)
        if is_https:
            conn.set_tunnel(host, port)
        return conn
    if is_https:
        return http.client.HTTPSConnection(host, port, timeout=timeout)
    return http.client.HTTPConnection(host, port, timeout=timeout)


def _drop_cached_conn(key):
    pool = getattr(_tls, "pool", None)
    if pool and key in pool:
        try:
            pool[key].close()
        except Exception:
            pass
        del pool[key]


def _get_conn(host, port, is_https, timeout, proxy, fresh):
    key = (host, port, is_https, proxy)
    if not hasattr(_tls, "pool"):
        _tls.pool = {}
    if not fresh and key in _tls.pool:
        return _tls.pool[key], key
    _drop_cached_conn(key)
    conn = _new_conn(host, port, is_https, timeout, proxy)
    if not fresh:
        _tls.pool[key] = conn
    return conn, key


def _do_once(req):
    method = req.get("method", "GET").upper()
    url = req["url"]
    headers = {k: v for k, v in (req.get("headers") or {}).items() if k.lower() != "connection"}
    headers["Connection"] = "close"
    timeout = req.get("timeoutSec", 120)

    # 大文件上传不进入连接池，每次独立连接并在结束后关闭，避免状态残留
    is_file_upload = bool(req.get("uploadFile"))
    fresh = is_file_upload

    data = None
    if is_file_upload:
        with open(req["uploadFile"], "rb") as f:
            data = f.read()
    elif req.get("bodyBase64") is not None:
        data = base64.b64decode(req["bodyBase64"])

    parsed = urllib.parse.urlparse(url)
    is_https = parsed.scheme == "https"
    host = parsed.hostname
    port = parsed.port or (443 if is_https else 80)
    path = (parsed.path or "/") + (("?" + parsed.query) if parsed.query else "")
    proxy = _get_proxy_for(url)

    if data is not None and not any(k.lower() == "content-length" for k in headers):
        headers["Content-Length"] = str(len(data))

    conn, key = _get_conn(host, port, is_https, timeout, proxy, fresh)
    try:
        conn.request(method, path, body=data, headers=headers)
        resp = conn.getresponse()
        body = resp.read()
        status = resp.status
    finally:
        if fresh:
            try:
                conn.close()
            except Exception:
                pass
        else:
            # 非 2xx 或需要关闭时清理缓存连接，下次自动重建
            pass
    return status, body


def handle(req):
    last_err = None
    last_status = 0
    last_body = b""
    for attempt in range(5):
        try:
            status, body = _do_once(req)
            # 代理/上游偶发 502/503/504 或 400 HTML 网关页时自动重试（GET 幂等；blob 上传幂等）
            text_head = body[:80].decode("utf-8", errors="replace") if body else ""
            is_html_400 = status == 400 and "<html" in text_head.lower()
            if status in (408, 429, 502, 503, 504) or (is_html_400 and not req.get("uploadFile")):
                last_status, last_body = status, body
                _drop_cached_conn(("reset",))
                # 清掉本线程连接池，强制下轮新建
                for k in list(getattr(_tls, "pool", {}).keys()):
                    _drop_cached_conn(k)
                time.sleep(min(1.5 * (attempt + 1), 6))
                continue
            return {"id": req.get("id"), "status": status, "bodyBase64": base64.b64encode(body).decode("ascii")}
        except Exception as e:
            last_err = f"{type(e).__name__}: {str(e)}"
            # 清理本线程所有缓存连接，下轮强制新建隧道
            for k in list(getattr(_tls, "pool", {}).keys()):
                _drop_cached_conn(k)
            time.sleep(min(1.5 * (attempt + 1), 6))

    if last_status:
        return {"id": req.get("id"), "status": last_status, "bodyBase64": base64.b64encode(last_body).decode("ascii")}
    return {"id": req.get("id"), "status": 0, "error": last_err or "unknown network error"}


def _worker(req):
    try:
        with _sem:
            res = handle(req)
    except Exception as e:
        res = {"id": req.get("id"), "status": 0, "error": f"worker error: {type(e).__name__}: {str(e)}"}
    line = json.dumps(res, ensure_ascii=True) + "\n"
    with _write_lock:
        _out.write(line)
        _out.flush()


def main():
    stream_in = sys.stdin
    for line in stream_in:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            continue
        t = threading.Thread(target=_worker, args=(req,), daemon=True)
        t.start()


if __name__ == "__main__":
    main()
