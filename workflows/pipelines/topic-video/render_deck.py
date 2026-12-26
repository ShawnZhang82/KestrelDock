#!/usr/bin/env python3
"""
Upgraded JSON-driven Editorial PPTX, 300-DPI Chart & Diagram Renderer for KestrelDock P15 Workflow.
Reads a deck_spec.json and generates:
  - Dynamic 300-DPI Matplotlib charts (bar, hbar, line, stacked) with value labels & clean styling
  - Dynamic 300-DPI Matplotlib architecture / flow / matrix diagrams
  - 16:9 Apple-editorial PPTX with light/dark theme support, KPI cards, pill badges & speaker notes
"""
import json
import os
import sys
import textwrap
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import matplotlib.font_manager as fm
from matplotlib.patches import FancyBboxPatch, FancyArrowPatch
import numpy as np
from pptx import Presentation
from pptx.util import Inches, Pt
from pptx.dml.color import RGBColor
from pptx.enum.text import PP_ALIGN, MSO_ANCHOR
from pptx.enum.shapes import MSO_SHAPE

# Configure CJK font for Matplotlib (Linux / macOS / Windows)
ZH_FONT_NAME = "Noto Sans CJK SC"
_registered_zh = []
for fp in [
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
    "/System/Library/Fonts/PingFang.ttc",
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "C:/Windows/Fonts/msyh.ttc",
    "C:/Windows/Fonts/simhei.ttf",
]:
    if os.path.exists(fp):
        fm.fontManager.addfont(fp)
        _name = fm.FontProperties(fname=fp).get_name()
        if _name not in _registered_zh:
            _registered_zh.append(_name)
if _registered_zh:
    ZH_FONT_NAME = _registered_zh[0]
    plt.rcParams["font.sans-serif"] = _registered_zh + ["Noto Sans CJK SC", "DejaVu Sans"]
plt.rcParams["axes.unicode_minus"] = False

THEMES = {
    "apple-editorial-light": {
        "bg": RGBColor(0xFF, 0xFF, 0xFF),
        "surface": RGBColor(0xF5, 0xF5, 0xF7),
        "surface_alt": RGBColor(0xEB, 0xF3, 0xFC),
        "border": RGBColor(0xE2, 0xE5, 0xEC),
        "text": RGBColor(0x1D, 0x1D, 0x1F),
        "muted": RGBColor(0x6E, 0x6E, 0x73),
        "accent": RGBColor(0x00, 0x71, 0xE3),
        "accent2": RGBColor(0xFF, 0x6B, 0x00),
        "dark_card": RGBColor(0x15, 0x1A, 0x24),
        "white": RGBColor(0xFF, 0xFF, 0xFF),
        "mpl_bg": "#F8F9FB",
        "mpl_surface": "#FFFFFF",
        "mpl_text": "#1D1D1F",
        "mpl_muted": "#6E6E73",
        "mpl_grid": "#E2E5EC",
        "mpl_border": "#D2D6DF",
    },
    "rapha-dark": {
        "bg": RGBColor(0x12, 0x15, 0x1C),
        "surface": RGBColor(0x1E, 0x24, 0x30),
        "surface_alt": RGBColor(0x18, 0x28, 0x3C),
        "border": RGBColor(0x33, 0x3A, 0x48),
        "text": RGBColor(0xF5, 0xF5, 0xF7),
        "muted": RGBColor(0xA1, 0xA1, 0xAA),
        "accent": RGBColor(0x38, 0xBD, 0xF8),
        "accent2": RGBColor(0xFB, 0x92, 0x3C),
        "dark_card": RGBColor(0x0B, 0x0E, 0x14),
        "white": RGBColor(0xFF, 0xFF, 0xFF),
        "mpl_bg": "#1B212C",
        "mpl_surface": "#232A38",
        "mpl_text": "#F5F5F7",
        "mpl_muted": "#A1A1AA",
        "mpl_grid": "#2D3442",
        "mpl_border": "#3B4354",
    },
}

FONT_NAME = "Noto Sans CJK SC"
PALETTE = ["#0071E3", "#16A34A", "#FF6B00", "#7C3AED", "#0EA5E9", "#EF4444"]


def _normalize_chart_cfg(chart_cfg):
    labels = chart_cfg.get("labels") or chart_cfg.get("categories") or []
    raw_series = chart_cfg.get("series") or []
    series = []
    for s in raw_series:
        if isinstance(s, dict):
            vals = s.get("values") if s.get("values") is not None else s.get("data", [])
            series.append({
                "name": s.get("name", ""),
                "values": [float(v) for v in vals],
            })
    return (
        chart_cfg.get("type", "bar"),
        chart_cfg.get("title", ""),
        [str(x) for x in labels],
        series,
        chart_cfg.get("notes", ""),
    )


def render_chart(chart_cfg, out_png, theme_cfg):
    ctype, title, labels, series, notes = _normalize_chart_cfg(chart_cfg)
    if not labels or not series:
        return False

    fig, ax = plt.subplots(figsize=(7.6, 4.45), dpi=300)
    fig.patch.set_facecolor(theme_cfg["mpl_bg"])
    ax.set_facecolor(theme_cfg["mpl_bg"])

    x = np.arange(len(labels))
    if ctype == "hbar":
        vals = series[0]["values"]
        bar_colors = [PALETTE[i % len(PALETTE)] for i in range(len(vals))]
        bars = ax.barh(x, vals, height=0.56, color=bar_colors, alpha=0.92, edgecolor="none")
        ax.set_yticks(x)
        ax.set_yticklabels(labels, color=theme_cfg["mpl_text"], fontsize=10.5, fontweight="bold")
        ax.invert_yaxis()
        vmax = max(vals) if vals else 1
        ax.set_xlim(0, vmax * 1.18)
        for bar, val in zip(bars, vals):
            lbl = f"{int(val)}" if float(val).is_integer() else f"{val:.1f}"
            ax.text(
                bar.get_width() + vmax * 0.025,
                bar.get_y() + bar.get_height() / 2.0,
                lbl,
                va="center",
                ha="left",
                fontsize=10.5,
                fontweight="bold",
                color=theme_cfg["mpl_text"],
            )
    elif ctype == "line":
        for idx, s in enumerate(series):
            ax.plot(
                x, s["values"], marker="o", linewidth=2.6, markersize=7,
                color=PALETTE[idx % len(PALETTE)], label=s["name"] or f"S{idx+1}",
            )
        ax.set_xticks(x)
        ax.set_xticklabels(labels, color=theme_cfg["mpl_text"], fontsize=9.8, fontweight="bold")
        if len(series) > 1:
            ax.legend(frameon=False, labelcolor=theme_cfg["mpl_text"], fontsize=9.5)
    elif ctype == "stacked":
        bottom = np.zeros(len(labels))
        for idx, s in enumerate(series):
            vals = np.array(s["values"], dtype=float)
            ax.bar(
                x, vals, bottom=bottom, width=0.52,
                color=PALETTE[idx % len(PALETTE)], alpha=0.92, label=s["name"] or f"S{idx+1}",
            )
            bottom += vals
        ax.set_xticks(x)
        ax.set_xticklabels(labels, color=theme_cfg["mpl_text"], fontsize=9.8, fontweight="bold")
        ax.legend(frameon=False, labelcolor=theme_cfg["mpl_text"], fontsize=9.5)
    else:
        w = 0.62 / max(len(series), 1)
        all_vals = [v for s in series for v in s["values"]]
        vmax = max(all_vals) if all_vals else 1
        ax.set_ylim(0, vmax * 1.2)
        for idx, s in enumerate(series):
            offset = (idx - (len(series) - 1) / 2.0) * w
            bar_colors = [PALETTE[i % len(PALETTE)] for i in range(len(s["values"]))] if len(series) == 1 else PALETTE[idx % len(PALETTE)]
            bars = ax.bar(
                x + offset, s["values"], width=w * 0.88,
                color=bar_colors, alpha=0.92, label=s["name"] or f"S{idx+1}",
            )
            for bar, val in zip(bars, s["values"]):
                lbl = f"{int(val)}" if float(val).is_integer() else f"{val:.1f}"
                ax.text(
                    bar.get_x() + bar.get_width() / 2.0,
                    bar.get_height() + vmax * 0.03,
                    lbl,
                    va="bottom",
                    ha="center",
                    fontsize=10.5,
                    fontweight="bold",
                    color=theme_cfg["mpl_text"],
                )
        ax.set_xticks(x)
        ax.set_xticklabels(labels, color=theme_cfg["mpl_text"], fontsize=10, fontweight="bold")
        if len(series) > 1:
            ax.legend(frameon=False, labelcolor=theme_cfg["mpl_text"], fontsize=9.5)

    if title:
        ax.set_title(title, fontsize=13, fontweight="bold", color=theme_cfg["mpl_text"], loc="left", pad=14)
    ax.tick_params(colors=theme_cfg["mpl_muted"], labelsize=9.5)
    ax.grid(axis="y" if ctype != "hbar" else "x", color=theme_cfg["mpl_grid"], linewidth=0.7, linestyle="--")
    ax.set_axisbelow(True)
    for sp in ("top", "right"):
        ax.spines[sp].set_visible(False)
    ax.spines["left"].set_color(theme_cfg["mpl_border"])
    ax.spines["bottom"].set_color(theme_cfg["mpl_border"])
    if notes:
        fig.text(0.02, 0.015, notes[:95], fontsize=7.8, color=theme_cfg["mpl_muted"])
    plt.tight_layout(rect=[0, 0.04 if notes else 0, 1, 1])
    plt.savefig(out_png, dpi=300, facecolor=theme_cfg["mpl_bg"])
    plt.close(fig)
    return True


def render_diagram(diag_cfg, out_png, theme_cfg):
    """Render clean 300-DPI architecture, flow, or matrix diagrams using Matplotlib patches."""
    dtype = diag_cfg.get("type", "architecture")
    title = diag_cfg.get("title", "")
    items = diag_cfg.get("items") or diag_cfg.get("layers") or diag_cfg.get("nodes") or []
    if not items:
        return False

    fig, ax = plt.subplots(figsize=(7.6, 4.45), dpi=300)
    fig.patch.set_facecolor(theme_cfg["mpl_bg"])
    ax.set_facecolor(theme_cfg["mpl_bg"])
    ax.set_xlim(0, 10)
    ax.set_ylim(0, 6)
    ax.axis("off")

    if title:
        ax.text(0.25, 5.62, title, fontsize=13, fontweight="bold", color=theme_cfg["mpl_text"], va="center")

    if dtype == "architecture":
        n = min(len(items), 4)
        top_y = 5.15
        bot_y = 0.35
        gap = 0.28
        box_h = (top_y - bot_y - gap * (n - 1)) / n
        for i, item in enumerate(items[:n]):
            y = top_y - (i + 1) * box_h - i * gap
            color = PALETTE[i % len(PALETTE)]
            rect = FancyBboxPatch(
                (0.35, y), 9.3, box_h,
                boxstyle="round,pad=0.06,rounding_size=0.16",
                facecolor=theme_cfg["mpl_surface"],
                edgecolor=color,
                linewidth=1.8,
            )
            ax.add_patch(rect)
            # Left color pill
            pill = FancyBboxPatch(
                (0.52, y + box_h * 0.2), 2.15, box_h * 0.6,
                boxstyle="round,pad=0.03,rounding_size=0.12",
                facecolor=color,
                edgecolor="none",
            )
            ax.add_patch(pill)
            ax.text(
                1.595, y + box_h * 0.5, str(item.get("label", f"Layer {i+1}")),
                color="#FFFFFF", fontsize=10.5, fontweight="bold", ha="center", va="center",
            )
            detail = str(item.get("detail", ""))
            wrapped = "\n".join(textwrap.wrap(detail, width=38))
            ax.text(
                2.92, y + box_h * 0.5, wrapped,
                color=theme_cfg["mpl_text"], fontsize=9.8, ha="left", va="center", linespacing=1.35,
            )
            if i < n - 1:
                arr = FancyArrowPatch(
                    (5.0, y - 0.02), (5.0, y - gap + 0.02),
                    arrowstyle="-|>,head_length=6,head_width=4",
                    color=theme_cfg["mpl_muted"], linewidth=1.4,
                )
                ax.add_patch(arr)
    elif dtype == "flow":
        n = min(len(items), 4)
        left_x, right_x = 0.3, 9.7
        gap = 0.35
        box_w = (right_x - left_x - gap * (n - 1)) / n
        for i, item in enumerate(items[:n]):
            x = left_x + i * (box_w + gap)
            color = PALETTE[i % len(PALETTE)]
            rect = FancyBboxPatch(
                (x, 1.05), box_w, 3.85,
                boxstyle="round,pad=0.05,rounding_size=0.16",
                facecolor=theme_cfg["mpl_surface"],
                edgecolor=theme_cfg["mpl_border"],
                linewidth=1.4,
            )
            ax.add_patch(rect)
            hdr = FancyBboxPatch(
                (x, 4.18), box_w, 0.72,
                boxstyle="round,pad=0.03,rounding_size=0.12",
                facecolor=color,
                edgecolor="none",
            )
            ax.add_patch(hdr)
            ax.text(
                x + box_w / 2, 4.54, str(item.get("label", f"Step {i+1}")),
                color="#FFFFFF", fontsize=9.8, fontweight="bold", ha="center", va="center",
            )
            detail = "\n".join(textwrap.wrap(str(item.get("detail", "")), width=13))
            ax.text(
                x + box_w / 2, 2.65, detail,
                color=theme_cfg["mpl_text"], fontsize=9.2, ha="center", va="center", linespacing=1.4,
            )
            if i < n - 1:
                arr = FancyArrowPatch(
                    (x + box_w + 0.04, 3.0), (x + box_w + gap - 0.04, 3.0),
                    arrowstyle="-|>,head_length=6,head_width=4",
                    color=theme_cfg["mpl_muted"], linewidth=1.5,
                )
                ax.add_patch(arr)
    else:
        # 2x2 matrix cards
        n = min(len(items), 4)
        coords = [(0.3, 2.85), (5.15, 2.85), (0.3, 0.35), (5.15, 0.35)]
        for i, item in enumerate(items[:n]):
            x, y = coords[i]
            color = PALETTE[i % len(PALETTE)]
            rect = FancyBboxPatch(
                (x, y), 4.55, 2.25,
                boxstyle="round,pad=0.05,rounding_size=0.16",
                facecolor=theme_cfg["mpl_surface"],
                edgecolor=theme_cfg["mpl_border"],
                linewidth=1.3,
            )
            ax.add_patch(rect)
            bar = FancyBboxPatch(
                (x, y + 2.13), 4.55, 0.12,
                boxstyle="round,pad=0.01,rounding_size=0.06",
                facecolor=color, edgecolor="none",
            )
            ax.add_patch(bar)
            ax.text(
                x + 0.22, y + 1.75, str(item.get("label", f"Item {i+1}")),
                color=color, fontsize=11, fontweight="bold", ha="left", va="center",
            )
            detail = "\n".join(textwrap.wrap(str(item.get("detail", "")), width=20))
            ax.text(
                x + 0.22, y + 0.92, detail,
                color=theme_cfg["mpl_text"], fontsize=9.4, ha="left", va="center", linespacing=1.35,
            )

    plt.tight_layout(pad=0.15)
    plt.savefig(out_png, dpi=300, facecolor=theme_cfg["mpl_bg"])
    plt.close(fig)
    return True


def add_text(slide, left, top, width, height, text, size=14, bold=False, color=None, align=PP_ALIGN.LEFT, valign=MSO_ANCHOR.TOP):
    tb = slide.shapes.add_textbox(Inches(left), Inches(top), Inches(width), Inches(height))
    tf = tb.text_frame
    tf.word_wrap = True
    tf.vertical_anchor = valign
    tf.margin_left = Inches(0.04)
    tf.margin_right = Inches(0.04)
    tf.margin_top = Inches(0.02)
    tf.margin_bottom = Inches(0.02)
    for idx, line in enumerate(str(text).split("\n")):
        p = tf.paragraphs[0] if idx == 0 else tf.add_paragraph()
        p.alignment = align
        p.line_spacing = 1.22
        r = p.add_run()
        r.text = line
        r.font.name = FONT_NAME
        r.font.size = Pt(size)
        r.font.bold = bold
        if color:
            r.font.color.rgb = color
    return tb


def add_rect(slide, left, top, width, height, fill_color, border_color=None, rounded=False):
    shape_type = MSO_SHAPE.ROUNDED_RECTANGLE if rounded else MSO_SHAPE.RECTANGLE
    s = slide.shapes.add_shape(shape_type, Inches(left), Inches(top), Inches(width), Inches(height))
    s.fill.solid()
    s.fill.fore_color.rgb = fill_color
    if border_color:
        s.line.color.rgb = border_color
        s.line.width = Pt(1.0)
    else:
        s.line.fill.background()
    if rounded and hasattr(s, "adjustments") and len(s.adjustments) > 0:
        s.adjustments[0] = 0.06
    return s


def _add_table(slide, table_cfg, left, top, width, height, th):
    headers = table_cfg.get("headers") or []
    rows = table_cfg.get("rows") or []
    if not headers or not rows:
        return
    nrows = len(rows) + 1
    ncols = len(headers)
    tbl_shape = slide.shapes.add_table(nrows, ncols, Inches(left), Inches(top), Inches(width), Inches(height))
    tbl = tbl_shape.table
    for ci, h in enumerate(headers):
        cell = tbl.cell(0, ci)
        cell.fill.solid()
        cell.fill.fore_color.rgb = th["accent"]
        p = cell.text_frame.paragraphs[0]
        r = p.add_run()
        r.text = str(h)
        r.font.name = FONT_NAME
        r.font.size = Pt(11)
        r.font.bold = True
        r.font.color.rgb = th["white"]
    for ri, row in enumerate(rows, start=1):
        bg = th["surface"] if ri % 2 == 1 else th["bg"]
        for ci in range(ncols):
            val = row[ci] if ci < len(row) else ""
            cell = tbl.cell(ri, ci)
            cell.fill.solid()
            cell.fill.fore_color.rgb = bg
            p = cell.text_frame.paragraphs[0]
            r = p.add_run()
            r.text = str(val)
            r.font.name = FONT_NAME
            r.font.size = Pt(10.5)
            r.font.bold = (ci == 0)
            r.font.color.rgb = th["text"]


def build_pptx(spec, out_pptx, charts_dir):
    theme_key = spec.get("visual_style", "apple-editorial-light")
    th = THEMES.get(theme_key, THEMES["apple-editorial-light"])

    prs = Presentation()
    prs.slide_width = Inches(13.333)
    prs.slide_height = Inches(7.5)
    blank = prs.slide_layouts[6]

    slides = spec.get("slides", [])
    total = len(slides)
    os.makedirs(charts_dir, exist_ok=True)

    for idx, sc in enumerate(slides, start=1):
        slide = prs.slides.add_slide(blank)
        fill = slide.background.fill
        fill.solid()
        fill.fore_color.rgb = th["bg"]

        layout = sc.get("layout", "standard")
        title = sc.get("title", f"Slide {idx}")
        subtitle = sc.get("subtitle", "")
        kicker = sc.get("kicker", f"{idx:02d} · {spec.get('topic', 'PRESENTATION')}")
        bullets = sc.get("bullets", [])
        hero_stat = sc.get("hero_stat", "")
        hero_label = sc.get("hero_label", "")
        narration = sc.get("narration", "")
        photo_path = sc.get("photo_path", "")
        chart_cfg = sc.get("chart")
        diag_cfg = sc.get("diagram")
        table_cfg = sc.get("table")

        # Generate visual PNG if chart or diagram is present
        visual_png = None
        if isinstance(chart_cfg, dict) and (chart_cfg.get("labels") or chart_cfg.get("categories")):
            cpng = os.path.join(charts_dir, f"chart_{idx:02d}.png")
            if render_chart(chart_cfg, cpng, th):
                visual_png = cpng
        elif isinstance(diag_cfg, dict) and (diag_cfg.get("items") or diag_cfg.get("layers") or diag_cfg.get("nodes")):
            dpng = os.path.join(charts_dir, f"diagram_{idx:02d}.png")
            if render_diagram(diag_cfg, dpng, th):
                visual_png = dpng

        if layout == "cover":
            if photo_path and os.path.exists(photo_path):
                slide.shapes.add_picture(photo_path, Inches(0), Inches(0), width=Inches(13.333), height=Inches(7.5))
            else:
                # Subtle top accent bar
                add_rect(slide, 0, 0, 13.333, 0.08, th["accent"])
            left_w = 7.0 if (visual_png or hero_stat) else 11.4
            add_rect(slide, 0.72, 1.05, 0.65, 0.07, th["accent2"])
            add_text(slide, 0.72, 1.25, left_w, 0.35, kicker.upper(), size=10.5, bold=True, color=th["accent"])
            add_text(slide, 0.72, 1.68, left_w, 1.55, title, size=34 if len(title) > 18 else 42, bold=True, color=th["text"])
            if subtitle:
                add_text(slide, 0.72, 3.25, left_w, 0.9, subtitle, size=15.5, color=th["muted"])

            if bullets:
                for bi, btxt in enumerate(bullets[:3]):
                    by = 4.35 + bi * 0.78
                    add_rect(slide, 0.72, by, left_w - 0.2, 0.64, th["surface"], border_color=th["border"], rounded=True)
                    add_rect(slide, 0.72, by + 0.12, 0.07, 0.4, th["accent"] if bi % 2 == 0 else th["accent2"])
                    add_text(slide, 0.92, by + 0.06, left_w - 0.5, 0.52, btxt, size=11.5, bold=True, color=th["text"], valign=MSO_ANCHOR.MIDDLE)

            if visual_png:
                add_rect(slide, 7.95, 1.15, 4.75, 5.45, th["surface"], border_color=th["border"], rounded=True)
                slide.shapes.add_picture(visual_png, Inches(8.08), Inches(1.42), width=Inches(4.5))
                if hero_stat:
                    add_text(slide, 8.15, 4.45, 4.35, 0.7, hero_stat, size=30, bold=True, color=th["accent"])
                    add_text(slide, 8.15, 5.18, 4.35, 0.85, hero_label, size=11.5, color=th["muted"])
            elif hero_stat:
                add_rect(slide, 8.05, 1.35, 4.55, 5.2, th["dark_card"], rounded=True)
                add_rect(slide, 8.45, 1.85, 0.6, 0.06, th["accent2"])
                add_text(slide, 8.45, 2.15, 3.75, 1.1, hero_stat, size=40, bold=True, color=th["white"])
                add_text(slide, 8.45, 3.35, 3.75, 1.1, hero_label, size=14, color=RGBColor(0xD1, 0xD5, 0xDB))
                add_text(slide, 8.45, 5.65, 3.75, 0.5, "KestrelDock · P15 Visual Pipeline", size=10, color=RGBColor(0x9C, 0xA3, 0xAF))
        else:
            # Header band
            add_rect(slide, 0, 0, 13.333, 0.06, th["accent"])
            add_text(slide, 0.68, 0.28, 11.9, 0.26, kicker.upper(), size=9.5, bold=True, color=th["accent"])
            add_text(slide, 0.68, 0.56, 11.9, 0.56, title, size=24, bold=True, color=th["text"])
            if subtitle:
                add_text(slide, 0.68, 1.14, 11.9, 0.34, subtitle, size=12, color=th["muted"])
            add_rect(slide, 0.68, 1.56, 11.97, 0.015, th["border"])

            if visual_png:
                # Left visual frame + Right KPI & bullet cards
                add_rect(slide, 0.65, 1.75, 7.65, 4.95, th["surface"], border_color=th["border"], rounded=True)
                slide.shapes.add_picture(visual_png, Inches(0.76), Inches(1.94), width=Inches(7.42))
                rx = 8.55
                ry = 1.75
                if hero_stat:
                    add_rect(slide, rx, ry, 4.1, 1.25, th["surface_alt"], border_color=th["border"], rounded=True)
                    add_text(slide, rx + 0.18, ry + 0.1, 3.75, 0.62, hero_stat, size=28, bold=True, color=th["accent"])
                    add_text(slide, rx + 0.18, ry + 0.74, 3.75, 0.42, hero_label, size=10.5, bold=True, color=th["muted"])
                    ry += 1.4
                avail_h = 6.7 - ry
                n_b = min(len(bullets), 4)
                card_gap = 0.12
                card_h = (avail_h - card_gap * max(n_b - 1, 0)) / max(n_b, 1)
                for bi, btxt in enumerate(bullets[:4]):
                    by = ry + bi * (card_h + card_gap)
                    add_rect(slide, rx, by, 4.1, card_h, th["surface"], border_color=th["border"], rounded=True)
                    add_rect(slide, rx, by + 0.1, 0.06, max(card_h - 0.2, 0.25), th["accent"] if bi % 2 == 0 else th["accent2"])
                    add_text(slide, rx + 0.16, by + 0.04, 3.84, card_h - 0.08, btxt, size=10.8, color=th["text"], valign=MSO_ANCHOR.MIDDLE)
            elif isinstance(table_cfg, dict) and table_cfg.get("headers"):
                _add_table(slide, table_cfg, 0.68, 1.82, 7.6, 4.7, th)
                rx = 8.55
                ry = 1.82
                if hero_stat:
                    add_rect(slide, rx, ry, 4.1, 1.25, th["surface_alt"], border_color=th["border"], rounded=True)
                    add_text(slide, rx + 0.18, ry + 0.1, 3.75, 0.62, hero_stat, size=28, bold=True, color=th["accent"])
                    add_text(slide, rx + 0.18, ry + 0.74, 3.75, 0.42, hero_label, size=10.5, bold=True, color=th["muted"])
                    ry += 1.4
                for bi, btxt in enumerate(bullets[:4]):
                    by = ry + bi * 0.85
                    add_rect(slide, rx, by, 4.1, 0.74, th["surface"], border_color=th["border"], rounded=True)
                    add_text(slide, rx + 0.14, by + 0.06, 3.85, 0.62, btxt, size=10.8, color=th["text"], valign=MSO_ANCHOR.MIDDLE)
            elif photo_path and os.path.exists(photo_path):
                slide.shapes.add_picture(photo_path, Inches(0.68), Inches(1.8), width=Inches(5.8))
                for bi, btxt in enumerate(bullets[:4]):
                    by = 1.82 + bi * 1.18
                    add_rect(slide, 6.78, by, 5.85, 1.02, th["surface"], border_color=th["border"], rounded=True)
                    add_rect(slide, 6.78, by + 0.14, 0.06, 0.74, th["accent"] if bi % 2 == 0 else th["accent2"])
                    add_text(slide, 6.96, by + 0.08, 5.55, 0.86, btxt, size=11.5, color=th["text"], valign=MSO_ANCHOR.MIDDLE)
            else:
                # Styled 2x2 card grid
                cols = 2 if len(bullets) >= 3 else 1
                for bi, btxt in enumerate(bullets[:4]):
                    col_i = bi % cols
                    row_i = bi // cols
                    x = 0.68 + col_i * 6.15
                    y = 1.85 + row_i * 2.42 if cols == 2 else 1.85 + bi * 1.5
                    w = 5.82 if cols == 2 else 11.97
                    h = 2.18 if cols == 2 else 1.28
                    add_rect(slide, x, y, w, h, th["surface"], border_color=th["border"], rounded=True)
                    add_rect(slide, x, y, w, 0.06, th["accent"] if bi % 2 == 0 else th["accent2"])
                    add_text(slide, x + 0.22, y + 0.18, 0.85, 0.5, f"{bi+1:02d}", size=24, bold=True, color=th["accent"])
                    add_text(slide, x + 0.22, y + 0.75, w - 0.44, h - 0.9, btxt, size=12.5, color=th["text"])

            # Footer
            add_rect(slide, 0.68, 6.92, 11.97, 0.012, th["border"])
            add_text(slide, 0.68, 7.0, 9.5, 0.28, f"{spec.get('topic', '')}  ·  KestrelDock P15 Pipeline", size=8.5, color=th["muted"])
            add_text(slide, 11.75, 7.0, 0.9, 0.28, f"{idx:02d} / {total:02d}", size=9, bold=True, color=th["muted"], align=PP_ALIGN.RIGHT)

        if narration:
            slide.notes_slide.notes_text_frame.text = narration

    os.makedirs(os.path.dirname(out_pptx), exist_ok=True)
    prs.save(out_pptx)
    print(f"RENDER_DECK_OK: {out_pptx} | slides={total} | theme={theme_key}")


if __name__ == "__main__":
    spec_path = sys.argv[1]
    out_pptx = sys.argv[2]
    charts_dir = sys.argv[3]
    with open(spec_path, encoding="utf-8") as f:
        spec = json.load(f)
    build_pptx(spec, out_pptx, charts_dir)
