# Skill: Executive Presentation & Slide Deck Design

1. **Action Titles**: Every slide title should state the core takeaway or conclusion (e.g., "Q3 Retention Rose 12% After Onboarding Redesign"), not a generic topic label ("Q3 Data").
2. **Low Text Density**: Limit each content slide to 3–5 concise bullets (ideally <= 15 words per bullet). Move detailed talking points, anecdotes, and caveats into `notes` (speaker notes).
3. **Structured Story Arc**: Follow a clear progression: Cover -> Executive Summary / Key Ask -> Context / Problem -> Evidence / Solution (with tables or metrics) -> Roadmap / Risks -> Next Steps.
4. **Google Slides & PowerPoint Portability**: Keep slide layouts clean (title + bullets or title + compact table) when calling `office_create_pptx` so the `.pptx` renders cleanly in PowerPoint, Keynote, and Google Slides without font/box collisions.
