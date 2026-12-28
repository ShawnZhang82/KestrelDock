# P42 Dynamic Runtime Subagents & Context Governance Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enable KestrelDock assistants to dynamically create bounded runtime subagent instances, auto-run safe local read-only reviews, require explicit card-based user confirmation before risky/open-ended subagent execution, and reduce multi-turn token bloat via bounded delegation results and stale tool-output folding.

**Architecture:** Runtime instances live in SQLite `subagent_instances` and are resolved on demand through `AgentRegistry.getAgent`/`getAgentVersion` via an injected ephemeral resolver (`source: 'ephemeral_instance'`, `chat_exposure: 'subagent'`), so Pro delegation, `result_schema` validation, `allowed_workers`, and restart recovery work without changing `DispatchRequest` persistence or `listAgents()` candidate lists. Proposals live in SQLite `subagent_proposals` with atomic `pending → running/cancelled` transitions and run child fan-out + synthesis continuation asynchronously after HTTP `202`.

**Tech Stack:** TypeScript (ESM backend compiled to `dist/`, Preact + Vite `web/src`), `node:sqlite` `DatabaseSync`, Zod 4, `node:test` + `node:assert/strict`.

**Spec:** `docs/superpowers/specs/2026-12-28-dynamic-subagents-and-context-design.md`

## Global Constraints

- Never push to GitHub unless the user explicitly asks; commit locally on branch `feat/dynamic-subagents` and merge into local `main` after verification.
- Never commit, delete, or touch untracked `outputs/`.
- `web/src` must never use `dangerouslySetInnerHTML` or `.innerHTML =` (`tests/unit/dashboard-v3-retire-legacy.test.ts` guard); CSP is `script-src 'self'`.
- Preserve OpenAI tool-message pairing (`role: 'tool'`, `tool_call_id`, `name`, array order/length) when folding tool outputs; never overwrite Role `soulContent` (L1) for runtime subagent instances.
- All new test files must be added once to `SECURITY_TEST_FILES` in `scripts/run-tests.mjs` (keep runner tests green via `npm run test:runner`).
- TDD: write failing tests and verify RED before production code; run focused tests and full `npm test` before merging.
- Repository methods filter `tenant_id = ?` when `tenantId !== undefined`; service-level cross-tenant reads/decisions fail closed (`null`/404). Guard optional new `stateStore` methods with `?.()` or callback deps so existing hand-rolled `stateStore` fakes in unit tests do not throw.
- `createRuntimeDelegationHook` defaults `subagentPolicy` to `'auto_all'` when omitted (backward compatible for existing unit tests); `TaskExecutionEngine` passes explicit `params.subagentPolicy ?? execAgent?.subagent_policy ?? 'auto_review'`.

## Review Focus

1. Cross-thread `instance_id` reuse or guessed `sa_` `targetAgentId` from another chat thread/tenant → must be denied (`subagent_instance_forbidden`), and `sa_` IDs with `threadId === null` may not be looked up by `instance_id` on another run.
2. Two concurrent HTTP approvals on the same `pending` proposal → exactly one succeeds (`claimForDecision` changes count), second returns 409, child runs are never double-started.
3. Huge child `result` payloads (50KB+) or many large tool outputs → serialized delegation tool message ≤ 6,000 chars, fold pass preserves tool_call pairing, is idempotent on re-run, and never folds below `triggerChars`.
4. Synthesis runs must never create new proposals (infinite loop) → always dispatched with `allowRuntimeDelegation: false`.
5. Existing tests using partial `roleRegistry.resolve` fakes (no `write_access`) or partial `stateStore` fakes (no new subagent methods) → remain green because policy gate defaults to `'auto_all'` at hook level and `AgentTeamService` guards optional hooks/methods.

---

### Task 1: SQLite Subagent Instance & Proposal Repositories

**Files:**
- Modify: `dispatcher/core/store/schema.ts` (append two tables + indexes inside `initializeStateStoreSchema`)
- Create: `dispatcher/core/store/subagent-instance-repository.ts`
- Create: `dispatcher/core/store/subagent-proposal-repository.ts`
- Modify: `dispatcher/core/state-store.ts` (declare repo fields, instantiate in constructor, add wrapper methods)
- Test: `tests/integration/subagent-stores.test.ts`

**Interfaces:**
- Produces:
  - `SubagentInstanceRecord` (`instanceId, threadId, originRunId, tenantId, baseRole, label, spec: Record<string, unknown>, status: 'active'|'archived', runCount, createdAt, lastUsedAt`).
  - `SubagentInstanceRepository(db)` methods: `create({ instanceId, threadId?, originRunId?, tenantId?, baseRole, label, spec }): SubagentInstanceRecord`, `get(id): SubagentInstanceRecord | null`, `listByThread(threadId, { tenantId?, limit? }?): SubagentInstanceRecord[]`, `markUsed(id): void`, `archive(id): boolean`, `deleteByThread(threadId, tenantId?): number`, `pruneArchived(maxKeep = 2000): number`.
  - `SubagentProposalItem` (`itemId, kind: 'agent'|'instance', agentId: string|null, instanceId: string|null, role, label, task, inputs?: Record<string, unknown>, runId: string|null`).
  - `SubagentProposalRecord` (`proposalId, threadId, parentRunId, parentAgentId, parentRole, tenantId, status: 'pending'|'running'|'completed'|'cancelled'|'failed', decision: 'approve'|'inline'|'cancel'|null, policy, reason, items: SubagentProposalItem[], originalRequest, parentSummary, workspace, originMessageId: number|null, synthesisRunId: string|null, error, createdAt, decidedAt, finishedAt`).
  - `SubagentProposalRepository(db)` methods: `create({ proposalId, threadId?, parentRunId, parentAgentId?, parentRole, tenantId?, policy, reason, items, originalRequest, workspace? })`, `get(id)`, `list({ threadId?, parentRunId?, tenantId?, limit? })`, `claimForDecision(id, decision)` returning `{ ok: true, proposal } | { ok: false, code: 'not_found'|'already_decided' }` (`cancel` sets status `cancelled` + `finishedAt`; `approve`/`inline` set `status: 'running'`), `appendItemsToPendingProposal(id, items, maxItems = 6)` returning updated record or `null` if not pending, `setParentSummary(parentRunId, summary, originMessageId)` (only sets `origin_message_id` where NULL), `updateProgress(id, { items?, synthesisRunId? })`, `finish(id, status: 'completed'|'failed', error?)`, `deleteByThread(threadId, tenantId?): number`.
  - `StateStore` methods mirroring those names in snake/camel convention matching file: `createSubagentInstance`, `getSubagentInstance`, `listSubagentInstancesByThread`, `markSubagentInstanceUsed`, `archiveSubagentInstance`, `deleteSubagentInstancesByThread`, plus `createSubagentProposal`, `getSubagentProposal`, `listSubagentProposals`, `claimSubagentProposalDecision`, `appendItemsToPendingSubagentProposal`, `setSubagentProposalParentSummary`, `updateSubagentProposalProgress`, `finishSubagentProposal`, `deleteSubagentProposalsByThread`.

- [ ] **Step 1: Write failing integration test** `tests/integration/subagent-stores.test.ts` covering: instance CRUD, `listByThread` tenant filtering, `markUsed` increments `runCount`, `archive` sets status and `pruneArchived` bounds archived rows, `deleteByThread` only deletes target thread; proposal create/get/list by `threadId` & `parentRunId`, `claimForDecision` double-claim (only first `ok: true`), `appendItemsToPendingProposal` appends up to `maxItems` and refuses non-pending, `setParentSummary` preserves original `originMessageId`, `updateProgress`/`finish` persist fields, cascade `deleteByThread`.
- [ ] **Step 2: Run RED** `npm run build` (compile) or `npx tsc -p tsconfig.json` then `node --test dist/tests/integration/subagent-stores.test.js` → fails (missing tables/methods).
- [ ] **Step 3: Implement** schema tables/indexes, both repositories (follow `team-repository.ts` style with `redactSensitiveText`/`redactSensitiveJson` on persisted text/JSON and parameter-bound SQL), and `StateStore` delegation methods.
- [ ] **Step 4: Run GREEN** `npm run build && node --test dist/tests/integration/subagent-stores.test.js` → pass.
- [ ] **Step 5: Commit** `git add ... && git commit -m "feat(p42): add subagent instance and proposal stores"`.

---

### Task 2: Delegation Result Budget & Stale Tool Output Folding

**Files:**
- Create: `dispatcher/core/delegation-result-budget.ts` (zero runtime imports — pure TS)
- Modify: `dispatcher/adapters/generic-agent.ts` (around tool loop `turn` start and collaboration `resultStr` at `:755`)
- Test: `tests/unit/delegation-context-budget.test.ts`

**Interfaces:**
- Produces:
  - `summarizeDelegationResultForTool(resultPayload: Record<string, unknown>, opts?: { maxSummaryChars?: number; maxPreviewChars?: number }): Record<string, unknown>` — for `decision === 'proposed'` returns compact `{ ok, decision: 'proposed', proposal_id, status: 'awaiting_user_confirmation', message }`; otherwise bounded `{ ok, decision, run_id?, status?, summary (≤ maxSummaryChars default 1500), findings? (max 8 items from result.findings with severity, path, line_start, title ≤160, recommendation ≤240), result_preview? (JSON string ≤ maxPreviewChars default 1200 when no findings array), result_truncated, report_ref?: { run_id, endpoint }, error_code?, error_message? (≤500) }`; always `JSON.stringify(out).length <= 6000`.
  - `foldStaleToolMessages<T extends { role: string; content?: unknown; name?: string }>(messages: readonly T[], opts?: { keepRecent?: number; minFoldChars?: number; triggerChars?: number }): { messages: T[]; foldedCount: number; savedChars: number }` — defaults `keepRecent=6, minFoldChars=1200, triggerChars=12000`; non-mutating; returns same `messages` reference when `foldedCount === 0`; replaces eligible old tool contents with `[Archived tool output | tool=<name> | chars=<origLen> | preview=<first 160 single-line chars>]`, skipping strings already starting with `[Archived tool output |`; only folds when total foldable excess ≥ `triggerChars`.
- Consumes (in `generic-agent.ts`): both functions imported directly.

- [ ] **Step 1: Write failing unit test** `tests/unit/delegation-context-budget.test.ts` asserting: 50KB nested `result` & 10KB `summary` produce `JSON.stringify` ≤ 6000 with `summary.length ≤ 1500`, `findings` ≤ 8 items, `result_truncated: true`, and original input object unmodified; `proposed` result preserves `proposal_id` and stays < 1000 chars; folding keeps last 6 tool messages, skips small tools (<1200), skips already-archived strings (idempotent second call `foldedCount: 0`), preserves length/`tool_call_id`/`name`/`role` on every message, and does nothing below `triggerChars`.
- [ ] **Step 2: Run RED** `npm run build` fails or test fails on missing module/exports.
- [ ] **Step 3: Implement** `delegation-result-budget.ts` pure helpers.
- [ ] **Step 4: Wire `generic-agent.ts`**: at top of each turn call `foldStaleToolMessages(messages)` and `messages.splice(0, messages.length, ...folded.messages)` when `foldedCount > 0` + emit `context_tool_outputs_folded` event; for collaboration tool `delegate_subtask` set `const resultStr = JSON.stringify(summarizeDelegationResultForTool(resultPayload))` (leave non-delegation collaboration tools unchanged).
- [ ] **Step 5: Run GREEN** `npm run build && node --test dist/tests/unit/delegation-context-budget.test.js dist/tests/unit/assistant-subagent-delegation.test.js` → pass (note: existing test line 294 asserts schema `required` includes `agent_id` — unchanged in this task).
- [ ] **Step 6: Commit** `git commit -m "feat(p42): bound delegation tool results and fold stale tool outputs"`.

---

### Task 3: Runtime Instance Spec Validation & AgentRegistry Ephemeral Resolution

**Files:**
- Create: `dispatcher/core/subagent-instance.ts`
- Modify: `dispatcher/core/agent-registry.ts` (`source` union, `subagent_policy` on schemas, `subagent_policy` on `upsertAgent` & `AgentOverlayPatchSchema`, `setEphemeralAgentResolver`, `getAgent`/`getAgentVersion` fallback)
- Modify: `dispatcher/core/dispatcher/agent-operations-service.ts` (`getAgentConfigView` add `subagent_policy`)
- Modify: `dispatcher/core/dispatcher.ts` (wire `setEphemeralAgentResolver` after `stateStore` init)
- Test: `tests/unit/subagent-instance-registry.test.ts`

**Interfaces:**
- Produces (`subagent-instance.ts`):
  - `SUBAGENT_INSTANCE_ID_PREFIX = 'sa_'`, `SUBAGENT_POLICIES = ['auto_review', 'always_ask', 'auto_all'] as const`, `type SubagentPolicy`, `type RuntimeSubagentSpec`, `RuntimeSubagentSpecSchema`.
  - `isSubagentInstanceId(id: string): boolean`.
  - `validateRuntimeSubagentSpec(args: { spec: unknown; roleRegistry: RoleRegistry; parentDataPolicy: 'local_only'|'cloud_allowed'; validateMcpBindings?: ValidateMcpBindingsFn }): { spec: RuntimeSubagentSpec; role: RoleDefinition; dataPolicy: 'local_only'|'cloud_allowed' }` — throws `PolicyViolationError` (`invalid_subagent_spec`, `subagent_role_unavailable`, `delegation_policy_denied`, `subagent_worker_not_allowed`).
  - `buildEphemeralAgentEntry({ instance, roleRegistry }: { instance: SubagentInstanceRecord; roleRegistry: RoleRegistry }): AgentRegistryEntry | undefined` — returns undefined if `instance.status !== 'active'` or role missing; `source: 'ephemeral_instance'`, `chat_exposure: 'subagent'`, `version: '1.0.0'`, `owner: 'runtime'`, `soul` omitted, `mcp_tools`/`skills`/`preferred_worker`/`persona_overlay`/`reasoning_style`/`model_tier`/`focus_bias`/`data_policy`/`model_backend`/`model_id` from `instance.spec`, live `role_enabled`/`effective_enabled`.
  - `shouldAutoExecuteUnderPolicy({ policy, role, dataPolicy, preferredWorker }): boolean`.
  - `matchesAllowedSubagentsForInstance(allowedSubagents, entry: { id: string; role: string }): boolean`.
  - `detectReviewVerificationIntent(text: string): boolean` (Chinese & English code review / plan verification patterns).
  - `createSubagentInstanceId(): string` (`'sa_' + randomUUID().replace(/-/g,'').slice(0,20)`).
- `AgentRegistry` additions: `setEphemeralAgentResolver(resolver?: (id: string) => AgentRegistryEntry | undefined): void`; `getAgent` and `getAgentVersion(id, '1.0.0')` fall back when not in `entries`/`catalogs`.

- [ ] **Step 1: Write failing unit test** `tests/unit/subagent-instance-registry.test.ts` with temp SQLite `StateStore` and real `RoleRegistry.load(...)` (or real loaded registry from `loadConfig`):
  - Valid spec on `coding/scout` passes validation; spec with unknown role, `data_policy: 'cloud_allowed'` under parent `local_only`, `preferred_worker: 'builtin:generic_agent'` on `coding/scout` (whose default allowed workers is `builtin:pi_worker` — verify from real Role; if Role has no `allowed_workers` override use `'claude_code'` to test external ref rejection or pick a worker definitely outside allowlist), and MCP server not on role → all throw expected codes; model_backend without model_id rejected.
  - Created `SubagentInstanceRecord` → resolver wired on `AgentRegistry` → `getAgent(id)` returns entry with `source: 'ephemeral_instance'`, `soul === undefined`, `effective_enabled: true`; `getAgentVersion(id, '1.0.0')` returns entry and `'2.0.0'` undefined; `listAgents()` does NOT include id; `resolveEffectiveAgentRuntime({ role, agent: entry, chatExposure: 'subagent', independent: false, ... })` keeps `tools === role.tools`, `soulContent === role.soulContent`, and includes `persona_overlay` text via `buildAgentProfileOverlayText(entry, [])`.
  - Archived instance returns undefined from resolver; disabled role yields `effective_enabled: false`.
  - Policy gate tests for `auto_review`/`always_ask`/`auto_all`; `detectReviewVerificationIntent` true for `'请帮我做代码审查'` / `'请对方案校验一下漏洞'` / `'Please review my changes'`, false for `'你好，今天天气如何'`.
  - `subagent_policy` roundtrip via `upsertAgent` on `general-assistant` overlay and a custom `local_registry` agent.
- [ ] **Step 2: Run RED** build + run test file → fails.
- [ ] **Step 3: Implement** `subagent-instance.ts`, `AgentRegistry` extensions, `getAgentConfigView` field, and `dispatcher.ts` resolver wiring (ensure wired before any task dispatch; place right after `this.stateStore = ...`).
- [ ] **Step 4: Run GREEN** focused test + `dist/tests/unit/agent-registry.test.js` + `dist/tests/unit/agent-overlay-and-hierarchy.test.js` → pass.
- [ ] **Step 5: Commit** `git commit -m "feat(p42): resolve ephemeral runtime subagent instances via AgentRegistry"`.

---

### Task 4: `delegate_subtask` Dynamic Targets, Policy Gate & Proposals

**Files:**
- Modify: `dispatcher/core/types.ts` (`DelegationRuntimeHook` input/return, `TaskAuditContext.chatThreadId?: string | null`)
- Modify: `dispatcher/core/dispatcher/delegation-runtime.ts` (dynamic/instance resolution, policy gate, proposal creation via injected deps)
- Modify: `dispatcher/adapters/generic-agent.ts` (`delegate_subtask` `subagents_only` schema `anyOf` + `agent_spec`/`instance_id` properties, pre-check at `:696`, pass fields to hook, treat `decision === 'proposed'` as tool success)
- Modify: `dispatcher/core/dispatcher/execution-fabric-service.ts` (propagate `chatThreadId` in child `auditContext` at `:315`)
- Modify: `dispatcher/core/dispatcher/task-execution-engine.ts` (`DispatchRuntimeOptions.subagentPolicy`, pass through `executeTaskLifecycle` and into `createRuntimeDelegationHook` with `instanceStore`, `createProposal`, `threadId`, `tenantId`, `validateMcpBindings`)
- Test: `tests/unit/subagent-delegation-spec.test.ts` and update schema assertion in `tests/unit/assistant-subagent-delegation.test.ts:294`

**Interfaces:**
- `DelegationRuntimeHook.delegateSubtask` input adds `instanceId?: string`, `agentSpec?: Record<string, unknown>`; return adds `decision` member `'proposed'` and `proposalId?: string`.
- `CreateRuntimeDelegationArgs` adds optional: `subagentPolicy?: SubagentPolicy` (default `'auto_all'`), `threadId?: string | null`, `tenantId?: string | null`, `validateMcpBindings?: ValidateMcpBindingsFn`, `instanceStore?: { create(input: ...): SubagentInstanceRecord; get(id: string): SubagentInstanceRecord | null; markUsed(id: string): void }`, `createProposal?: (input: { policy: SubagentPolicy; reason: string; items: SubagentProposalItem[] }) => { proposalId: string }`.

- [ ] **Step 1: Write failing unit test** `tests/unit/subagent-delegation-spec.test.ts` (using temp `StateStore` as `instanceStore` or in-memory fake store implementing `create/get/markUsed` — use real temp `StateStore` for realistic persistence):
  - `agent_spec` on `coding/scout` (or test `write_access: 'none'`, `data_policy: 'local_only'` Role) with `subagentPolicy: 'auto_review'` auto-executes through Pro `delegateChildTaskFn` (`targetAgentId` starts with `sa_`) and creates an instance row + marks used; `candidates` from hook excludes `sa_` IDs.
  - `agent_spec` on write role (`general/tool_runner` or test write Role) with `auto_review` → `decision: 'proposed'`, `proposalId` returned, zero child dispatch calls; `createProposal` receives item with `instanceId`.
  - Multiple proposed calls from same hook via engine-style `createProposal`? Keep proposal merging in engine callback test in Task 5 (integration). Here assert `always_ask` proposes even on read-only, `auto_all` executes write role without proposal.
  - `instanceId` reuse with same `threadId` succeeds; different `threadId`, wrong `tenantId`, or `instanceId` when current `threadId` is null → denied `subagent_instance_forbidden`; passing `sa_` ID via `targetAgentId` from another thread also denied.
  - `allowedSubagents` containing `'coding/scout'` allows dynamic instance on `coding/scout`, but `allowedSubagents: ['builtin:coding/reviewer']` denies it (`delegation_not_allowed`).
  - `agentSpec` with `data_policy: 'cloud_allowed'` under `local_only` parent denied `delegation_policy_denied`; depth > 2 denied before instance row creation (`instanceStore` count unchanged).
  - `generic-agent` `subagents_only` mode: tool call with `agent_spec` reaches `delegateSubtask`; `{ role, task }` without any of `agent_id`/`instance_id`/`agent_spec` still returns denied `delegation_not_allowed` without calling hook; `decision: 'proposed'` tool result has `toolStatus` non-failed (no false failure event) and message ≤ 6000 chars.
- [ ] **Step 2: Run RED** build + run new test → fails on missing fields/behavior. Update `assistant-subagent-delegation.test.ts` assertion from `params.required?.includes('agent_id')` to checking `params.anyOf` covers `agent_id` (keep its bypass test unchanged).
- [ ] **Step 3: Implement** `types.ts`, `delegation-runtime.ts` (extract shared budget check helper; reuse `validateRuntimeSubagentSpec`, `buildEphemeralAgentEntry`, `shouldAutoExecuteUnderPolicy`, `matchesAllowedSubagentsForInstance`), `generic-agent.ts` schema/pre-check/pass-through, `execution-fabric-service.ts` `chatThreadId` copy, and `task-execution-engine.ts` wiring (`createProposal` callback finds existing `pending` proposal via `this.stateStore.listSubagentProposals({ parentRunId: runId })` and merges items via `appendItemsToPendingSubagentProposal` capped at 6, else calls `createSubagentProposal` with `proposalId = 'sp_' + randomUUID().replace(/-/g,'').slice(0,16)` and `originalRequest` from `(taskRecordForSession?.task ?? request.task).slice(0, 6000)`, `workspace` from `request.inputs?.workspace ?? workspace.workdir`).
  - Note `types.ts` `DelegationRuntimeHook` return `status?: string` already exists; check `delegation-runtime.ts` `proposed` branch return satisfies type.
  - In `task-execution-engine.ts` `createRuntimeDelegationHook` `enabled` computation: `mode === 'subagents_only'` requires `candidates.length > 0` today (`delegation-runtime.ts:80-83`). If `allowedSubagents` is non-empty candidates>0 usually, but if an assistant has no registered subagent candidates yet should still delegate dynamic `agent_spec` when `createProposal` and `instanceStore` exist. Update `enabled` for `subagents_only` to `(canPro || canCore || Boolean(args.createProposal && args.instanceStore)) && (allowedSubagents === undefined || allowedSubagents.length > 0)`. Existing tests with empty candidates and undefined allowlist — check `assistant-subagent-delegation.test.ts` expectations on `enabled` before changing (read file lines 105–195); only relax when `instanceStore && createProposal` are provided so legacy `enabled` assertions stay green.
- [ ] **Step 4: Run GREEN** `npm run build && node --test dist/tests/unit/subagent-delegation-spec.test.js dist/tests/unit/assistant-subagent-delegation.test.js dist/tests/unit/delegation-context-budget.test.js` → pass.
- [ ] **Step 5: Commit** `git commit -m "feat(p42): support dynamic subagent specs and policy-gated delegation proposals"`.

---

### Task 5: Proposal Execution Service, HTTP API & Chat Cascade

**Files:**
- Create: `dispatcher/core/subagent-proposal-service.ts`
- Modify: `dispatcher/core/dispatcher.ts` (`public readonly subagentProposals: SubagentProposalService` instantiated & `agentTeams` deps `subagentProposalCallbacks` + `subagentPolicy` on `resolveAgentTarget`)
- Modify: `dispatcher/core/agent-team-service.ts` (optional dep `subagentProposalCallbacks`, `resolveAgentTarget` `subagentPolicy` field, `sendChatMessage` `subagentPolicy` input + pass to `dispatchAndAwaitMember` + `opts.subagentPolicy` + persist `childRuns` in `metadata` + `onParentTurnCompleted` call, cascade in `deleteChatThread`; optional `subagentPolicy` on `dispatchAndAwaitMember`)
- Modify: `dispatcher/web/routes/teams.ts` (3 proposal endpoints)
- Test: `tests/integration/subagent-proposals-api.test.ts`

**Interfaces:**
- `SubagentProposalServiceDeps`: `{ stateStore: StateStore; roleRegistry: RoleRegistry; dispatchTask: (req: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<{ run_id: string; status: string; summary?: string | null; result?: Record<string, unknown> | null }> }`.
- `SubagentProposalService` methods:
  - `getForThread(threadId: string, tenantId?: string): SubagentProposalView[]`
  - `getById(proposalId: string, tenantId?: string): SubagentProposalView | null` (enforces tenant match when `tenantId !== undefined`)
  - `onParentTurnCompleted(parentRunId: string, summary: string, originMessageId: number): void`
  - `decide(proposalId: string, decision: 'approve'|'inline'|'cancel', opts?: { tenantId?: string; selectedItemIds?: string[] }): Promise<{ proposal: SubagentProposalView; started: boolean }>` — throws `PolicyViolationError` codes `'subagent_proposal_not_found'` (404 in route), `'subagent_proposal_already_decided'` (409).
  - `waitForIdle(proposalId: string, timeoutMs = 20_000): Promise<void>` (awaits in-flight background promise if tracked).
  - Pure exported `buildSubagentSynthesisPrompt(args: { decision: 'approve' | 'inline'; originalRequest: string; parentSummary: string | null; items: Array<{ label: string; role: string; status: string; summary: string | null; result?: Record<string, unknown> | null }> }): string` — total child report text bounded (uses `summarizeDelegationResultForTool` on `{ summary, result }` or caps each item block to ≤ 2,000 chars, total item block ≤ 12,000 chars).
- `SubagentProposalView` = `SubagentProposalRecord` plus `items` enriched at read time with `run_status?: string`, `run_summary?: string | null`, `prompt_tokens?: number | null`, `completion_tokens?: number | null` from `stateStore.getTask(item.runId)` (persisted `items` in DB keep clean `SubagentProposalItem` fields).
- `AgentTeamService` `stateStore` usage for new methods: only call through optional `subagentProposalCallbacks` (wired in `dispatcher.ts`), so unit fakes stay safe. In `deleteChatThread`, call `(this.deps.stateStore as ...).deleteSubagentInstancesByThread?.(threadId, tenantId)` and same for proposals.

- [ ] **Step 1: Write failing integration test** `tests/integration/subagent-proposals-api.test.ts`:
  - Setup `KestrelDockDispatcher` like `general-assistant-chat.test.ts` with temp dirs, `KDK_DISABLE_SCHEDULER` or real scheduler running tasks (real scheduler runs `executeTaskLifecycle`; `KDK_DISABLE_SCHEDULER='1'` — check what that env does in task-execution-engine: earlier test had `KDK_DISABLE_SCHEDULER='1'` and task still executed! Check how `KDK_DISABLE_SCHEDULER` affects enqueue — likely runs inline synchronously or disables background queue workers; verify via code grep in `scheduler.ts` / `task-execution-engine.ts` before test). Use real `dispatchTask` with injected mock `InferenceBackend` scripted by prompt/task content, and custom RoleRegistry override (or user roles dir) providing two `generic_agent` test roles with deterministic behavior:
    - `test/ro_scout` (`write_access: 'none'`, `permission_tier: 'read'`, `data_policy: 'local_only'`, `adapter: 'generic_agent'`, `tools: []`, `max_turns: 3`) returning `{"summary":"readonly done"}` JSON.
    - `test/rw_writer` (`write_access: 'workspace_direct'`, `permission_tier: 'write'`, `data_policy: 'local_only'`, `adapter: 'generic_agent'`, `tools: []`, `max_turns: 3`).
    - Mock backend inspects request messages: if tool call needed (first turn for parent prompt) returns `delegate_subtask` tool call with `agent_spec` targeting `test/rw_writer` (or `test/ro_scout`); on synthesis prompt returns natural text `'合成最终答复：子代理已完成'`; on child role prompt returns `'{"summary":"子代理发现A","findings":[]}'` or plain summary; ensure role `result_schema` omitted on test roles (`resultSchema` undefined) or valid schema.
  - Verify:
    1. `POST /api/agent-chat/send` (via `dispatcher.agentTeams.sendChatMessage` AND through `handleTeamsRoutes` HTTP server or `KestrelDockWebServer` for real HTTP status codes) for parent with write-role `agent_spec` under default policy: returns `succeeded` parent task, creates `pending` proposal (`GET .../subagent-proposals?thread_id=` returns 1 proposal with `originMessageId === assistantMessage.id` and item `instanceId` starting `sa_`), **zero** child tasks exist (`listChildTasks(parentRunId).length === 0`), `subagent_instances` row exists.
    2. Two concurrent `POST .../decision` `approve` calls: one `202`, one `409`. Await via polling `GET /api/agent-chat/subagent-proposals?thread_id=` until status `completed` (≤20s). Assert child run ran with `agent_id` equal to item `instanceId` (check `requestJson` of task for item `runId`), synthesis assistant message appended to thread with content `'合成最终答复：子代理已完成'`, proposal `synthesisRunId` set. Synthesis run had delegation disabled (its prompt includes synthesis instruction; assert no extra proposals created).
    3. Second proposal → `decision: 'inline'` → completes with no new child tasks (only synthesis run created) and synthesis message appended.
    4. Third proposal → `decision: 'cancel'` → `status === 'cancelled'`, `synthesisRunId === null`, no new tasks after settle.
    5. Auto-exec without proposal: parent delegates `agent_spec` on `test/ro_scout` under `auto_review` → executes child immediately in same turn (`Pro` or core child path — note: without `taskContract` core `dispatchChildTaskFn` path used; with Pro fabric active `taskContract` present → Pro path; verify either path produces child task with `agent_id` = `instanceId`), `sendChatMessage` returns `child_runs` non-empty and `metadata.childRuns` persisted on reloaded messages.
    6. `detectReviewVerificationIntent` integration: sending `'请对当前代码做代码审查'` under `auto_review` enables `allowRuntimeDelegation` even with `input.allowRuntimeDelegation === false` (mock backend records system/user prompt containing `Delegation Directive`).
    7. `DELETE /api/agent-chat/threads/:id` removes thread proposals and its `subagent_instances` rows (`stateStore.getSubagentInstance` returns null or deleted).
  - Also unit-test pure `buildSubagentSynthesisPrompt` length cap in same or unit file (add to `tests/unit/subagent-card-model.test.ts`? Keep in integration file with direct import).
- [ ] **Step 2: Run RED** build + run test → fails (endpoints/service missing).
- [ ] **Step 3: Implement** service, `AgentTeamService` changes, `dispatcher.ts` wiring (`this.subagentProposals` declared as public readonly property initialized in constructor after `stateStore` & before routes; also pass `subagentProposals` deps to `AgentTeamService`), and routes in `teams.ts` (place exact path checks before `chatThreadMatch` or use distinct prefix `/api/agent-chat/subagent-proposals` — no regex conflict). Route paths:
  - `GET /api/agent-chat/subagent-proposals` requires `thread_id` query (`400` if missing).
  - `GET /api/agent-chat/subagent-proposals/:id`
  - `POST /api/agent-chat/subagent-proposals/:id/decision` validates `decision` ∈ `approve|inline|cancel` and optional `selected_item_ids` array of strings (`400` otherwise); maps `PolicyViolationError` codes `subagent_proposal_not_found`→404, `subagent_proposal_already_decided`→409.
- [ ] **Step 4: Run GREEN** focused integration test + `general-assistant-chat.test.js` + `assistant-subagent-delegation.test.js` → pass.
- [ ] **Step 5: Commit** `git commit -m "feat(p42): add subagent proposal confirmation, execution, and HTTP API"`.

---

### Task 6: `subagent_policy` Full Configuration Chain & Auto-Review Intent

**Files:**
- Modify: `dispatcher/web/routes/agents.ts` (forward `subagent_policy` in `upsertAgent` body)
- Check/complete: `dispatcher/core/agent-registry.ts` `getEffectiveAgentDefinition` includes `subagent_policy` (automatic via `AgentDefinition`), `getAgentConfig` on `Dispatcher` if separate (grep `getAgentConfig(` in `dispatcher.ts` — ensure overlay responses include `subagent_policy`)
- Modify: `web/src/features/agents/agent-form-payload.ts` (`subagent_policy` in values type, initial from `detail.subagent_policy ?? (detail.id === 'general-assistant' ? 'auto_review' : 'auto_all')` — prefer backend effective field, build payload `subagent_policy`)
- Modify: `web/src/features/agents/AgentConfigForm.tsx` (add select field near delegation settings with zh/en labels and hint text)
- Test: extend/add `tests/unit/subagent-policy-config.test.ts` (pure `agent-form-payload` + registry roundtrip) and/or integration route test

**Interfaces:**
- `subagent_policy` accepted values: `'auto_review' | 'always_ask' | 'auto_all' | null` (`null` clears override).

- [ ] **Step 1: Write failing test** asserting `buildAgentUpsertPayload` (verify exported function name in `agent-form-payload.ts` before writing test) includes `subagent_policy`, initial values read `detail.subagent_policy`, and `PUT/POST` route handler via `handleAgentsRoutes` (or direct `dispatcher.upsertAgent` + `getAgentConfigView`) roundtrips `subagent_policy` for both custom Agent and `general-assistant` overlay. Also test auto-review intent pure cases if not covered in Task 3.
- [ ] **Step 2: Run RED** `npm run typecheck` / unit test fails on missing field.
- [ ] **Step 3: Implement** route + form payload + form UI select.
- [ ] **Step 4: Run GREEN** focused tests + existing `agent-hierarchy-routes` & `dashboard-v3` agent tests.
- [ ] **Step 5: Commit** `git commit -m "feat(p42): expose subagent_policy in agent config API and Dashboard form"`.

---

### Task 7: Web Dashboard Proposal Cards & Live Polling

**Files:**
- Create: `web/src/lib/subagent-cards.ts` (pure TS, zero runtime imports — VM unit-testable)
- Create: `web/src/features/chat/SubagentProposalCard.tsx`
- Modify: `web/src/lib/api.ts` (`SubagentProposalView` etc. types + `getSubagentProposals`, `decideSubagentProposal`; `subagent_policy` on agent detail/update types)
- Modify: `web/src/lib/domain-normalizers.ts` (helper `extractChatChildRuns(m)` reading `m.child_runs ?? metadata.childRuns` if needed, or handle inline in component)
- Modify: `web/src/components/ConversationStage.tsx` (props + inline card rendering per message & orphan cards at end + persisted child chips)
- Modify: `web/src/App.tsx` (state, load on thread switch & after send, poll while running, decision handler)
- Test: `tests/unit/subagent-card-model.test.ts` (VM pure helper test) and verify existing `dashboard-v3-retire-legacy.test.ts` CSP guard

**Interfaces:**
- `web/src/lib/subagent-cards.ts` exports:
  - `subagentProposalStatusLabel(status: string, lang: string): string`
  - `subagentRunStatusLabel(status: string | undefined, lang: string): string`
  - `buildSubagentDecisionPayload(decision: 'approve'|'inline'|'cancel', checkedItemIds: string[]): { decision: string; selected_item_ids?: string[] }` (`approve` includes `selected_item_ids`; others omit it)
  - `isSubagentProposalRunning(p: { status: string }): boolean`
  - `proposalMatchesMessage(p: { originMessageId?: number | null }, m: { id?: string | number }): boolean` (strict numeric equality when `m.id` is number)
  - `partitionSubagentProposals(proposals, messages): { byMessageId: Map<string, SubagentProposalView[]>; orphan: SubagentProposalView[] }` — Map key `String(m.id)` so Preact lookup simple and deterministic; any proposal with no matching message goes to `orphan` (deduplicated).
- `ConversationStage` new props (with defaults so existing call sites/tests compile cleanly — `App.tsx` passes them explicitly):
  - `subagentProposals?: SubagentProposalView[]` (default `[]`)
  - `subagentBusyId?: string | null` (default `null`)
  - `onSubagentProposalDecision?: (proposalId: string, decision: 'approve' | 'inline' | 'cancel', selectedItemIds?: string[]) => Promise<void>`

- [ ] **Step 1: Write failing VM unit test** `tests/unit/subagent-card-model.test.ts` using `ts.transpileModule` + `vm` pattern from `markdown-rendering.test.ts` testing label functions (`zh` and `en`), `buildSubagentDecisionPayload`, `isSubagentProposalRunning`, and `partitionSubagentProposals` matching by numeric `originMessageId` and collecting orphans without duplicates.
- [ ] **Step 2: Run RED** run test via `node --test` (pure VM test runs against source `.ts` directly — no build needed to see RED, then build for CSP guard).
- [ ] **Step 3: Implement** `subagent-cards.ts`, `SubagentProposalCard.tsx` (checkbox state initialized from item ids; resets only when proposal `status` leaves `pending` or item id set changes — use key/proposal status carefully in Preact `useState`/`useEffect`; expandable report toggle via local state Set; buttons disabled when `busy` or proposal not `pending`), `api.ts` additions, `ConversationStage.tsx` integration, and `App.tsx` polling/decision handlers.
  - Polling in `App.tsx`: `useEffect` on `[activeThreadId, subagentProposalsRunning]` — `setInterval` 2000ms; inside tick fetch proposals, compare lightweight signature (`id:status:items.runId:items.run_status` joined) with previous state ref; always update proposals state, and only refetch messages when signature changed AND previous was non-null (so completion appends synthesis reply once).
  - Clear proposals on thread change before fetch completes (avoid showing thread A cards on thread B).
- [ ] **Step 4: Run GREEN** `npm run typecheck && npm run build && node --test dist/tests/unit/subagent-card-model.test.js dist/tests/unit/dashboard-v3-retire-legacy.test.js` → pass.
- [ ] **Step 5: Commit** `git commit -m "feat(p42): render live subagent proposal and activity cards in dashboard chat"`.

---

### Task 8: Full Regression Gate, Roadmap Closure & Live Browser E2E

**Files:**
- Modify: `scripts/run-tests.mjs` (add new test files once to `SECURITY_TEST_FILES`: `integration/subagent-stores.test.js`, `unit/delegation-context-budget.test.js`, `unit/subagent-instance-registry.test.js`, `unit/subagent-delegation-spec.test.js`, `integration/subagent-proposals-api.test.js`, `unit/subagent-policy-config.test.js` [if created], `unit/subagent-card-model.test.ts` → `.js`)
- Modify: `docs/dev/roadmap.md` (§11x P42 items marked `[x]` with completion evidence, §14 progress row `Complete`, changelog entry)
- Modify: `docs/user/` or developer docs if user-facing behavior needs a short section (add concise subsection in `docs/user/configuration.zh-CN.md` or upgrade/agent doc as appropriate — keep focused, update `docs/dev/roadmap.md` primarily).

- [ ] **Step 1:** Register new compiled test files in `SECURITY_TEST_FILES`, run `npm run test:runner` (16/16 pass).
- [ ] **Step 2:** Run `npm run typecheck && npm test` (full suite) and `npm run test:security`; fix any regressions and commit fixes on branch.
- [ ] **Step 3:** Merge `feat/dynamic-subagents` into local `main` (`--no-ff`), build (`npm run build`), and update local running services:
  - Local 8787 `kdk web`: restart with known-safe command (`lsof` port-specific PID, `nohup node /opt/homebrew/bin/kdk web ...` — verify symlink points to current repo `dist` or run `node dist/cli/index.js web` directly so new backend code is definitely used! Check `/opt/homebrew/bin/kdk` symlink target first; if global package is separate copy from repo, restart `kdk web` via repo `node dispatcher/cli/index.ts` compiled entry `node dist/dispatcher/cli/index.js web` — verify exact CLI entry path in `package.json` `bin` before restarting).
  - Local 8790 `kdk serve`: `launchctl kickstart -k gui/$(id -u)/com.kestreldock.serve` if its plist points to this repo (verify `ps` command first — do not kill unrelated processes).
- [ ] **Step 4:** Real Chrome CDP end-to-end verification against local Dashboard (`--headless=new --remote-debugging-port=<port> --user-data-dir=/tmp/<isolated>`):
  - Open `/`, select `general-assistant` in conversation.
  - Test Agent `subagent_policy` save (`always_ask` → verify API & UI persistence → restore).
  - Test proposal card lifecycle **without burning real model tokens or triggering uncontrolled runs**: create a real `pending` proposal directly through local dispatcher/store? Better: use a controlled local test thread by seeding a proposal row via a small Node script against local DB? Local DB is shared with running process (WAL allows it), or safer: use page `fetch` to test `GET /api/agent-chat/subagent-proposals` and drive UI card interactions with a **controlled API-level test** while verifying real DOM rendering. Cleanest honest E2E: seed a pending proposal for a real assistant run or run a real local LLM delegation? Local oMLX may be available (`http://127.0.0.1` model backend configured on mac-m5) — check backend health first; if live model available, send real review prompt with small scope and capture card + child completion. Fallback if no live model: seed a `pending` proposal row via repository on local sqlite for a test thread, open thread in Chrome, verify card renders, checkboxes toggle, click `批准并启动` → verify backend transitions and UI updates to terminal state (child may fail fast if role workspace invalid — verify failure state card & error handling UI render cleanly!). Clean up test thread (`DELETE /api/agent-chat/threads/:id`) afterwards.
  - Assert zero console errors, zero uncaught page errors, CSP guard intact, and delete temp Chrome profile/screenshots if not needed.
- [ ] **Step 5:** Commit docs/roadmap updates and report results; do **not** push to GitHub unless user asks.
