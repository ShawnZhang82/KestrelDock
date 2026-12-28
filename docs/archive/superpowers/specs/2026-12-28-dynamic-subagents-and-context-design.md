# P42 Dynamic Runtime Subagents & Context Governance Design

- **Date:** 2026-12-28
- **Status:** Approved direction (user confirmed on 2026-12-28: "细化设计文档，然后进行开发工作")
- **Roadmap:** P42 (`docs/dev/roadmap.md` §11x)

## 1. Problem & Goals

Today every Agent that KestrelDock executes must be pre-registered in `AgentRegistry` (implicit `builtin:<role>` / `role:<id>` mappings, `general-assistant`, or persisted `local_registry` catalogs in `~/.kestreldock/agents.yaml`). At runtime, `delegate_subtask` (`dispatcher/core/dispatcher/delegation-runtime.ts`) can only target those pre-registered IDs. An assistant cannot spawn a one-off specialist for a bounded subtask, cannot carry a per-instance persona without overwriting the Role `soul` (L1 prefix), and any proposal to spawn open-ended/write-capable subagents would execute immediately without user confirmation.

Simultaneously, `generic-agent.ts` currently has two major token/ context-cost multipliers:

1. `delegate_subtask` tool results are serialized with unbounded `JSON.stringify(resultPayload)` (`generic-agent.ts:755`), and `delRes` contains the **full child `result` JSON** plus `summary`. A 15,000-char review report stays in `messages` and is re-sent on every remaining turn of the parent run (up to `max_turns` 40).
2. `messages` (`generic-agent.ts:391`, loop at `:483`) never folds stale tool outputs. Large `read`/`grep`/MCP outputs accumulate across all turns.
3. Session chat history itself is small (`buildConversationContext` takes last 6 messages × ≤600 chars, total ≤4,000 chars in `agent-team-service.ts:759`), so chat history is **not** the main source of context bloat; tool outputs and unbounded delegation return payloads are.

### Goals

1. **Runtime Subagent Instances**: Allow an authorized parent Agent to dynamically create a bounded specialist subagent at delegation time (`agent_spec`), or re-invoke an existing runtime instance from the **same chat thread** (`instance_id`) — without writing `agents.yaml` or polluting `AgentRegistry.listAgents()` / `delegate_subtask` candidate descriptions.
2. **Kimi Code-style User Interaction**:
   - Read-only, `local_only`, built-in-worker review/verification delegations run **automatically** under default `auto_review` policy.
   - Open-ended, write-capable, external-CLI, or `cloud_allowed` delegations (and **all** delegations under `always_ask`) produce a **structured confirmation proposal card** in the conversation. **Zero child tasks are started before explicit user approval.**
   - User choices on the card: approve selected subagents in parallel, decline subagents and let the parent answer inline, or cancel. After child completion, the parent synthesizes final findings and posts an assistant reply to the thread.
   - Code-inspection and plan-verification prompts under `auto_review` deterministically enable delegation and inject a delegation directive, and pre-configured `subagent_policy` is editable per Agent in Dashboard.
3. **Context Isolation + Continuity**:
   - Child runs start with clean `[system, user]` messages and never inherit the parent's `messages` stack.
   - Runtime instances have a durable `instance_id` stored in SQLite (survives Hub restart, supports multi-run follow-up within the same thread), while having **no cross-run persistent memory namespace by default** (prevents stale reviewer bias from leaking into later reviews).
4. **Token Governance**:
   - Bounded delegation result envelope returned to parent tool messages (`summary` capped, key findings extracted compactly, full report referenced by `run_id`/API and persisted artifacts).
   - Batched, idempotent folding of old large tool outputs in `generic-agent.ts`, preserving OpenAI `tool_call_id` message pairing and leaving `L1` Role system prefix unchanged for high prefix-cache hit rate.

## 2. Non-Goals

- No modification of built-in `Role` YAML baselines or global `roles/` permission ceilings.
- No cross-node transport of ephemeral Agent configurations: dynamic runtime instances execute **locally on the Hub** through normal local task dispatch (`pi_worker` with MCP/delegation or missing binary already falls back to `generic_agent`; read-only roles without MCP run on their Role-configured local worker). Remote dispatch continues to strip `agent_id` (`task-execution-engine.ts:825`); instance IDs are never accepted on untrusted remote task payloads for privilege escalation (`resolveAgentForDispatch` applies normal role & `allowed_workers` policy on any node).
- No mid-loop LLM `messages` array serialization/resume. Proposal confirmation is modeled as a **durable state machine + parent continuation run**, which is crash-safe and auditable.
- `ephemeral_instance` agents are not listed in the Dashboard Agents catalog (`listAgents()` unchanged) and cannot be `chat_exposure: 'assistant'`.

## 3. Architecture Overview

### 3.1 Three-Layer Separation

| Layer | Storage | Visibility | Role |
| --- | --- | --- | --- |
| Role blueprint | `roles/**/*.yaml` | Existing Role UI | Permission ceiling: `tools`, `mcp_tools` superset, `allowed_workers`, `data_policy`, `soulContent` (L1), `result_schema`, sandbox, `write_access`. |
| Registered Agents | `AgentRegistry` (`agents.yaml` + `agent-overlays.yaml` + implicit role mappings) | `listAgents()`, Dashboard, candidate prompt lists | Stable, user-visible Assistants and Subagents (`general-assistant`, `builtin:*`, `role:*`, `local_registry`). |
| Runtime Subagent Instances | **New** SQLite tables `subagent_instances` and `subagent_proposals` | Only via `getAgent(id)` resolver or proposal endpoints; **never** in `listAgents()` or candidate prompt lists | Ephemeral-per-thread specialist configurations and pending/running proposal state machines. |

### 3.2 Resolution via `AgentRegistry` Ephemeral Resolver

The key integration decision that avoids rewriting `task-execution-engine.ts` task persistence, Pro `evaluateDelegation`, and result-schema validation:

- New module `dispatcher/core/subagent-instance.ts` exports `buildEphemeralAgentEntry({ instance, roleRegistry }): AgentRegistryEntry | undefined` which synthesizes a valid `AgentRegistryEntry`:
  - `id = instance.instanceId` (`sa_<20 hex chars>`, matches `AGENT_ID_RE`), `version: '1.0.0'`, `owner: 'runtime'`.
  - `source: 'ephemeral_instance'` (added to `AgentRegistryEntry['source']` union), `chat_exposure: 'subagent'`, `enabled: true`.
  - `role = instance.baseRole`; `soul` is **intentionally omitted** so `resolveEffectiveAgentRuntime` keeps `role.soulContent` (L1 cache-stable).
  - Persona variation comes from `persona_overlay`, `focus_bias`, `reasoning_style`, `model_tier` (injected through existing `buildAgentProfileOverlayText` into `assembledContextText`).
  - `role_enabled`, `compatible`, `effective_enabled` computed live from `role.enabled && role.groupEnabled` on every lookup. Archived/missing instance rows return `undefined`.
- `AgentRegistry` gains `setEphemeralAgentResolver(resolver?: (id: string) => AgentRegistryEntry | undefined)`. `getAgent(id)` and `getAgentVersion(id, '1.0.0')` fall back to this resolver when `id` is not in local catalog/entries. `listAgents()` is unchanged.
- `dispatcher.ts` wires the resolver to `stateStore.getSubagentInstance` immediately after `stateStore` construction.
- Consequences (verified against `task-execution-engine.ts` and `execution-fabric-service.ts`):
  - `resolveAgentForDispatch`, pre-queue `buildPreQueueEffectiveRole`, `applyAgentModelOverride`, `preferred_worker` selection, and execution-time `getAgent` all resolve instances transparently.
  - `independentAgent` at `task-execution-engine.ts:2335` evaluates to `false` because `source !== 'local_registry'`, `chat_exposure === 'subagent'`, `has_local_override === false`. Therefore `tools` stay strictly `role.tools` and `mcp_tools` is a narrow subset (`resolveEffectiveAgentRuntime` with `independent: false`).
  - `chat_exposure === 'subagent'` keeps Role `result_schema` validation and grounding checks (`task-execution-engine.ts:2361-2364`).
  - Pro `delegateChildTask` (`execution-fabric-service.ts:199`) resolves `instance_id` through `getAgent`, marks `registered: true`, passes P14.3 `evaluateDelegation`, and dispatches `{ role, agent_id: instance_id, task_contract }`. Child `auditContext` propagates `chatThreadId` so depth-2 guards and thread scoping survive Pro dispatch.

### 3.3 SQLite Schema & Repositories

Added to `dispatcher/core/store/schema.ts` (idempotent `CREATE TABLE IF NOT EXISTS`), repositories under `dispatcher/core/store/`, thin wrappers on `StateStore` (same pattern as `TeamRepository`).

**`subagent_instances`**
- Columns: `instance_id TEXT PRIMARY KEY`, `thread_id TEXT`, `origin_run_id TEXT`, `tenant_id TEXT`, `base_role TEXT NOT NULL`, `label TEXT NOT NULL`, `spec_json TEXT NOT NULL`, `status TEXT NOT NULL DEFAULT 'active'`, `run_count INTEGER NOT NULL DEFAULT 0`, `created_at TEXT NOT NULL`, `last_used_at TEXT`.
- Indexes: `idx_subagent_instances_thread (thread_id, created_at DESC)`, `idx_subagent_instances_tenant (tenant_id, created_at DESC)`.
- Repository `SubagentInstanceRepository`: `create`, `get`, `listByThread`, `markUsed` (increments `run_count`, sets `last_used_at`), `archive`, `deleteByThread`, `pruneArchived(maxKeep = 2000)` (called on `create` to bound table growth).

**`subagent_proposals`**
- Columns: `proposal_id TEXT PRIMARY KEY`, `thread_id TEXT`, `parent_run_id TEXT NOT NULL`, `parent_agent_id TEXT`, `parent_role TEXT NOT NULL`, `tenant_id TEXT`, `status TEXT NOT NULL` (`pending | running | completed | cancelled | failed`), `decision TEXT` (`approve | inline | cancel | NULL`), `policy TEXT NOT NULL`, `reason TEXT NOT NULL`, `items_json TEXT NOT NULL`, `original_request TEXT NOT NULL`, `parent_summary TEXT`, `workspace TEXT`, `origin_message_id INTEGER`, `synthesis_run_id TEXT`, `error TEXT`, `created_at TEXT NOT NULL`, `decided_at TEXT`, `finished_at TEXT`.
- Indexes: `idx_subagent_proposals_thread (thread_id, created_at DESC)`, `idx_subagent_proposals_parent (parent_run_id)`.
- Repository `SubagentProposalRepository`:
  - `create`, `get`, `list({ threadId?, parentRunId?, tenantId?, limit? })`.
  - `claimForDecision(proposalId, decision)` — **atomic SQL transition**: `UPDATE ... SET status = ?, decision = ?, decided_at = ? WHERE proposal_id = ? AND status = 'pending'`, checking `changes === 1` (prevents double-execution from two concurrent HTTP approvals). `cancel` sets `status = 'cancelled'`, `finished_at` immediately; `approve`/`inline` set `status = 'running'`.
  - `setParentSummary(parentRunId, summary, originMessageId)` — fills `parent_summary` for proposals of that parent run and `origin_message_id` where currently NULL.
  - `updateProgress(proposalId, { items?, synthesisRunId? })`, `finish(proposalId, status, error?)`, `deleteByThread`.

Tenant semantics mirror `team-repository.ts`: when `tenantId !== undefined` in list/query options, filter `tenant_id = ?`; service-level single-record reads check `(record.tenantId ?? null) === (tenantId ?? null)` when caller supplies a tenant scope, otherwise 404 (fail closed).

### 3.4 Runtime Subagent Spec (`agent_spec`)

`RuntimeSubagentSpecSchema` (Zod `.strict()`):
- `role: string` (1–128, required)
- `label?: string` (trim 1–80)
- `persona_overlay?: string` (trim 1–2000)
- `focus_bias?: string[]` (max 8, item 1–48)
- `reasoning_style?: 'balanced' | 'exploratory' | 'conservative' | 'adversarial'`
- `model_tier?: 'fast' | 'balanced' | 'deep_reasoning'`
- `skills?: string[]` (max 12, canonical `group/name` skill ID pattern)
- `mcp_tools?: Array<{ server: string; allow: string[] }>` (non-empty allow)
- `preferred_worker?: string` (`builtin:*` or external worker ref pattern)
- `data_policy?: 'local_only' | 'cloud_allowed'`
- `model_backend?: string` + `model_id?: string` (must both be set or both omitted)

Explicitly **not** exposed in `agent_spec`: `soul` (no L1 overwrite), `extra_tools` (subagent uses strict Role `tools`), `memory_namespace` (no cross-run memory pollution), `allowed_subagents` / `delegation_enabled` (child tasks run with `allowRuntimeDelegation: false` for proposal runs, and depth ≤ 2 guard applies for model-initiated delegations).

`validateRuntimeSubagentSpec({ spec, roleRegistry, parentDataPolicy, validateMcpBindings? })`:
1. Zod validation (`invalid_subagent_spec` on failure; model pair check).
2. `roleRegistry.resolve(spec.role)` must exist with canonical `id`, be enabled and group-enabled (`subagent_role_unavailable`).
3. Effective `dataPolicy = spec.data_policy ?? role.data_policy`; if `parentDataPolicy === 'local_only' && dataPolicy === 'cloud_allowed'` → `delegation_policy_denied`.
4. If `preferred_worker` set: `parseWorkerRef` must succeed AND normalized ref must be in `getRoleAllowedWorkers(role)` (`subagent_worker_not_allowed`).
5. Dry-run `resolveEffectiveAgentRuntime({ role, agent: pseudoDef, chatExposure: 'subagent', independent: false, ... })` to enforce `mcp_tools` narrow subset and `skills` role policy (`invalid_subagent_spec` or underlying `PolicyViolationError` code).

## 4. Delegation Runtime & Policy Gate

### 4.1 `subagent_policy`

Values:
- `'auto_review'` (default for `general-assistant` and chat execution when unset): read-only local subagents auto-execute; everything else requires confirmation.
- `'always_ask'`: all `delegate_subtask` calls in `subagents_only` mode create a proposal first.
- `'auto_all'`: all allowed delegations execute immediately (still subject to allowlist, depth ≤ 2, ≤ 6 children/run, `data_policy` tighten-only).

Configured via `AgentDefinition.subagent_policy` (schema, overlays, `upsertAgent`, `AgentConfigForm` + `agent-form-payload` + `agents.ts` route + `getAgentConfigView` all wired). `DispatchRuntimeOptions.subagentPolicy` (trusted server-side option only, never read from untrusted task payload) allows per-turn overrides.

In `createRuntimeDelegationHook`, `subagentPolicy` defaults to `'auto_all'` when the caller omits it (keeps direct unit-test callers and legacy `team_members` semantics unchanged). `TaskExecutionEngine` explicitly passes `subagentPolicy ?? execAgent?.subagent_policy ?? 'auto_review'`.

`shouldAutoExecuteUnderPolicy({ policy, role, dataPolicy, preferredWorker })`:
- `auto_all` → `true`
- `always_ask` → `false`
- `auto_review` → `dataPolicy === 'local_only'` 且满足以下之一：(a) `role.adapter === 'tool_worker'` 且本次实际执行的 `inputs.tool`（省略时按 worker 默认规则解析为 `repo_snapshot`/`rg_search`）属于纯只读工具白名单 `AUTO_READ_ONLY_TOOL_WORKER_TOOLS`（不含 `shell_exec`、不在 `MUTATING_DETERMINISTIC_TOOLS` 中且在 Role `tools` 内）；或 (b) 非 `tool_worker` 且 `role.write_access === 'none'` 且 worker 为内置。命中 `tool_worker` 时会把解析后的 `inputs.tool` 固化进子任务请求/提案项，防止确认后被换成其他工具；`shell_exec` 与写工具在 `auto_review` 下仍需确认。提案卡通过 `inputs.tool`（`shell_exec` 额外显示命令）向用户明示实际执行工具。

### 4.2 `delegate_subtask` Input & Tool Schema

`DelegationRuntimeHook.delegateSubtask` input extends with `instanceId?: string`, `agentSpec?: Record<string, unknown>`; return `decision` adds `'proposed'` and optional `proposalId?: string`.

In `subagents_only` mode `delegate_subtask` JSON schema:
- `required: ['task']`, plus `anyOf: [{ required: ['agent_id'] }, { required: ['instance_id'] }, { required: ['agent_spec'] }]`.
- `additionalProperties: false`; `agent_spec` property carries full strict JSON Schema so models emit valid specs on first try.
- Adapter pre-check (`generic-agent.ts:696`): allow if valid candidate `agent_id`, non-empty `instance_id`, or non-array `agent_spec` object. Passing `{ role, task }` **without** any of these in `subagents_only` mode is still denied (existing role-bypass protection unchanged).

Execution order in `delegation-runtime.ts` for `subagents_only`:
1. Compute shared guards (`depthHops + 1 <= 2` and `stateStore.listChildTasks(runId).length < 6`) before creating any rows or proposals.
2. Resolve target:
   - `agentSpec` given: validate spec → create `subagent_instances` row (`sa_...`, `originRunId = runId`, `threadId`, `tenantId`, snapshot `spec`) → build ephemeral `entry`.
   - `instanceId` given (or `targetAgentId` is an `sa_` ID): load instance row → require non-archived, `tenantId` match, and **non-null exact `thread_id` match** (`inst.threadId === (threadId ?? null)` with non-null current `threadId`) → build `entry`.
   - Otherwise existing registered `agent_id` / `role` resolution unchanged.
3. Apply `allowedSubagents` check: for ephemeral instances, `allowedSubagents === undefined` OR list contains `entry.id`, `entry.role`, `builtin:${entry.role}`, or `role:${entry.role}`. For regular agents keep exact existing `allowedSubagents.includes(entry.id)` check.
4. Apply self-delegation (`entry.id === selfAgentId` denied) and `data_policy` parent-vs-child check.
5. Policy gate via `shouldAutoExecuteUnderPolicy`:
   - If auto-execute: call `instanceStore.markUsed(entry.id)` for instances, then run existing Pro `delegateChildTaskFn` (preferred when `parentTaskContract` exists) or core `dispatchChildTaskFn` path unchanged.
   - If confirmation required: build `SubagentProposalItem` (`kind` `'agent'`/`'instance'`, `agentId` or `instanceId`, `role`, `label`, `task`, `inputs`, `runId: null`) and invoke injected `createProposal` callback (wired by engine to `stateStore.createSubagentProposal`, with `originalRequest` and `workspace` from parent task). Return `{ ok: true, decision: 'proposed', proposalId, status: 'awaiting_user_confirmation' }`.
6. `generic-agent.ts` tool loop for `decision === 'proposed'` treats tool status as `'succeeded'` (proposal created successfully — not a tool failure) and the model receives instructions in tool result `message` to briefly inform the user and stop calling tools. `delegationsUsedInRun` still increments to bound proposal spam, and proposals created in one parent run are deduplicated by `reason`? No — keep each proposal as its own item (a single proposal can also be created by `propose` batching? Single-call-per-proposal is fine; cap per run via `MAX_DELEGATIONS_PER_RUN = 6`). Actually to avoid 5 separate cards for one plan, `SubagentProposalService` merges multiple proposals from the **same `parentRunId`**? Simpler and cleaner UX: when `stateStore.createSubagentProposal` is called for a `parent_run_id` that already has a `pending` proposal, **append items into the existing pending proposal** (`addItemsToPendingProposal`) up to 6 total items and return that same `proposal_id`! That produces one consolidated confirmation card per parent turn with multiple subagent items (each individually checkable). This is simple, atomic enough in single-process SQLite, and great UX.

### 4.3 Proposal Lifecycle & Approval Execution

States: `pending → running → completed | failed`; `pending → cancelled` (terminal). Immutable after leaving `pending` (atomic `claimForDecision`).

- During parent run: `delegate_subtask` creates/extends a `pending` proposal linked to `parent_run_id` and `thread_id`.
- When parent run finishes in `AgentTeamService.sendChatMessage`: `subagentProposalCallbacks.onParentTurnCompleted(task.run_id, replyText, assistantMessage.id)` stores `parent_summary` and `origin_message_id` on those proposals. `assistantMessage.metadata.childRuns` is also persisted (fixing current loss of `child_runs` on thread reload).
- `POST /api/agent-chat/subagent-proposals/:id/decision` with `{ decision: 'approve' | 'inline' | 'cancel', selected_item_ids?: string[] }`:
  - `cancel`: atomically marks `cancelled`, zero tasks started.
  - `approve` / `inline`: atomically claims `pending → running` (`202` returned immediately; background execution tracked in an in-memory map with `waitForIdle(proposalId, timeoutMs)` for deterministic tests and graceful drain).
  - Background `approve`: executes selected items (default all, max 6) in a concurrency-3 worker pool. Each item dispatches via `dispatchTask` with `{ role: item.role, agent_id: item.agentId ?? item.instanceId, task: item.task, inputs: { ...item.inputs, ...(workspace ? { workspace } : {}) } }` and trusted `auditContext: { parentRunId: proposal.parentRunId, chatThreadId: proposal.threadId, tenantId: proposal.tenantId, initiator: 'system', initiatorId: proposal.parentAgentId ?? 'assistant' }` (`allowRuntimeDelegation` omitted/false for children). Progressively persists each `item.runId` so the UI sees live child status.
  - Background `inline`: skips child execution entirely.
  - Both then run **one synthesis/continuation parent run** with `allowRuntimeDelegation: false` (hard guarantee against proposal loops):
    - Prompt built by pure `buildSubagentSynthesisPrompt` containing bounded original request, parent pre-delegation summary, and per-item status + capped summary + compact key findings + `run_id` references (or, for `inline`, instruction to complete the original request directly without subagents).
  - On completion appends a new assistant message to `thread_id` (`senderRole: 'assistant'`, content = synthesis summary, `metadata: { taskRunId, proposalId, subagentDecision, childRuns }`), records `synthesisRunId`, and marks proposal `completed` (or `failed` with redacted `error` + an error notice assistant message if the pipeline itself threw).

### 4.4 Cascade Deletion & Retention

- `AgentTeamService.deleteChatThread(threadId, tenantId)` also deletes matching `subagent_instances` and `subagent_proposals` rows (best-effort non-blocking on already-deleted chat rows).
- Archived instances pruned beyond `maxKeep` (default 2000 rows); thread deletion removes rows immediately.

## 5. Token Governance in `generic-agent.ts`

### 5.1 Bounded Delegation Result (`dispatcher/core/delegation-result-budget.ts`)

Pure, zero-runtime-import module exporting `summarizeDelegationResultForTool(resultPayload, opts?)`:
- For `decision === 'proposed'`: returns compact `{ ok: true, decision: 'proposed', proposal_id, status: 'awaiting_user_confirmation', message }` (reads `proposalId` or `proposal_id` and normalizes to `proposal_id` snake_case for model consistency, or include `proposal_id`).
- For execution results: returns `{ ok, decision, run_id?, status?, summary (≤1500 chars), findings? (top 8 items from result.findings with severity/path/line_start/title≤160/recommendation≤240), result_preview? (compact JSON string ≤1200 chars when no findings array), result_truncated: boolean, report_ref?: { run_id, endpoint: `/api/tasks/${runId}` }, error_code?, error_message? (≤500 chars) }`.
- Hard guarantee: `JSON.stringify(out).length ≤ 6000` (deterministic string-trimming fallback loop). Full `result` remains persisted in `tasks.result_json` and artifacts, never lost.

### 5.2 Batched Stale Tool Output Folding

Pure function `foldStaleToolMessages(messages, { keepRecent = 6, minFoldChars = 1200, triggerChars = 12000 } = {})`:
- Only inspects messages with `role === 'tool'`.
- Considers tool messages **older than the most recent `keepRecent` tool messages** whose content is longer than `minFoldChars` and does not already start with the archive prefix.
- Sums their excess length (`length - minFoldChars`). Only folds a whole batch when this sum ≥ `triggerChars` (avoids invalidating KV prefix cache every single turn; folding is bursty and infrequent).
- Replacement string: `[Archived tool output | tool=<name> | chars=<origLen> | preview=<first 160 chars single-line>]`.
- Idempotent (archived strings are skipped on subsequent passes), never changes array length/order/`role`/`tool_call_id`/`name`, returns original array reference when nothing folded.
- `generic-agent.ts` calls it at the start of each turn; if `foldedCount > 0`, mutates `messages` via `splice` and emits `context_tool_outputs_folded` event (`{ turn, foldedCount, savedChars }`).

## 6. Deterministic Auto-Review Intent (`auto_review`)

`detectReviewVerificationIntent(text: string): boolean` (pure function in `subagent-instance.ts`) recognizes Chinese & English code review / inspection / plan verification intents (e.g. `代码审查`, `审查代码`, `代码检查`, `方案校验`, `审查方案`, `评审方案`, `review this plan`, `code review`, `review my changes`).

In `sendChatMessage` when target is an assistant:
- Effective policy = `input.subagentPolicy ?? resolved.subagentPolicy ?? 'auto_review'`.
- If `effectivePolicy === 'auto_review'` and intent matches and agent `delegation_enabled !== false`:
  - Force `allowRuntimeDelegation: true` for that run even if composer delegation toggle was off (unless `delegation_enabled === false` explicitly).
  - Append a concise `## Delegation Directive (Auto-Review Mode)` block to task text instructing parallel delegation to read-only Subagents (`builtin:coding/reviewer` for code review, `builtin:coding/scout` or `agent_spec` on `coding/scout` with tailored `persona_overlay` for plan verification / impact checks) and synthesis of real findings.

## 7. Dashboard UX

- **Agent Settings (`AgentConfigForm`)**: new `subagent_policy` select (`auto_review` default · 只读本地审查自动 / `always_ask` 每次询问 / `auto_all` 全部自动) with Chinese/English labels; roundtrips through `agent-form-payload` and `agents.ts` route for both custom agents and overlays (`general-assistant`, `builtin:*`).
- **Proposal Card (`web/src/features/chat/SubagentProposalCard.tsx`)**:
  - Rendered inline directly beneath the originating assistant message (`origin_message_id` match), plus orphan proposals (if message not in loaded page) rendered at the end of the message list so no pending request is ever hidden.
  - `pending`: editable checkboxes per item (all checked by default), item label/role/task snippet/policy badge, and 3 buttons: `批准并启动`, `不用子代理，直接做`, `取消`.
  - `running`: live spinner and per-item run status + token usage; disables buttons.
  - `completed` / `failed` / `cancelled`: terminal badge + collapsible per-item child reports (`summary`) and a button to inspect child run (`onInspectRunById(runId)`).
  - Pure view helpers in `web/src/lib/subagent-cards.ts` (zero runtime imports, VM-tested) — no `dangerouslySetInnerHTML` or `.innerHTML =` (CSP guard preserved).
- **`App.tsx` polling**: loads proposals on `activeThreadId` change and after `sendChatMessage` completes; polls `GET /api/agent-chat/subagent-proposals?thread_id=` every 2s while any proposal has `status === 'running'`, refreshing thread messages whenever proposal statuses/item run statuses change so the synthesis reply appears automatically.

## 8. HTTP API Summary

- `GET /api/agent-chat/subagent-proposals?thread_id=<id>` → `200 { proposals: SubagentProposalView[] }` (`SubagentProposalView` enriches items with live `run_status`, `run_summary`, `prompt_tokens` from `stateStore.getTask`).
- `GET /api/agent-chat/subagent-proposals/:proposalId` → `200 { proposal }` or `404`.
- `POST /api/agent-chat/subagent-proposals/:proposalId/decision` body `{ decision, selected_item_ids? }` → `202 { proposal, started: true }` for `approve`/`inline`; `200 { proposal, started: false }` for `cancel`; `404` unknown/cross-tenant; `409` already decided; `400` invalid decision.

## 9. Security Invariants

1. Agent/subagent never widens Role `tools`, `mcp_tools`, `allowed_workers`, or `data_policy` beyond parent (`independent: false` for instances + explicit checks at creation).
2. Proposal approval before any child dispatch is atomic (`claimForDecision` SQL guard); UI hiding a button is never the enforcement point.
3. Cross-thread `instance_id` reuse is denied; cross-tenant reads/decisions return 404.
4. Synthesis runs always execute with `allowRuntimeDelegation: false` and children from approved proposals execute with `allowRuntimeDelegation` disabled, preventing runaway recursive fan-out.
5. `ephemeral_instance` entries never appear in `listAgents()`, never write `agents.yaml`, never override `soul` (L1), and have no persistent `memory_namespace`.
6. All error strings stored in proposals/messages go through `redactSensitiveText` and are length-capped.
