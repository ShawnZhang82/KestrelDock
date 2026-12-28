# Install, Dependency Security, and Extraction Fixes Design

Date: 2026-12-27
Baseline: `main@0404e0b`, package version `0.11.0`

## Intent

Make a clean install reproducible, remove the currently reported dependency vulnerabilities without unnecessary downgrades, preserve worker-report language during structured extraction, and bring tracking documents back in line with the delivered system.

## Scope

- Normalize lockfile package URLs and verify a standard clean install.
- Upgrade Zod and affected direct/transitive dependencies to patched compatible versions.
- Preserve the source worker report's natural language in schema extraction and repair attempts.
- Add regression coverage for the confirmed zero-model `UIInspectorResult` contract.
- Reconcile current Roadmap and Bug Tracker entries with the implemented code and explicit operator deferrals.

BUG-020 modularization, cross-node/asynchronous session cleanup, P16 product-promo work, P26.7, static edition packages, and enterprise governance remain outside this change.

## Current Findings

- 113 lockfile URLs use `http://mirrors.tencentyun.com/npm/...`; that host does not resolve on mac-m5. Replacing only the hostname retains the invalid `/npm/` path, so the complete prefix must be normalized.
- `zod@3.25.76` is a direct runtime dependency affected by GHSA-mrhx-c7xc-m3w5. Zod `4.6.7` is patched and `@modelcontextprotocol/sdk` accepts both Zod 3 and Zod 4.
- `hono@4.13.24` is below the patched `4.13.26` release.
- `@preact/preset-vite` reaches vulnerable CSS/HTML parser packages through `vite-prerender-plugin` and `node-html-parser`. `node-html-parser@9.0.23` is outside the vulnerable range and selects `css-select@7`, whose current dependency ranges admit patched `css-what` and `domutils` versions.
- `dispatcher/core/schema-validator.ts` has grounding and image-provenance extraction rules but no language-preservation rule.
- `zero-model-fallback.ts` defines `notes: string[]`; assigning it to `detected_text` agrees with `schemas/ui-inspector-result.json`. This item needs a regression test, not a production-code type change.
- Roadmap status and inventory entries conflict with P34/P41 delivery records and the current package baseline.

## Approaches

### Chosen: compatible patched upgrades

Upgrade Zod to `4.6.7`, update the MCP SDK within its current compatible release line, pin Hono to a patched compatible release, and override the prerender plugin's HTML parser to `node-html-parser@9.0.23`. Normalize the lockfile to the official npm registry and regenerate it through npm. Validate actual TypeScript API compatibility and the production frontend build.

This removes the vulnerable versions while preserving the current application architecture.

### Rejected: audit-directed force fixes and preset downgrade

`npm audit fix --force` proposes a Preact preset downgrade and a Zod major upgrade without accounting for application compatibility. Downgrading the preset adds old-version exposure and does not address the direct Zod runtime advisory. Manual force-fixing therefore is not an acceptable implementation strategy.

## Implementation Design

### Dependency and install repair

- Set direct `zod` to `^4.6.7` and `@modelcontextprotocol/sdk` to the current compatible `1.32.x` patch release.
- Add the narrowest npm overrides needed for Hono and the prerender HTML parser; avoid unrelated dependency upgrades.
- Replace the complete Tencent mirror prefix with `https://registry.npmjs.org/` and regenerate `package-lock.json` using npm's standard resolver.
- Confirm the lockfile contains no Tencent mirror URLs or vulnerable resolved versions.
- Run a real `npm ci` without registry substitution flags, followed by both TypeScript projects and the Vite production build.
- Run `npm audit --json`; the acceptance target is zero known vulnerabilities across the entire resolved dependency tree. If a patched override proves API-incompatible, choose another patched compatible parser release rather than weakening or suppressing audit results. If a new advisory appears outside the initially identified chains, a minimal compatible patched upgrade is in scope; if none exists, stop and report the blocker rather than hiding it.

### Language-preserving extraction

- Add a general extraction rule requiring human-readable values to retain the worker report's language and existing technical identifiers. JSON keys, enum values, paths, and schemas remain unchanged.
- Keep the rule active in the initial extraction request and the schema-repair path. The repair request must not drop the original report context needed to obey that rule.
- Do not perform language detection or translation in TypeScript; the extractor receives the source report and an explicit preservation contract.
- Add a test using a Chinese Markdown worker report whose mock extractor translates when the rule is absent and preserves Chinese only when the prompt contains the new contract. Assert both the prompt and structured result.

### Zero-model UI Inspector contract

- Add a regression test that executes the real zero-model UI Inspector fallback and validates its result against `schemas/ui-inspector-result.json`.
- Assert `detected_text` remains a string array and no image paths or findings are invented.

### Documentation reconciliation

- Update the Roadmap baseline to the current release/commit without inventing new live-node evidence.
- Reconcile P16 and P41 status/inventory descriptions while preserving the operator's explicit deferral of the separate `video.product_promo` template.
- Register the reproducible lockfile install failure, vulnerable dependency set, and language-loss defect as BUG-021 (P1), BUG-022 (P1), and BUG-023 (P2), respectively, using the existing overview/detail/verification structure. Record the confirmed non-defect UI Inspector check only in verification evidence; keep BUG-020 tracked.
- Preserve existing completed history rather than rewriting it as though earlier verification covered these new fixes.
- Keep historical per-node versions explicitly labeled as the last verified 2026-12-25 baseline. Do not replace them with unverified current fleet claims.
- Cite the pre-fix `v0.11.0 / 0404e0b` source baseline and record the final fix commit only after a separately requested commit exists. This change does not cut or tag a release.

## Test and Acceptance Strategy

Use test-driven development for behavior changes:

1. Add the language-extraction and zero-model regression tests and demonstrate the language test fails before the prompt change.
2. Apply the minimal extraction fix and show the focused tests pass.
3. Apply dependency/lockfile changes and run typecheck/build to expose Zod or parser incompatibilities.
4. Run focused Role, Schema, zero-model, Dashboard, and MCP tests.
5. Run `npm test`, `npm run test:security`, and `git diff --check`.
6. Verify `npm ci` from the committed lockfile with no special registry flags and verify `npm audit` reports zero vulnerabilities.
7. Rebuild and restart mac-m5 KDK/Web only after all static and automated checks pass; verify `/health`, `/`, and the hashed frontend asset. Run a real Chinese extraction acceptance task if the configured local model is available, and report separately if live model execution is unavailable.

## Constraints

- Preserve public REST, Role, Worker, and result-schema contracts.
- Do not weaken security tests, suppress advisories, or hide unresolved audit findings.
- Do not modify or commit the untracked `outputs/` directory.
- Do not include BUG-020 or deferred feature work in this hardening change.
