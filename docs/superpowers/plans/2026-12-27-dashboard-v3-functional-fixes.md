# Dashboard v3 Functional Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix the five browser-confirmed Dashboard v3 defects without changing REST contracts.

**Architecture:** Add pure frontend normalizers for wire-to-view data and pure Agent action guards consumed by Preact components. Verify behavior through Node tests, the full project suites, and isolated Chrome.

**Tech Stack:** TypeScript, Preact, Vite, Node test runner, Chrome CDP.

**Spec:** `docs/superpowers/specs/2026-12-27-dashboard-v3-functional-fixes-design.md`

## Global Constraints

- Preserve existing REST responses and legacy Dashboard behavior.
- Local probe must target `mac-m5`; tool slots must show `0/6`; storage must show real values.
- Built-in Agents are read-only; effectively disabled Agents cannot start chat.
- Custom deletion requires an explicit ID-bearing confirmation and exactly one API call after acceptance.
- No commit/push unless separately requested; leave `outputs/` untouched.

## Review Focus

- Remote nodes already using `id`: normalization must preserve them; pinned by Task 1 remote-node test.
- Missing readiness/storage fields: show honest fallback rather than fabricated values; pinned by Task 1 empty-payload test.
- Custom Agents without `source`: remain editable/deletable subject to confirmation; pinned by Task 2 policy test.
- Delete cancellation and built-in delete attempts: zero API calls; pinned by Task 2 deletion test.
- Existing REST/legacy Dashboard compatibility: pinned by Task 3's P41/static and full-suite verification.

---

### Task 1: Normalize Fleet, Scheduler, Readiness, and Storage Data

**Files:**
- Create: `web/src/lib/dashboard-data.ts`
- Modify: `web/src/lib/api.ts`
- Modify: `web/src/App.tsx`
- Modify: `web/src/features/fleet/FleetWorkbench.tsx`
- Create: `tests/unit/dashboard-v3-data-contracts.test.ts`

**Interfaces:**
- Produces: `normalizeNode(input: unknown): NodeSummary`, `normalizeNodesResponse(input): NodeSummary[]`, `normalizeStatusSnapshot(input): StatusSnapshot`, `normalizeStorageStatus(input): StorageStatusSummary`.
- Consumes: existing `api.getStatus/getNodes/getStorageStatus` responses.

- [ ] **Step 1: Write failing normalization tests**

Load the real pure TypeScript module through the existing TypeScript compiler and execute functions with the observed mac-m5 payloads. Assert `id === 'mac-m5'`, tool limit `6`, readiness `verified/reachable_unverified`, storage `47.2`, nonzero available/run bytes, remote `id` preservation, and safe empty-input fallbacks.

- [ ] **Step 2: Run tests and verify they fail**

Run: `npm run build && node --test dist/tests/unit/dashboard-v3-data-contracts.test.js`
Expected: failure because the normalization module does not exist.

- [ ] **Step 3: Implement pure normalizers and wire consumers**

Add typed wire contracts and the four functions. Use them in `App.refreshAll` for status/nodes and in `FleetWorkbench` for storage. Extend UI types for canonical readiness while retaining existing consumers.

- [ ] **Step 4: Run focused tests and frontend checks**

Run: `npm run build && node --test dist/tests/unit/dashboard-v3-data-contracts.test.js && npm run typecheck:web`
Expected: all pass.

### Task 2: Enforce Agent Lifecycle Controls and Confirmed Deletion

**Files:**
- Create: `web/src/features/agents/agent-lifecycle.ts`
- Modify: `web/src/lib/api.ts`
- Modify: `web/src/features/agents/AgentsWorkbench.tsx`
- Modify: `web/src/App.tsx`
- Create: `tests/unit/dashboard-v3-agent-lifecycle.test.ts`
- Modify: `scripts/run-tests.mjs`

**Interfaces:**
- Produces: `getAgentActionPolicy(agent): { canEdit; canSave; canDelete; canChat; reason }` and `requestAgentDeletion(agent, confirm, deleteAgent): Promise<boolean>`.
- Consumes: `AgentSummary.source`, `effective_enabled`, and existing `api.deleteAgent/onChatWithAgent`.

- [ ] **Step 1: Write failing lifecycle tests**

Cover built-in read-only policy, `effective_enabled: false` chat denial, ordinary custom editing, deletion cancellation with zero calls, accepted deletion with one exact-ID call, and built-in deletion denial with zero calls.

- [ ] **Step 2: Run tests and verify they fail**

Run: `npm run build && node --test dist/tests/unit/dashboard-v3-agent-lifecycle.test.js`
Expected: failure because the lifecycle module does not exist.

- [ ] **Step 3: Implement guards and component behavior**

Add the pure policy/deletion helper. Disable or hide built-in editing/save/delete and unavailable chat actions; show the lifecycle reason. Route custom deletion through an ID-bearing `window.confirm` before one API call. Guard save/chat handlers as well as controls. Register both new test files in the canonical security suite.

- [ ] **Step 4: Run focused and Dashboard tests**

Run: `npm run build && node --test dist/tests/unit/dashboard-v3-data-contracts.test.js dist/tests/unit/dashboard-v3-agent-lifecycle.test.js dist/tests/integration/p41-dashboard-v3.test.js && npm run typecheck:web`
Expected: all pass.

### Task 3: Record Fixes and Run Full Verification

**Files:**
- Modify: `docs/dev/bug-tracker.md`
- Modify: `docs/dev/roadmap.md`

- [ ] **Step 1: Register the defects**

Add BUG-024 through BUG-028 for node identity, storage, readiness/scheduler, built-in Agent lifecycle, and delete confirmation, respectively, with actual evidence after verification. Keep BUG-020 tracked.

- [ ] **Step 2: Run all automated gates**

Run: `npm test && npm run test:security && git diff --check`
Expected: zero failures with only documented platform/opt-in skips.

- [ ] **Step 3: Record verification**

Update the bug details and Roadmap changelog with the actual test results; add no unexecuted live claims.

### Task 4: Independent Review and Real-Chrome Acceptance

**Files:**
- Modify only for confirmed in-scope review findings.

- [ ] **Step 1: Obtain independent review**

Review the complete diff against the spec, especially remote-node compatibility, disabled Agent behavior, and deletion cancellation. Fix Critical/Important findings through regression tests.

- [ ] **Step 2: Deploy mac-m5 and repeat browser checks**

Build, restart KDK/Web, then use isolated Chrome to verify local `mac-m5` name/version, successful probe, `0/6` tool slots, real storage values, built-in read-only controls, and disabled Agent chat denial. Custom-delete cancellation is covered by the automated exact-call regression because the local catalog has no custom Agent. Do not execute actual deletion, message sending, fleet upgrade, or paid L3 inference.

- [ ] **Step 3: Inspect final workspace**

Run: `git status --short --branch`
Expected: only intended changes plus pre-existing `outputs/`; clean temporary browser artifacts created by this task.
