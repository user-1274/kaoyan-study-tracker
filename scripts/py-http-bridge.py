"""
常驻 Python HTTP 桥接器（供 scripts/github-api-sync.js 调用）
为什么不用 Windows curl.exe：Windows 自带 curl 使用 Schannel 后端，经本地代理访问 GitHub 时
TLS 重协商（renegotiation）存在已知缺陷，会间歇性报 `curl: (43) A libcurl function was given a bad argument`。
Python urllib 基于 OpenSSL，且原生读取 HTTPS_PROXY 环境变量，稳定可靠。

协议（stdin / stdout 按行 JSON，stderr 输出日志）：
请求行：{"id": 1, "method": "GET", "url": "...", "headers": {"K":"V"}, "bodyBase64": "...", "uploadFile": "C:/path", "timeoutSec": 600}
响应行：{"id": 1, "status": 200, "bodyBase64": "..."} 或 {"id": 1, "status": 0, "error": "..."}
"""
import sys
import json
import base64
import urllib.request
import urllib.error


def handle(req):
    rid = req.get("id")
    method = req.get("method", "GET").upper()
    url = req["url"]
    headers = req.get("headers") or {}
    timeout = req.get("timeoutSec", 120)

    data = None
    if req.get("uploadFile"):
        with open(req["uploadFile"], "rb") as f:
            data = f.read()
    elif "bodyBase64" in req and req["bodyBase64"] is not None:
        data = base64.b64decode(req["bodyBase64"])

    r = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            body = resp.read()
            return {"id": rid, "status": resp.getcode(), "bodyBase64": base64.b64encode(body).decode("ascii")}
    except urllib.error.HTTPError as e:
        try:
            body = e.read()
        except Exception:
            body = b""
        return {"id": rid, "status": e.code, "bodyBase64": base64.b64encode(body).decode("ascii")}
    except Exception as e:
        return {"id": rid, "status": 0, "error": f"{type(e).__name__}: {str(e)}"}


def main():
    # 强制二进制/UTF-8 标准输入输出，按行处理
    stream_in = sys.stdin
    out = sys.stdout
    for line in stream_in:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            res = handle(req)
        except Exception as e:
            res = {"id": None, "status": 0, "error": f"bridge error: {type(e).__name__}: {str(e)}"}
        out.write(json.dumps(res, ensure_ascii=True) + "\n")
        out.flush()


if __name__ == "__main__":
    main()
