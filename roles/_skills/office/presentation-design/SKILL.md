---
id: office/presentation-design
name: Executive Presentation & Slide Design
description: Guidelines for concise action-titled PowerPoint (.pptx) decks and Google Slides-portable layouts.
version: 1.0.0
required_tools:
  - office_create_pptx
tags:
  - office
  - pptx
  - slides
---

1. **Action Titles**: State the core takeaway or conclusion in every slide title (e.g., "Q3 Retention Rose 12% After Onboarding Redesign"), not a generic label ("Q3 Data").
2. **Low Text Density**: Limit each content slide to 3–5 concise bullets (ideally <= 15 words per bullet). Move detailed talking points, anecdotes, and caveats into `notes` (speaker notes).
3. **Structured Story Arc**: Follow a clear progression: Cover -> Executive Summary / Key Ask -> Context / Problem -> Evidence / Solution (compact tables or metrics) -> Roadmap / Risks -> Next Steps.
4. **Cross-App Portability**: Keep 16:9 layouts clean (title + bullets or title + compact table) when calling `office_create_pptx` so the `.pptx` renders cleanly in PowerPoint, Keynote, and Google Slides without overlaps.
