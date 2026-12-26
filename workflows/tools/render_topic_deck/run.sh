#!/usr/bin/env bash
set -euo pipefail
PIPE_DIR="$HOME/.kestreldock/pipelines/topic-video"
VENV_PY="$PIPE_DIR/.venv/bin/python"
if [ ! -x "$VENV_PY" ]; then VENV_PY="/tmp/kdk-ppt-venv/bin/python"; fi
CHARTS_DIR="$KDK_ARTIFACTS_DIR/_charts"
mkdir -p "$CHARTS_DIR" "$KDK_ARTIFACTS_DIR"

SPEC_PATH=$(python3 -c 'import os,json; raw=os.environ.get("KDK_TOOL_ARGS") or os.environ.get("KDK_TOOL_ARGS_JSON") or "{}"; a=json.loads(raw); print(str(a.get("spec_path") or "").strip())')
if [ -z "$SPEC_PATH" ] || [ ! -f "$SPEC_PATH" ]; then
  echo "{\"ok\": false, \"error\": \"Missing or invalid spec_path: '$SPEC_PATH' (refusing stale workspace fallback)\"}"
  exit 1
fi
OUT_PPTX="$KDK_ARTIFACTS_DIR/presentation.pptx"

"$VENV_PY" "$PIPE_DIR/render_deck.py" "$SPEC_PATH" "$OUT_PPTX" "$CHARTS_DIR" </dev/null >&2
SIZE=$(wc -c < "$OUT_PPTX" | tr -d ' ')
python3 -c 'import json,sys; p=sys.argv[1]; sz=int(sys.argv[2]); print(json.dumps({"ok": True, "pptx_artifact": p, "summary": f"Rendered PPTX deck ({sz} bytes): {p}"}, ensure_ascii=False))' "$OUT_PPTX" "$SIZE"
