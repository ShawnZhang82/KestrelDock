---
id: office/word-docs
name: Word & Business Document Authoring
description: Checklist for authoring, structuring, and reviewing Word (.docx) and business documents.
version: 1.0.0
required_tools:
  - office_create_docx
tags:
  - office
  - docx
  - writing
---

1. **Hierarchy First**: Organize every document with a clear title, optional subtitle (date/author/status), and logical `H1 -> H2 -> H3` headings. Avoid nesting beyond 3 levels.
2. **Executive Scannability**: Lead with an Executive Summary or Key Decisions block before background detail. Keep paragraphs short (3–5 lines) and use bullet lists for takeaways or action items.
3. **Action & Decision Tables**: Present owners, milestones, risks, and comparisons as explicit flat tables (`headers` + `rows`) rather than dense prose.
4. **Artifact Delivery**: When asked to create, convert, or export a `.docx` file, call `office_create_docx` and cite the exact saved filename.
5. **Review Hygiene**: When auditing an existing `.docx`, separate factual errors, missing owners/ambiguities, structural issues, and wording polish.
