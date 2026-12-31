# -*- coding: utf-8 -*-
"""
在线视频解析与下载工具（基于 yt-dlp Python 库，运行在隔离 Python 环境中）
合规约束（严格遵守开发提示词）：
- 仅处理用户输入的单个公开视频 URL（--no-playlist 不自动下载整个合集，用户明确要某集就下某集）
- 不绕过登录、付费墙、会员、DRM、验证码或平台访问控制；不提供 Cookie 文件注入参数
- 遇到需登录/会员/付费/不支持链接/网络错误时，输出明确的中文原因与修复建议并退出码 1

stdout 协议（JSON Lines）：
  info 模式：{"type":"video_info","title":...,"duration":秒,"uploader":...,"thumbnail":...,"webpageUrl":...,"options":[{"id":"low_video","label":...,"height":...}...]}
  download 模式：
    {"type":"progress","percent":0.45,"downloadedMB":12.3,"totalMB":27.0,"speedMBps":2.4,"speedText":"2.4 MB/s","etaText":"00:15","etaSec":15}
    {"type":"done","filePath":"...","fileSize":字节数}
  错误：{"type":"error","category":"need_login|paid_or_vip|unsupported|network|disk|cancelled|other","message":"中文可读说明"}
"""

import argparse
import json
import os
import sys


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def classify_error(msg):
    s = (msg or "").lower()
    if "cookie" in s or "login" in s or "登录" in s or "log in" in s or "sign in" in s:
        return "need_login", "该视频需要登录账号后才能观看或下载（可能为会员、付费、仅登录可见或触发了平台验证）。本程序不绕过登录限制，请使用你账号有权下载的方式获取本地文件后，通过「本地视频」入口导入转录。"
    if "premium" in s or "member" in s or "会员" in s or "付费" in s or "purchase" in s or "drm" in s:
        return "paid_or_vip", "该视频属于会员/付费/加密内容，本程序不支持也不绕过付费或 DRM 限制。请自行提供有权使用的本地视频文件（「本地视频」入口）进行转录。"
    if "unsupported url" in s or "unsupported" in s or "not supported" in s or "404" in s or "video unavailable" in s or "private video" in s or "removed" in s:
        return "unsupported", "该平台或该链接不受支持，或视频已删除/设为私密。请检查链接是否为单个公开视频地址（非直播间、非纯音频合集列表）。"
    if "http error 403" in s or "403" in s or "forbidden" in s or "412" in s:
        return "unsupported", "平台拒绝了下载请求（HTTP 403/412：可能触发了平台风控、需要登录验证或地区限制）。请稍后重试，或改用你已合法下载到本地的视频文件。"
    if "timed out" in s or "timeout" in s or "connection" in s or "network" in s or "getaddrinfo" in s or "errno" in s or "proxy" in s:
        return "network", "网络连接失败或超时：无法访问目标视频站点或其媒体 CDN。请检查网络/代理是否可访问该平台，或稍后点击「重试」。"
    if "no space" in s or "disk" in s or "errno 28" in s:
        return "disk", "磁盘空间不足，无法保存下载的视频文件。请清理磁盘空间或更换下载目录设置。"
    return "other", "下载/解析失败：" + (msg or "未知错误")


def build_format_selector(quality):
    """兼容 DASH 分离流（B 站等）与单文件渐进流；分离流下载后由 PyAV 无损 mux 合并为 MP4（无需 ffmpeg.exe）"""
    if quality == "audio_only":
        return "bestaudio[ext=m4a]/bestaudio/best"
    if quality == "hd_video":
        return "bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=720]+bestaudio/best[height<=720]/best"
    # 默认 low_video：480p 及以下带画面低码率流 + 音频流（DASH），找不到退回任意带音轨单文件或纯音频
    return "bestvideo[height<=480][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=480]+bestaudio/bestvideo[height<=480]+bestaudio/best[height<=480]/best"


def merge_with_pyav(video_file, audio_file, out_mp4):
    """无损封装合并：只复制原始编码 packet 到新 MP4 容器（不重编码，亚秒完成）"""
    import av

    cv = av.open(video_file)
    ca = av.open(audio_file)
    out = av.open(out_mp4, "w")

    vs_in = next((s for s in cv.streams if s.type == "video"), None)
    as_in = next((s for s in ca.streams if s.type == "audio"), None)

    vs_out = out.add_stream_from_template(template=vs_in) if vs_in is not None else None
    as_out = out.add_stream_from_template(template=as_in) if as_in is not None else None

    # 先把视频包写入（保持时间戳），再交错写入音频包
    # 为保证 mp4 交错索引良好，使用按 dts 归并的两个迭代器
    def packet_iter(container, stream, exclude_other_types):
        for pkt in container.demux(stream):
            if pkt.dts is None:
                continue
            yield pkt

    v_iter = iter(packet_iter(cv, vs_in, True)) if vs_in is not None else None
    a_iter = iter(packet_iter(ca, as_in, True)) if as_in is not None else None

    v_cur = next(v_iter, None) if v_iter else None
    a_cur = next(a_iter, None) if a_iter else None

    def pkt_sec(p):
        tb = p.time_base
        return float(p.dts * tb) if tb else 0.0

    while v_cur is not None or a_cur is not None:
        pick_v = False
        if v_cur is not None and a_cur is not None:
            pick_v = pkt_sec(v_cur) <= pkt_sec(a_cur)
        elif v_cur is not None:
            pick_v = True

        if pick_v:
            p = v_cur
            p.stream = vs_out
            try:
                out.mux(p)
            except Exception:
                pass
            v_cur = next(v_iter, None)
        else:
            p = a_cur
            p.stream = as_out
            try:
                out.mux(p)
            except Exception:
                pass
            a_cur = next(a_iter, None)

    out.close()
    cv.close()
    ca.close()
    return out_mp4


def fmt_eta(sec):
    if sec is None:
        return "估算中"
    sec = max(0, int(sec))
    m, s = divmod(sec, 60)
    h, m = divmod(m, 60)
    return f"{h}:{m:02d}:{s:02d}" if h > 0 else f"{m:02d}:{s:02d}"


def run_info(url):
    import yt_dlp

    opts = {
        "quiet": True,
        "no_warnings": True,
        "skip_download": True,
        "noplaylist": True,
        "socket_timeout": 20,
        # 不加载浏览器 cookie、不注入任何账号凭证
    }
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=False)
        if info.get("_type") == "playlist" and info.get("entries"):
            entries = [e for e in info["entries"] if e]
            if entries:
                info = entries[0]

    formats = info.get("formats") or []
    # 收集 mp4 可用清晰度去重
    heights = sorted({int(f.get("height")) for f in formats if f.get("height") and f.get("vcodec") != "none"}, reverse=True)
    options = [
        {"id": "low_video", "label": "低清省流 MP4（≤480p，带画面可联动播放，推荐）", "approx": "体积小，无需合并"},
        {"id": "audio_only", "label": "纯音频（m4a，最省磁盘空间，仅用于听文稿）", "approx": "最小"},
    ]
    if heights:
        top_h = min(1080, heights[0])
        options.append({"id": "hd_video", "label": f"较高清视频（最高约 {top_h}p，带画面）", "approx": "体积较大"})

    emit({
        "type": "video_info",
        "title": info.get("title") or info.get("fulltitle") or "在线视频",
        "duration": float(info.get("duration") or 0),
        "uploader": info.get("uploader") or info.get("channel") or "",
        "thumbnail": info.get("thumbnail") or "",
        "webpageUrl": info.get("webpage_url") or url,
        "extractor": info.get("extractor_key") or info.get("extractor") or "",
        "options": options,
        "availableHeights": heights[:8],
    })


def run_download(url, out_dir, quality):
    import yt_dlp

    os.makedirs(out_dir, exist_ok=True)
    last_emit = [0.0]

    def hook(d):
        st = d.get("status")
        if st == "downloading":
            import time
            now = time.time()
            if now - last_emit[0] < 0.5:
                return
            last_emit[0] = now
            total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            dl = d.get("downloaded_bytes") or 0
            speed = d.get("speed") or 0
            eta = d.get("eta")
            pct = (dl / total) if total > 0 else 0.0
            speed_mb = speed / (1024 * 1024) if speed else 0
            emit({
                "type": "progress",
                "percent": round(min(1.0, pct), 4),
                "downloadedMB": round(dl / (1024 * 1024), 1),
                "totalMB": round(total / (1024 * 1024), 1) if total else None,
                "speedMBps": round(speed_mb, 2),
                "speedText": f"{speed_mb:.1f} MB/s" if speed_mb >= 0.1 else (f"{int(speed/1024)} KB/s" if speed else "计算中"),
                "etaSec": int(eta) if eta is not None else None,
                "etaText": fmt_eta(eta),
            })
        elif st == "finished":
            emit({"type": "progress", "percent": 0.98, "speedText": "即将完成写入…", "etaText": "即将完成"})
        elif st == "error":
            emit({"type": "status", "stage": "error", "text": "下载过程出现错误"})

def download_single_format(url, out_dir, fmt_id, progress_scale=(0.0, 1.0), title_hint=""):
    """用单流 format_id 下载（绝不含 '+'，因此 yt-dlp 绝不会触发 ffmpeg 合并预检），返回下载的文件路径"""
    import yt_dlp

    base_opts = {
        "format": fmt_id,
        "outtmpl": os.path.join(out_dir, "%(title).80s-%(id)s-%(format_id)s.%(ext)s"),
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "continuedl": True,
        "socket_timeout": 25,
        "retries": 3,
        "fragment_retries": 3,
        "noprogress": True,
        "windowsfilenames": True,
        "restrictfilenames": False,
    }
    lo, hi = progress_scale

    def scaled_hook(d):
        if d.get("status") == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            dl = d.get("downloaded_bytes") or 0
            local_pct = (dl / total) if total > 0 else 0.0
            fake_d = dict(d)
            fake_d["downloaded_bytes"] = int(local_pct * (hi - lo) * 1000000)
            fake_d["total_bytes"] = int((hi - lo) * 1000000)
            fake_d["status"] = "downloading"
            # 重新映射百分比同时保持速度/ETA 原样
            import time as _t
            if _t.time() - scaled_hook.last_t >= 0.5:
                scaled_hook.last_t = _t.time()
                speed = d.get("speed") or 0
                eta = d.get("eta")
                emit({
                    "type": "progress",
                    "percent": round(lo + local_pct * (hi - lo), 4),
                    "downloadedMB": round(dl / 1048576, 1),
                    "totalMB": round(total / 1048576, 1) if total else None,
                    "speedText": (f"{speed/1048576:.1f} MB/s" if speed >= 104857 else f"{int(speed/1024)} KB/s") if speed else "计算中",
                    "etaText": fmt_eta(eta),
                })
        elif d.get("status") == "finished":
            emit({"type": "progress", "percent": round(hi, 3), "speedText": (title_hint or "子流下载完成") + "，准备下一步…", "etaText": "即将完成"})

    scaled_hook.last_t = 0
    opts = dict(base_opts)
    opts["progress_hooks"] = [scaled_hook]
    with yt_dlp.YoutubeDL(opts) as ydl:
        res = ydl.extract_info(url, download=True)
    # 取真实路径
    fps = []
    for rd in res.get("requested_downloads") or []:
        fp = rd.get("filepath")
        if fp and os.path.exists(fp):
            fps.append(fp)
    if not fps:
        try:
            fp = ydl.prepare_filename(res)
            if os.path.exists(fp):
                fps.append(fp)
        except Exception:
            pass
    if not fps:
        raise FileNotFoundError("子流下载后未找到文件（format_id=" + str(fmt_id) + "）")
    return fps[0]


def run_download(url, out_dir, quality):
    import yt_dlp

    os.makedirs(out_dir, exist_ok=True)
    emit({"type": "progress", "percent": 0.01, "speedText": "正在获取视频流列表…", "etaText": "解析中"})

    # 先无下载解析一次 formats，自主选择单流（避免 yt-dlp 内置合并器要求 ffmpeg）
    ydl_opts = {"quiet": True, "no_warnings": True, "skip_download": True, "noplaylist": True, "socket_timeout": 20}
    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        info = ydl.extract_info(url, download=False)
        if info.get("_type") == "playlist" and info.get("entries"):
            info = next((e for e in info["entries"] if e), info)

    formats = info.get("formats") or []
    title = info.get("title") or "在线视频"

    # 最优音频流（m4a/aac 优先）
    audio_fmts = [f for f in formats if f.get("acodec") and f.get("acodec") != "none" and f.get("vcodec") in (None, "none")]
    audio_fmts.sort(key=lambda f: ((1 if (f.get("ext") == "m4a" or "m4a" in str(f.get("url", ""))) else 0), float(f.get("abr") or 0)), reverse=True)
    best_audio_id = audio_fmts[0]["format_id"] if audio_fmts else None

    filepath = None
    merged_note = ""
    is_audio_only = False

    if quality == "audio_only" or not best_audio_id:
        # 纯音频下载
        emit({"type": "progress", "percent": 0.03, "speedText": "开始下载纯音频流（最省空间）…", "etaText": "计算中"})
        if best_audio_id:
            filepath = download_single_format(url, out_dir, best_audio_id, (0.03, 0.98), "音频下载完成")
        else:
            filepath = download_single_format(url, out_dir, "best", (0.03, 0.98), "下载完成")
        is_audio_only = True
    else:
        max_h = 720 if quality == "hd_video" else 480
        # 先找是否有「单文件含音轨」可直接下（无需合并）
        premerged = [
            f for f in formats
            if f.get("vcodec") and f.get("vcodec") != "none" and f.get("acodec") and f.get("acodec") != "none" and (f.get("height") or 9999) <= max_h
        ]
        premerged.sort(key=lambda f: (1 if f.get("ext") == "mp4" else 0, f.get("height") or 0), reverse=True)

        video_only = [
            f for f in formats
            if f.get("vcodec") and f.get("vcodec") != "none" and (not f.get("acodec") or f.get("acodec") == "none") and (f.get("height") or 0) <= max_h and f.get("ext") in ("mp4", "m4v", None)
        ]
        video_only.sort(key=lambda f: (f.get("height") or 0, float(f.get("tbr") or 0)), reverse=True)

        if premerged:
            fmt = premerged[0]
            emit({"type": "progress", "percent": 0.03, "speedText": f"开始下载单文件 {fmt.get('height')}p 视频（含音轨）…", "etaText": "计算中"})
            filepath = download_single_format(url, out_dir, fmt["format_id"], (0.03, 0.98), "视频下载完成")
        elif video_only:
            vfmt = video_only[0]
            emit({"type": "progress", "percent": 0.02, "speedText": f"第 1 步：下载画面流（{vfmt.get('height')}p，无声轨）…", "etaText": "计算中"})
            video_fp = download_single_format(url, out_dir, vfmt["format_id"], (0.02, 0.50), "画面流下载完成")
            emit({"type": "progress", "percent": 0.51, "speedText": "第 2 步：下载音轨流…", "etaText": "计算中"})
            audio_fp = download_single_format(url, out_dir, best_audio_id, (0.51, 0.96), "音轨流下载完成")

            emit({"type": "progress", "percent": 0.98, "speedText": "正在无损封装合并画面与音轨（无需 ffmpeg）…", "etaText": "即将完成"})
            out_mp4 = os.path.splitext(video_fp)[0] + "_merged.mp4"
            try:
                merge_with_pyav(video_fp, audio_fp, out_mp4)
                if os.path.exists(out_mp4) and os.path.getsize(out_mp4) > 1024:
                    filepath = out_mp4
                    # 合并成功删除分离临时流文件
                    for tf in (video_fp, audio_fp):
                        try:
                            if os.path.abspath(tf) != os.path.abspath(out_mp4) and os.path.exists(tf):
                                os.remove(tf)
                        except Exception:
                            pass
                    merged_note = "已将分离的画面与音轨无损合并为 MP4（未使用外部 ffmpeg）"
                else:
                    raise RuntimeError("合并输出文件为空")
            except Exception as me:
                merged_note = f"画面与音轨合并失败（{str(me)[:60]}），已保留音频流用于语音转录"
                filepath = audio_fp
                is_audio_only = True
        else:
            # 连视频流都没有（或纯音频站）：直接下 bestaudio / best
            emit({"type": "progress", "percent": 0.03, "speedText": "开始下载可用音频流…", "etaText": "计算中"})
            fid = best_audio_id or "best"
            filepath = download_single_format(url, out_dir, fid, (0.03, 0.98), "下载完成")
            is_audio_only = True

    sz = os.path.getsize(filepath)
    emit({"type": "done", "filePath": filepath, "fileSize": sz, "title": title, "note": merged_note, "isAudioOnly": is_audio_only})


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", choices=["info", "download"], default="info")
    parser.add_argument("--url", required=True)
    parser.add_argument("--out-dir", default="")
    parser.add_argument("--quality", default="low_video")
    args = parser.parse_args()

    if not args.url.lower().startswith(("http://", "https://")):
        emit({"type": "error", "category": "unsupported", "message": "请输入合法的 http:// 或 https:// 视频链接。"})
        sys.exit(1)

    try:
        if args.mode == "info":
            run_info(args.url)
        else:
            if not args.out_dir:
                raise ValueError("缺少下载目录参数 --out-dir")
            run_download(args.url, args.out_dir, args.quality)
    except KeyboardInterrupt:
        emit({"type": "error", "category": "cancelled", "message": "用户取消了下载"})
        sys.exit(2)
    except Exception as exc:
        msg = str(exc) or repr(exc)
        # 屏蔽异常中可能出现的 cookie 文件名等细节，提取干净错误首行
        first_line = msg.split("\n")[0].strip()
        cat, cn_msg = classify_error(first_line)
        emit({"type": "error", "category": cat, "message": cn_msg, "detail": first_line[:240]})
        sys.exit(1)


if __name__ == "__main__":
    main()
