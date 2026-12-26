#!/usr/bin/env python3
"""Deterministic post-encode technical QA validator using ffprobe.

Checks file existence, non-zero sizes, 1920x1080 video stream, audio stream presence,
audio/video duration parity, and SRT timestamp syntax. Outputs structured JSON
with standard `verificationResult` consumable by P15 `quality_gate`.
"""
import hashlib
import json
import os
import re
import subprocess
import sys

SRT_TS_RE = re.compile(r"\d{2}:\d{2}:\d{2},\d{3}\s*-->\s*\d{2}:\d{2}:\d{2},\d{3}")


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


def probe_media(path: str) -> dict:
    proc = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-show_entries",
            "stream=codec_type,codec_name,width,height,duration:format=duration,size",
            "-of",
            "json",
            path,
        ],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.strip() or f"ffprobe exit {proc.returncode}")
    return json.loads(proc.stdout)


def main() -> int:
    args = load_args()
    issues: list[str] = []
    checks: dict[str, bool] = {}

    video_path = args.get("softsub_mp4") or args.get("hardsub_mp4") or ""
    srt_path = args.get("subtitles_srt") or ""
    pptx_path = args.get("pptx_artifact") or ""

    if not video_path or not os.path.isfile(video_path) or os.path.getsize(video_path) == 0:
        checks["video_exists"] = False
        issues.append(f"video file missing or empty: {video_path}")
    else:
        checks["video_exists"] = True
        try:
            meta = probe_media(video_path)
            streams = meta.get("streams") or []
            v_streams = [s for s in streams if s.get("codec_type") == "video"]
            a_streams = [s for s in streams if s.get("codec_type") == "audio"]
            checks["has_video_stream"] = len(v_streams) > 0
            checks["has_audio_stream"] = len(a_streams) > 0
            if not v_streams:
                issues.append("missing video stream")
            else:
                w = int(v_streams[0].get("width") or 0)
                h = int(v_streams[0].get("height") or 0)
                checks["resolution_1080p"] = (w == 1920 and h == 1080)
                if not checks["resolution_1080p"]:
                    issues.append(f"unexpected resolution {w}x{h}, expected 1920x1080")
            if not a_streams:
                issues.append("missing audio stream")
            if v_streams and a_streams:
                vd = float(v_streams[0].get("duration") or meta.get("format", {}).get("duration") or 0)
                ad = float(a_streams[0].get("duration") or vd)
                diff = abs(vd - ad)
                checks["av_duration_sync"] = diff <= 1.5
                if diff > 1.5:
                    issues.append(f"audio/video duration drift {diff:.2f}s exceeds 1.5s")
        except Exception as exc:  # noqa: BLE001
            checks["ffprobe_ok"] = False
            issues.append(f"ffprobe failed: {exc}")

    if pptx_path:
        ok_pptx = os.path.isfile(pptx_path) and os.path.getsize(pptx_path) > 0
        checks["pptx_exists"] = ok_pptx
        if not ok_pptx:
            issues.append(f"pptx file missing or empty: {pptx_path}")

    if srt_path:
        if not os.path.isfile(srt_path) or os.path.getsize(srt_path) == 0:
            checks["srt_valid"] = False
            issues.append(f"srt file missing or empty: {srt_path}")
        else:
            with open(srt_path, "r", encoding="utf-8", errors="replace") as fh:
                content = fh.read()
            ok_srt = bool(SRT_TS_RE.search(content))
            checks["srt_valid"] = ok_srt
            if not ok_srt:
                issues.append("srt file does not contain valid SRT timestamps")

    accepted = len(issues) == 0
    digest = hashlib.sha256(
        json.dumps({"accepted": accepted, "checks": checks, "issues": issues}, sort_keys=True).encode("utf-8")
    ).hexdigest()

    result = {
        "ok": accepted,
        "checks": checks,
        "issues": issues,
        "verificationResult": {
            "accepted": accepted,
            "decisionHash": digest,
            "validator": "media_qa_check",
            "failedChecks": [k for k, v in checks.items() if not v],
            "reasons": issues,
        },
        "summary": (
            f"Media QA passed ({sum(1 for v in checks.values() if v)}/{len(checks)} checks)."
            if accepted
            else f"Media QA failed with {len(issues)} issue(s): {'; '.join(issues[:3])}"
        ),
    }
    print(json.dumps(result, ensure_ascii=False))
    return 0 if accepted else 1


if __name__ == "__main__":
    raise SystemExit(main())
