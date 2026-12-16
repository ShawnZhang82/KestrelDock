# Skill: Google Docs, Slides & Sheets Collaboration Workflow

1. **Detect Available Tooling First**:
   - If `mcp__google_workspace__*` or `mcp__google_drive__*` tools are present in your tool list, prefer live read/write operations against the requested Google Doc, Google Slide deck, or Google Sheet, and always echo exact document IDs and modified ranges/slides.
   - If no live Google MCP tools are bound, generate clean Google-Drive-importable `.docx`, `.xlsx`, or `.pptx` artifacts (`office_create_docx` / `office_create_xlsx` / `office_create_pptx`) that preserve headings, tables, formulas, and speaker notes upon import into Google Docs / Sheets / Slides.
2. **Cross-Format Fidelity**:
   - For **Google Docs**: use standard H1–H3 headings, concise paragraphs, bullet lists, and flat tables (avoid nested tables).
   - For **Google Sheets**: use standard Excel/Sheets-compatible formulas (`SUM`, `AVERAGE`, `IF`, `COUNTIF`, `VLOOKUP`/`INDEX-MATCH`) with clean numeric columns.
   - For **Google Slides**: keep 16:9 slide layouts concise (action title + 3–5 bullets or a compact table + speaker notes) so import into Google Slides requires zero manual reformatting.
3. **Safe Cloud Operations**: Confirm before destructive overwrites; prefer appending, creating a new revision/copy, or targeting explicit ranges/slides when editing shared Google Workspace files.
