#!/usr/bin/env python3
"""Burns SRT/ASS subtitles onto a 1080p MP4 using ffmpeg when approved by the reviewer.

Reads JSON args from KDK_TOOL_ARGS or stdin:
  - softsub_mp4: path to source MP4
  - subtitles_srt: path to SRT/ASS subtitle file
  - output_mp4 (optional): destination path (defaults inside KDK_ARTIFACTS_DIR)
"""
import json
import os
import subprocess
import sys


def load_args() -> dict:
    raw = os.environ.get("KDK_TOOL_ARGS", "").strip()
    if not raw and not sys.stdin.isatty():
        raw = sys.stdin.read().strip()
    if not raw:
        return {}
    try:
        data = json.loads(raw)
        return data if isinstance(data, dict) else {}
    except json.JSONDecodeError:
        return {}


def main() -> int:
    args = load_args()
    src_mp4 = str(args.get("softsub_mp4") or "").strip()
    sub_file = str(args.get("subtitles_srt") or "").strip()
    artifacts_dir = os.environ.get("KDK_ARTIFACTS_DIR") or os.getcwd()
    os.makedirs(artifacts_dir, exist_ok=True)
    out_mp4 = str(args.get("output_mp4") or os.path.join(artifacts_dir, "final-hardsub-1080p.mp4")).strip()

    if not src_mp4 or not os.path.isfile(src_mp4):
        print(json.dumps({"ok": False, "error": f"source video not found: {src_mp4}"}))
        return 1
    if not sub_file or not os.path.isfile(sub_file):
        print(json.dumps({"ok": False, "error": f"subtitle file not found: {sub_file}"}))
        return 1

    # Escape path characters for ffmpeg subtitles filter
    escaped_sub = sub_file.replace("\\", "/").replace(":", "\\:").replace("'", "\\'")
    vf = f"subtitles='{escaped_sub}'" if not sub_file.lower().endswith(".ass") else f"ass='{escaped_sub}'"
    proc = subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-y",
            "-i",
            src_mp4,
            "-vf",
            vf,
            "-c:v",
            "libx264",
            "-preset",
            "medium",
            "-crf",
            "20",
            "-c:a",
            "copy",
            "-movflags",
            "+faststart",
            out_mp4,
        ],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=270,
        check=False,
    )
    if proc.returncode != 0:
        print(json.dumps({"ok": False, "error": proc.stderr[-500:]}))
        return 1

    print(
        json.dumps(
            {
                "ok": True,
                "hardsub_mp4": out_mp4,
                "summary": f"Burned hard subtitles into {os.path.basename(out_mp4)} ({os.path.getsize(out_mp4)} bytes).",
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
