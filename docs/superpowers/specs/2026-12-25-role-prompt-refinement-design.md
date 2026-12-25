# Built-in Role Prompt Refinement Design

## Intent

Apply the accepted Google 2026 prompt review recommendations to KestrelDock's built-in model Roles. Improve structured-output completeness, language consistency, missing-input behavior, and evidence discipline while preserving the existing Markdown-to-JSON extraction architecture and deterministic post-processing.

## Scope

- Add a shared natural-language output rule in the frozen prompt prefix.
- Add complete Markdown output skeletons for `general/ui_inspector`, `office/slide_reviewer`, and `video/frame_reviewer`, covering inspected images, per-image findings, and detected text. Prefix each Issue and Text value with its image path so provenance survives the existing flat JSON Schema.
- Define missing-parameter behavior for Drafter, Storyboarder, and Slide Designer without inventing universal length, runtime, or slide-count defaults.
- Allow Tester to report an undetermined root cause with clearly labeled hypotheses and discriminating next checks.
- Clarify that Researcher may use retrieved excerpts and subsequent reads of cited local files, matching its existing tools.
- Require Analyst to distinguish observed and derived metrics and expose formulas and source inputs.
- Broaden the shared untrusted-data notice to documents, retrieved context, and tool/MCP output; remove exact duplicate Role-level notices and model-irrelevant capability/adapter labels.
- Add a UIInspectorResult-specific extractor instruction that preserves source image paths in flat issue descriptions and detected_text entries.
- Add regression tests for prompt content and the visual Markdown-to-Schema extraction path.

## Approaches

1. **Prompt and test refinement (selected)** — Change the shared prefix, relevant `SOUL.md` files, one UIInspectorResult-specific extraction rule, and tests. This addresses the observed contract gaps with limited runtime risk and leaves other Role extractors unchanged.
2. **Prompt refinement plus a deterministic analysis calculator** — Rejected for this iteration because it introduces a new tool contract, permission surface, and cross-node deployment requirements. Analyst receives stronger evidence rules now; calculator design remains separate.

## Constraints

- Keep the existing JSON Schemas unchanged.
- Keep `result_schema`, capability bindings, worker adapters, tools, and permissions unchanged.
- Preserve exact enums, paths, formulas, code, and proper names in model output.
- Do not add arbitrary defaults for audience, length, runtime, slide count, or factual data. Non-critical assumptions must be disclosed; critical missing values remain `[TBD]` or Open Items.
- Tool-only Roles remain unchanged.
- Do not include untracked `outputs/` content in any change.

## Verification

- Add failing regression tests before implementation for the shared language/security rules, visual output requirements, and Role-specific grounding/missing-input rules.
- Exercise a representative visual Markdown report through `ResultSchemaValidator` with a controlled extractor to verify all required fields survive extraction without invented values.
- Run targeted Role, prefix, schema, and multimodal integration tests.
- Run typecheck, the full test suite, security tests, and `git diff --check`.
- Where the local runtime is available, dispatch representative real tasks and inspect both raw worker output and structured results. Report any unavailable model-dependent verification explicitly.
