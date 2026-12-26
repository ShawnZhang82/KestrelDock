#!/usr/bin/env python3
"""
Deterministic PPTX visual & structural quality gate for topic-to-narrated-video workflows.
Verifies:
  1. PPTX exists & file size > 25 KB
  2. Slide count matches expected_slide_count (if provided) and >= 2
  3. Topic keyword alignment (blocks stale deck_spec regression)
  4. Visual richness: >= 75% of slides contain embedded pictures/charts/diagrams or tables
  5. Speaker notes present on every slide
  6. Rasterizes PPTX -> PDF -> PNGs via soffice + pdftoppm, checks non-blank ink coverage,
     and outputs slides_preview_grid.png as a run artifact for human/VLM inspection.
"""
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile


def load_args():
    raw = os.environ.get("KDK_TOOL_ARGS") or os.environ.get("KDK_TOOL_ARGS_JSON") or ""
    if not raw and not sys.stdin.isatty():
        raw = sys.stdin.read()
    raw = raw.strip()
    if not raw:
        return {}
    try:
        data = json.loads(raw)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def main():
    # Ensure we run with the topic-video venv python (which has python-pptx, PIL, numpy)
    venv_py = os.path.expanduser("~/.kestreldock/pipelines/topic-video/.venv/bin/python")
    if os.path.exists(venv_py) and os.path.realpath(sys.executable) != os.path.realpath(venv_py):
        child_env = os.environ.copy()
        if not child_env.get("KDK_TOOL_ARGS") and not child_env.get("KDK_TOOL_ARGS_JSON") and not sys.stdin.isatty():
            child_env["KDK_TOOL_ARGS"] = sys.stdin.read()
        res = subprocess.run([venv_py, __file__], env=child_env, stdin=subprocess.DEVNULL, capture_output=False)
        return res.returncode

    import numpy as np
    from PIL import Image
    from pptx import Presentation
    from pptx.enum.shapes import MSO_SHAPE_TYPE

    args = load_args()
    pptx_path = str(args.get("pptx_artifact") or "").strip()
    expected_slides = args.get("expected_slide_count")
    expected_topic = str(args.get("expected_topic") or "").strip()
    artifacts_dir = os.environ.get("KDK_ARTIFACTS_DIR") or "/tmp"
    os.makedirs(artifacts_dir, exist_ok=True)

    checks = {}
    issues = []

    if not pptx_path or not os.path.isfile(pptx_path):
        issues.append(f"pptx_artifact not found: {pptx_path}")
        checks["pptx_exists"] = False
        return _emit(checks, issues, None, 0)

    size_bytes = os.path.getsize(pptx_path)
    checks["pptx_exists"] = True
    checks["file_size_healthy"] = size_bytes >= 25000
    if not checks["file_size_healthy"]:
        issues.append(f"PPTX file too small ({size_bytes} bytes < 25000); likely missing charts/diagrams")

    prs = Presentation(pptx_path)
    slide_count = len(prs.slides)
    checks["slide_count_valid"] = slide_count >= 2
    if expected_slides is not None:
        try:
            exp_n = int(expected_slides)
            if slide_count != exp_n:
                checks["slide_count_valid"] = False
                issues.append(f"Slide count mismatch: rendered {slide_count}, expected {exp_n}")
        except Exception:
            pass

    visual_slides = 0
    notes_present = 0
    all_text_parts = []
    for idx, slide in enumerate(prs.slides, start=1):
        has_pic_or_table = False
        for sh in slide.shapes:
            if sh.shape_type in (MSO_SHAPE_TYPE.PICTURE, MSO_SHAPE_TYPE.TABLE, MSO_SHAPE_TYPE.CHART):
                has_pic_or_table = True
            if getattr(sh, "has_table", False):
                has_pic_or_table = True
            if getattr(sh, "has_text_frame", False):
                all_text_parts.append(sh.text_frame.text)
        if has_pic_or_table:
            visual_slides += 1
        note_txt = ""
        if slide.has_notes_slide and slide.notes_slide.notes_text_frame:
            note_txt = slide.notes_slide.notes_text_frame.text.strip()
        if note_txt:
            notes_present += 1

    min_visual = max(1, math.ceil(slide_count * 0.75))
    checks["has_visuals"] = visual_slides >= min_visual
    if not checks["has_visuals"]:
        issues.append(f"Too few slides have charts/diagrams/tables ({visual_slides}/{slide_count}, need >= {min_visual})")

    checks["has_speaker_notes"] = notes_present == slide_count
    if not checks["has_speaker_notes"]:
        issues.append(f"Missing speaker notes on {slide_count - notes_present}/{slide_count} slide(s)")

    all_text = " ".join(all_text_parts).lower()
    if expected_topic:
        tokens = [t.lower() for t in re.findall(r"[A-Za-z0-9]{3,}|[\u4e00-\u9fff]{2,}", expected_topic)]
        matched = [t for t in tokens if t in all_text]
        checks["topic_aligned"] = len(matched) >= 1 if tokens else True
        if not checks["topic_aligned"]:
            issues.append(f"PPTX text does not match expected topic '{expected_topic}' (possible stale deck_spec.json)")
    else:
        checks["topic_aligned"] = True

    # Rasterize to PNGs via soffice + pdftoppm & verify visual ink density + stitch preview grid
    preview_grid_path = None
    tmpdir = tempfile.mkdtemp(prefix="kdk_ppt_qa_")
    try:
        subprocess.run(
            ["soffice", "--headless", "--convert-to", "pdf", "--outdir", tmpdir, pptx_path],
            check=True, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60,
        )
        pdf_files = [f for f in os.listdir(tmpdir) if f.endswith(".pdf")]
        if not pdf_files:
            checks["rasterized_ok"] = False
            issues.append("LibreOffice did not produce a PDF for visual inspection")
        else:
            pdf_path = os.path.join(tmpdir, pdf_files[0])
            subprocess.run(
                ["pdftoppm", "-png", "-r", "120", pdf_path, os.path.join(tmpdir, "slide")],
                check=True, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60,
            )
            pngs = sorted([os.path.join(tmpdir, f) for f in os.listdir(tmpdir) if f.endswith(".png")])
            checks["rasterized_ok"] = len(pngs) == slide_count
            if not checks["rasterized_ok"]:
                issues.append(f"Rasterized PNG count ({len(pngs)}) != slide count ({slide_count})")

            blank_slides = []
            imgs = []
            for p_idx, p in enumerate(pngs, start=1):
                im = Image.open(p).convert("RGB")
                imgs.append(im)
                arr = np.asarray(im, dtype=np.int16)
                # Compare against top-left background color
                bg = arr[5, 5]
                diff = np.abs(arr - bg).max(axis=2)
                ink_ratio = float((diff > 18).mean())
                if ink_ratio < 0.04:
                    blank_slides.append(f"slide {p_idx} ({ink_ratio:.1%})")
            checks["slides_non_blank"] = len(blank_slides) == 0
            if blank_slides:
                issues.append(f"Slides appear too sparse/blank: {', '.join(blank_slides)}")

            # Stitch 2-column contact sheet preview grid
            if imgs:
                thumb_w, thumb_h = 800, 450
                cols = 2 if len(imgs) > 1 else 1
                rows = math.ceil(len(imgs) / cols)
                pad = 24
                grid = Image.new("RGB", (cols * thumb_w + (cols + 1) * pad, rows * thumb_h + (rows + 1) * pad), (235, 238, 244))
                for idx_i, im in enumerate(imgs):
                    r_i, c_i = divmod(idx_i, cols)
                    resized = im.resize((thumb_w, thumb_h), Image.Resampling.LANCZOS)
                    grid.paste(resized, (pad + c_i * (thumb_w + pad), pad + r_i * (thumb_h + pad)))
                preview_grid_path = os.path.join(artifacts_dir, "slides_preview_grid.png")
                grid.save(preview_grid_path, format="PNG")
    except Exception as exc:
        checks["rasterized_ok"] = False
        issues.append(f"Visual rasterization QA error: {exc}")
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)

    return _emit(checks, issues, preview_grid_path, slide_count, visual_slides)


def _emit(checks, issues, preview_grid_path, slide_count, visual_slides=0):
    ok = len(issues) == 0
    failed = [k for k, v in checks.items() if not v]
    hash_src = json.dumps({"checks": checks, "issues": issues}, sort_keys=True)
    decision_hash = hashlib.sha256(hash_src.encode("utf-8")).hexdigest()
    payload = {
        "ok": ok,
        "checks": checks,
        "issues": issues,
        "slide_count": slide_count,
        "visual_slides": visual_slides,
        "slides_preview_grid": preview_grid_path,
        "verificationResult": {
            "accepted": ok,
            "decisionHash": decision_hash,
            "validator": "ppt_qa_check",
            "failedChecks": failed,
            "reasons": issues,
        },
        "summary": (
            f"PPT QA passed ({sum(1 for v in checks.values() if v)}/{len(checks)} checks, "
            f"{visual_slides}/{slide_count} slides with charts/diagrams)."
            if ok
            else f"PPT QA failed ({len(issues)} issue(s)): {'; '.join(issues)}"
        ),
    }
    print(json.dumps(payload, ensure_ascii=False))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
