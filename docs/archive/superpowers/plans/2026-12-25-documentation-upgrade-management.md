# Documentation Cleanup and Upgrade Management Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace obsolete operator documentation with a current bilingual upgrade-management guide and consistent documentation entry points.

**Architecture:** Keep federation and configuration guides as the network and variable references, and add one dedicated release-lifecycle guide for operators. Remove only the obsolete fixed-node prototype document; preserve historical release notes, baselines, Roadmap records, and design archives.

**Tech Stack:** Markdown, current KestrelDock CLI/installer implementation, shell-based documentation checks.

**Spec:** `docs/superpowers/specs/2026-12-25-documentation-upgrade-management-design.md`

## Global Constraints

- Keep English and Simplified Chinese content aligned.
- Use placeholders rather than real credentials, private addresses, or user-specific paths.
- Confirm commands against the current implementation; do not change runtime code or release versions.
- Do not commit or push unless the user explicitly requests it.

## Review Focus

- Old-node bootstrap: must retain authenticated transfer, checksum, and host-key requirements (Task 1, Step 4).
- `kdk fleet sync`: dry-run is the default; `--apply` is required for execution and `--force` is recovery-only (Task 1, Step 4).
- Hub versus node updates: the CLI node rollout must not be described as a Hub self-update (Task 1, Step 4).
- Private cache plus Cloudflare: preserve both the Tailscale listener and any existing loopback tunnel target (Task 1, Step 4).
- Deleted-document links and stale versions: no active guide may retain them (Tasks 2 and 3).

---

### Task 1: Bilingual Upgrade Management Guide

**Files:**
- Create: `docs/UPGRADE_MANAGEMENT.md`
- Create: `docs/UPGRADE_MANAGEMENT.zh-CN.md`
- Reference: `dispatcher/cli/index.ts`, `docs/CONFIGURATION.md`, `docs/MULTI_NODE_FEDERATION.md`, `scripts/install.sh`, `scripts/deploy/README.md`, `docs/DEVELOPMENT.md`

**Interfaces:**
- Produces the operator entry point linked as `UPGRADE_MANAGEMENT.md` / `UPGRADE_MANAGEMENT.zh-CN.md` by Tasks 2 and 3.

- [ ] **Step 1: Record the current command contract**

Confirm `fleet status|verify|sync`, `--target`, `--tag`, default dry-run, `--apply`, and `--force` against `dispatcher/cli/index.ts`; confirm cache variables and installer options against the reference files.

- [ ] **Step 2: Write the English guide**

Cover architecture, preflight, dry-run, canary and serial rollout, Hub/node distinction, private Hub cache persistence, authenticated offline bootstrap, verification, rollback/recovery, and troubleshooting.

- [ ] **Step 3: Write the aligned Simplified Chinese guide**

Keep the same sections, commands, safety conditions, and related-guide links with localized operator wording.

- [ ] **Step 4: Check the guide against the Review Focus cases**

Verify the text explicitly covers authenticated old-node bootstrap, dry-run/apply/force semantics, the Hub/node boundary, simultaneous private and loopback health checks, exact commit and previous-release validation, and explicit known-good-version recovery.

### Task 2: Remove Obsolete Guidance and Repair Entry Points

**Files:**
- Delete: `docs/NETWORK_OPERATIONS.md`
- Modify: `docs/README.md`
- Modify: `README.md`, `README.zh-CN.md`
- Modify: `docs/GETTING_STARTED.md`, `docs/GETTING_STARTED.zh-CN.md`
- Modify: `docs/CLI_REFERENCE.md`, `docs/CLI_REFERENCE.zh-CN.md`
- Modify: `docs/CONFIGURATION.md`, `docs/CONFIGURATION.zh-CN.md`
- Modify: `docs/MULTI_NODE_FEDERATION.md`, `docs/MULTI_NODE_FEDERATION.zh-CN.md`
- Modify: `docs/DEVELOPMENT.md`, `docs/DEVELOPMENT.zh-CN.md`

**Interfaces:**
- Consumes the guide paths created in Task 1.
- Produces a documentation tree with no active dependency on `NETWORK_OPERATIONS.md`.

- [ ] **Step 1: Replace obsolete fleet-operation links**

Delete `docs/NETWORK_OPERATIONS.md` and point upgrade/operations entries to the new guide; retain federation links for general network setup.

- [ ] **Step 2: Correct stale installation and version information**

Update v0.7.1/v0.9.1 examples to the current package release or a clear `vX.Y.Z` placeholder. Update the documentation index version and Roadmap range summary without changing historical documents.

- [ ] **Step 3: Add fleet commands and related-guide links**

Add `fleet status`, `fleet verify`, `fleet sync`, `node restart`, and the upgrade guide to both CLI references. Link the new guide from configuration, federation, development, root READMEs, and Getting Started.

- [ ] **Step 4: Search for obsolete references**

Run a repository documentation search excluding `outputs/`, historical design archives, and Roadmap history. Expected: no active link to `NETWORK_OPERATIONS.md` and no v0.7.1/v0.9.1 current-install examples.

### Task 3: Documentation Verification

**Files:**
- Review all files changed in Tasks 1 and 2.

**Interfaces:**
- Produces the final verified documentation change set.

- [ ] **Step 1: Validate relative Markdown links**

Check each new or edited local Markdown target, including both language variants and the deleted-file references. Expected: all targets exist.

- [ ] **Step 2: Recheck command and safety wording**

Compare all new fleet, installer, cache, and recovery examples with the current implementation. Expected: no unsupported CLI flag or automatic-Hub-upgrade claim.

- [ ] **Step 3: Run repository checks**

Run `git diff --check`, inspect `git status --short`, and run the existing documentation-relevant test/check command if one exists; otherwise report the manual link and command checks performed. Do not create test scaffolding solely for this documentation task.
