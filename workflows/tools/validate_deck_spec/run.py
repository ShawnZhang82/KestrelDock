#!/usr/bin/env python3
"""Deterministic pre-render validator for topic-to-narrated-video workflows.

Reads JSON payload from stdin or KDK_TOOL_ARGS JSON env var (supports `spec_path`,
built-in role envelope fields `research_summary`/`research_sections`,
`data_summary`/`data_sections`, `design_summary`/`design_sections`, or legacy inline
`outline`, `scripts`, `datasets`, `design_spec`). Emits structured JSON including a
standard `verificationResult` (`accepted: true|false`) consumable by P15 `quality_gate` stages.
"""
import hashlib
import json
import os
import re
import sys

PLACEHOLDER_RE = re.compile(r"(\{\{[^}]+\}\}|\[(?:TODO|TBD|PLACEHOLDER)\]|\bTODO\b|\bTBD\b|\bPLACEHOLDER\b)", re.IGNORECASE)
NEGATION_PREFIX_RE = re.compile(
    r"(?:无|没有|不包含|不含|不出现|未包含|避免|杜绝|不存在|\bno\b|\bwithout\b|\bavoid\b|\bnever\b|\bzero\b|\bfree of\b)[^。！？；;\n]{0,40}$",
    re.IGNORECASE,
)


def find_unresolved_placeholders(text: str) -> list[str]:
    hits: list[str] = []
    for match in PLACEHOLDER_RE.finditer(text):
        token = match.group(0)
        # Template tokens and bracketed markers are always unresolved placeholders.
        if token.startswith("{{") or token.startswith("["):
            hits.append(token)
            continue
        prefix = text[max(0, match.start() - 48) : match.start()]
        if NEGATION_PREFIX_RE.search(prefix):
            continue
        hits.append(token)
    return hits


def has_content(value: object) -> bool:
    if value is None:
        return False
    if isinstance(value, str):
        return bool(value.strip())
    if isinstance(value, list):
        for item in value:
            if isinstance(item, dict):
                if str(item.get("content") or item.get("title") or "").strip():
                    return True
            elif has_content(item):
                return True
        return False
    if isinstance(value, dict):
        return len(value) > 0
    return bool(str(value).strip())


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
    issues: list[str] = []
    checks: dict[str, bool] = {}

    spec_path = args.get("spec_path")
    spec: dict | None = None
    if isinstance(spec_path, str) and spec_path.strip():
        if not os.path.isfile(spec_path):
            issues.append(f"spec_path not found: {spec_path}")
        else:
            try:
                with open(spec_path, "r", encoding="utf-8") as fh:
                    parsed = json.load(fh)
                if isinstance(parsed, dict):
                    spec = parsed
                else:
                    issues.append("spec_path JSON root must be an object")
            except Exception as exc:  # noqa: BLE001
                issues.append(f"failed to parse spec_path JSON: {exc}")

    if spec is not None:
        slides = spec.get("slides")
        if not isinstance(slides, list) or len(slides) == 0:
            issues.append("spec.slides must be a non-empty list")
            checks["slides_non_empty"] = False
        else:
            checks["slides_non_empty"] = True
            empty_narration = 0
            placeholders = 0
            for idx, s in enumerate(slides, start=1):
                if not isinstance(s, dict):
                    issues.append(f"slide {idx} must be an object")
                    continue
                narration = str(s.get("narration") or s.get("script") or "").strip()
                if not narration:
                    empty_narration += 1
                title = str(s.get("title") or "").strip()
                if not title:
                    issues.append(f"slide {idx} is missing title")
                if find_unresolved_placeholders(title) or find_unresolved_placeholders(narration):
                    placeholders += 1
            checks["narration_aligned"] = empty_narration == 0
            checks["no_placeholders"] = placeholders == 0
            if empty_narration > 0:
                issues.append(f"{empty_narration} slide(s) missing narration script")
            if placeholders > 0:
                issues.append(f"{placeholders} slide(s) contain unresolved placeholders (TODO/TBD/{{{{...}}}})")
    else:
        envelope_keys = (
            "research_summary",
            "research_sections",
            "data_summary",
            "data_sections",
            "design_summary",
            "design_sections",
        )
        if any(k in args for k in envelope_keys):
            research_summary = args.get("research_summary")
            research_sections = args.get("research_sections")
            data_summary = args.get("data_summary")
            data_sections = args.get("data_sections")
            design_summary = args.get("design_summary")
            design_sections = args.get("design_sections")

            checks["research_present"] = has_content(research_summary) or has_content(research_sections)
            checks["data_present"] = has_content(data_summary) or has_content(data_sections)
            checks["design_present"] = has_content(design_summary) or has_content(design_sections)
            for key, ok in checks.items():
                if not ok:
                    issues.append(f"missing required upstream output: {key}")

            combined = json.dumps(
                {
                    "research_summary": research_summary,
                    "research_sections": research_sections,
                    "data_summary": data_summary,
                    "data_sections": data_sections,
                    "design_summary": design_summary,
                    "design_sections": design_sections,
                },
                ensure_ascii=False,
            )
            has_placeholder = bool(find_unresolved_placeholders(combined))
            checks["no_placeholders"] = not has_placeholder
            if has_placeholder:
                issues.append("upstream content contains unresolved placeholders (TODO/TBD/{{...}})")
        else:
            outline = args.get("outline")
            scripts = args.get("scripts")
            datasets = args.get("datasets")
            design_spec = args.get("design_spec")
            checks["outline_present"] = bool(outline and str(outline).strip())
            checks["scripts_present"] = bool(scripts and (isinstance(scripts, list) or str(scripts).strip()))
            checks["datasets_present"] = bool(datasets is not None and (isinstance(datasets, (list, dict)) or str(datasets).strip()))
            checks["design_spec_present"] = bool(design_spec and str(design_spec).strip())
            for key, ok in checks.items():
                if not ok:
                    issues.append(f"missing required upstream output: {key}")

            combined = json.dumps(
                {"outline": outline, "scripts": scripts, "design_spec": design_spec},
                ensure_ascii=False,
            )
            has_placeholder = bool(find_unresolved_placeholders(combined))
            checks["no_placeholders"] = not has_placeholder
            if has_placeholder:
                issues.append("upstream content contains unresolved placeholders (TODO/TBD/{{...}})")

            if isinstance(scripts, list) and len(scripts) == 0:
                checks["scripts_non_empty"] = False
                issues.append("narration_scripts list is empty")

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
            "validator": "validate_deck_spec",
            "failedChecks": [k for k, v in checks.items() if not v],
            "reasons": issues,
        },
        "summary": (
            f"Deck spec validation passed ({sum(1 for v in checks.values() if v)}/{len(checks)} checks)."
            if accepted
            else f"Deck spec validation failed with {len(issues)} issue(s): {'; '.join(issues[:3])}"
        ),
    }
    print(json.dumps(result, ensure_ascii=False))
    return 0 if accepted else 1


if __name__ == "__main__":
    raise SystemExit(main())
