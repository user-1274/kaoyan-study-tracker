# -*- coding: utf-8 -*-
"""
媒体元数据与缩略图探测工具（仅依赖 PyAV，随 faster-whisper 一起安装，无需 ffmpeg.exe 或 Pillow）
用法：
  python media_probe.py --input-json task.json
  task.json: { "files": ["path1.mp4", ...], "thumbDir": "C:/cache/thumbs", "makeThumbs": true, "mode": "probe" | "transcode" }

stdout 逐行输出 JSON Lines：
  {"path": "...", "ok": true, "duration": 123.4, "codec": "h264", "width": 1920, "height": 1080, "thumbPath": "..."}
  或 {"path": "...", "ok": false, "error": "..."}
transcode 模式（生成可播放预览 MP4，用于 HEVC/MKV/FLV 等在浏览器中播不了的视频）：
  task.json: { "input": "...", "output": "...", "maxWidth": 960 }
  输出进度 {"type":"progress","percent":0.42} 与 {"type":"done","output":"..."}
"""

import json
import os
import sys


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def probe_one(path, thumb_dir="", make_thumbs=False, thumb_index=0):
    import av

    st = os.stat(path)
    size = st.st_size
    mtime_ms = int(st.st_mtime * 1000)
    c = av.open(path)
    duration = 0.0
    if c.duration:
        duration = float(c.duration) / 1_000_000.0
    vcodec = ""
    width = 0
    height = 0
    vstream = next((s for s in c.streams if s.type == "video"), None)
    astream = next((s for s in c.streams if s.type == "audio"), None)
    if vstream:
        vcodec = vstream.codec_context.name or ""
        width = int(vstream.width or 0)
        height = int(vstream.height or 0)
    elif astream:
        vcodec = "audio:" + (astream.codec_context.name or "")

    thumb_path = ""
    thumb_error = ""
    if make_thumbs and thumb_dir:
        try:
            os.makedirs(thumb_dir, exist_ok=True)
            thumb_path = os.path.join(thumb_dir, f"thumb_{thumb_index}.jpg")
            if vstream:
                try:
                    target_us = int(min(duration * 0.1, 30.0) * 1_000_000)
                    if target_us > 0:
                        c.seek(target_us)
                except Exception:
                    pass
                import hashlib
                from fractions import Fraction
                # 文件唯一命名避免同批次 thumb_0 覆盖
                h = hashlib.md5(path.encode("utf-8")).hexdigest()[:12]
                thumb_path = os.path.join(thumb_dir, f"thumb_{h}.jpg")
                saved = False
                for frame in c.decode(vstream):
                    tw = 320
                    th = max(2, int(round((frame.height / max(1, frame.width)) * tw)))
                    if th % 2:
                        th -= 1
                    if th <= 0:
                        th = 180
                    fr = frame.reformat(width=tw, height=th, format="yuvj420p")
                    ctx = av.CodecContext.create("mjpeg", "w")
                    ctx.width = tw
                    ctx.height = th
                    ctx.pix_fmt = "yuvj420p"
                    ctx.time_base = Fraction(1, 25)
                    fr.pts = 0
                    fr.time_base = Fraction(1, 25)
                    pkts = list(ctx.encode(fr)) + list(ctx.encode(None))
                    data = b"".join(bytes(p) for p in pkts)
                    if data and data[:2] == b"\xff\xd8":
                        with open(thumb_path, "wb") as f:
                            f.write(data)
                        saved = True
                        break
                if not saved:
                    thumb_path = ""
                    thumb_error = "未能从视频中解码出有效缩略图帧"
            else:
                thumb_path = ""
        except Exception as e:
            thumb_path = ""
            thumb_error = str(e)

    c.close()
    return {
        "path": path,
        "ok": True,
        "duration": round(duration, 2),
        "codec": vcodec,
        "width": width,
        "height": height,
        "size": size,
        "mtimeMs": mtime_ms,
        "thumbPath": thumb_path,
        "thumbError": thumb_error,
    }


def transcode_preview(input_path, output_path, max_width=960):
    import av
    from fractions import Fraction

    total_dur = 0.0
    c0 = av.open(input_path)
    if c0.duration:
        total_dur = float(c0.duration) / 1_000_000.0
    c0.close()

    os.makedirs(os.path.dirname(output_path), exist_ok=True)
    inp = av.open(input_path)
    out = av.open(output_path, "w")
    vs_in = next((s for s in inp.streams if s.type == "video"), None)
    as_in = next((s for s in inp.streams if s.type == "audio"), None)
    if vs_in is None and as_in is None:
        raise RuntimeError("文件中找不到可解码的视频或音频流")

    vs_out = None
    fps = 20
    if vs_in is not None:
        try:
            if vs_in.average_rate:
                fps = max(5, min(30, int(round(float(vs_in.average_rate)))))
        except Exception:
            fps = 20
        vs_out = out.add_stream("mpeg4", rate=fps)
        vs_out.width = min(max_width, int(vs_in.width or max_width))
        if vs_out.width % 2:
            vs_out.width -= 1
        ratio = vs_out.width / max(1, int(vs_in.width or vs_out.width))
        h = int(int(vs_in.height or 540) * ratio)
        vs_out.height = h if h % 2 == 0 else h - 1
        if vs_out.height <= 0:
            vs_out.height = 360
        vs_out.pix_fmt = "yuv420p"
        try:
            vs_out.options = {"qscale": "6"}
        except Exception:
            pass

    as_out = out.add_stream("aac", rate=16000) if as_in is not None else None
    resampler = av.AudioResampler(format="fltp", layout="mono", rate=16000) if as_out is not None else None

    v_pts = 0
    a_pts = 0
    last_pct = -1

    streams = tuple(s for s in [vs_in, as_in] if s is not None)
    for packet in inp.demux(*streams):
        for frame in packet.decode():
            if isinstance(frame, av.VideoFrame) and vs_out is not None:
                f = frame.reformat(width=vs_out.width, height=vs_out.height, format="yuv420p")
                f.pts = v_pts
                f.time_base = Fraction(1, fps)
                v_pts += 1
                for p in vs_out.encode(f):
                    out.mux(p)
            elif isinstance(frame, av.AudioFrame) and as_out is not None and resampler is not None:
                for rf in resampler.resample(frame):
                    rf.pts = a_pts
                    rf.time_base = Fraction(1, 16000)
                    a_pts += rf.samples
                    for p in as_out.encode(rf):
                        out.mux(p)
            t = float(frame.time or 0)
            if total_dur > 0:
                pct = min(99, int((t / total_dur) * 100))
                if pct >= last_pct + 4:
                    last_pct = pct
                    emit({"type": "progress", "percent": round(t / total_dur, 3)})

    if resampler is not None:
        for rf in resampler.resample(None):
            rf.pts = a_pts
            rf.time_base = Fraction(1, 16000)
            a_pts += rf.samples
            for p in as_out.encode(rf):
                out.mux(p)
    if vs_out is not None:
        for p in vs_out.encode(None):
            out.mux(p)
    if as_out is not None:
        for p in as_out.encode(None):
            out.mux(p)
    out.close()
    inp.close()
    emit({"type": "done", "output": output_path, "duration": round(v_pts / max(1, fps), 2)})


def main():
    import argparse

    parser = argparse.ArgumentParser()
    parser.add_argument("--input-json", required=True)
    args = parser.parse_args()

    with open(args.input_json, "r", encoding="utf-8") as f:
        cfg = json.load(f)

    mode = cfg.get("mode", "probe")
    if mode == "transcode":
        try:
            transcode_preview(cfg["input"], cfg["output"], int(cfg.get("maxWidth", 960)))
        except Exception as e:
            emit({"type": "error", "message": str(e)})
            sys.exit(1)
        return

    thumb_dir = cfg.get("thumbDir", "")
    make_thumbs = bool(cfg.get("makeThumbs", True))
    files = cfg.get("files") or []
    for i, fp in enumerate(files):
        try:
            emit(probe_one(fp, thumb_dir, make_thumbs, i))
        except Exception as e:
            emit({"path": fp, "ok": False, "error": str(e) or repr(e)})


if __name__ == "__main__":
    main()
