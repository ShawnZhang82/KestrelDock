# Built-in Role Prompt Refinement Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Improve built-in model Role prompt completeness, language consistency, missing-input behavior, and evidence discipline with regression coverage.

**Architecture:** Keep the existing three-layer frozen prefix and Markdown-to-JSON extraction. Add shared rules once in `dispatcher/core/prefix.ts`; put only Role-specific behavior and output skeletons in each `SOUL.md`. Validate both static prompt content and representative structured extraction.

**Tech Stack:** TypeScript, Node.js test runner, existing RoleRegistry, ResultSchemaValidator, JSON Schema/AJV.

**Spec:** `docs/superpowers/specs/2026-12-25-role-prompt-refinement-design.md`

## Global Constraints

- Keep existing JSON Schemas, capability bindings, worker adapters, tools, and permissions unchanged.
- Do not add arbitrary factual or content defaults; disclose assumptions and retain `[TBD]` for critical missing values.
- Tool-only Roles remain unchanged.
- Do not include untracked `outputs/` content.

## Review Focus

- Chinese task input: natural-language output follows the task while enums and paths stay exact; pinned in Task 1.
- Missing or unreadable visual input: report inspection unavailability without visual claims; pinned in Task 2.
- Multiple images: every finding and detected-text item identifies its source image; pinned in Task 2.
- Missing content parameters: no invented runtime, audience, length, slide count, or facts; pinned in Task 3.
- Ambiguous test failures and derived metrics: uncertainty, hypotheses, formulas, and sources remain explicit; pinned in Task 3.

---

### Task 1: Shared Prefix Rules

**Files:**
- Modify: `dispatcher/core/prefix.ts`
- Test: `tests/role-policy/policy.test.ts`

**Interfaces:**
- Consumes: existing `buildFrozenPrefixPrompt(options)` and `RoleRegistry`.
- Produces: unchanged `FrozenPrefixPrompt`; shared output-language and expanded untrusted-data instructions in `systemPrompt`.

- [ ] Add a failing test asserting the task-language rule, preservation of technical tokens, and untrusted status of documents, retrieved context, and tool/MCP output.
- [ ] Run `npm run build && node --test dist/tests/role-policy/policy.test.js`; confirm the new assertions fail.
- [ ] Add the two shared instructions in the stable L1 prefix without run-specific values.
- [ ] Re-run the same test; confirm all assertions pass and prefix hashes remain stable across tasks.

### Task 2: Visual Role Output Contract

**Files:**
- Modify: `roles/general/ui_inspector/SOUL.md`
- Modify: `roles/office/slide_reviewer/SOUL.md`
- Modify: `roles/video/frame_reviewer/SOUL.md`
- Modify: `dispatcher/core/schema-validator.ts`
- Create: `tests/unit/role-prompt-guidelines.test.ts`

**Interfaces:**
- Consumes: built-in Role `soulContent` and `schemas/ui-inspector-result.json`.
- Produces: complete visual Markdown reports containing summary/status, inspected image paths, per-image issues, and detected text; Issue and Text values repeat their image path, and a UIInspectorResult-specific extractor rule preserves that prefix in the flat JSON result.

- [ ] Add failing tests for all three visual Roles covering `Inspected Images`, per-image `Findings`, `Detected Text`, unreadable/missing-image behavior, and direct use of attached images.
- [ ] Add a failing controlled-extractor test using a representative Markdown report and the real UI Schema; assert `summary`, `inspected_images`, `issues`, and `detected_text` are preserved without extra facts.
- [ ] Run the new compiled test; confirm the new assertions fail.
- [ ] Add consistent Markdown skeletons and visual grounding boundaries to the three SOUL files.
- [ ] Re-run the new test and `tests/integration/phase4-cross-platform.test.ts`; confirm they pass.

### Task 3: Role-Specific Evidence and Missing-Input Rules

**Files:**
- Modify: `roles/copywriting/drafter/SOUL.md`
- Modify: `roles/copywriting/copy_editor/SOUL.md`
- Modify: `roles/video/storyboarder/SOUL.md`
- Modify: `roles/office/doc_assistant/SOUL.md`
- Modify: `roles/office/sheet_analyst/SOUL.md`
- Modify: `roles/office/slide_designer/SOUL.md`
- Modify: `roles/office/gworkspace_assistant/SOUL.md`
- Modify: `roles/data-analysis/analyst/SOUL.md`
- Modify: `roles/general/researcher/SOUL.md`
- Modify: `roles/coding/tester/SOUL.md`
- Modify: remaining model Role SOUL files only to remove exact duplicate security notices and capability/adapter labels.
- Test: `tests/unit/role-prompt-guidelines.test.ts`

**Interfaces:**
- Consumes: existing Role registry and frozen prefix security rule.
- Produces: Role-specific missing-parameter, hypothesis, citation, and observed/derived metric rules.

- [ ] Add failing tests for Drafter, Storyboarder, and Slide Designer missing-parameter behavior; Tester undetermined-root-cause behavior; Researcher excerpt-plus-local-read grounding; Analyst observed/derived formulas and sources; duplicate security notices and capability/adapter label removal.
- [ ] Run `node --test dist/tests/unit/role-prompt-guidelines.test.js`; confirm the new assertions fail.
- [ ] Apply concise Role-specific edits, relying on the shared security rule rather than repeating it.
- [ ] Re-run the Role prompt and role-policy tests; confirm they pass.

### Task 4: Verification

**Files:**
- Modify only if verification exposes a defect in the files above.

**Interfaces:**
- Consumes: all preceding prompt and test changes.
- Produces: verified prompt package and documented verification evidence.

- [ ] Run `npm run typecheck`, `npm test`, `npm run test:security`, and `git diff --check`; require exit code 0.
- [ ] Inspect local backend and worker health, then dispatch representative real Chinese tasks for one visual Role and one text Role when their required workers are available.
- [ ] Inspect raw worker reports and structured results for language, image paths, detected text, findings, and absence of invented missing parameters.
- [ ] Run `git status --short`; report changed files and leave `outputs/` untouched.
