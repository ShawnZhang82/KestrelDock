#!/usr/bin/env python3
"""
Generic 1080p Narrated Video + Soft/Hard Chinese Subtitle Encoder for KestrelDock P15 Workflow.
1. Rasterizes input PPTX -> PDF -> 1080p PNGs via headless LibreOffice + pdftoppm.
2. Auto-discovers matching slide-*.png and slide_*.mp3 tracks.
3. Parallel encodes segments with fade-in/out + zero-reencode concat + soft mov_text subtitle.
4. Optionally burns styled 1080p ASS Chinese hard subtitles onto the bottom of the video.
"""
import glob
import os
import re
import shutil
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

LEAD_PAD = 0.45
TAIL_PAD = 0.85
FADE_IN = 0.35
FADE_OUT = 0.35


def get_duration(path):
    out = subprocess.check_output([
        "ffprobe", "-v", "error", "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1", path
    ]).decode().strip()
    return float(out)


def parse_srt_time(t_str):
    h, m, rest = t_str.split(":")
    s, ms = rest.replace(".", ",").split(",")
    return int(h) * 3600 + int(m) * 60 + int(s) + int(ms) / 1000.0


def fmt_srt_time(sec):
    sec = max(0.0, sec)
    ms = int(round((sec - int(sec)) * 1000))
    total_s = int(sec)
    if ms == 1000:
        ms = 0
        total_s += 1
    return f"{total_s // 3600:02d}:{(total_s % 3600) // 60:02d}:{total_s % 60:02d},{ms:03d}"


def srt_to_ass_time(t):
    h, m, rest = t.strip().split(":")
    s, ms = rest.replace(".", ",").split(",")
    return f"{int(h)}:{m}:{s}.{int(ms) // 10:02d}"


def rasterize_pptx(pptx_path, slides_dir):
    if os.path.exists(slides_dir):
        shutil.rmtree(slides_dir)
    os.makedirs(slides_dir, exist_ok=True)
    subprocess.run([
        "soffice", "--headless", "--convert-to", "pdf", "--outdir", slides_dir, pptx_path
    ], stdin=subprocess.DEVNULL, check=True)
    pdfs = sorted(glob.glob(os.path.join(slides_dir, "*.pdf")))
    if not pdfs:
        raise RuntimeError("LibreOffice failed to produce PDF from PPTX")
    subprocess.run([
        "pdftoppm", "-png", "-r", "144", pdfs[0], os.path.join(slides_dir, "slide")
    ], stdin=subprocess.DEVNULL, check=True)
    pngs = sorted(glob.glob(os.path.join(slides_dir, "slide-*.png")))
    return pngs


def main():
    pptx_path = sys.argv[1]
    audio_dir = sys.argv[2]
    out_dir = sys.argv[3]
    burn_hardsub = (sys.argv[4].lower() == "true") if len(sys.argv) > 4 else True

    work_dir = os.path.join(out_dir, "_work")
    slides_dir = os.path.join(work_dir, "slides")
    os.makedirs(work_dir, exist_ok=True)

    pngs = rasterize_pptx(pptx_path, slides_dir)
    mp3s = sorted(glob.glob(os.path.join(audio_dir, "slide_*.mp3")))
    n = min(len(pngs), len(mp3s))
    if n == 0:
        raise RuntimeError(f"No matching slides ({len(pngs)}) / audio ({len(mp3s)}) found")

    def render_seg(idx):
        i = idx + 1
        img = pngs[idx]
        mp3 = mp3s[idx]
        raw_dur = get_duration(mp3)
        tail = TAIL_PAD + (0.6 if i == n else 0.0)
        clip_dur = raw_dur + LEAD_PAD + tail
        seg_mp4 = os.path.join(work_dir, f"seg_{i:02d}.mp4")
        fade_out_st = max(0.0, clip_dur - FADE_OUT)
        vf = (
            f"scale=1920:1080:force_original_aspect_ratio=decrease,"
            f"pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=white,"
            f"fade=t=in:st=0:d={FADE_IN:.2f},fade=t=out:st={fade_out_st:.3f}:d={FADE_OUT:.2f},"
            f"format=yuv420p"
        )
        af = f"adelay={int(LEAD_PAD*1000)}|{int(LEAD_PAD*1000)},apad=pad_dur={tail:.2f}"
        subprocess.run([
            "ffmpeg", "-nostdin", "-y", "-v", "error",
            "-loop", "1", "-framerate", "12", "-t", f"{clip_dur:.3f}", "-i", img,
            "-i", mp3, "-vf", vf, "-af", af, "-t", f"{clip_dur:.3f}",
            "-c:v", "libx264", "-preset", "ultrafast", "-tune", "stillimage", "-crf", "21",
            "-pix_fmt", "yuv420p", "-r", "12",
            "-c:a", "aac", "-b:a", "192k", "-ar", "44100", "-ac", "2",
            seg_mp4
        ], stdin=subprocess.DEVNULL, check=True)
        return i, seg_mp4

    with ThreadPoolExecutor(max_workers=2) as pool:
        segs = sorted(pool.map(render_seg, range(n)), key=lambda x: x[0])

    out_srt = os.path.join(out_dir, "subtitles.srt")
    out_soft = os.path.join(out_dir, "video_softsub.mp4")
    concat_list = os.path.join(work_dir, "seg_list.txt")

    srt_blocks = []
    srt_counter = 1
    offset = 0.0
    with open(concat_list, "w") as cf:
        for i, seg_mp4 in segs:
            cf.write(f"file '{seg_mp4}'\n")
            vtt = os.path.join(audio_dir, f"slide_{i:02d}.vtt")
            if os.path.exists(vtt):
                for blk in re.split(r"\n\s*\n", open(vtt, encoding="utf-8").read().strip()):
                    lines = [ln.strip() for ln in blk.splitlines() if ln.strip()]
                    if len(lines) >= 3 and "-->" in lines[1]:
                        st, et = [x.strip() for x in lines[1].split("-->")]
                        t0 = offset + LEAD_PAD + parse_srt_time(st)
                        t1 = offset + LEAD_PAD + parse_srt_time(et)
                        txt = " ".join(lines[2:])
                        srt_blocks.append(f"{srt_counter}\n{fmt_srt_time(t0)} --> {fmt_srt_time(t1)}\n{txt}\n")
                        srt_counter += 1
            offset += get_duration(seg_mp4)

    with open(out_srt, "w", encoding="utf-8") as f:
        f.write("\n".join(srt_blocks))

    subprocess.run([
        "ffmpeg", "-nostdin", "-y", "-v", "error",
        "-f", "concat", "-safe", "0", "-i", concat_list,
        "-i", out_srt,
        "-map", "0:v", "-map", "0:a", "-map", "1:s",
        "-c:v", "copy", "-c:a", "copy", "-c:s", "mov_text",
        "-metadata:s:s:0", "language=chi", "-metadata:s:s:0", "title=中文字幕",
        "-movflags", "+faststart", out_soft
    ], stdin=subprocess.DEVNULL, check=True)

    if burn_hardsub:
        ass_path = os.path.join(work_dir, "hardsub.ass")
        out_hard = os.path.join(out_dir, "video_hardsub.mp4")
        header = """[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080
WrapStyle: 1
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Noto Sans CJK SC,38,&H00FFFFFF,&H000000FF,&H4512151C,&H4512151C,0,0,0,0,100,100,1,0,3,12,0,2,140,140,36,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
        ass_lines = [header]
        for blk in srt_blocks:
            parts = [p.strip() for p in blk.splitlines() if p.strip()]
            if len(parts) >= 3 and "-->" in parts[1]:
                st, et = parts[1].split("-->")
                txt = re.sub(r"(?<=[\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])", "", " ".join(parts[2:]))
                ass_lines.append(f"Dialogue: 0,{srt_to_ass_time(st)},{srt_to_ass_time(et)},Default,,0,0,0,,{txt}\n")
        with open(ass_path, "w", encoding="utf-8") as af:
            af.writelines(ass_lines)

        subprocess.run([
            "ffmpeg", "-nostdin", "-y", "-v", "error",
            "-i", out_soft, "-vf", f"ass={ass_path}",
            "-map", "0:v:0", "-map", "0:a:0",
            "-c:v", "libx264", "-preset", "ultrafast", "-tune", "stillimage", "-crf", "21",
            "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart", out_hard
        ], stdin=subprocess.DEVNULL, check=True)

    shutil.rmtree(work_dir, ignore_errors=True)
    print(f"ENCODE_VIDEO_OK: slides={n} hardsub={burn_hardsub} out_dir={out_dir}")


if __name__ == "__main__":
    main()
