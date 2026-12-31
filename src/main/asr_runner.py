# -*- coding: utf-8 -*-
"""
本地语音识别 Runner v3（由 Electron 主进程以子进程方式调用）
依赖：faster-whisper（内置 PyAV 直接解码 MP4/MKV 等，无需独立 ffmpeg.exe）+ OpenCC（繁简统一）

v3 增强：
- 使用 PyAV seek + AudioResampler 按时间窗口流式解码（不将整部电影载入内存；断点续传从 start 秒直接 seek 解码，秒开）
- --language auto 支持自动检测语言（auto 时不注入中文 initial_prompt 避免干扰英文识别）
- --device auto 自动检测可用 NVIDIA CUDA（无 N 卡/无 CUDA 运行库自动回退 CPU int8 并在 info 里如实返回）
- --mode download 额外输出模型下载大小与百分比（stdout JSON Lines）
"""

import argparse
import json
import os
import sys
import threading
import time
import traceback


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


SUBJECT_PROMPTS = {
    "408": "以下是使用简体中文的计算机考研408专业课普通话录音。包含数据结构、算法、二叉树、遍历、链表、指针、栈、队列、图、哈希表、递归、查找、排序、时间复杂度、计算机组成原理、Cache、存储器、指令、CPU、操作系统、进程、线程、死锁、内存管理、文件系统、计算机网络等专业术语。",
    "数学二": "以下是使用简体中文的考研数学二高等数学与线性代数普通话课程录音。包含极限、无穷小、洛必达法则、导数、中值定理、泰勒公式、展开阶数、不定积分、定积分、微分方程、多元函数、二重积分、行列式、矩阵、向量组、线性方程组、特征值、特征向量、二次型等术语。",
    "英语二": "以下是考研英语二中文讲解录音，讲解英语词汇、词根词缀、语法、长难句分析、阅读理解、翻译与写作。",
    "期末复习": "以下是使用简体中文的大学期末复习课程普通话讲解录音。",
}

MODEL_APPROX_MB = {
    "tiny": 78, "base": 148, "small": 488, "medium": 1530, "large-v3": 3090,
}

_extract_last_emit = [0.0]


def emit_extract_progress_once(cur_t, start_sec, end_sec):
    now = time.time()
    if now - _extract_last_emit[0] >= 0.4:
        _extract_last_emit[0] = now
        span = max(0.1, end_sec - start_sec)
        pct = max(0.0, min(0.99, (cur_t - start_sec) / span))
        emit({"type": "extract_progress", "percent": round(pct, 3), "processedSec": round(cur_t, 1)})


def decode_slice_via_pyav(input_path, start_sec, end_sec):
    """用 PyAV seek 到 start 附近并解码 [start_sec, end_sec] 的 16kHz 单声道 float32 波形"""
    import av
    import numpy as np

    container = av.open(input_path)
    stream = next((s for s in container.streams if s.type == "audio"), None)
    if stream is None:
        container.close()
        raise ValueError("该文件中没有可识别的音轨（纯图片或无音频视频）")

    seek_target = max(0.0, start_sec - 4.0)
    if seek_target > 0 and stream.time_base:
        try:
            container.seek(int(seek_target / float(stream.time_base)), stream=stream, any_frame=False, backward=True)
        except Exception:
            try:
                container.seek(int(seek_target * 1_000_000))
            except Exception:
                pass

    resampler = av.AudioResampler(format="flt", layout="mono", rate=16000)
    pieces = []
    total_samples_target = int(round((end_sec - start_sec) * 16000))
    last_t = seek_target

    for frame in container.decode(stream):
        t = float(frame.time if frame.time is not None else last_t)
        try:
            arr0 = frame.to_ndarray()
            raw_samples = arr0.size
        except Exception:
            raw_samples = 1600
        sr_in = float(frame.sample_rate or 44100)
        dt = raw_samples / max(1.0, sr_in)
        if dt <= 0 or dt > 5:
            dt = t - last_t if t > last_t else 0.05
        next_t = t + dt

        if next_t <= start_sec:
            last_t = next_t
            continue
        if t >= end_sec:
            break

        rfs = resampler.resample(frame)
        for rf in rfs:
            arr = rf.to_ndarray().reshape(-1).astype(np.float32)
            sr = 16000
            r_dur = len(arr) / sr
            r_start = max(t, next_t - r_dur)
            clip_l = max(0, int(round((max(start_sec, r_start) - r_start) * sr)))
            clip_r = min(len(arr), int(round((min(end_sec, r_start + r_dur) - r_start) * sr)))
            if clip_r > clip_l:
                pieces.append(arr[clip_l:clip_r])
            emit_extract_progress_once(t, start_sec, end_sec)
        last_t = next_t
        if next_t >= end_sec:
            break

    container.close()
    wave = np.concatenate(pieces) if pieces else np.zeros(0, dtype=np.float32)
    if total_samples_target > 0 and len(wave) > total_samples_target:
        wave = wave[:total_samples_target]
    return wave


def resolve_device(device_arg):
    if device_arg == "cpu":
        return "cpu", "int8"
    cuda_ok = False
    try:
        import ctranslate2
        cnt = ctranslate2.get_cuda_device_count()
        cuda_ok = cnt > 0
    except Exception:
        cuda_ok = False
    if cuda_ok:
        return "cuda", "float16"
    return "cpu", "int8"


def clean_seg_text(t, cc):
    import re
    s = (t or "").strip()
    if cc is not None:
        try:
            s = cc.convert(s)
        except Exception:
            pass
    s = re.sub(r"(?<=[一-龥]),\s*", "，", s)
    s = re.sub(r",\s*(?=[一-龥])", "，", s)
    s = re.sub(r"(?<=[一-龥])\?(?=\s|$)", "？", s)
    return s


def dir_size_bytes(d):
    total = 0
    for root, _dirs, files in os.walk(d):
        for fn in files:
            if fn.endswith(".lock"):
                continue
            fp = os.path.join(root, fn)
            try:
                total += os.path.getsize(fp)
            except Exception:
                pass
    return total


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", default="transcribe", choices=["transcribe", "download"])
    parser.add_argument("--input", default="")
    parser.add_argument("--model", default="base")
    parser.add_argument("--model-dir", default="")
    parser.add_argument("--cache-dir", default="")
    parser.add_argument("--language", default="zh")
    parser.add_argument("--device", default="auto")
    parser.add_argument("--start", type=float, default=0.0)
    parser.add_argument("--duration", type=float, default=0.0)
    parser.add_argument("--subject", default="")
    parser.add_argument("--hf-endpoint", default="https://hf-mirror.com")
    args = parser.parse_args()

    if args.hf_endpoint:
        os.environ["HF_ENDPOINT"] = args.hf_endpoint
    os.environ["HF_HUB_DISABLE_XET"] = "1"
    os.environ.setdefault("HF_HUB_DOWNLOAD_TIMEOUT", "30")
    if args.cache_dir:
        os.makedirs(args.cache_dir, exist_ok=True)
        os.environ["HF_HOME"] = args.cache_dir

    try:
        if args.mode == "download":
            from huggingface_hub import snapshot_download

            local_dir = args.model_dir or os.path.abspath(os.path.join(args.cache_dir or ".", args.model))
            os.makedirs(local_dir, exist_ok=True)
            approx_mb = MODEL_APPROX_MB.get(args.model, 150)
            stop_flag = threading.Event()

            emit({"type": "status", "stage": "downloading_model", "text": f"正在下载 {args.model} 模型（预计约 {approx_mb}MB）…", "approxMB": approx_mb})

            def progress_watcher():
                start_b = 0
                try:
                    start_b = dir_size_bytes(local_dir)
                except Exception:
                    pass
                while not stop_flag.is_set():
                    time.sleep(2.0)
                    try:
                        cur_mb = dir_size_bytes(local_dir) / (1024 * 1024)
                        added_mb = max(0.0, cur_mb - start_b / (1024 * 1024))
                        pct = min(0.98, cur_mb / max(1, approx_mb))
                        emit({
                            "type": "download_progress",
                            "downloadedMB": round(cur_mb, 1),
                            "addedMB": round(added_mb, 1),
                            "approxMB": approx_mb,
                            "percent": round(pct, 3),
                        })
                    except Exception:
                        pass

            th = threading.Thread(target=progress_watcher, daemon=True)
            th.start()
            try:
                path = snapshot_download(
                    repo_id=f"Systran/faster-whisper-{args.model}",
                    local_dir=local_dir,
                    allow_patterns=["config.json", "model.bin", "tokenizer.json", "vocabulary.*", "preprocessor_config.json"],
                    max_workers=2,
                )
            finally:
                stop_flag.set()
            final_mb = round(dir_size_bytes(local_dir) / (1024 * 1024), 1)
            emit({"type": "download_progress", "downloadedMB": final_mb, "approxMB": approx_mb, "percent": 1.0})
            emit({"type": "model_ready", "modelDir": path, "sizeMB": final_mb})
            return

        from faster_whisper import WhisperModel
        import av

        if not args.input or not os.path.isfile(args.input):
            raise FileNotFoundError("找不到视频/音频文件：" + str(args.input))

        total_duration = 0.0
        try:
            c0 = av.open(args.input)
            if c0.duration:
                total_duration = float(c0.duration) / 1_000_000.0
            c0.close()
        except Exception:
            pass

        emit({"type": "status", "stage": "extracting", "text": "正在按时间窗口解码音轨（16kHz 单声道）…"})
        start = max(0.0, float(args.start or 0.0))
        if args.duration and float(args.duration) > 0:
            end_sec = start + float(args.duration)
            if total_duration > 0:
                end_sec = min(total_duration, end_sec)
        else:
            end_sec = total_duration if total_duration > 0 else start + 3600 * 10

        wave = decode_slice_via_pyav(args.input, start, end_sec)
        slice_duration_sec = len(wave) / 16000.0
        if slice_duration_sec < 0.3:
            raise ValueError(f"起始位置 {start:.1f}s 附近没有可识别的音频片段（文件总长 {total_duration:.1f}s）")

        model_ref = args.model
        if args.model_dir and os.path.isfile(os.path.join(args.model_dir, "model.bin")):
            model_ref = args.model_dir

        dev, ctype = resolve_device(args.device)
        emit({
            "type": "info",
            "totalDuration": round(total_duration, 1) if total_duration > 0 else round(start + slice_duration_sec, 1),
            "sliceDuration": round(slice_duration_sec, 1),
            "device": dev,
            "computeType": ctype,
        })

        emit({"type": "status", "stage": "loading_model", "text": f"正在加载 {args.model} 模型（{'GPU CUDA' if dev == 'cuda' else 'CPU 离线模式'}）…"})
        if dev == "cuda":
            model = WhisperModel(model_ref, device="cuda", compute_type="float16", download_root=args.cache_dir or None)
        else:
            model = WhisperModel(model_ref, device="cpu", compute_type="int8", cpu_threads=min(8, os.cpu_count() or 4), download_root=args.cache_dir or None)

        cc = None
        try:
            from opencc import OpenCC
            cc = OpenCC("t2s")
        except Exception:
            cc = None

        is_auto = args.language == "auto" or not args.language
        lang = None if is_auto else args.language
        initial_prompt = None if is_auto else SUBJECT_PROMPTS.get(args.subject, "")

        emit({"type": "status", "stage": "transcribing", "text": "正在识别语音文字（逐字稿实时更新）…"})
        segments, info = model.transcribe(
            wave,
            language=lang,
            beam_size=3,
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 500},
            condition_on_previous_text=False,
            initial_prompt=initial_prompt or None,
            no_speech_threshold=0.6,
        )

        detected_lang = getattr(info, "language", None) if is_auto else lang
        idx = 0
        last_percent = 0.0
        max_end = start
        for seg in segments:
            text = clean_seg_text(seg.text, cc)
            if not text:
                continue
            orig_start = round(start + float(seg.start), 2)
            orig_end = round(start + float(seg.end), 2)
            max_end = max(max_end, orig_end)
            idx += 1
            emit({"type": "segment", "index": idx, "start": orig_start, "end": orig_end, "text": text})
            pct = min(0.99, max(last_percent, float(seg.end) / max(0.1, slice_duration_sec)))
            if pct - last_percent >= 0.005 or pct >= 0.98:
                last_percent = pct
                emit({"type": "progress", "stage": "transcribing", "percent": round(pct, 4), "processedAbsSec": round(orig_end, 2)})

        emit({"type": "done", "segmentCount": idx, "processedToSec": round(max_end if idx > 0 else end_sec, 2), "language": detected_lang})

    except Exception as exc:
        emit({"type": "error", "message": str(exc) or repr(exc)})
        sys.stderr.write(traceback.format_exc() + "\n")
        sys.stderr.flush()
        sys.exit(1)


if __name__ == "__main__":
    main()
