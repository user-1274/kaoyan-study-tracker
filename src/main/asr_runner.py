# -*- coding: utf-8 -*-
"""
本地语音识别 Runner（由 Electron 主进程以子进程方式调用）
依赖：faster-whisper（自带 PyAV，可直接解码 MP4/MKV/WAV/MP3 等，无需单独安装 ffmpeg）

协议：stdout 逐行输出 UTF-8 JSON（JSON Lines），方便 Node 主进程实时解析进度与逐字稿：
  {"type": "status", "stage": "...", "text": "..."}
  {"type": "info", "totalDuration": 秒, "sliceDuration": 秒}
  {"type": "progress", "stage": "transcribing", "percent": 0~1}
  {"type": "segment", "index": 序号, "start": 秒, "end": 秒, "text": "..."}
  {"type": "done", "segmentCount": N}
  {"type": "error", "message": "..."}  -> 并以退出码 1 结束

隐私说明：本地推理完全离线进行；只有下载模型文件时才访问模型镜像站。
"""

import argparse
import json
import os
import sys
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


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", default="transcribe", choices=["transcribe", "download"])
    parser.add_argument("--input", default="", help="视频或音频文件路径")
    parser.add_argument("--model", default="base", help="tiny / base / small / medium 或本地模型目录")
    parser.add_argument("--model-dir", default="", help="本地模型存放目录（snapshot_download local_dir）")
    parser.add_argument("--cache-dir", default="", help="HuggingFace 缓存目录")
    parser.add_argument("--language", default="zh")
    parser.add_argument("--start", type=float, default=0.0, help="起始秒数")
    parser.add_argument("--duration", type=float, default=0.0, help="截取时长秒数，0 表示到最后")
    parser.add_argument("--subject", default="", help="科目（用于术语提示词）")
    parser.add_argument("--hf-endpoint", default="https://hf-mirror.com")
    args = parser.parse_args()

    # 关键：必须在 import faster_whisper / huggingface_hub 之前设置环境变量
    if args.hf_endpoint:
        os.environ["HF_ENDPOINT"] = args.hf_endpoint
    # 禁用 hf_xet CAS 客户端，走标准 HTTP 下载，避免代理网络下 xet 桥接失败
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
            emit({"type": "status", "stage": "downloading_model", "text": f"正在从镜像站下载 {args.model} 语音识别模型文件（请勿关闭）…"})
            path = snapshot_download(
                repo_id=f"Systran/faster-whisper-{args.model}",
                local_dir=local_dir,
                allow_patterns=["config.json", "model.bin", "tokenizer.json", "vocabulary.*", "preprocessor_config.json"],
                max_workers=2,
            )
            emit({"type": "model_ready", "modelDir": path})
            return

        # transcribe 模式
        from faster_whisper import WhisperModel
        from faster_whisper.audio import decode_audio
        import av

        if not args.input or not os.path.isfile(args.input):
            raise FileNotFoundError("找不到视频/音频文件：" + str(args.input))

        # 读取原始媒体总时长（秒）
        total_duration = 0.0
        try:
            container = av.open(args.input)
            if container.duration:
                total_duration = float(container.duration) / 1_000_000.0
            else:
                audio_stream = next((s for s in container.streams if s.type == "audio"), None)
                if audio_stream and audio_stream.duration and audio_stream.time_base:
                    total_duration = float(audio_stream.duration * audio_stream.time_base)
            container.close()
        except Exception:
            total_duration = 0.0

        emit({"type": "status", "stage": "extracting", "text": "正在解码视频音轨为 16kHz 音频…"})
        audio = decode_audio(args.input, sampling_rate=16000)
        audio_total_sec = len(audio) / 16000.0
        if total_duration <= 0:
            total_duration = audio_total_sec

        start = max(0.0, float(args.start or 0.0))
        if start >= audio_total_sec:
            raise ValueError(f"起始时间 {start:.0f} 秒超出了视频总时长 {audio_total_sec:.0f} 秒")

        if args.duration and float(args.duration) > 0:
            end_sec = min(audio_total_sec, start + float(args.duration))
        else:
            end_sec = audio_total_sec
        slice_wave = audio[int(start * 16000): int(end_sec * 16000)]
        slice_duration_sec = max(0.001, len(slice_wave) / 16000.0)
        emit({"type": "info", "totalDuration": round(total_duration, 1), "sliceDuration": round(slice_duration_sec, 1)})

        # 解析本地模型目录（若已下载到指定目录则离线加载，不再联网）
        model_ref = args.model
        if args.model_dir and os.path.isfile(os.path.join(args.model_dir, "model.bin")):
            model_ref = args.model_dir

        emit({"type": "status", "stage": "loading_model", "text": f"正在加载 {args.model} 语音识别模型（本地 CPU 离线计算）…"})
        model = WhisperModel(
            model_ref,
            device="cpu",
            compute_type="int8",
            cpu_threads=min(8, os.cpu_count() or 4),
            download_root=args.cache_dir or None,
        )

        emit({"type": "status", "stage": "transcribing", "text": "正在识别语音文字（下方逐字稿实时更新）…"})
        # 繁体统一转简体（OpenCC，纯本地），失败不影响转写
        cc = None
        try:
            from opencc import OpenCC
            cc = OpenCC("t2s")
        except Exception:
            cc = None

        def clean_seg_text(t):
            s = (t or "").strip()
            if cc is not None:
                try:
                    s = cc.convert(s)
                except Exception:
                    pass
            # 中文字符之间的英文逗号转为中文逗号（不影响小数/坐标数字）
            import re
            s = re.sub(r"(?<=[一-龥]),\s*", "，", s)
            s = re.sub(r",\s*(?=[一-龥])", "，", s)
            s = re.sub(r"(?<=[一-龥])\?(?=\s|$)", "？", s)
            return s
        initial_prompt = SUBJECT_PROMPTS.get(args.subject, "")
        # 英语二课程若主要讲英文，auto 检测交给 Whisper；其余默认中文（中英混合 whisper 同样支持）
        lang = None if args.language == "auto" else (args.language or "zh")
        segments, _info = model.transcribe(
            slice_wave,
            language=lang,
            beam_size=3,
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 500},
            condition_on_previous_text=False,
            initial_prompt=initial_prompt or None,
            no_speech_threshold=0.6,
        )

        idx = 0
        last_percent = 0.0
        for seg in segments:
            text = clean_seg_text(seg.text)
            if not text:
                continue
            orig_start = round(start + float(seg.start), 2)
            orig_end = round(start + float(seg.end), 2)
            idx += 1
            emit({"type": "segment", "index": idx, "start": orig_start, "end": orig_end, "text": text})
            pct = min(0.98, max(last_percent, float(seg.end) / slice_duration_sec))
            if pct - last_percent >= 0.005 or pct >= 0.98:
                last_percent = pct
                emit({"type": "progress", "stage": "transcribing", "percent": round(pct, 4)})

        emit({"type": "done", "segmentCount": idx})

    except Exception as exc:
        emit({"type": "error", "message": str(exc) or repr(exc)})
        sys.stderr.write(traceback.format_exc() + "\n")
        sys.stderr.flush()
        sys.exit(1)


if __name__ == "__main__":
    main()
