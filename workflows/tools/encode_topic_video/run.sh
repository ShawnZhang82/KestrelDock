#!/usr/bin/env bash
set -euo pipefail
PIPE_DIR="$HOME/.kestreldock/pipelines/topic-video"
VENV_PY="$PIPE_DIR/.venv/bin/python"
if [ ! -x "$VENV_PY" ]; then VENV_PY="/tmp/kdk-ppt-venv/bin/python"; fi
mkdir -p "$KDK_ARTIFACTS_DIR"

PPTX_PATH=$(python3 -c 'import os,json; raw=os.environ.get("KDK_TOOL_ARGS") or os.environ.get("KDK_TOOL_ARGS_JSON") or "{}"; a=json.loads(raw); print(str(a.get("pptx_artifact") or a.get("pptx_path") or "").strip())')
AUDIO_DIR=$(python3 -c 'import os,json; raw=os.environ.get("KDK_TOOL_ARGS") or os.environ.get("KDK_TOOL_ARGS_JSON") or "{}"; a=json.loads(raw); print(str(a.get("audio_dir") or "").strip())')
BURN_HARDSUB=$(python3 -c 'import os,json; raw=os.environ.get("KDK_TOOL_ARGS") or os.environ.get("KDK_TOOL_ARGS_JSON") or "{}"; a=json.loads(raw); print(str(a.get("burn_hardsub", False)).lower())')

if [ -z "$PPTX_PATH" ] || [ ! -f "$PPTX_PATH" ]; then
  echo "{\"ok\": false, \"error\": \"Missing or invalid pptx_artifact: '$PPTX_PATH' (refusing stale workspace fallback)\"}"
  exit 1
fi
if [ -z "$AUDIO_DIR" ] || [ ! -d "$AUDIO_DIR" ]; then
  echo "{\"ok\": false, \"error\": \"Missing or invalid audio_dir: '$AUDIO_DIR' (refusing stale workspace fallback)\"}"
  exit 1
fi

"$VENV_PY" "$PIPE_DIR/encode_video.py" "$PPTX_PATH" "$AUDIO_DIR" "$KDK_ARTIFACTS_DIR" "$BURN_HARDSUB" </dev/null >&2
OUT_SOFT="$KDK_ARTIFACTS_DIR/video_softsub.mp4"
OUT_SRT="$KDK_ARTIFACTS_DIR/subtitles.srt"
SZ=$(wc -c < "$OUT_SOFT" | tr -d ' ')
python3 -c 'import json,sys; mp4,srt,sz=sys.argv[1],sys.argv[2],int(sys.argv[3]); print(json.dumps({"ok": True, "softsub_mp4": mp4, "subtitles_srt": srt, "summary": f"Encoded soft-sub 1080p MP4 ({sz} bytes) and SRT subtitles."}, ensure_ascii=False))' "$OUT_SOFT" "$OUT_SRT" "$SZ"
