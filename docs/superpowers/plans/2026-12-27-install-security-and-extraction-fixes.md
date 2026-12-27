# Install, Dependency Security, and Extraction Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Restore reproducible clean installs, remove known dependency vulnerabilities, preserve report language during structured extraction, and reconcile project tracking documents.

**Architecture:** Keep the existing dispatcher and Dashboard architecture unchanged. Use compatible dependency upgrades and a narrow prerender-parser override, add a general extraction-prompt contract, and pin existing zero-model behavior with schema-level regression coverage.

**Tech Stack:** TypeScript, Node.js test runner, Zod 4, MCP SDK, Vite/Preact, npm lockfile overrides, Ajv JSON Schema validation.

**Spec:** `docs/superpowers/specs/2026-12-27-install-security-and-extraction-fixes-design.md`

## Global Constraints

- Preserve public REST, Role, Worker, and result-schema contracts.
- Use `zod@^4.6.7`, MCP SDK `1.32.x`, patched Hono `4.13.x`, and `node-html-parser@9.0.23` unless verification identifies a better patched compatible release.
- A standard `npm ci` must work without registry substitution flags; `npm audit` must finish with zero vulnerabilities.
- Do not suppress advisories, weaken tests, or include BUG-020/deferred feature work.
- Do not modify or stage untracked `outputs/`; do not commit/tag/release unless separately requested.

## Review Focus

- Mixed Chinese/English reports: preserve human-readable source language while leaving paths and enum values unchanged; pinned by Task 1's Chinese Markdown extraction test.
- Schema-repair retry: retain the original report and language rule instead of translating or dropping context; pinned by Task 1's two-attempt extraction test.
- UI Inspector without model output: `detected_text` must stay a string array with no invented findings; pinned by Task 2's real fallback plus Ajv test.
- Clean offline-from-mirror installation: no Tencent URL may survive in the lockfile; pinned by Task 3's lockfile assertions and unmodified `npm ci`.
- Zod 4 error/custom-issue behavior: existing schemas must retain fail-closed validation; pinned by Task 3's typecheck plus focused config/registry/deployment/MCP tests and Task 5's full suites.

---

### Task 1: Preserve Worker Report Language Through Extraction and Repair

**Files:**
- Modify: `tests/unit/role-prompt-guidelines.test.ts`
- Modify: `dispatcher/core/schema-validator.ts:302-375`

**Interfaces:**
- Consumes: `ResultSchemaValidator.validateOrExtract(options)` and controlled `InferenceBackend` mocks.
- Produces: unchanged method signature and result schema; extraction prompts additionally preserve source language.

- [ ] **Step 1: Write the failing initial-extraction regression test**

Add a test named `preserves Chinese report language through structured extraction`. Feed a Chinese `ScoutResult` Markdown report to a controlled extractor that returns English unless the system prompt explicitly requires preservation of the worker report's language. Assert the returned `summary` remains Chinese and paths/enum-compatible fields remain unchanged.

- [ ] **Step 2: Write the failing schema-repair regression test**

Make attempt one return schema-invalid JSON and attempt two inspect both the system language rule and the presence of the original Chinese worker report in the repair user prompt. Return valid Chinese JSON only when both are present; assert `usedExtractor === true`, `valid === true`, and exactly two backend calls.

- [ ] **Step 3: Run the focused tests and verify the new cases fail**

Run: `npm run build && node --test dist/tests/unit/role-prompt-guidelines.test.js`
Expected: existing tests pass; the two new language-preservation cases fail.

- [ ] **Step 4: Implement the minimal prompt fix**

Add a system rule requiring human-readable values to preserve the worker report's language and technical identifiers. Include the original `## Worker Report` block in the repair user prompt along with validation errors and previous invalid output.

- [ ] **Step 5: Run the focused tests and verify they pass**

Run: `npm run build && node --test dist/tests/unit/role-prompt-guidelines.test.js`
Expected: all tests pass with zero failures.

### Task 2: Pin Zero-Model UI Inspector Result Contract

**Files:**
- Modify: `tests/integration/zero-model-tools.test.ts`
- Read: `dispatcher/core/zero-model-fallback.ts:452-663`
- Read: `schemas/ui-inspector-result.json`

**Interfaces:**
- Consumes: real `runZeroModelFallback(...)` execution and `ResultSchemaValidator`/Ajv schema validation.
- Produces: regression evidence only; production types and fallback output remain unchanged.

- [ ] **Step 1: Add the real fallback contract test**

Execute the UI Inspector zero-model fallback with deterministic temporary inputs. Assert `detected_text` is a string array, `issues` is empty, `inspected_images` contains only supplied input paths, and the complete object validates against `schemas/ui-inspector-result.json`.

- [ ] **Step 2: Run the fallback suite**

Run: `npm run build && node --test dist/tests/integration/zero-model-tools.test.js`
Expected: all tests pass, confirming the earlier suspected type mismatch is not a defect.

### Task 3: Repair Dependencies and Reproducible Installation

**Files:**
- Modify: `package.json`
- Modify: `package-lock.json`
- Test: existing config, registry, deployment, MCP, and Dashboard suites

**Interfaces:**
- Consumes: npm `overrides`, Zod schemas, MCP SDK peer support, Vite prerender build.
- Produces: an official-registry lockfile resolving no known vulnerable package versions.

- [ ] **Step 1: Capture the pre-fix dependency gate**

Run: `npm audit --json`
Expected: nonzero exit with the eight previously identified affected packages.

- [ ] **Step 2: Apply compatible dependency versions**

Set `zod` to `^4.6.7`, update `@modelcontextprotocol/sdk` to `^1.32.3`, add the narrow Hono `4.13.26` and scoped `node-html-parser@9.0.23` overrides, and replace every `http://mirrors.tencentyun.com/npm/` lockfile prefix with `https://registry.npmjs.org/`.

- [ ] **Step 3: Regenerate and install through standard npm commands**

Run: `npm install --package-lock-only --registry=https://registry.npmjs.org && npm ci`
Expected: both exit zero without `--replace-registry-host`, temporary lockfile edits, or mirror workarounds.

- [ ] **Step 4: Verify versions, lockfile provenance, and audit**

Run: `npm ls zod hono node-html-parser css-select css-what domutils --depth=5 && npm audit --json`
Expected: Zod 4.6.7+, Hono 4.13.26+, HTML parser 9.0.23+, patched CSS dependencies, no Tencent URLs, zero vulnerabilities.

- [ ] **Step 5: Expose and resolve compatibility failures**

Run: `npm run typecheck && npm run build`
Expected: both TypeScript projects and the Vite build exit zero. If Zod 4 reports an API incompatibility, make only the corresponding schema API migration and add/retain a focused validation test.

- [ ] **Step 6: Run focused consumers**

Run the compiled config, registry, deployment-profile/strategy, MCP client/server, and `p41-dashboard-v3` tests through the project's test runner or `node --test` after build.
Expected: zero failures; Dashboard static assets and CSP/auth contracts remain intact.

### Task 4: Reconcile Bug Tracker and Roadmap

**Files:**
- Modify: `docs/dev/bug-tracker.md`
- Modify: `docs/dev/roadmap.md`

**Interfaces:**
- Consumes: verified results from Tasks 1–3 and existing BUG/status conventions.
- Produces: BUG-021/BUG-022/BUG-023 records and a current, internally consistent tracking narrative.

- [ ] **Step 1: Register defects and evidence**

Add BUG-021 (P1 lockfile clean-install failure), BUG-022 (P1 vulnerable dependencies), and BUG-023 (P2 extraction language loss) with actual root causes and verification evidence. Record the UI Inspector regression in verification without filing a false defect; leave BUG-020 tracked.

- [ ] **Step 2: Reconcile Roadmap status**

Use `v0.11.0 / 0404e0b` as the pre-fix source baseline and label node versions as historical 2026-12-25 evidence. Reconcile P16/P34/P41 status and open inventory, preserving the separate `video.product_promo` deferral and all explicit Windows/deferred gates.

- [ ] **Step 3: Check documentation consistency**

Search for stale active claims and run `git diff --check`.
Expected: no conflicting current-status statements, whitespace errors, or claims of unperformed live validation.

### Task 5: Full Verification and mac-m5 Deployment

**Files:**
- Modify only if a verification failure identifies a defect within this scope.

**Interfaces:**
- Consumes: all preceding task deliverables.
- Produces: verified build, zero-vulnerability install, and running mac-m5 services.

- [ ] **Step 1: Run full automated gates**

Run: `npm test && npm run test:security && git diff --check`
Expected: all tests pass with only documented platform/opt-in skips and no whitespace errors.

- [ ] **Step 2: Recheck clean installation and dependency audit**

Run: `npm ci && npm audit && npm run build`
Expected: standard install and build pass; audit reports zero vulnerabilities.

- [ ] **Step 3: Restart and verify mac-m5 services**

Restart `com.kestreldock.serve` and the KDK Web process using the existing local deployment layout. Verify `/health`, `/`, and the hashed frontend asset all return HTTP 200 and `/health` reports `ok: true` with version `0.11.0`.

- [ ] **Step 4: Exercise real Chinese extraction when available**

Run a controlled Chinese Scout task through the existing local execution path and compare raw and structured summaries. If no model is available, keep the deterministic extractor evidence and report the live check as unexecuted.

- [ ] **Step 5: Inspect final workspace**

Run: `git status --short --branch`
Expected: only intended tracked modifications plus the pre-existing untracked `outputs/`; remove only temporary files created by this work.
