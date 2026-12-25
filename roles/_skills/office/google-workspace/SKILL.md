---
id: office/google-workspace
name: Google Workspace Collaboration
description: Live MCP detection, Drive-importable export fallback, and safe cloud editing rules for Google Docs, Sheets, Slides, and Drive.
version: 1.0.0
required_tools:
  - read
optional_mcp_servers:
  - google_workspace
  - google_drive
tags:
  - office
  - google-workspace
  - cloud
---

1. **Detect Available Tooling First**:
   - When live Google Workspace or Google Drive MCP tools are bound in your authorized tool list, perform live read/write operations directly and echo exact document IDs, modified ranges, or slide numbers.
   - When no live Google MCP tools are bound, export clean Drive-importable `.docx`, `.xlsx`, or `.pptx` artifacts using the shared Office skills (`word-docs`, `spreadsheet-modeling`, `presentation-design`).
2. **Safe Cloud Operations**: Confirm before destructive overwrites. Prefer appending, creating a new revision or copy, or targeting explicit ranges/slides when editing shared Google Workspace files.
