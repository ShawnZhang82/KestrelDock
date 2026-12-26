#!/usr/bin/env python3
"""
Compile upstream research_outline, quant_data_verify, and visual_blueprint outputs
into a run-specific deck_spec.json with charts/diagrams, bullets, and narration.
Never silently falls back to a stale workspace/deck_spec.json.
"""
import json
import os
import re
import sys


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


def extract_json_blocks(sections):
    """Extract embedded JSON chart datasets from data_sections (fenced blocks first, then brace span)."""
    charts_by_slide = {}
    if not isinstance(sections, list):
        return charts_by_slide

    def _consume_parsed(parsed):
        if isinstance(parsed, dict) and isinstance(parsed.get("slides"), list):
            for s in parsed["slides"]:
                if not isinstance(s, dict):
                    continue
                snum = s.get("slide")
                chs = s.get("charts")
                if not chs and isinstance(s.get("chart"), dict):
                    chs = [s.get("chart")]
                if isinstance(snum, int) and isinstance(chs, list) and chs:
                    chosen = None
                    for c in chs:
                        if isinstance(c, dict) and c.get("type") in ("bar", "hbar", "line"):
                            chosen = c
                            break
                    if chosen is None:
                        chosen = chs[0]
                    charts_by_slide[snum] = chosen

    for sec in sections:
        content = str(sec.get("content") or "") if isinstance(sec, dict) else str(sec)
        fenced = re.findall(r"```(?:json)?\s*(\{[\s\S]*?\})\s*```", content, flags=re.IGNORECASE)
        matched_fenced = False
        for blk in fenced:
            try:
                _consume_parsed(json.loads(blk))
                matched_fenced = True
            except Exception:
                continue
        if matched_fenced:
            continue
        idx = content.find("{")
        if idx == -1:
            continue
        candidate = content[idx:]
        if "```" in candidate:
            candidate = candidate.split("```")[0]
        last_brace = candidate.rfind("}")
        if last_brace == -1:
            continue
        try:
            _consume_parsed(json.loads(candidate[: last_brace + 1]))
        except Exception:
            continue
    return charts_by_slide


SLIDE_HEADER_RE = re.compile(
    r"(?:^|\b)(?:slide\s*#?\s*(\d+)|第\s*(\d+)\s*页|幻灯片\s*#?\s*(\d+)|p(\d+)\b)",
    re.IGNORECASE,
)


def select_slide_sections(sections, expected_count=None):
    """Prefer explicitly numbered slide sections so overview/notes sections don't inflate slide_count."""
    if not isinstance(sections, list):
        return []
    numbered = []
    for pos, sec in enumerate(sections):
        title = str(sec.get("title") or "") if isinstance(sec, dict) else ""
        m = SLIDE_HEADER_RE.search(title)
        if m:
            num = int(next(g for g in m.groups() if g is not None))
            numbered.append((num, pos, sec))
    if numbered:
        numbered.sort(key=lambda t: (t[0], t[1]))
        chosen = [t[2] for t in numbered]
    else:
        chosen = list(sections)
    if isinstance(expected_count, int) and expected_count > 0 and len(chosen) > expected_count:
        chosen = chosen[:expected_count]
    return chosen


def extract_design_hints(design_sections):
    """Extract optional per-slide diagram/layout hints from visual_blueprint sections."""
    hints = {}
    if not isinstance(design_sections, list):
        return hints
    for idx, sec in enumerate(design_sections, start=1):
        title = str(sec.get("title") or "") if isinstance(sec, dict) else ""
        content = str(sec.get("content") or "") if isinstance(sec, dict) else str(sec)
        m = SLIDE_HEADER_RE.search(title)
        slide_num = int(next(g for g in m.groups() if g is not None)) if m else idx
        low = (title + " " + content).lower()
        dtype = None
        if any(k in low for k in ("flow", "流程", "管线", "pipeline", "步骤")):
            dtype = "flow"
        elif any(k in low for k in ("matrix", "矩阵", "网格", "2x2", "对比", "表格")):
            dtype = "matrix"
        elif any(k in low for k in ("architecture", "架构", "分层", "三层", "层")):
            dtype = "architecture"
        if dtype:
            hints[slide_num] = {"diagram_type": dtype}
    return hints


def normalize_chart(chart):
    if not isinstance(chart, dict):
        return None
    labels = chart.get("labels") or chart.get("categories") or []
    raw_series = chart.get("series") or []
    series = []
    for s in raw_series:
        if isinstance(s, dict):
            vals = s.get("values") if s.get("values") is not None else s.get("data", [])
            if vals:
                series.append({
                    "name": str(s.get("name") or chart.get("unit") or "数量"),
                    "values": [float(v) for v in vals],
                })
    if not series:
        flat_vals = chart.get("values") if chart.get("values") is not None else chart.get("data")
        if isinstance(flat_vals, list) and flat_vals:
            series.append({
                "name": str(chart.get("unit") or "数量"),
                "values": [float(v) for v in flat_vals],
            })
    if not labels or not series:
        return None
    return {
        "type": chart.get("type", "bar"),
        "title": str(chart.get("title") or ""),
        "labels": [str(x) for x in labels],
        "series": series,
        "notes": str(chart.get("notes") or chart.get("source") or ""),
    }


def parse_slide_section(sec, idx, topic):
    sec_title = str(sec.get("title") or f"Slide {idx}") if isinstance(sec, dict) else f"Slide {idx}"
    content = str(sec.get("content") or "") if isinstance(sec, dict) else str(sec)

    # Extract narration
    narration = ""
    narr_m = re.search(r"(?:口播讲稿|口播稿|旁白|Narration)[：:]\s*(.+)$", content, re.DOTALL | re.IGNORECASE)
    if narr_m:
        narration = narr_m.group(1).strip()
        body_part = content[: narr_m.start()].strip()
    else:
        body_part = content.strip()

    # Extract title
    title = re.sub(r"^Slide\s*\d+\s*[·｜|—\-:：]*\s*", "", sec_title, flags=re.IGNORECASE).strip() or sec_title
    tm = re.search(r"(?:标题|Title)[：:「\"']\s*([^」\"'\n；;]+)", body_part)
    if tm:
        title = tm.group(1).strip("「」\"' ")

    # Extract subtitle
    subtitle = ""
    sm = re.search(r"(?:副标题|核心信息|Subtitle)[：:「\"']\s*([^」\"'\n；;]+)", body_part)
    if sm:
        subtitle = sm.group(1).strip("「」\"' ")

    # Extract bullets
    bullets = []
    # Pattern 1: "页面要点：a；b；c"
    ym = re.search(r"(?:页面要点|要点)[：:]\s*([^\n]+)", body_part)
    if ym:
        raw_b = ym.group(1).strip()
        parts = [p.strip(" -•·") for p in re.split(r"[；;]", raw_b) if p.strip()]
        bullets.extend(parts)
    # Pattern 2: "- 要点 X：..." or "- ..."
    if len(bullets) < 2:
        for line in body_part.splitlines():
            line = line.strip()
            if line.startswith(("-", "*", "•")):
                cleaned = re.sub(r"^[-*•]\s*(?:要点\s*\d*[：:]\s*)?", "", line).strip()
                if cleaned and not cleaned.startswith(("标题", "副标题", "视觉建议", "讲者备注", "主视觉", "脚注", "页面规格")):
                    bullets.append(cleaned)
    bullets = [b[:90] for b in bullets if b][:4]
    if not bullets:
        bullets = [s.strip() for s in re.split(r"[。；\n]", narration or body_part) if len(s.strip()) > 6][:3]

    # Build a clean diagram fallback from bullets if no chart exists
    diagram = None
    if bullets:
        diag_items = []
        for bi, b in enumerate(bullets[:4], start=1):
            if "：" in b:
                lbl, det = b.split("：", 1)
            elif ":" in b:
                lbl, det = b.split(":", 1)
            elif "——" in b:
                lbl, det = b.split("——", 1)
            else:
                lbl, det = f"核心特性 0{bi}", b
            diag_items.append({"label": lbl.strip()[:16], "detail": det.strip()[:65]})
        diagram = {
            "type": "architecture" if idx == 1 else ("flow" if idx == 3 else "matrix"),
            "title": f"{title[:22]} · 结构示意",
            "items": diag_items,
        }

    # Hero stat extraction (first prominent number + unit in bullets/content)
    hero_stat = ""
    hero_label = ""
    hm = re.search(r"(\d+\s*(?:个|类|种|大|层|道|平台|视图|引擎|角色|协议))", " ".join(bullets))
    if hm:
        hero_stat = hm.group(1).replace(" ", "")
        hero_label = subtitle[:26] if subtitle else title[:24]

    slide_obj = {
        "layout": "cover" if idx == 1 else "standard",
        "kicker": f"{idx:02d} · {topic[:32].upper()}",
        "title": title,
        "subtitle": subtitle,
        "hero_stat": hero_stat,
        "hero_label": hero_label,
        "bullets": bullets,
        "narration": narration or f"{title}。{'；'.join(bullets)}。",
    }
    if diagram:
        slide_obj["diagram"] = diagram
    return slide_obj


def main():
    args = load_args()
    artifacts_dir = os.environ.get("KDK_ARTIFACTS_DIR") or "/tmp"
    os.makedirs(artifacts_dir, exist_ok=True)
    out_spec = os.path.join(artifacts_dir, "deck_spec.json")

    # If caller explicitly provided spec_path, validate and copy to artifacts_dir
    explicit_spec = str(args.get("spec_path") or "").strip()
    if explicit_spec:
        if not os.path.isfile(explicit_spec):
            print(json.dumps({"ok": False, "error": f"Explicit spec_path not found: {explicit_spec}"}))
            return 1
        with open(explicit_spec, "r", encoding="utf-8") as fh:
            spec = json.load(fh)
        with open(out_spec, "w", encoding="utf-8") as fh:
            json.dump(spec, fh, ensure_ascii=False, indent=2)
        print(json.dumps({
            "ok": True,
            "spec_path": out_spec,
            "slide_count": len(spec.get("slides", [])),
            "source": "explicit_spec_path",
            "summary": f"Loaded explicit deck_spec.json ({len(spec.get('slides', []))} slides): {out_spec}",
        }, ensure_ascii=False))
        return 0

    topic = str(args.get("topic") or "Presentation").strip()
    visual_style = str(args.get("visual_style") or "apple-editorial-light").strip()
    research_sections = args.get("research_sections") or []
    data_sections = args.get("data_sections") or []
    design_sections = args.get("design_sections") or []
    raw_slide_count = args.get("slide_count")
    try:
        expected_slide_count = int(raw_slide_count) if raw_slide_count is not None else None
    except Exception:
        expected_slide_count = None

    if not isinstance(research_sections, list) or len(research_sections) == 0:
        print(json.dumps({"ok": False, "error": "compile_deck_spec requires non-empty research_sections (refusing stale fallback)."}))
        return 1

    slide_sections = select_slide_sections(research_sections, expected_slide_count)
    charts_by_slide = extract_json_blocks(data_sections)
    design_hints = extract_design_hints(design_sections)
    slides = []
    for idx, sec in enumerate(slide_sections, start=1):
        sc = parse_slide_section(sec, idx, topic)
        hint = design_hints.get(idx)
        if hint and isinstance(sc.get("diagram"), dict) and hint.get("diagram_type"):
            sc["diagram"]["type"] = hint["diagram_type"]
        raw_chart = charts_by_slide.get(idx)
        norm_chart = normalize_chart(raw_chart) if raw_chart else None
        if norm_chart:
            sc["chart"] = norm_chart
        slides.append(sc)

    spec = {
        "topic": topic,
        "visual_style": visual_style,
        "slides": slides,
    }
    with open(out_spec, "w", encoding="utf-8") as fh:
        json.dump(spec, fh, ensure_ascii=False, indent=2)

    charts_cnt = sum(1 for s in slides if isinstance(s.get("chart"), dict))
    diags_cnt = sum(1 for s in slides if isinstance(s.get("diagram"), dict) and "chart" not in s)
    print(json.dumps({
        "ok": True,
        "spec_path": out_spec,
        "slide_count": len(slides),
        "charts_count": charts_cnt,
        "diagrams_count": diags_cnt,
        "source": "compiled_from_upstream",
        "summary": f"Compiled {len(slides)}-slide deck_spec.json ({charts_cnt} charts, {diags_cnt} diagrams): {out_spec}",
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
