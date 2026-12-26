#!/usr/bin/env bash
set -euo pipefail
PIPE_DIR="$HOME/.kestreldock/pipelines/topic-video"
VENV_PY="$PIPE_DIR/.venv/bin/python"
if [ ! -x "$VENV_PY" ]; then VENV_PY="/tmp/kdk-ppt-venv/bin/python"; fi
AUDIO_DIR="$KDK_ARTIFACTS_DIR/audio"
mkdir -p "$AUDIO_DIR" "$KDK_ARTIFACTS_DIR"

SPEC_PATH=$(python3 -c 'import os,json; raw=os.environ.get("KDK_TOOL_ARGS") or os.environ.get("KDK_TOOL_ARGS_JSON") or "{}"; a=json.loads(raw); print(str(a.get("spec_path") or "").strip())')
VOICE=$(python3 -c 'import os,json; raw=os.environ.get("KDK_TOOL_ARGS") or os.environ.get("KDK_TOOL_ARGS_JSON") or "{}"; a=json.loads(raw); print(str(a.get("voice") or "zh-CN-YunxiNeural").strip())')
RATE=$(python3 -c 'import os,json; raw=os.environ.get("KDK_TOOL_ARGS") or os.environ.get("KDK_TOOL_ARGS_JSON") or "{}"; a=json.loads(raw); print(str(a.get("rate") or "+5%").strip())')
if [ -z "$SPEC_PATH" ] || [ ! -f "$SPEC_PATH" ]; then
  echo "{\"ok\": false, \"error\": \"Missing or invalid spec_path for TTS: '$SPEC_PATH'\"}"
  exit 1
fi

"$VENV_PY" "$PIPE_DIR/synth_tts.py" "$SPEC_PATH" "$AUDIO_DIR" "$VOICE" "$RATE" </dev/null >&2
COUNT=$(ls -1 "$AUDIO_DIR"/slide_*.mp3 2>/dev/null | wc -l | tr -d ' ')
FIRST_VTT="$AUDIO_DIR/slide_01.vtt"
python3 -c 'import json,sys; d,s,v,c=sys.argv[1],sys.argv[2],sys.argv[3],int(sys.argv[4]); print(json.dumps({"ok": c > 0, "audio_dir": d, "subtitles_srt": s, "summary": f"Synthesized {c} slide voiceover track(s) with {v}."}, ensure_ascii=False))' "$AUDIO_DIR" "$FIRST_VTT" "$VOICE" "$COUNT"
