# P44 Dedicated Fleet Ops Agent & Exclusive Workflows Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a Hub-authoritative, deterministic Fleet Ops Agent (`ops-assistant`) with native read-only chat tools and five exclusive workflows whose low-risk whitelisted actions execute autonomously with strict guardrails and non-whitelisted writes pause for human workflow approval.

**Architecture:** Multi-turn `generic_agent` chat Agent bound to new `ops/operator` Role receives read-only `opsQuery` tools and allowlisted `invoke_workflow` only; remediation executes inside published P15 workflows via deterministic in-process `tool_worker` tools backed by an injected `opsRuntime` hook, persisted autonomy policy/ledger/circuit breaker, and Hub MCP endpoints for authoritative fleet metadata and Hub-scoped execution.

**Tech Stack:** TypeScript ESM (Node >=22.5), `node:sqlite` (`DatabaseSync`) via `StateStore` repositories, `zod`, Ajv (`schemas/tool-runner-result.json`), `@modelcontextprotocol/sdk` (`Client` + `StreamableHTTPClientTransport`), Preact + Vite Dashboard (`web/src`), `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-28-fleet-ops-agent-and-workflows-design.md`

## Global Constraints

- **Git policy (overrides default commit steps in skills):** DO NOT run `git commit`, `git push`, `git reset`, or branch creation unless the operator explicitly asks. Each task ends at its tests passing plus `git diff --check`. Local commits only at an operator-authorized checkpoint.
- **Preserve existing uncommitted work:** working tree already contains uncommitted fixes for BUG-046/047/048 and build chmod in `dispatcher/core/dispatcher.ts`, `dispatcher/core/state-store.ts`, `dispatcher/core/store/schema.ts`, `package.json`, `scripts/run-tests.mjs`, `dispatcher/cli/index.ts` and their tests. Add changes on top; never revert or overwrite those lines. Never touch untracked `outputs/`.
- **`mac-m5` non-managed invariant:** `mac-m5` stays `managed: false` / `purpose: 'development'`. Never add `kdk-hub` to any node's `nodes.yaml`. Never run production write/remediation tests against real `~/.kestreldock` — tests always use `fs.mkdtemp` temp dirs and close `StateStore` handles in `t.after`.
- **Secret hygiene:** Hub token never appears in prompts, tool outputs, API responses, or committed files. Register any loaded token via `registerSecretForRedaction` from `dispatcher/core/secret-hygiene.ts`. Token files written with mode `0o600`, dirs `0o700`.
- **Tool envelope & path rules:** deterministic `tool_worker` tools return `DeterministicToolRunResult` (`{ tool, ok, summary, contextMarkdown, stats, artifacts }`) so validated `structuredResult` has ONLY `{ tool, ok, summary, stats, artifacts }`. All custom fields go in `stats`; workflow templates reference them via `$node.<nodeId>.stats.<field>` (enabled by Task 1). Static objects in workflow `toolArgs.params`; dynamic objects mapped whole from prebuilt `stats` fields (never inline JSON strings in `inputMappings`).
- **P15 DAG rules:** never merge mutually exclusive branches into one downstream node; never make a must-run stage depend on a skippable `approval`/branch stage; every `approval` node has non-empty `approverPolicy`; never call W3 via `subworkflow` from W1 when child may await approval; NO `quality_gate` nodes in ops templates (use `condition` + `edge.condition: 'true' | 'false'`).
- **Strict `ops_remediate` outcome:** once on an execution branch, `ops_remediate` either returns `ok: true, stats.verified: true` (or verified dedup) or THROWS so stage/run fails loudly — never soft `ok: false`.
- **Preflight invariant:** `ops_fleet_preflight` and `ops_hygiene_preflight` return top-level `ok: true` for observed anomalies/outages (`should_wake: true` when relevant); only healthy-and-unchanged preflight returns `should_wake: false`. Fields placed in `stats` (`should_wake`, `summary` top-level, `payload`, `cursor_updates`) and read via patched `agent-scheduler.ts`.
- **Test gates & registration:** new backend test files are listed in `SECURITY_TEST_FILES` in `scripts/run-tests.mjs` (alphabetically/grouped near related subagent/fleet entries). Per-task verification uses `npx tsc -p tsconfig.json && node --test <compiled .js paths>`. Final gate: `npm run typecheck`, `npm test`, `npm run test:security`, `npm run build`, `git diff --check`.
- **TDD:** write test first, run to see expected failure (RED), implement minimal code, run to pass (GREEN). Keep test blocks small in code and exact in assertions.

## Review Focus

Five failure modes most likely to bite users even when nominal paths pass (each pinned by a test in the named owning task):
1. **Unresolved/missing upstream field in workflow mappings** (e.g. absent optional `purpose` or `preview` count): must not silently evaluate all branches false and finish green doing nothing — fields pinned with defaults in tool `stats` and mappings verified in real engine run. → Pinned by Task 1 (nested walk unit tests) and Task 12 (W3/W5 branch reachability assertions).
2. **Hub becomes unreachable or still runs pre-P44 version lacking new MCP tools:** `ops-assistant` must state clearly Hub ops interface unavailable/unreachable, never fall back to reporting local-only nodes as the fleet, and autonomy never auto-restarts without `managed` metadata. → Pinned by Task 6 (client failure modes) and Task 7/9 (`hub_ops_tools_unavailable` fail-closed tests).
3. **Preview said `auto` but Hub state changed before execution** (cooldown started, circuit tripped, node recovered to healthy): execution must NOT proceed silently or half-run — must throw/loudly skip without side effect. → Pinned by Task 7 (`ops_remediate` live re-check & recovery-throw tests).
4. **User rejects or double-clicks approve / stage retries after timeout:** rejected approval must result in zero side effects; concurrent/repeated `ops_remediate` for same `(parentRunId, step_key)` must execute side effect at most once. → Pinned by Task 12 (reject path zero-call test, dedup test, Task 2 atomic claim concurrency test).
5. **Cleanup candidate path is a symlink, an active-run dir, or `kestreldock-hygiene-quarantine` itself:** never moved or deleted, and over-cap runs pause for approval instead of partially deleting silently. → Pinned by Task 4 (symlink/active/quarantine-root tests) and Task 3 (over-cap `require_approval` tests).

---

## File Map (Responsibilities)

**New core files:**
- `dispatcher/core/ops-types.ts` — shared types & `OPS_ACTION_KINDS` / `OpsActionKind` / `OpsPolicyPreview` / `OpsTargetSummary` / `OpsToolRuntime` / `OpsQueryRuntimeHook` interfaces (type-only imports of dispatcher/store types to avoid runtime cycles).
- `dispatcher/core/ops-autonomy-config.ts` — `OpsAutonomyConfigSchema` (strict zod, hard-floor refinements), `DEFAULT_OPS_AUTONOMY_CONFIG`, `loadOpsAutonomyConfig(filePath)` (fail-closed fallback on invalid file), `saveOpsAutonomyConfig(filePath, config)` (atomic `0o600` write). Path default `~/.kestreldock/ops-autonomy.yaml` via `config.paths.userDataDir`.
- `dispatcher/core/ops-hub-config.ts` — `OpsHubConfigSchema`, `loadOpsHubConfig(userDataDir)`, `saveOpsHubConnection(userDataDir, input)` (writes `ops-hub.yaml` `0o600` and optional `secrets/hub-token` `0o600`), `resolveOpsHubToken(config, userDataDir): string` (env or file, `registerSecretForRedaction`).
- `dispatcher/core/ops-autonomy-policy.ts` — pure `evaluateOpsActionAutonomy(input: EvaluateOpsAutonomyInput): OpsPolicyPreview` and `computeTrailingFailures(rows: Array<{ status: string; finishedAt: string | null }>, windowMs: number, nowMs: number): number`.
- `dispatcher/core/store/ops-autonomy-repository.ts` — `OpsAutonomyRepository` over `ops_autonomy_ledger` + `ops_autonomy_circuit` tables.
- `dispatcher/core/ops-hub-client.ts` — `OpsHubClient` (official MCP SDK `Client` + `StreamableHTTPClientTransport`, `callToolJson(name, args)`, capability check, closes client).
- `dispatcher/core/ops-fleet-service.ts` — shared Hub-side logic: `buildHubAuthoritativeFleetSnapshot`, `buildHubNodeDiagnostics`, `buildHubCacheAudit`, `evaluateOpsActionPreviewOnHub`, `executeOpsRemediateCore` (used by local `opsRuntime` AND Hub MCP tools so local and MCP paths run identical logic).
- `dispatcher/adapters/ops-fleet-tools.ts` — `runOpsFleetDeterministicTool(toolName, args, options)` implementing all deterministic `tool_worker` ops tools (maps `opsRuntime` results into `DeterministicToolRunResult`, strict zod input validation, throws on `ops_remediate` failure).
- `dispatcher/core/ops-query-tools.ts` — `buildOpsQueryToolDefinitions(): ChatToolDefinition[]` (6 read-only tools) and `executeOpsQueryToolCall(name, args, hook): Promise<Record<string, unknown>>` (compact JSON ≤24 KiB truncation) mounted in `generic-agent.ts` when `ctx.opsQuery` present.
- `dispatcher/core/ops-builtin-assets.ts` — `ensureOpsBuiltinAssets(deps): Promise<{ publishedWorkflowIds: string[]; scheduleIds: string[] }>` idempotently publishing 5 templates at `1.0.0` if missing and creating 3 schedules `enabled: false` if absent.
- `ops/workflows/*.json` (create directory `ops/workflows/` — repo root already has `roles/`, `workflows/`; use `workflows/ops/*.json` for consistency with `workflows/topic-to-narrated-video.v4.json`). Package/distribution note: `package.json` `files` already includes `"workflows"`? Verify: current `files` array does NOT include `"workflows"` — **add `"workflows"` to `package.json` `files`** (or place JSON under `dispatcher/config/ops-workflows/` which is already packaged via `dispatcher/config` — prefer **`dispatcher/config/ops-workflows/`** so npm tarball automatically ships them without widening package root!). Decision: store JSON templates in **`dispatcher/config/ops-workflows/*.json`** (already in `package.json` `files`: `"dispatcher/config"`).
- `dispatcher/web/routes/ops-autonomy.ts` — REST endpoints §8.1, registered in `dispatcher/web/server.ts` handler array right after `handleSystemFleetRoutes`.
- `web/src/features/ops/ops-autonomy-model.ts` + `OpsAutonomyPanel.tsx` — pure form/policy view-model helpers (tested via VM pattern like `tests/unit/chat-project-workspace.test.ts`) and Preact panel under `节点与运维` new sub-tab `运维自动化`.

**Modified core files (touch points only, follow existing style):**
`dispatcher/pro/workflow-runtime-policy.ts` (`resolvePathValue`), `dispatcher/core/agent-scheduler.ts` (`executeDefaultPreflight` `_memory` + `stats` fallback), `dispatcher/core/lifecycle-manager.ts` (`run` optional caps), `dispatcher/core/runtime-hygiene.ts` (additive quarantine functions), `dispatcher/core/store/schema.ts`, `dispatcher/core/state-store.ts`, `dispatcher/core/mcp-server.ts` + `mcp-tool-groups.ts`, `dispatcher/core/types.ts` (`WorkerExecutionContext` + `TaskExecutionEngine` deps hooks), `dispatcher/adapters/tool-worker.ts`, `dispatcher/core/policy.ts`, `roles/general/tool_runner/role.yaml`, `dispatcher/core/dispatcher/task-execution-engine.ts` (wire `opsRuntime` at `deploymentAuthorization` block ~2204 and `opsQuery`/`generic_agent` ctx ~2555), `dispatcher/core/dispatcher.ts` (construct `opsRuntime` base provider + expose `getOpsToolRuntimeForTask(runId, auditContext)`), `roles/ops/group.yaml`, `roles/ops/operator/{role.yaml,SOUL.md}`, `roles/ops/deployer/SOUL.md`, `dispatcher/core/agent-effective-config.ts`, `dispatcher/core/agent-registry.ts`, `dispatcher/adapters/generic-agent.ts` (mount `opsQuery` defs & handle calls — keep diff small by calling `ops-query-tools.ts`), `dispatcher/web/server.ts`, `dispatcher/web/routes/ops-autonomy.ts`, `dispatcher/cli/index.ts` (`case 'ops':` + help), `scripts/run-tests.mjs` (`SECURITY_TEST_FILES`).

---

## Slice 1 — Data & Policy Foundation

### Task 1: Nested `resolvePathValue` Walker for `$input` and `$node`

**Files:**
- Modify: `dispatcher/pro/workflow-runtime-policy.ts:100-122`
- Test: `tests/unit/workflow-nested-path.test.ts` (new)
- Modify: `scripts/run-tests.mjs` (`SECURITY_TEST_FILES`)

**Interfaces:**
- Consumes: existing `resolvePathValue(pathExpr, workflowInputs, upstreamOutputs)` signature.
- Produces: same signature, now supporting nested plain-object segments while preserving exact flat-key precedence.

- [ ] **Step 1: Write failing test**

```ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveNodeInputMappings, evaluateWorkflowConditionExpression } from '../../dispatcher/pro/workflow-runtime-policy.js';

test('resolvePathValue walks nested segments after checking exact flat key', () => {
  const outputs = { policy_gate: { 'stats.decision': 'legacy_flat', stats: { decision: 'auto' } } };
  const r = resolveNodeInputMappings(
    { id: 'x', kind: 'worker_tool', dependsOn: [], toolName: 't', inputMappings: { d: '$node.policy_gate.stats.decision', deep: '$input.a.b' } } as never,
    { a: { b: 42 } },
    outputs,
  );
  assert.equal(r.ok, true);
  assert.deepEqual(r.resolved, { d: 'legacy_flat', deep: 42 }); // flat exact key wins backward-compat
  const outputs2 = { policy_gate: { stats: { decision: 'auto' } } };
  assert.equal(evaluateWorkflowConditionExpression('$node.policy_gate.stats.decision == "auto"', {}, outputs2).matched, true);
  assert.equal(evaluateWorkflowConditionExpression('$node.policy_gate.stats.missing == "auto"', {}, outputs2).matched, false);
  assert.equal(resolveNodeInputMappings({ id: 'y', kind: 'worker_tool', dependsOn: [], toolName: 't', inputMappings: { v: '$node.policy_gate.stats.arr.0' } } as never, {}, { policy_gate: { stats: { arr: ['x'] } } } as never).ok, false); // arrays not indexed
});
```

- [ ] **Step 2: Run test to verify RED**

Run: `npx tsc -p tsconfig.json && node --test dist/tests/unit/workflow-nested-path.test.js`
Expected: FAIL (`r.resolved.d` is `undefined`/`missingReferences` non-empty; second `matched` false).

- [ ] **Step 3: Implement nested walker in `resolvePathValue`**

Add module-local `lookupPathValue(obj: Record<string, unknown>, fieldPath: string): { found: boolean; value: unknown }` that checks exact `hasOwnProperty(obj, fieldPath)` first, then walks `fieldPath.split('.')` requiring non-array object + `hasOwnProperty` per segment. Call it from both `$input.` and `$node.` branches of `resolvePathValue` (keep `$node.` node-id extraction at first dot unchanged). Add `'unit/workflow-nested-path.test.js'` to `SECURITY_TEST_FILES`.

- [ ] **Step 4: Run test to verify GREEN + existing P15 suite**

Run: `npx tsc -p tsconfig.json && node --test dist/tests/unit/workflow-nested-path.test.js dist/tests/integration/p15-workflow-platform.test.js`
Expected: PASS (exit 0).

- [ ] **Step 5: Checkpoint**

Run: `git diff --check` (exit 0; do not commit).

---

### Task 2: `ops_autonomy_ledger` & `ops_autonomy_circuit` Schema + Repository

**Files:**
- Modify: `dispatcher/core/store/schema.ts` (table definitions in `CREATE TABLE` + idempotent `PRAGMA table_info` migration at end of init)
- Create: `dispatcher/core/store/ops-autonomy-repository.ts`
- Modify: `dispatcher/core/state-store.ts` (thin wrappers, follow `subagentProposalRepo` pattern around lines 803–847)
- Test: `tests/integration/ops-autonomy-repository.test.ts` (new)
- Modify: `scripts/run-tests.mjs`

**Interfaces:**
- Produces:
```ts
export interface OpsLedgerRecord {
  ledgerId: string; idempotencyKey: string; actionKind: string; targetNodeId: string | null;
  decision: 'auto' | 'require_approval' | 'blocked';
  status: 'pending_decision' | 'awaiting_approval' | 'executing' | 'succeeded' | 'failed' | 'blocked';
  reasons: string[]; params: Record<string, unknown>; result: Record<string, unknown> | null;
  verification: Record<string, unknown> | null; workflowRunId: string | null; approvalNodeId: string | null;
  initiator: string; actor: string; createdAt: string; startedAt: string | null; finishedAt: string | null;
}
// Repository methods on OpsAutonomyRepository and mirrored on StateStore (prefix opsAutonomy... on StateStore):
getLedgerByIdempotencyKey(key: string): OpsLedgerRecord | null
insertLedger(rec: Omit<OpsLedgerRecord, 'createdAt'> & { createdAt?: string }): void
getLedger(ledgerId: string): OpsLedgerRecord | null
claimLedgerForExecution(ledgerId: string): boolean   // UPDATE status='executing', started_at WHERE ledger_id AND status IN ('pending_decision','awaiting_approval'); return changes === 1
finishLedger(ledgerId: string, status: 'succeeded' | 'failed' | 'blocked', resultJson: unknown, verificationJson: unknown): void
listRecentLedger(limit: number, actionKind?: string): OpsLedgerRecord[]   // clamp limit 1..200
listRecentTerminalByAction(actionKind: string, sinceIso: string, limit: number): Array<{ status: 'succeeded' | 'failed'; finishedAt: string | null }>  // ORDER BY finished_at DESC
countAutoActionsSince(actionKind: string, targetNodeId: string, decision: 'auto' | 'human_approved', sinceIso: string): number // counts rows whose status IN ('executing','succeeded') — running/finished attempts both occupy budget so a failed restart also consumes rate budget safely
```
- `StateStore` wrapper names: `opsGetLedgerByIdempotencyKey`, `opsInsertLedger`, `opsGetLedger`, `opsClaimLedgerForExecution`, `opsFinishLedger`, `opsListRecentLedger`, `opsListRecentTerminalByAction`, `opsCountAutoActionsSince`, plus circuit getters/setters `opsGetCircuit(actionKind: string): { openUntil: string | null; consecutiveFailures: number } | null`, `opsUpsertCircuit(actionKind: string, openUntil: string | null, consecutiveFailures: number): void`. Also expose `opsListTerminalActionsWindow(actionKind: string, sinceIso: string): Array<{ decision: string; status: string; finishedAt: string | null }>` if needed for circuit — keep exact listed set (circuit computed by policy from `opsListRecentTerminalByAction`).
- Note `decision` column also records `'human_approved'` once executed under human approval? Keep `decision` strictly `'auto' | 'require_approval' | 'blocked'` as spec §6.2; `countAutoActionsSince` counts `decision = 'auto'` rows with `status IN ('executing','succeeded')` for 24h auto-restart budget, and `status IN ('executing','succeeded','failed')` for cooldown (cooldown applies to any attempted auto restart — pass filter mode or count all `decision='auto'` rows with status IN ('executing','succeeded','failed') for cooldown and for 24h cap). **Pin exact rule:** 24h count = count of `decision = 'auto'` rows for `(action_kind, target_node_id)` with `status IN ('executing','succeeded','failed')` since `now - 24h` (failed attempts count against budget — safer and prevents retry storms). Signature: `opsCountAutoAttemptsSince(actionKind: string, targetNodeId: string, sinceIso: string): number`.

- [ ] **Step 1: Write failing test**

Create real temp `StateStore` twice on same sqlite file (pattern from `tests/integration/subagent-proposal-recovery.test.ts`). Assert:
- Tables exist via fresh store on existing DB (idempotent migration; create legacy DB without new tables first by `db.exec` drop then reopening store — test idempotency simply by constructing `StateStore` twice sequentially on same path).
- `insertLedger` + `getLedgerByIdempotencyKey` roundtrip returns `params`/`reasons` arrays; duplicate `idempotency_key` insert throws SQLite constraint error.
- Two sequential `claimLedgerForExecution(id)` calls: first returns `true`, second returns `false`.
- `opsCountAutoAttemptsSince` counts `executing`/`succeeded`/`failed` auto rows for that node after `sinceIso` and ignores other nodes/older rows.
- `opsGetCircuit`/`opsUpsertCircuit` upsert and clear `openUntil = null`.
- All strings passed through JSON columns are redacted (`redactSensitiveJson` used inside repository before insert).

- [ ] **Step 2: Run test to verify RED**

Run: `npx tsc -p tsconfig.json && node --test dist/tests/integration/ops-autonomy-repository.test.js`
Expected: FAIL (`opsInsertLedger` / table missing; add new test import so tsc compiles — write test using `(store as any).opsInsertLedger` in RED step so failure is runtime assertion rather than compile error).

- [ ] **Step 3: Implement schema migration + repository + StateStore wrappers**

Follow `schema.ts` existing table + `PRAGMA table_info` pattern and `subagent-proposal-repository.ts` mapping/JSON redaction pattern. Columns exactly per spec §6.2 plus `idempotency_key TEXT NOT NULL UNIQUE`. Use `redactSensitiveText` on `actor`/`reasons` strings and `redactSensitiveJson` on JSON fields. Add test file to `SECURITY_TEST_FILES`.

- [ ] **Step 4: Run test to verify GREEN**

Run: `npx tsc -p tsconfig.json && node --test dist/tests/integration/ops-autonomy-repository.test.js`
Expected: PASS.

- [ ] **Step 5: Checkpoint** — `git diff --check`.

---

### Task 3: Config Loaders, Pure Autonomy Policy & Circuit Computation

**Files:**
- Create: `dispatcher/core/ops-types.ts` (shared types/enums)
- Create: `dispatcher/core/ops-autonomy-config.ts`
- Create: `dispatcher/core/ops-hub-config.ts`
- Create: `dispatcher/core/ops-autonomy-policy.ts`
- Test: `tests/unit/ops-autonomy-policy.test.ts` (new)
- Modify: `scripts/run-tests.mjs`

**Interfaces:**
- Produces from `ops-types.ts`:
```ts
export const OPS_ACTION_KINDS = ['hygiene_temp_cleanup', 'retention_quarantine_apply', 'restart_managed_node_service', 'hub_cache_warm', 'set_role_concurrency_limit', 'release_rollout', 'hub_service_restart'] as const;
export type OpsActionKind = (typeof OPS_ACTION_KINDS)[number];
export type OpsAutonomyDecision = 'auto' | 'require_approval' | 'blocked';
export interface OpsPolicyPreview { decision: OpsAutonomyDecision; reasons: string[]; circuit_open_until: string | null; effective_limits: Record<string, number>; empty: boolean; }
export interface OpsTargetSummary { id: string; online: boolean; managed: boolean; purpose: string | null; deploy_enabled: boolean; is_hub: boolean; }
```
- `OpsAutonomyConfigSchema` in `ops-autonomy-config.ts`: strict zod `.strict()` on all objects, `version: z.literal(1)`, `enabled: z.boolean()`, `default_policy: z.literal('require_approval')`, `actions` containing all 7 kinds:
  - `hygiene_temp_cleanup`: `auto` boolean default `true`, `min_age_hours` int `>=24` default 24, `max_items_per_run` int `1..50` default 30, `max_bytes_per_run` int positive `<= 5*1024**3` default `5*1024**3`.
  - `retention_quarantine_apply`: `auto` default `true`, `max_bytes_per_run` int `<= 5*1024**3`.
  - `restart_managed_node_service`: `auto` default `true`, `min_consecutive_probe_failures` int `>=3`, `min_offline_seconds` int `>=180`, `cooldown_minutes` int `>=30`, `max_per_node_per_day` int `1..2` (hard ceiling 2).
  - `hub_cache_warm`: `auto` boolean default `true`.
  - `set_role_concurrency_limit`, `release_rollout`, `hub_service_restart`: each `z.object({ auto: z.literal(false) }).strict().default({ auto: false })` (schema REFUSES `auto: true` — test asserts `safeParse` fails for these).
  - `circuit_breaker`: `max_consecutive_failures` int `1..5` default 2, `window_minutes` int `1..1440` default 60, `open_minutes` int `5..1440` default 60.
  - Defaults via `.default(...)` or explicit `DEFAULT_OPS_AUTONOMY_CONFIG` constant built via `OpsAutonomyConfigSchema.parse({ version: 1, enabled: true, default_policy: 'require_approval', actions: { hub_cache_warm: { auto: true }, ... } })` — in code write complete explicit defaults object so partial input merges predictably (use `.prefault`/explicit defaults per field so `parse({})` produces full config — provide helper `defaultOpsAutonomyConfig()` returning schema-parsed full defaults and `loadOpsAutonomyConfig(filePath)` reading YAML, catching missing file → defaults, catching parse/validation error → `{ ...defaultOpsAutonomyConfig(), enabled: true }` with every action `auto: false` (fail-closed all writes require approval) + `console.warn` + return `{ config, source: 'defaults' | 'file' | 'invalid_fail_closed' }`).
  - Signature: `loadOpsAutonomyConfig(filePath: string): { config: OpsAutonomyConfig; source: 'defaults' | 'file' | 'invalid_fail_closed' }` and `saveOpsAutonomyConfig(filePath: string, config: unknown): OpsAutonomyConfig` (validates strict schema, `mkdir -p` parent `0700`, writes temp file then `rename` with mode `0o600`).
- `ops-hub-config.ts`:
  - `OpsHubConfigSchema`: `{ version: z.literal(1), hub_url: z.string().url(), hub_node_id: z.string().min(1), token_env: z.string().regex(/^[A-Z][A-Z0-9_]*$/).optional(), token_file: z.string().min(1).optional() }` with `.refine(v => v.token_env || v.token_file)` — validate URL safety by reusing URL protocol/host check: allow `https:` or `http:` (Tailscale `100.64.0.0/10` / loopback / private allowed for Hub local trust — reuse `assertSafeNodeUrl` exported from `node-federation.ts` if exported; check export, else apply same `https` or private/loopback rule locally and document).
  - `saveOpsHubConnection(userDataDir: string, input: { hub_url: string; hub_node_id?: string; token_env?: string; token?: string }): OpsHubConfig` — if `token` provided writes `<userDataDir>/secrets/hub-token` mode `0o600` (dir `0o700`), sets `token_file` in config, never stores literal token in YAML.
  - `resolveOpsHubToken(cfg: OpsHubConfig): string` — reads env `cfg.token_env` first else reads `token_file` (strip `~` via `os.homedir()`), throws Error with safe message (never token value) if missing, calls `registerSecretForRedaction(token)` before return.
- `ops-autonomy-policy.ts`:
```ts
export interface OpsActionAggregates { consecutiveFailures: number; circuitOpenUntil: string | null; restartAttemptsLast24h: number; lastAttemptAtMs: number | null; }
export interface EvaluateOpsAutonomyInput { actionKind: string; target: OpsTargetSummary | null; params?: Record<string, unknown>; preview?: { items?: number; bytes?: number }; aggregates: OpsActionAggregates; config: OpsAutonomyConfig; nowMs?: number; }
export function evaluateOpsActionAutonomy(input: EvaluateOpsAutonomyInput): OpsPolicyPreview
export function computeTrailingFailures(rows: Array<{ status: string; finishedAt: string | null }>, windowMs: number, nowMs: number): number // rows pre-sorted newest finished_at first; counts consecutive 'failed' rows within window; stops at first 'succeeded'
```
- Policy order inside `evaluateOpsActionAutonomy` (exact):
  1. `actionKind === 'none'` → `{ decision: 'blocked', reasons: ['no_action_suggested'], circuit_open_until: null, effective_limits: {}, empty: true }`.
  2. `actionKind` not in `OPS_ACTION_KINDS` → `blocked`, `empty: true` reason `unknown_action_kind`.
  3. Target-dependent kinds (`restart_managed_node_service`): if `!target` or target unknown → `require_approval` reason `target_unknown`? Spec requires unknown `target_node_id` when action targets a node → **`blocked`** (`target_unknown`). If `target.is_hub` → `blocked` (`hub_node_requires_hub_restart_kind`). If `!target.managed || target.purpose === 'development' || !target.deploy_enabled` → `blocked` (`protected_or_unmanaged_target`).
  4. Hard-floor kinds (`set_role_concurrency_limit`, `release_rollout`, `hub_service_restart`) → `require_approval` reason `hard_floor_requires_approval` (`empty: false`).
  5. `circuitOpenUntil` parsed ms > `nowMs` OR `consecutiveFailures >= config.circuit_breaker.max_consecutive_failures` → `require_approval` reason `circuit_open` (`circuit_open_until` set).
  6. `config.enabled === false` or per-action `auto !== true` → `require_approval` (`whitelist_disabled`).
  7. Action limits (evaluated to decide `auto` vs `require_approval` — return `require_approval` with specific reason when violated):
     - `hygiene_temp_cleanup` / `retention_quarantine_apply`: if `preview` provided and (`items === 0` or `bytes === 0`) → `empty: true`, `require_approval` (noop branch catches `empty == true` first). If `items > max_items_per_run` or `bytes > max_bytes_per_run` → `require_approval` (`over_cleanup_cap`).
     - `restart_managed_node_service`: require BOTH `params`/`precheck` anomaly evidence — pass anomaly evidence via `params` (`params.offline_seconds` number, `params.consecutive_probe_failures` number from trusted `ops_suggest_action`/diagnostics mapping, NOT LLM text — `ops_suggest_action` constructs params from `diag` facts) — if `(params.consecutive_probe_failures ?? 0) < min_consecutive_probe_failures || (params.offline_seconds ?? 0) < min_offline_seconds` → `require_approval` (`anomaly_threshold_not_met`); if `restartAttemptsLast24h >= max_per_node_per_day` → `require_approval` (`daily_cap_reached`); if `lastAttemptAtMs !== null && nowMs - lastAttemptAtMs < cooldown_minutes * 60_000` → `require_approval` (`cooldown_active`).
  8. Otherwise `decision: 'auto'`, `empty: false`.

- [ ] **Step 1: Write failing unit test `tests/unit/ops-autonomy-policy.test.ts`**

Assert with exact inputs:
- `mac-m5` target (`managed:false, purpose:'development', deploy_enabled:false, is_hub:false`) → `blocked` for restart even with `auto:true`.
- Hub target (`is_hub:true`) → `blocked` for `restart_managed_node_service`.
- Each of `release_rollout`, `hub_service_restart`, `set_role_concurrency_limit` → `require_approval` even when config object was loaded from valid defaults; `OpsAutonomyConfigSchema.safeParse` with `{ ...defaults, actions: { ...defaults.actions, release_rollout: { auto: true } } }` → `success === false`.
- Invalid YAML file written in temp dir → `loadOpsAutonomyConfig` returns `source: 'invalid_fail_closed'` and `restart_managed_node_service.auto === false`.
- `saveOpsHubConnection` with `token: 'sekret-token-123'` writes `ops-hub.yaml` without that substring, `secrets/hub-token` mode `& 0o777 === 0o600`, and `resolveOpsHubToken` returns it and it is subsequently redacted by `redactSensitiveText('x sekret-token-123')` → not containing raw token (use `redactSensitiveText` import to verify registration).
- Restart anomaly thresholds: 2 failures → `require_approval`; 3 failures but 120s offline → `require_approval`; 3 failures & 180s offline with clear aggregates → `auto`; `restartAttemptsLast24h: 2` → `require_approval`; `lastAttemptAtMs = now - 40*60_000` (cooldown 45m) → `require_approval`.
- Cleanup `preview: { items: 60, bytes: 100 }` with `max_items_per_run: 30` → `require_approval`; `preview: { items: 0, bytes: 0 }` → `empty === true`.
- `computeTrailingFailures([{status:'failed', finishedAt: t1}, {status:'failed', finishedAt: t0}, {status:'succeeded', finishedAt: tPrev}], 3600_000, now)` → `2`.
- Save config to disk and reload roundtrip `toEqual` original config.

- [ ] **Step 2: Run test to verify RED** — `npx tsc -p tsconfig.json && node --test dist/tests/unit/ops-autonomy-policy.test.js` (runtime fail via dynamic imports or cast imports so compile passes).

- [ ] **Step 3: Implement** four new core modules with exact interfaces above. Add test to `SECURITY_TEST_FILES`.

- [ ] **Step 4: Run test to verify GREEN** — same command, PASS.

- [ ] **Step 5: Checkpoint** — `git diff --check`.

---

## Slice 2 — Deterministic Tools & Autonomy Execution

### Task 4: Quarantine-First Bounded Sandbox Hygiene (`runtime-hygiene.ts`)

**Files:**
- Modify: `dispatcher/core/runtime-hygiene.ts` (add new exports; do NOT alter existing `runRuntimeHygiene` / `fs.rm` legacy behavior)
- Test: `tests/unit/ops-sandbox-quarantine.test.ts` (new)
- Modify: `scripts/run-tests.mjs`

**Interfaces:**
- Consumes: existing internal scan helpers in `runtime-hygiene.ts` (factor candidate enumeration into a shared helper so existing `runRuntimeHygiene` and new planner use identical symlink/active/age rules without changing legacy behavior; read full `runtime-hygiene.ts` lines 1–240 before editing — `activeRunIds` passed in options by caller).
- Produces:
```ts
export interface SandboxQuarantineCandidate { location: 'tmpdir' | 'workspaces_dir'; name: string; fullPath: string; sizeBytes: number; ageMs: number; }
export interface SandboxQuarantinePlan { temp_items: number; temp_bytes: number; candidates: SandboxQuarantineCandidate[]; remaining_eligible_count: number; remaining_eligible_bytes: number; }
export function planSandboxQuarantineCleanup(deps: { tmpDir: string; workspacesDir: string; activeRunIds: ReadonlySet<string> }, options: { maxAgeMs: number; maxItems?: number; maxBytes?: number; nowMs?: number }): Promise<SandboxQuarantinePlan>
export function applySandboxQuarantineCleanup(deps: { tmpDir: string; workspacesDir: string; activeRunIds: ReadonlySet<string> }, options: { candidates: Array<{ location: 'tmpdir' | 'workspaces_dir'; name: string }>; quarantineRootDir: string; minAgeMs: number; nowMs?: number }): Promise<{ jobDir: string; manifestPath: string; movedCount: number; movedBytes: number; skippedNames: string[] }>
export function restoreSandboxQuarantineJob(jobDir: string): Promise<{ restoredCount: number; failures: Array<{ name: string; error: string }> }>
```
- Rules:
  - `plan` enforces `maxAgeMs >= 24 * 3600_000` (clamp up to 24h if smaller), ignores any directory named `kestreldock-hygiene-quarantine`, skips symlinks and `matchesAnyActiveRun(name, activeRunIds)` (reuse existing function in file), sorts eligible candidates by `ageMs` desc then `name` asc, selects prefix fitting `maxItems` (default 30) and `maxBytes` (default 5 GiB).
  - `apply` sets `jobDir = path.join(quarantineRootDir, jobId)` (`mkdir` mode `0o700`), creates quarantine root mode `0o700`, and for each candidate re-runs `lstat` (must exist, not symlink), active check, and `nowMs - stat.mtimeMs >= minAgeMs` before `fs.rename` to `path.join(jobDir, `${String(i).padStart(3,'0')}_${name}`)`. Never accepts absolute paths or `..` from `name` (`path.basename(name) === name` and `name.startsWith` expected prefix from scan — verify names are only names from `plan` shape `[A-Za-z0-9._-]+` and located directly inside configured `tmpDir` or `workspacesDir` using `path.resolve` containment check). Writes `manifest.json` mode `0o600` (`{ version: 1, quarantinedAt, entries: [{ originalPath, quarantinePath, sizeBytes, ageMs, movedAt }] }`).
  - `restore` reads `manifest.json`, for each entry checks `quarantinePath` exists and `originalPath` does NOT exist (`fs.lstat` ENOENT) and parent of `originalPath` exists, then `fs.rename` back; records per-entry failures without throwing whole batch.

- [ ] **Step 1: Write failing test** in `ops-sandbox-quarantine.test.ts` using temp dirs for `tmpDir`, `workspacesDir`, `quarantineRootDir`:
  - Create `kestreldock-sandbox-run-dir-old1` (mtime backdated 48h), `...-recent` (mtime now), `...-active_run_x` (name matching active run id `run_active_x` — use existing `matchesAnyActiveRun` convention so test matches how names embed run ids), symlink `kestreldock-sandbox-run-dir-link` pointing to a real dir outside `tmpDir`, and `kestreldock-hygiene-quarantine`.
  - Plan with `maxAgeMs: 24h, maxItems: 1` → only `old1` selected (`remaining_eligible_count >= 0`); active/recent/symlink/quarantine never in plan.
  - Apply → `old1` original path gone (`fs.access` rejects), `manifest.json` exists, moved dir intact at new location, all skipped candidates still exist.
  - Restore → `old1` restored byte-identical (put marker file inside before apply and assert content after restore).
  - TOCTOU: candidate planned then modified to fresh mtime (`fs.utimes` to now) before `apply` → skipped in `skippedNames`, not moved.

- [ ] **Step 2: Run RED** — `npx tsc -p tsconfig.json && node --test dist/tests/unit/ops-sandbox-quarantine.test.js` (use dynamic import or cast in test for missing exports so RED is assertion error).

- [ ] **Step 3: Implement** functions in `runtime-hygiene.ts` (Node ESM `import fs from 'node:fs/promises'` or existing imports in file — match existing imports). Add test to `SECURITY_TEST_FILES`.

- [ ] **Step 4: Run GREEN + legacy hygiene regression** — `node --test dist/tests/unit/ops-sandbox-quarantine.test.js` plus existing hygiene tests found via `ls dist/tests/unit/*hygiene* dist/tests/integration/*hygiene*` (run matching files).

- [ ] **Step 5: Checkpoint** — `git diff --check`.

---

### Task 5: Bounded Apply Caps on `LifecycleManager.run`

**Files:**
- Modify: `dispatcher/core/lifecycle-manager.ts` (method `run` at ~line 894; read its full body and `plan()` return shape first)
- Test: extend `tests/unit/lifecycle-manager.test.ts` (existing test file — read setup helpers to reuse)
- Modify: none in `SECURITY_TEST_FILES` if already listed (check with grep — it is already a standard test; if not in `SECURITY_TEST_FILES`, leave as-is and cover via existing `npm test`).

**Interfaces:**
- Consumes: `LifecycleManager` `{ config, stateStore, projectManager }` constructor.
- Produces: `LifecycleManager.run(options?: { apply?: boolean; maxItems?: number; maxBytes?: number })` — `apply` default false unchanged; when `maxItems`/`maxBytes` provided and `apply === true`, applies only the deterministic plan prefix within caps, records per-run `lifecycle-audit.jsonl` entry with `bounded: { maxItems, maxBytes, deferredCount }`, and returns existing shape extended with optional `bounded_applied?: { appliedCount: number; appliedBytes: number; deferredCount: number }`. `apply: false` (plan) ignores caps or annotates without filtering — pin: caps apply ONLY when `apply === true` (policy already decided over-cap via full plan).

- [ ] **Step 1: Write failing test in `tests/unit/lifecycle-manager.test.ts`** — following existing helper in that file to create expired log/output fixtures in temp `userDataDir`: create 3 eligible items of ~1 KiB each, run `run({ apply: true, maxItems: 1, maxBytes: 10_000_000 })` → assert `appliedCount === 1` (`bounded_applied.appliedCount === 1`) and at least 2 items remain in `plan()`. Run `run({ apply: true, maxItems: 1, maxBytes: 10 })` (byte cap smaller than single item — pin behavior: move at least 1 item OR move 0? Pin: never move an item exceeding `maxBytes` — if even first item exceeds `maxBytes`, move 0 items and report `deferredCount: 3`; test asserts `appliedCount === 0` and nothing moved).
- [ ] **Step 2: Run RED** — `npx tsc -p tsconfig.json && node --test --test-name-pattern="bounded" dist/tests/unit/lifecycle-manager.test.js` → FAIL.
- [ ] **Step 3: Implement caps** inside `run` using existing `plan()` selection structures (never bypass pin checks, active session blockers, or SHA-256 manifest verification — apply caps by slicing the plan's work list before calling existing quarantine code path). Pin smallest-sufficient rule: per-item byte size comes from `plan()` entry size field; accumulate item only if both `count < maxItems` and `runningBytes + itemBytes <= maxBytes` (greedy prefix order).
- [ ] **Step 4: Run GREEN** — run full `dist/tests/unit/lifecycle-manager.test.js` PASS (all pre-existing cases too).
- [ ] **Step 5: Checkpoint** — `git diff --check`.

---

### Task 6: `OpsHubClient` (Hub MCP Client with Official SDK)

**Files:**
- Create: `dispatcher/core/ops-hub-client.ts`
- Test: `tests/unit/ops-hub-client.test.ts` (new; spins up an in-process `node:http` stub server that speaks enough MCP Streamable HTTP JSON-RPC, OR uses `@modelcontextprotocol/sdk/server/index.js` + `StreamableHTTPServerTransport` in test for real handshake — check how existing tests in `tests/unit` test streamable HTTP MCP, grep `StreamableHTTPServerTransport` in `tests` and reuse that pattern).
- Modify: `scripts/run-tests.mjs`

**Interfaces:**
- Produces:
```ts
export interface OpsHubClientOptions { hubUrl: string; token: string; timeoutMs?: number; clientLabel?: string }
export class OpsHubClient {
  constructor(opts: OpsHubClientOptions)
  async callToolJson<T = Record<string, unknown>>(toolName: string, args: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<T>
  async close(): Promise<void>
}
```
- Behavior:
  - Connects via `Client({ name: opts.clientLabel ?? 'kdk-ops-hub-client', version: '1.0.0' })` + `new StreamableHTTPClientTransport(new URL(endpointUrl), { requestInit: { headers: { Authorization: `Bearer ${opts.token}` } } })`. Endpoint URL derived from `opts.hubUrl` stripped of trailing `/` and trailing `/mcp` (if base URL given with path) → `<origin-or-base>/mcp` (follow `node-federation.ts` `buildMcpEndpointUrl` pattern — mirror that URL normalization).
  - Uses a custom `fetch` passed to transport options if supported (check `StreamableHTTPClientTransport` constructor options type in `node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.d.ts` — it supports `fetch?: typeof fetch`; pass `(input, init) => fetch(input, { ...init, signal: combinedTimeoutSignal })` with `AbortSignal.timeout(timeoutMs ?? 30_000)` per HTTP call so hung Hub never hangs workflow). Never route Tailscale `100.64.0.0/10` or `127.0.0.1` through HTTP proxy (Node global fetch doesn't auto-use proxy env — do not set proxy env).
  - `callToolJson`: lazily connects once per client instance (`client.connect(transport)` guarded by shared promise). Calls `client.callTool({ name: toolName, arguments: args })`. If response `isError === true`, extract text content and throw `Error('hub_mcp_tool_error:' + safeMessage)` (safeMessage redacted with `redactSensitiveText`). Parse first `{ type: 'text', text }` JSON; if `structuredContent` present prefer `structuredContent`. Non-JSON or missing content throws `hub_mcp_invalid_response`.
  - Throws typed error with `.code` property: `hub_unreachable` on connect/network/timeout error (`error.message` redacted — never include URL query tokens; URLs contain no token anyway since token in header), `hub_ops_tools_unavailable` on `Method not found` / tool not found / `-32601` or `Unknown tool` error from Hub, `hub_auth_failed` on 401/403 (inspect error message/status from transport).
  - `close()` calls `client.close()` (and transport close) safely even if never connected (idempotent, swallows close errors).

- [ ] **Step 1: Write failing test** against a local ephemeral `node:http` MCP server on `127.0.0.1:0` (ephemeral port via `server.listen(0, '127.0.0.1')`) implementing MCP initialize/tools call or SDK `McpServer` + `StreamableHTTPServerTransport`:
  - Verifies Bearer header received by server equals token; `callToolJson('ops_fleet_snapshot', { refresh: true })` returns parsed JSON object.
  - Server returning MCP error text `Unknown tool: ops_fleet_snapshot` → rejects with error `.code === 'hub_ops_tools_unavailable'`.
  - Server closing socket / unreachable port (`127.0.0.1:1`) → rejects `.code === 'hub_unreachable'` within 2s timeout.
  - `close()` twice does not throw.

- [ ] **Step 2: Run RED** — `npx tsc -p tsconfig.json && node --test dist/tests/unit/ops-hub-client.test.js` → FAIL (module missing).
- [ ] **Step 3: Implement** `OpsHubClient` with official SDK imports matching `mcp-client-pool.ts:4-6`. Add test to `SECURITY_TEST_FILES`.
- [ ] **Step 4: Run GREEN** — `node --test dist/tests/unit/ops-hub-client.test.js` PASS and process exits cleanly (no open handles from unclosed client — test calls `close()` in `t.after`).
- [ ] **Step 5: Checkpoint** — `git diff --check`.

---

### Task 7: Shared Hub Ops Service & `executeOpsRemediateCore` (Policy + Ledger + Approval + Circuit)

**Files:**
- Create: `dispatcher/core/ops-fleet-service.ts`
- Modify: `dispatcher/core/ops-autonomy-config.ts` (add optional `ops_autonomy_config` overrides param to policy eval helpers — keep pure policy in Task 3 untouched)
- Test: `tests/unit/ops-execute-core.test.ts` (new)
- Modify: `scripts/run-tests.mjs`

**Interfaces (Consumed by Task 8 Hub MCP tools and Task 9 local `opsRuntime`):**
```ts
// Minimal structural dependency interface (implemented by KestrelDockDispatcher / OpsHubClient bridge)
export interface OpsServiceHost {
  getWorkflowInput?(workflowRunId: string, key: string): unknown;
  nodeFederation: {
    localNodeId: string;
    listNodes(): Array<{ id: string; url: string; enabled: boolean; title?: string }>;
    probeAllNodes(o?: { forceRefresh?: boolean; enabledOnly?: boolean }): Promise<Array<any>>;
    probeNode(id: string, o?: { forceRefresh?: boolean; timeoutMs?: number }): Promise<any>;
    restartNode(id: string, o?: Record<string, unknown>): Promise<any>;
  };
  stateStore: StateStore; // uses ops* wrappers from Task 2
  config: { paths: { nodesFile: string; userDataDir: string } };
  previewReleaseUpgrade(o: Record<string, unknown>): Promise<any>;
  startReleaseUpgrade(o: Record<string, unknown>): Promise<any>;
  getReleaseUpgradeStatus(): any;
  checkLatestRelease(o?: { forceRefresh?: boolean }): Promise<any>;
  // Lifecycle + hygiene injected by dispatcher (avoids circular imports inside pure service):
  runLifecyclePlan(): Promise<any>;
  runLifecycleApplyBounded(opts: { maxBytes?: number; maxItems?: number }): Promise<any>;
  getApprovalStageState(workflowRunId: string, stageId: string): { status: string; approvalStatus: string | null } | null; // reads stateStore.getWorkflowRun stages[stageId] -> { status: st?.status, approvalStatus: st?.approvalDecision?.status ?? null }
}
export async function buildHubAuthoritativeFleetSnapshot(host: OpsServiceHost, opts?: { refresh?: boolean }): Promise<Record<string, unknown>>
export async function buildHubNodeDiagnostics(host: OpsServiceHost, nodeId: string): Promise<Record<string, unknown>> // validates nodeId exists in host.nodeFederation.listNodes() OR equals localNodeId (else throw PolicyViolationError('unknown_node', ...)); probes with forceRefresh + reads DeploymentProfileStore (path.join(path.dirname(host.config.paths.nodesFile), 'deployment-profiles.yaml'), use existing DeploymentProfileStore.getProfile — read deployment-profile.ts for exact constructor/getProfile signature before coding) to fill managed/purpose/deploy_enabled defaults false/'unknown'/false; computes offline_seconds & consecutive_probe_failures (for offline nodes use max(180, config min_offline) ONLY when probe offline — better compute real from Hub metric/ledger or probe circuit `lastFailureAt`/`failureCount` if available on probe result; inspect NodeProbeResult.circuit shape — use `circuit.failureCount`/`lastFailureAt` fields if present else conservative derived estimate and document). Since auto-restart threshold also re-checks at execution, ensure restart precheck re-runs fresh probe offline duration via consecutive failed probe attempts in `ops_autonomy_ledger` precheck evidence OR accept `consecutive_probe_failures >= 3` from fleet preflight probe rounds (see deterministic preflight note below).
export async function buildHubCacheAudit(host: OpsServiceHost): Promise<Record<string, unknown>>
export function evaluateOpsActionPreview(host: OpsServiceHost, req: { action_kind: string; target_node_id?: string; params?: Record<string, unknown>; preview?: { items?: number; bytes?: number } }): Promise<OpsPolicyPreview> // gathers target from DeploymentProfileStore + nodeFederation and aggregates from stateStore ops* wrappers + circuit row, calls Task 3 evaluateOpsActionAutonomy
export interface OpsExecuteRequest { action_kind: string; step_key: string; idempotency_scope?: string; target_node_id?: string; params?: Record<string, unknown>; approval_node_id?: string; workflow_run_id?: string; human_approval?: { workflow_run_id: string; node_id: string; approver_id: string; approved_at: string; action_hash: string }; caller_node_id?: string }
export function computeOpsActionHash(actionKind: string, targetNodeId: string | undefined, params: Record<string, unknown> | undefined): string // sha256 hex of canonical stable JSON (sorted keys recursive)
export async function executeOpsRemediateCore(host: OpsServiceHost, req: OpsExecuteRequest, opts: { localTaskRunId: string; localParentRunId: string | null; isOffHubForwarder?: boolean }): Promise<Record<string, unknown>> // returns `stats` object; THROWS on any non-execution or unverified outcome
```
- `executeOpsRemediateCore` exact algorithm (on the node executing the action — on Hub):
  1. Compute `parentScope = opts.localParentRunId ?? opts.localTaskRunId`; `idempotencyKey = sha256(`${parentScope}:${req.step_key}`)`. Check `host.stateStore.opsGetLedgerByIdempotencyKey(idempotencyKey)`: if exists and `status === 'succeeded'` and `verification?.verified === true` → return stored `stats` `{ executed: false, deduplicated: true, ...storedResult }` (ensure `stats.verified === true`). If exists and `status` in `'executing' | 'pending_decision'` → throw `Error('ops_remediate_in_progress')`. If exists and `status === 'failed'` → allow retry ONLY with a NEW ledger row? UNIQUE constraint blocks two rows with same key — for failed row retry, delete/update same row: use repository `resetLedgerForRetry(ledgerId)` or update same row resetting status to `pending_decision` (add `opsResetLedgerForAttempt(ledgerId)` SQL update to `pending_decision` when status `failed` — add to Task 2 repo? Add method in Task 7 via new repository method `reopenFailedLedger(id: string): void` — include explicit addition to repo in this task with test).
  2. Evaluate live policy via `evaluateOpsActionPreview` → `preview`. Insert/reuse ledger row (`pending_decision`, `decision: preview.decision`, `policy_reasons_json`). If `preview.decision === 'blocked'` → mark ledger `failed` (or `blocked` — schema `status` enum in Task 2 includes `'blocked'`, use `finishLedger` variant or set status `'blocked'` — widen `finishLedger` status param to `'succeeded' | 'failed' | 'blocked'`) and **throw** `PolicyViolationError('ops_action_blocked', preview.reasons.join(','))`.
  3. If `preview.decision === 'require_approval'`:
     - Determine valid approval:
       a) If `req.human_approval` present (came via Hub MCP from off-Hub workflow): verify `req.human_approval.action_hash === computeOpsActionHash(...)` and non-empty `approver_id` → valid (`approverId = req.human_approval.approver_id`).
       b) Else check `host.getApprovalStageState(workflowRunId, req.approval_node_id)` where `workflowRunId = req.workflow_run_id ?? opts.localParentRunId` — valid iff `{ status === 'succeeded', approvalStatus === 'approved' }` → `approverId` from stage.
     - If NOT valid approval: **throw** `PolicyViolationError('ops_approval_required', ...)` (loud refusal — this happens on `auto` branch when policy downgraded from preview `auto` → `require_approval`, or misrouted workflow — task/stage fails loudly, zero side effects).
     - Update ledger decision/actor `approverId` and proceed.
  4. Special anti-flap precheck for `restart_managed_node_service`: re-probe target node fresh via `probeNode(nodeId, { forceRefresh: true, timeoutMs: 4000 })`. **If probe now succeeds (`online === true`) → throw `Error('ops_restart_aborted_target_healthy')`** (do not restart a node that recovered while waiting for approval; ledger `failed` with reason `target_recovered_healthy` — or `cancelled`? Mark ledger `failed` with clear error and throw — test asserts `restartNode` NOT called and throws).
  5. `opsClaimLedgerForExecution(ledgerId)` → if false throw `ops_remediate_claim_conflict`.
  6. Execute action:
     - `hygiene_temp_cleanup` (local FS): `planSandboxQuarantineCleanup` then `applySandboxQuarantineCleanup` with `quarantineRootDir = path.join(os.tmpdir(), 'kestreldock-hygiene-quarantine')`, `minAgeMs = 24h`. Postcheck: re-plan count/bytes reduced (or movedCount === plan count). `verified = movedCount >= 0 && postPlan.temp_items <= prePlan.temp_items` (require `movedCount > 0` for execution? If race caused all candidates skipped, treat as verified no-op only if `movedCount === 0` and postPlan shows 0 remaining from candidates — pin `verified = movedCount >= 1 || skippedAll` documented).
     - `retention_quarantine_apply` (local FS): `host.runLifecycleApplyBounded` with caps → `host.runLifecyclePlan()` postcheck (`verified = postRemainingBytes < preRemainingBytes || applied.appliedCount === 0` — pin strict `verified` boolean stored in verification object and throw if execution throws; verification checks structural success + no errors array non-empty).
     - `restart_managed_node_service` (Hub control): `host.nodeFederation.restartNode(nodeId, { reason: 'ops-assistant remediation ' + ledgerId, waitForOnline: true, waitTimeoutMs: 90_000 })` → postcheck `probeNode` online true with matching `node_id`. (`verified = postProbe.online === true`).
     - `hub_cache_warm` (Hub control): invoke existing release cache download/prepare method — find exact cached-release download function used by `release-updater.ts` (`grep "Downloaded and cached verified release archive" -n dispatcher/core/release-updater.ts` during implementation and call the same internal helper via injected `host.warmHubReleaseCache(tag): Promise<{ tag: string; cached: boolean; sha256Valid: boolean }>` on `OpsServiceHost` — add this explicit method to `OpsServiceHost` implemented in `dispatcher.ts` using existing release-updater cache preparation function; postcheck `buildHubCacheAudit` shows target tag cached & valid).
     - `release_rollout` (Hub control): `host.startReleaseUpgrade({ scope: params.scope ?? 'all', targetTag: params.target_tag || undefined, targetNodes: params.target_nodes, confirm: true, restartHubServices: true })` → poll `host.getReleaseUpgradeStatus()` until job state !== `'running'` (deadline 20 min, `signal`/timeout). Note Hub self-restart during `scope: 'all'` may kill local Hub process hosting this very poll — **Hub self-upgrade job runs release updater which spawns detached restart**; when `ops_remediate` executes on Hub itself, if `scope === 'all'` triggers Hub restart, poll loop catches transient connection/process shutdown? Process death kills promise regardless — release updater handles Hub upgrade via detached process? Builder inspects `release-updater.ts` Hub upgrade path (`restartHubServices`) during implementation: if Hub upgrade detaches and exits current process, then Hub-local `ops_remediate` `release_rollout` MUST delegate to Hub's existing REST/manual job runner and record expected handoff — pinned solution for Phase 1: **W4 `ops_remediate` `release_rollout` ALWAYS forwards to Hub's authenticated HTTP release upgrade endpoint or runs via Hub's `startReleaseUpgrade` async job and polls `/api/system/upgrade/status` over HTTP (`127.0.0.1:8787` or `OpsHubClient` HTTP API)** — since Hub's `startReleaseUpgrade` already starts a background job and returns immediately (`202 { job }` — verified `system-fleet.ts:89-98`!), `ops_remediate` starts job via `startReleaseUpgrade` (returns immediately) and then polls `getReleaseUpgradeStatus()`: if Hub process restarts, workflow on **Mac** continues polling via HTTP — so enforce `release_rollout` when `params.scope === 'all'` with `hub_update_needed` runs only when workflow coordinator is off-Hub (Mac) OR `opsRuntime` calls Hub's HTTP upgrade job through `OpsHubClient` HTTP helper so polling survives Hub restart. Pin in plan: `OpsServiceHost` exposes `startReleaseJob(o)` returning `{ job_id }` and `pollReleaseJob()`; for Hub self-upgrade W4 instructs users/runners to execute workflow off-Hub (default `mac-m5` is non-Hub so workflow runs on Mac and survives Hub restart!). Add test asserting `ops_remediate` polls job status to terminal and verifies `node_results` per plan.
     - `hub_service_restart` (Hub control): on Hub host spawns detached delayed `systemctl --user restart <unit>` (unit zod-validated enum `['kdk-serve.service', 'kdk-web.service']`, `spawn('systemd-run'?)` — do NOT use systemd-run (may need perms); use `spawn('/bin/sh', ['-c', 'sleep 2 && systemctl --user restart "$1"', 'sh', unit], { detached: true, stdio: 'ignore' })` with fixed script string and unit passed ONLY as `$1` argv value after regex/enum validation — no shell interpolation of unit into script text). Postcheck: after ≥3s, probe `kdk-serve` `/health` or `systemctl --user is-active unit` via `execFile('systemctl', ['--user', 'is-active', unit])` (no shell) polling up to 30s; `verified = active === true` (if `ops_remediate` process itself is the unit being restarted, verification runs in parent? Detached script kills current process if it restarts `kdk-serve` — **so `hub_service_restart` for `kdk-serve.service` MUST execute via detached helper process that ALSO writes ledger outcome after health check**, or W2 approval for `kdk-web.service` verifies inline while `kdk-serve.service` uses detached script with separate ledger completion!). **Simplify Phase 1 safely:** implement `hub_service_restart` via Hub existing `POST /ops/restart` self-restart mechanism (`nodeFederation.restartNode(localNodeId, ...)`? `localNodeId` not in `nodes.yaml` — call local `http://127.0.0.1:8790/ops/restart` HTTP POST with local gateway Bearer token from `gateway.yaml` — returns 202 then process exits 42 and systemd restarts; for `ops_remediate` on Mac executing on Hub via MCP, MCP call returns after Hub restarts? Same disconnect issue). **Clean pinned rule for Phase 1:** `hub_service_restart` and `release_rollout` (`scope` including Hub) are executed by `ops_execute_action` on Hub **spawning a detached Node worker script (`dispatcher/core/ops-detached-job.mjs` shipped in `dist` — small TS module compiled to `dist/dispatcher/core/ops-detached-job.js`)** that performs the restart/startJob + polling + ledger finish OUTSIDE the web/serve process! Parent `ops_remediate` waits up to job budget polling the SQLite ledger row (`opsGetLedger(ledgerId)`) until status terminal — even if Hub `kdk-serve` restarts, if `ops_remediate` runs in `kdk-web` (workflow coordinator in `kdk-web` on Hub, which does NOT restart when only `kdk-serve` restarts) it survives and reads updated ledger! For Hub `kdk-web.service` restart itself, detached worker writes ledger after health check — workflow stage times out/waits if coordinator died, documented as known self-restart edge (W2 default restart target `kdk-serve.service` runs in `8790` separate from `8787` workflow coordinator → survives!). Pin that: W2 runs on Hub coordinator (`kdk-web` or Mac) and restarts `kdk-serve.service` via detached helper + detached completion writer. Put exact minimal detached helper spec in task step (≤120 lines TS file).
  7. On terminal: `finishLedger` (`succeeded` if `verified` else `failed`), update circuit via trailing failures helper (`computeTrailingFailures` over `opsListRecentTerminalByAction(actionKind, windowStartIso, 50)`): if `failures >= config.circuit_breaker.max_consecutive_failures` set `openUntil = new Date(now + openMinutes*60_000).toISOString()`, else `openUntil = null` (and `consecutiveFailures = failures`); `opsUpsertCircuit`. If `!verified` → throw `Error('ops_postcheck_failed')` after recording `failed` ledger. Return `stats` object `{ executed: true, action_kind, decision, verified: true, result, verification, ledger_id }`.

**`buildHubAuthoritativeFleetSnapshot` preflight cursor/signature:** compute deterministic `signature` string of `nodes.map(n => `${n.id}:${n.online ? 1 : 0}:${n.version ?? ''}:${n.pressure_level}`).sort().join('|')` and include `stats` field `fleet_signature`. Snapshot `nodes` sorted by `id`; `suggested_remediation` computed via `ops_suggest_action` rule logic on first managed online anomaly? For `first_offender_node_id`: pick first node (sorted id, excluding Hub & protected) where `online === false` AND managed non-dev → `suggested_remediation = { action_kind: 'restart_managed_node_service', target_node_id: id, params: { offline_seconds: nodeOfflineSeconds, consecutive_probe_failures: probeFailureStreak } }` — `probeFailureStreak` and `offline_seconds` come from fleet preflight persisted cursors (`ops_fleet_preflight` records per-node consecutive failure count & first-failure timestamp in its `cursor_updates` — extend `ops_fleet_preflight` cursor_updates to include `node_failures: Record<string, { count: number; since_ms: number }>` stored in schedule memory AND also persist latest fleet preflight node failure stats into a small JSON state file `<userDataDir>/ops-preflight-state.json` (atomic `0o600` write) so non-scheduled/manual `ops_fleet_snapshot` and `ops_remediate` anti-flap checks can read real observed `offline_seconds`/`consecutive_probe_failures`!). Yes — persist `<userDataDir>/ops-preflight-state.json` on every `ops_fleet_preflight` run (`node_failures` map: incremented on offline observation, reset to `{count:0}` on online observation; `offline_seconds` = `count>0 ? (now - since_ms)/1000 : 0`). Then `restart_managed_node_service` execution anti-flap check reads `ops-preflight-state.json` (or live `probeNode` failures) and enforces `count >= 3` and `offline_seconds >= 180` on top of policy params — real evidence, never LLM supplied. Add file path via `OpsServiceHost` config `userDataDir`.

- [ ] **Step 1: Write failing unit test `tests/unit/ops-execute-core.test.ts`** with in-memory fake `OpsServiceHost` backed by real temp `StateStore`:
  - Fake host `stateStore` = real `StateStore` temp instance; `nodeFederation` stubs (`listNodes` returns 1 managed VPS `vps1` + `mac-m5` + Hub, `restartNode` spy records calls and flips fake node online after restart).
  - Test cases:
    1. `mac-m5` restart → rejects (`throws`) with `ops_action_blocked`, `restartNode` spy NOT called, ledger row written with terminal non-success status.
    2. Auto-eligible `vps1` (with pre-seeded `ops-preflight-state.json` count 3 / 200s offline and first probe in anti-flap check returning offline, post-restart probe online) → resolves `stats.verified === true`, `executed === true`, `restartNode` called once, circuit row closed.
    3. Same call again with same `step_key` and `parentRunId` → returns `deduplicated: true`, `restartNode` still called only ONCE.
    4. Anti-flap recovery: preflight state says anomaly met, but fresh `probeNode` at execution time returns `online: true` → rejects (`ops_restart_aborted_target_healthy`), `restartNode` spy NOT called.
    5. Policy `require_approval` without `human_approval` and no approved workflow stage → rejects, zero `restartNode` calls. With valid `human_approval` and matching `action_hash` → succeeds (`approver` recorded). With wrong `action_hash` → rejects, zero calls.
    6. Two consecutive failures of action (host `restartNode` throws) → after 2 calls with DIFFERENT `step_key`s, `evaluateOpsActionPreview` for that action returns `decision: 'require_approval'` with reason `circuit_open` (circuit breaker persists in SQLite across simulated restart — create second service call with same `stateStore`).

- [ ] **Step 2: Run RED** — compile & run test → FAIL (functions missing).
- [ ] **Step 3: Implement** `ops-fleet-service.ts` (+ any small missing repo method `reopenFailedLedger` and `OpsServiceHost.warmHubReleaseCache` interface declaration) and add test to `SECURITY_TEST_FILES`. Keep functions focused; put action-specific executors in module-local functions to stay readable. Do NOT wire `dispatcher.ts` yet (done in Task 9 with `opsRuntime` adapter). For `restart` strict anomaly check at execution: also verify `params.consecutive_probe_failures >= config.min` OR persisted `ops-preflight-state.json` count meets min (both come from deterministic probes; check persisted file first as authoritative evidence).
- [ ] **Step 4: Run GREEN** — `node --test dist/tests/unit/ops-execute-core.test.js` PASS.
- [ ] **Step 5: Checkpoint** — `git diff --check`.

---

### Task 8: Hub MCP Ops Tools & Preflight Scheduler `_memory`/`stats` Patch

**Files:**
- Modify: `dispatcher/core/mcp-server.ts` (tool list entries + case handlers; follow `list_metric_samples` / `list_operation_runbooks` patterns around lines 1303 and 2810–2815)
- Modify: `dispatcher/core/mcp-tool-groups.ts` (`ops` array add 4 names)
- Modify: `dispatcher/core/agent-scheduler.ts` (`executeDefaultPreflight` lines 561–665)
- Test: `tests/integration/ops-hub-mcp-tools.test.ts` (new) and `tests/integration/ops-preflight-scheduler.test.ts` (new)
- Modify: `scripts/run-tests.mjs`

**Interfaces:**
- Consumes: Task 7 `buildHubAuthoritativeFleetSnapshot`, `buildHubNodeDiagnostics`, `buildHubCacheAudit`, `evaluateOpsActionPreview`, `executeOpsRemediateCore`, `computeOpsActionHash` and `OpsServiceHost` implemented on `KestrelDockDispatcher` (minimal bridge method `dispatcher.getOpsServiceHost(): OpsServiceHost` added in this task — it only wires fields/hooks already on `KestrelDockDispatcher`, plus Task 9 hooks can refine lifecycle/release methods; define `getOpsServiceHost()` cleanly on `dispatcher.ts` with complete methods in this task so Task 8 tests run real service logic).
  - Note `buildHubCacheAudit` and `warmHubReleaseCache` / lifecycle methods on `dispatcher.ts`: read `dispatcher/core/release-updater.ts` and `dispatcher/core/dispatcher.ts` to find exact existing methods (`checkLatestRelease`, `previewReleaseUpgrade`, `startReleaseUpgrade`, `getReleaseUpgradeStatus`, cached release dir location — Hub release cache dir used by release updater, find via `grep -n "cache" dispatcher/core/release-updater.ts | head -30`); implement `buildHubCacheAudit` reading actual cached universal archives and `.manifest.json` + sha256 checksum file (compute sha256 streaming of cached `.tar.gz` and compare against manifest `sha256` field if present — inspect `.manifest.json` produced by `scripts/deploy/build-artifact.mjs` format first so field name matches!).
- Produces on MCP server:
  - `ops_fleet_snapshot` input schema `{ type: 'object', additionalProperties: false, properties: { refresh: { type: 'boolean' } } }` → calls `buildHubAuthoritativeFleetSnapshot(dispatcher.getOpsServiceHost(), { refresh: args.refresh === true })` → `jsonText(...)`.
  - `ops_node_diagnostics` input `{ type: 'object', additionalProperties: false, required: ['node_id'], properties: { node_id: { type: 'string' } } }` → `jsonText(await buildHubNodeDiagnostics(host, String(args.node_id)))` (catch `PolicyViolationError('unknown_node')` via existing `errorResult` pattern in `mcp-server.ts` — check how other cases return policy errors: grep `instanceof PolicyViolationError` in `mcp-server.ts` and use same wrapper).
  - `ops_hub_cache_audit` input `{ type: 'object', additionalProperties: false, properties: {} }` → `jsonText(await buildHubCacheAudit(host))`.
  - `ops_execute_action` input JSON schema (object, `additionalProperties: false`): `action_kind: { type: 'string' }` (required), `dry_run: { type: 'boolean' }`, `step_key: { type: 'string' }`, `target_node_id: { type: 'string' }`, `params: { type: 'object' }`, `caller_node_id: { type: 'string' }`, `human_approval: { type: 'object' }` (properties `workflow_run_id`, `node_id`, `approver_id`, `approved_at`, `action_hash` all strings). Handler:
    - if `args.dry_run === true` → `jsonText(await evaluateOpsActionPreview(host, { action_kind, target_node_id, params, preview: args.params?.preview }))` (allow `preview` key inside `params` for preview or pass top-level `preview` property in input schema — add `preview: { type: 'object', properties: { items: {type:'number'}, bytes: {type:'number'} } }` to `ops_execute_action` schema for clean separation).
    - else if `action_kind` not in `OPS_ACTION_KINDS` → `errorResult('invalid_action_kind', ...)`;
    - else `jsonText({ ok: true, stats: await executeOpsRemediateCore(host, req, { localTaskRunId: 'mcp:' + randomUUID(), localParentRunId: req.step_key ? 'mcp-scope:' + (args.idempotency_scope ?? args.caller_node_id ?? 'hub') : null }) })` — **idempotency scope across Hub calls from Mac:** pass `idempotency_scope` explicit string field in `ops_execute_action` schema (string, 1–200 chars); Mac `ops_remediate` sets `idempotency_scope = workflowRunId ?? taskRunId` so `opsGetLedgerByIdempotencyKey(sha256(idempotency_scope + ':' + step_key))` is stable across retry calls. Wrap `executeOpsRemediateCore` `PolicyViolationError`/`Error` catch into `errorResult('ops_action_failed', safeMessage)` (MCP `isError: true` — `OpsHubClient` turns `isError` into thrown Error so Mac tool also throws — loud failure preserved across MCP boundary!).
- Also add `idempotency_scope?: string` to `OpsExecuteRequest` and `opsGetLedger` key computation = `sha256((req.idempotency_scope ?? opts.localParentRunId ?? opts.localTaskRunId) + ':' + req.step_key)` (consistent between direct and MCP paths).
- `agent-scheduler.ts` changes in `executeDefaultPreflight`:
  - Non-custom branch line 588 → `toolArgs = { ...schedule.preflightArgs, _memory: memory };`
  - After `parsedObj` computed (lines 622–636): `const statsObj = extractRecord(parsedObj, 'stats');` then for each of `shouldWake` (`should_wake`/`shouldWake`), `summary`, `payload`, `cursorUpdates` (`cursor_updates`/`cursorUpdates`): read from `parsedObj` if key present (non-undefined), else from `statsObj`. Also `summary` fallback: `parsedObj['summary']` already string from tool wrapper, so reads top-level fine; `statsObj['summary']` fallback if needed. `ok` check unchanged on `parsedObj['ok']`.

- [ ] **Step 1: Write failing tests**
  - `ops-hub-mcp-tools.test.ts`: start real local `KestrelDockRemoteServer` or call `McpServer` tool handler directly — find how existing `tests/integration/p32` or `mcp` tests call MCP tool handlers (grep `list_operation_runbooks` in `tests` and reuse harness!). Assert:
    - All 4 tool names exist in `MCP_TOOL_GROUPS.ops` and in MCP `tools/list` definitions.
    - `ops_fleet_snapshot` returns `scope: 'hub_fleet'` and nodes carry `managed`, `deploy_enabled` boolean fields.
    - `ops_execute_action` with `dry_run: true` returns `decision` without invoking `restartNode` or writing a running ledger row.
    - `ops_execute_action` non-dry-run on protected `mac-m5` returns MCP error (`isError` true) and never calls restart.
  - `ops-preflight-scheduler.test.ts`: instantiate `AgentScheduleService` with fake `deps.dispatchTask` returning `{ status: 'succeeded', result: { tool: 'ops_fleet_preflight', ok: true, summary: 's', stats: { should_wake: false, payload: { changed: false }, cursor_updates: { fleet_signature: 'abc' } } } }` — call `triggerSchedule` (or method scheduler uses to run schedule — read `agent-scheduler.ts` public trigger method name around line 760 and use it) with a schedule having `preflightTool: 'ops_fleet_preflight'` and `targetKind: 'workflow'`. Assert:
    - `dispatchTask` received `inputs.tool_args._memory` defined.
    - Schedule run recorded with status `'preflight_skipped'` and `tokensUsed: 0`, and target workflow/task `dispatchTask` NOT called for wake.
    - Memory cursor `fleet_signature === 'abc'` persisted (query `stateStore` schedule memory API used by scheduler — verify via `deps` store in test or second preflight call receives `_memory.cursors.fleet_signature === 'abc'`!). Second assertion via capturing `_memory` on second trigger is easiest and proves end-to-end persistence without knowing internal memory API.

- [ ] **Step 2: Run RED** — compile & run the two test files → FAIL.
- [ ] **Step 3: Implement** `getOpsServiceHost` on `KestrelDockDispatcher` (complete bridge incl. LifecycleManager construction `{ config: this.config, stateStore: this.stateStore, projectManager: this.projectManager }` and release methods + detached job support — if detached helper needed for `release_rollout`/`hub_service_restart` implement `dispatcher/core/ops-detached-job.ts` with explicit CLI entry guarded by `import.meta.url` main check like `cli/index.ts` pattern, spawned via `process.execPath [fileURLToPath(import.meta.resolve? use path from new URL('./ops-detached-job.js', import.meta.url))]` detached `stdio: 'ignore'`, `child.unref()`), Hub MCP 4 tools, `MCP_TOOL_GROUPS.ops`, and scheduler preflight patch. Add both test files to `SECURITY_TEST_FILES`.
- [ ] **Step 4: Run GREEN + scheduler existing tests** — run new tests + `ls dist/tests/unit/*schedul* dist/tests/integration/*schedul*` related tests. Expected: all PASS.
- [ ] **Step 5: Checkpoint** — `git diff --check`.

---

### Task 9: Deterministic `tool_worker` Ops Tools & `opsRuntime` Wiring

**Files:**
- Create: `dispatcher/adapters/ops-fleet-tools.ts`
- Modify: `dispatcher/core/types.ts` (`WorkerExecutionContext` add `opsRuntime?: OpsToolRuntime`; export/import `OpsToolRuntime` type from `ops-types.ts` — define `OpsToolRuntime` in `ops-types.ts` with `import type` only)
- Modify: `dispatcher/core/policy.ts` (`DETERMINISTIC_TOOL_PERMISSIONS` add entries)
- Modify: `roles/general/tool_runner/role.yaml` (`tools` add entries)
- Modify: `dispatcher/adapters/tool-worker.ts` (`runDeterministicTool` options add `opsRuntime?: OpsToolRuntime` and switch cases near line 545; pass `opsRuntime` in `ToolWorkerAdapter` call at line ~1776 from `ctx.opsRuntime`)
- Modify: `dispatcher/core/dispatcher/task-execution-engine.ts` (where `deploymentAuthorization` built at ~2204 and passed to `runDeterministicTool` at ~2232, build per-task `opsRuntime` object with `context: { taskRunId: runId, parentRunId: auditContext.parentRunId ?? null, traceId: auditContext.traceId ?? null }` and pass into `runDeterministicTool` and `WorkerExecutionContext` — note line 2224 is pre-pipeline tool path and line 1766 is `ToolWorkerAdapter` path: pass `ctx.opsRuntime` into BOTH `runDeterministicTool` call sites so `tool_worker` role and pre-pipeline deterministic tools share it — check `grep -n "runDeterministicTool(" dispatcher/core/dispatcher/task-execution-engine.ts` for all call sites and wire every one).
- Modify: `dispatcher/core/dispatcher.ts` (expose `buildOpsToolRuntimeForContext(ctx: { taskRunId: string; parentRunId: string | null; traceId: string | null }): OpsToolRuntime` returning methods delegating to `ops-fleet-service.ts` local vs Hub-client mode depending on `ops-hub.yaml` existence and `hub_node_id !== localNodeId`; reuse ONE cached `OpsHubClient` per configured `hub_url` with safe lifecycle — for CLI short-lived processes client `close()` after each tool call: in `opsRuntime` create fresh `OpsHubClient` per tool call and `finally await client.close()` — simplest, zero leaked sockets across tasks, negligible cost at 5m preflight cadence).
- Test: `tests/integration/ops-tool-worker-tools.test.ts` (new)
- Modify: `scripts/run-tests.mjs`

**`OpsToolRuntime` interface (in `ops-types.ts`):**
```ts
export interface OpsToolRuntimeContext { taskRunId: string; parentRunId: string | null; traceId: string | null; }
export interface OpsToolRuntime {
  context: OpsToolRuntimeContext;
  isHubControlMode(): boolean; // true when executing directly on Hub local-direct
  getFleetSnapshot(args: { refresh?: boolean }): Promise<Record<string, unknown>>;
  runFleetPreflight(args: Record<string, unknown>): Promise<{ summary: string; stats: Record<string, unknown> }>;
  getNodeDiagnostics(args: { node_id: string }): Promise<Record<string, unknown>>;
  auditHubCache(): Promise<Record<string, unknown>>;
  planLocalHygiene(): Promise<Record<string, unknown>>; // local_fs scope always local
  suggestAction(args: Record<string, unknown>): Promise<{ action_kind: string; params: Record<string, unknown>; reasons: string[] }>;
  evaluatePolicy(args: { action_kind: string; target_node_id?: string; params?: Record<string, unknown>; preview?: { items?: number; bytes?: number } }): Promise<OpsPolicyPreview>;
  executeRemediate(args: { action_kind: OpsActionKind; step_key: string; target_node_id?: string; params?: Record<string, unknown>; approval_node_id?: string }): Promise<Record<string, unknown>>; // returns stats; throws on failure; routes local_fs actions locally, hub_control actions to Hub (local direct or Hub MCP ops_execute_action)
}
```
- Local vs Hub routing inside `executeRemediate` (`opsRuntime` implementation):
  - `action_kind` in `['hygiene_temp_cleanup', 'retention_quarantine_apply']` → ALWAYS local (`local_fs`) via local `executeOpsRemediateCore` with `opts.localTaskRunId = context.taskRunId`, `opts.localParentRunId = context.parentRunId` — and **local approval check uses local `stateStore` workflow stage when running on workflow host** (`approval_node_id` passed to local `executeOpsRemediateCore`, which calls `host.getApprovalStageState` reading local `stateStore` — exact).
  - Hub-control kinds → on Hub (`hubControlMode` when `ops-hub.yaml` absent AND role of runtime is Hub? Better explicit mode: `ops-hub.yaml` present and `hub_node_id !== localNodeId` → Hub-client mode; otherwise local-direct Hub mode) → local-direct calls `executeOpsRemediateCore`; Hub-client mode first verifies approval locally for `require_approval`? In Hub-client mode, before calling Hub `ops_execute_action` without `dry_run`, run local `evaluatePolicy` preview (`dry_run: true` on Hub via `ops_policy_evaluate`? To verify Mac-local approval before sending `human_approval`: check if local preview decision from Hub `dry_run: true` is `'require_approval'` — if so verify local `stateStore` workflow stage `approval_node_id` approved via `localOpsHost.getApprovalStageState(workflowRunId, approval_node_id)` where `workflowRunId = context.parentRunId` — then attach `human_approval` envelope `{ workflow_run_id: workflowRunId, node_id: approval_node_id, approver_id, approved_at, action_hash: computeOpsActionHash(...) }` to Hub `ops_execute_action`; if Hub `dry_run` returned `'auto'`, call `ops_execute_action` WITHOUT `human_approval` (Hub re-evaluates fresh — if Hub now says `require_approval`, Hub refuses and `ops_execute_action` errors → `OpsHubClient` throws → local tool throws → loud stage failure! Exact behavior matches spec).
- Deterministic tool functions in `ops-fleet-tools.ts` (`runOpsFleetDeterministicTool(name, toolArgs, opts): Promise<DeterministicToolRunResult>`):
  - Strict zod parse `toolArgs` per tool. Preflight schemas: `{ ...passthrough _memory }` — define zod object with specific fields plus `.passthrough()` ONLY for the two preflight tools (to tolerate `preflightArgs` extras and `_memory`) while all other tools use `.strict()`. Never allow `__proto__`/prototype pollution: zod strips/rejects unknown for strict; for preflight `passthrough` read only known fields from `toolArgs` and `_memory.cursors` explicitly.
  - `runFleetPreflight` implementation (inside `opsRuntime` or pure service called by it):
    - Compute live fleet probes directly via local `nodeFederation.probeAllNodes({ enabledOnly: false })` when on Hub, else via Hub MCP `ops_fleet_snapshot` (`refresh: true`); ALSO include Hub itself reachability (if off-Hub and Hub MCP fails with `hub_unreachable`, return `{ ok: true, summary: 'Hub unreachable', stats: { should_wake: true, payload: { hub_unreachable: true, offline_node_ids: [], version_mismatches: [], newly_offline_managed_count: 0, first_offender_node_id: null }, cursor_updates: { ...prevCursors, consecutive_preflight_errors: prevErr + 1 } } }` — alert on Hub outage, with `consecutive_preflight_errors` cursor so repeated identical outage can still wake at least once: `should_wake: true` every round while Hub is down is fine — patrol interval 5m + `daily_token_budget` caps cost and operator gets paged clearly rather than silent blindness; simpler and honest!). Keep simple rule: **Hub unreachable → `should_wake: true` always** (at most 288 runs/day cap and budget guard apply). Nodes offline → compare current `offline_node_ids` / versions signature against `_memory?.cursors?.fleet_signature`: `should_wake = signatureChanged || currentAnomalyNewSinceLast` — pin exact rule: `should_wake = currentSignature !== prevSignature` where signature includes per-node `online` state, `version`, and `pressure_level === 'critical'` boolean (NOT `pressure_level` raw jitter? Include `online`, `version` and `criticalPressure` flag so load fluctuations don't wake LLM — good!). When `prevSignature === undefined` (first ever preflight run) and fleet all healthy → `should_wake: false` or `true`? Pin: first run establishes baseline — `should_wake: false` if all healthy and `hub_unreachable` false, else `true` (`first_run_baseline` silent when healthy; anomalies wake immediately). Also persist `<userDataDir>/ops-preflight-state.json` `node_failures` map (per node id: `{ count, since_ms }` updated by fresh probe `online` booleans — note if preflight runs off-Hub via Hub snapshot `online` booleans are Hub's live probes, valid!) and compute `offline_seconds`/`consecutive_probe_failures` for `suggested_remediation`.
    - Returns `stats = { should_wake, payload: { offline_node_ids, version_mismatches, newly_offline_managed_count, hub_unreachable: boolean, first_offender_node_id }, cursor_updates: { fleet_signature: currentSignature, node_failures: updatedFailuresMap } }` — `agent-scheduler` `persistMemoryUpdates(..., 'cursor', ...)` persists cursor keys into memory cursors (`agent-scheduler.ts:862-868` + `persistMemoryUpdates` — verify `'cursor'` kind stores each key of `cursor_updates` into `cursors` object — read `persistMemoryUpdates` around line 1040 in `agent-scheduler.ts` to confirm keys vs nested object!). **Important check:** if `persistMemoryUpdates` expects `Record<string, unknown>` and stores keys directly into `cursors`, then `_memory.cursors.fleet_signature` works; confirm by reading `persistMemoryUpdates` during implementation and write test in Task 8/9 asserting `_memory.cursors.fleet_signature` matches.

- Deterministic tool list & tiers (`policy.ts` `DETERMINISTIC_TOOL_PERMISSIONS`):
  - `'read'`: `ops_fleet_snapshot`, `ops_fleet_preflight`, `ops_node_diagnostics`, `ops_hub_cache_audit`, `ops_hygiene_preflight`, `ops_hygiene_plan`, `ops_release_dry_run`, `ops_suggest_action`, `ops_policy_evaluate`.
  - `'execute'`: `ops_remediate`.
  - Add all 10 tool names to `roles/general/tool_runner/role.yaml` `tools` array (note adding to `general/tool_runner` means `tool_runner` role could call them if delegated — `ops_remediate` still requires policy auto or persisted workflow approval proof verified in `opsRuntime`, so even if called standalone without approval proof it throws and executes nothing! Safe).
  - For `ops_release_dry_run` off-Hub: `previewReleaseUpgrade` runs on Hub — Hub-control or local? `previewReleaseUpgrade` needs Hub peer view; run via Hub when off-Hub — expose Hub release dry-run via `ops_execute_action`? Add `action_kind: 'release_rollout', dry_run: true` on `ops_execute_action` → returns `buildReleaseDryRun` (with `canary_list` etc.) — extend `ops_execute_action` `dry_run: true` branch: if `action_kind === 'release_rollout'` return `buildHubReleaseDryRun` stats, else `evaluateOpsActionPreview`! Clean — no extra MCP tool needed. `opsReleaseDryRun` on Hub calls `previewReleaseUpgrade` + `buildHubCacheAudit` summary locally. Compute `phase1_release_params` and `remaining_release_params` and `canary_list` as spec §5.1. `plan_ok` = `plan` non-null and `!plan.error` and (`target` unspecified) and `eligible_count >= 1`.

- [ ] **Step 1: Write failing test `tests/integration/ops-tool-worker-tools.test.ts`**
  - Build `opsRuntime` test double with known return objects (or use real `opsRuntime` factory with fake `OpsServiceHost`) and call `runDeterministicTool(name, { workdir, runId: 'run_t1', stateStore: tempStore, toolArgs, permissionTier: 'execute', opsRuntime })`.
  - Assert each read/preflight tool returns result passing Ajv compile of `schemas/tool-runner-result.json` (use project Ajv import — grep `new Ajv` in `dispatcher/core/schema-validator.ts` and reuse helper or `Ajv` package import used there).
  - Assert `ops_remediate` on fake runtime returning `verified` resolves with `structuredResult.stats.verified` accessible via real `resolveNodeInputMappings` (`$node.exec.stats.verified` — pass stage-shaped `{ tool, ok, summary, stats, artifacts }` as `upstreamOutputs.exec`).
  - Assert `runDeterministicTool('ops_remediate', ...)` THROWS when `opsRuntime.executeRemediate` throws.
  - Assert policy admission for `general/tool_runner` role on all 10 tool names (`role.tools` contains each name and `assertToolPermission(name, role.permission_tier, 'execution')` succeeds).
  - Assert `ops_remediate` in Hub-client `opsRuntime` attaches `human_approval` only after local `stateStore` approval stage is approved (build workflow run row in temp `StateStore` or mock `getApprovalStageState` — test both unapproved → no HTTP call made and throws; approved → HTTP call carries `human_approval` with matching hash). Test `opsRuntime` factory in isolation with injected fetch/MCP stub so unit-level deterministic.

- [ ] **Step 2: Run RED** — compile & run → FAIL.
- [ ] **Step 3: Implement** all wiring above (include `release_rollout` `dry_run: true` branch in Task 8's MCP handler — extend `ops-hub-mcp-tools.test.ts` with 1 assertion for `dry_run: true, action_kind: 'release_rollout'` returning `canary_list`). Add new test file to `SECURITY_TEST_FILES`.
- [ ] **Step 4: Run GREEN** — run `ops-tool-worker-tools`, `ops-hub-mcp-tools`, `ops-autonomy-policy`, `ops-execute-core` tests + existing `policy` tests (find `dist/tests/unit/policy*.test.js`) → all PASS.
- [ ] **Step 5: Checkpoint** — `git diff --check`.

---

## Slice 3 — Role, System Agent & Read-Only Chat Tools

### Task 10: `ops/operator` Role, `ops` Group Enable, `ops-assistant` System Agent

**Files:**
- Modify: `roles/ops/group.yaml` (`enabled: true`, `default_adapter: generic_agent` — check `default_adapter` consumers accept it; `deployer` has explicit `adapter: tool_worker` so unaffected)
- Create: `roles/ops/operator/role.yaml`, `roles/ops/operator/SOUL.md`
- Modify: `roles/ops/deployer/SOUL.md` (replace outdated 4-VPS / never-Hub hardcoded claims per spec §4.1, keep safety rules intact)
- Modify: `dispatcher/core/agent-effective-config.ts:30-32` (`isSystemOverlayAgentId`)
- Modify: `dispatcher/core/agent-registry.ts` (`computeBaseSystemDefinition` line 559, `reload` loop 658–687, lines 890, 908, 1196 — read all three blocks before editing)
- Modify (frontend overlay parity): `web/src/features/agents/agent-form-payload.ts:37,63`, `web/src/features/agents/agent-lifecycle.ts:18` (read file around line 10–60), `web/src/features/agents/AssistantsPanel.tsx:146` (add chip `系统运维助手` for `ops-assistant`, leave line 56–57 placement logic so `general-assistant` stays pinned first and `ops-assistant` appears in regular assistants list). Do NOT change `web/src/lib/domain-normalizers.ts:247` default finder (default remains `general-assistant`).
- Test: `tests/integration/ops-agent-registry.test.ts` (new) + run existing `dashboard-v3-agent-lifecycle.test.js`
- Modify: `scripts/run-tests.mjs`

**Interfaces & exact values:**
- `ops/operator/role.yaml`:
  ```yaml
  name: operator
  description: Multi-turn Fleet Ops diagnostic reasoning role grounded in deterministic ops tools and workflows.
  enabled: true
  adapter: generic_agent
  capability: general_research
  data_policy: local_only
  tools: [read, ls, find, grep]
  soul: SOUL.md
  skill_mode: explicit_only
  skills: []
  mcp_tools: []
  sandbox_profile: readonly_local_only
  write_access: artifacts_only
  permission_tier: read
  allow_nested_subagents: false
  idempotent: true
  max_retries: 1
  timeout_seconds: 600
  max_turns: 20
  result_schema: schemas/generic-report.json
  ```
  - Verify `roles` schema validation (`kdk role validate` / `role-groups.test.ts`) accepts `mcp_tools: []` (researcher omits `mcp_tools` — omit `mcp_tools` key if role YAML schema doesn't list it on researcher; check `roles/general/researcher/role.yaml` which omitted `mcp_tools` — omit it to match schema strictness).
  - Verify chat result-schema bypass for `ops-assistant` (`task-execution-engine.ts:2377` checked `chat_exposure === 'assistant'` generically per builder review — assert in test that `ops-assistant` natural Markdown reply does NOT trigger role `result_schema` extraction, matching `general-assistant`).
- `SOUL.md` for `ops/operator` (concise Chinese ~600–900 chars): role identity (KDK 运维诊断助手); always ground fleet claims in `ops_*` tools or `invoke_workflow` results; Hub 是全网权威视角（区分 Hub 视角与本地单节点 Runbook `ops_local_diagnostic_runbook`）；绝不编造或建议 `kdk hub list-nodes` 这类不存在的子命令，不通过 shell 拼节点命令；修复操作通过 `invoke_workflow` 调用白名单工作流并如实说明审批等待（auto 已执行 / awaiting approval / skipped）；节点离线如实报告（如 `allen-laptop` 离线跳过不视为全网失败），保护节点 `mac-m5` 与非托管节点不做托管重启；输出结构化简洁中文（在线节点表、异常项、建议动作、工作流运行 ID/审批状态）。
- `ops-assistant` in `computeBaseSystemDefinition`:
  - Branch `if (id === 'ops-assistant')`: find `ops/operator` role via `this.roleRegistry.get('ops/operator')`; if missing or disabled return `null`. `AgentDefinitionSchema.parse({ id: 'ops-assistant', version: '1.0.0', owner: 'kestreldock', role: 'ops/operator', enabled: true, description: 'KDK 网络运维管家（巡检、诊断与受控维护）', chat_exposure: 'assistant', compatibility: {}, max_turns: 20, memory_namespace: 'ops_assistant', delegation_enabled: true, allowed_subagents: ['builtin:general/tool_runner'], allowed_workflows: ['ops.fleet-patrol', 'ops.hub-guardian', 'ops.node-remediate', 'ops.release-rollout-supervisor', 'ops.system-hygiene'], mcp_tools: [] })` — verify `AGENT_MCP`/`allowed_subagents` format: `allowed_subagents` entries checked by delegation code against candidate `id` — check `resolveEffectiveAgentRuntime`/delegation candidate filter in `task-execution-engine.ts` or `delegation-runtime.ts` for expected `allowed_subagents` values (agent id strings like `builtin:general/tool_runner` vs role strings) and use exact format that works (test in `ops-agent-registry.test.ts` asserts resolved delegation candidates non-empty if `allowed_subagents` non-empty; or leave `allowed_subagents` undefined and `delegation_enabled: false` for v1 chat simplicity — **pin decision: `delegation_enabled: false` for `ops-assistant` in v1** so it never spawns shell subagents during ops chats — deterministic workflows and native tools do all ops work! Simpler, safer, aligns with ops Agent avoiding today's delegation pitfalls).
  - `reload()` loop: refactor `gaBase` block minimally — loop `for (const sysId of ['general-assistant', 'ops-assistant'])` using `computeBaseSystemDefinition(sysId)`, overlays `overlays[sysId]`, subjectId `sysId`; log warning on overlay error using `sysId`. Ensure `gaOv` special-case validation for `general-assistant` preserved.
  - Lines 890 (`cleanPatch.hidden === true` guard), 908 (`delete nextEntry['hidden']`), 1196 (read exact function at 1196 — likely `deleteAgent` or tombstone guard): replace `id === 'general-assistant'` with `isSystemOverlayAgentId(id)` where semantics apply to all system overlay agents (check line 1196 context first: if it handles reset overlay default restore of `soul` for `general-assistant`, keep `general-assistant` specific soul logic separate from `ops-assistant` — read lines 1185–1215 before editing and generalize only the identity/protection guard, not `general-assistant`'s specific default description/Soul strings).
- `isSystemOverlayAgentId` (`agent-effective-config.ts`): `return id === 'general-assistant' || id === 'ops-assistant' || id.startsWith('builtin:') || id.startsWith('role:');`
- Frontend: in `agent-form-payload.ts` line 37 return true for `'ops-assistant'` too (system overlay form payload builder); line 63 soul fallback condition `detail.id === 'general-assistant' || detail.id === 'ops-assistant'`; `agent-lifecycle.ts` read logic and extend built-in system overlay protections (cannot delete, can reset overlay, chat allowed) to `ops-assistant` without adding it to `builtin:` subagent group (it has `chat_exposure: 'assistant'`). Add VM/unit assertion in existing `tests/unit/dashboard-v3-agent-lifecycle.test.ts` (extend that file — already in test runner) verifying `ops-assistant` cannot be deleted and can open chat, while `domain-normalizers` default assistant stays `general-assistant`.

- [ ] **Step 1: Write failing tests** `tests/integration/ops-agent-registry.test.ts`:
  - Isolated `RoleRegistry` from real repo `roles/` (see how `agent-registry` tests construct registry with temp user dirs — grep `new AgentRegistry` in `tests/unit` and reuse helper so no real `~/.kestreldock` touched).
  - Assert `ops/operator` enabled and `ops` group enabled; `deployer` still enabled `tool_worker` role.
  - Assert `ops-assistant` exists, `chat_exposure === 'assistant'`, `role === 'ops/operator'`, `enabled === true`, `delegation_enabled === false`, `allowed_workflows` contains 5 IDs.
  - Assert system overlay `upsertOverlay`/`PUT` updates `description` and `soul` on `ops-assistant`, cannot set `hidden: true`, cannot delete (`deleteAgent`/route behavior throws or 403 — use registry method asserted for `general-assistant` behavior); resetting overlay restores base `description`.
  - Assert base/default assistant list (frontend default selection logic pure helper or registry filter for `chat_exposure === 'assistant'` includes BOTH `general-assistant` and `ops-assistant` while default resolver still picks `general-assistant`).
  - Extend `tests/unit/dashboard-v3-agent-lifecycle.test.ts` for frontend `ops-assistant` lifecycle flags (use existing test pattern in that file).

- [ ] **Step 2: Run RED** — compile TS & run both → FAIL (`ops-assistant` missing).
- [ ] **Step 3: Implement** role files, SOUL, registry & frontend changes. Add new test to `SECURITY_TEST_FILES` (and check `role-groups.test.js` expectations — some tests assert exact group count/role count! Run `role-groups` test and if it asserts total group count update expected count to include enabled `ops` group — check existing `role-groups.test.ts` expectations during GREEN).
- [ ] **Step 4: Run GREEN** — run new tests + `role-groups` + `agent-registry` + `general-assistant-enhancement` + `dashboard-v3-agent-lifecycle` + web typecheck `npm run typecheck:web`. Expected all PASS.
- [ ] **Step 5: Checkpoint** — `git diff --check`.

---

### Task 11: Native Read-Only `opsQuery` Tools in `generic_agent` (Isolated from `general-assistant`)

**Files:**
- Create: `dispatcher/core/ops-query-tools.ts`
- Modify: `dispatcher/core/types.ts` (`WorkerExecutionContext` add `opsQuery?: OpsQueryRuntimeHook`)
- Modify: `dispatcher/core/ops-types.ts` (define `OpsQueryRuntimeHook` interface)
- Modify: `dispatcher/adapters/generic-agent.ts` (around lines 369–415 where `collaborationToolDefs` built and tool execution dispatch ~line 780 — read exact dispatch block before editing)
- Modify: `dispatcher/core/dispatcher/task-execution-engine.ts` (where `generic_agent` `WorkerExecutionContext` is built ~line 2555 — pass `opsQuery` ONLY when trusted effective role id is `'ops/operator'` AND effective agent is `ops-assistant` or role `ops/operator` task explicitly; pin condition: `effectiveRole.id === 'ops/operator'` — role-level binding means `agentId` or `roleId` tasks on `ops/operator` get read tools, `general-assistant` never does).
- Test: `tests/unit/ops-query-tools.test.ts` (new) + `tests/integration/ops-chat-tools-isolation.test.ts` (new)
- Modify: `scripts/run-tests.mjs`

**Interfaces:**
- `OpsQueryRuntimeHook` methods (all return `Promise<Record<string, unknown>>`):
  - `fleetOverview(args: { refresh?: boolean }): Promise<Record<string, unknown>>`
  - `nodeDiagnostics(args: { node_id: string }): Promise<Record<string, unknown>>`
  - `localDiagnosticRunbook(args: { runbook_id: string; max_bytes?: number }): Promise<Record<string, unknown>>`
  - `storageOverview(args: { scope?: 'local' | 'hub' }): Promise<Record<string, unknown>>`
  - `incidentList(args: { status?: string; limit?: number }): Promise<Record<string, unknown>>`
  - `autonomyStatus(): Promise<Record<string, unknown>>`
- Tool names & input JSON Schemas (strict `additionalProperties: false`):
  - `ops_fleet_overview` `{ refresh?: boolean }`
  - `ops_node_diagnostics_query` `{ node_id: string }` — **name choice:** naming it `ops_node_diagnostics` same as deterministic tool is fine because LLM tool namespace and `tool_worker` namespace are separate, but avoid confusion in tests/prompts — use distinct clean chat tool names prefixed `ops_`: `ops_fleet_overview`, `ops_node_status` (distinct from `ops_node_diagnostics` worker tool — clearer for LLM and logs), `ops_local_diagnostic_runbook`, `ops_storage_overview`, `ops_list_incidents`, `ops_autonomy_status`. Update spec mapping in plan (spec listed conceptual names; use these 6 exact names in code & tests):
    - `ops_fleet_overview` → `hook.fleetOverview(args)`
    - `ops_node_status` → `hook.nodeDiagnostics(args)`
    - `ops_local_diagnostic_runbook` (`runbook_id` enum of the 4 read-only runbook ids from `operation-runbooks.ts`, optional `max_bytes` integer `4096..131072` default `32768`) → `hook.localDiagnosticRunbook(args)`
    - `ops_storage_overview` (`scope` enum `['local', 'hub']` default `'local'`) → `hook.storageOverview(args)`
    - `ops_list_incidents` (`status` optional string enum `['open', 'acknowledged', 'resolved']`, `limit` int `1..50` default `20`) → `hook.incidentList(args)`
    - `ops_autonomy_status` (`{}`) → `hook.autonomyStatus()`
- `buildOpsQueryToolDefinitions()` returns `ChatToolDefinition[]` (check exact `ChatToolDefinition` type import used in `generic-agent.ts` — import type from same module `generic-agent.ts` imports from so type matches `{ type: 'function', function: { name, description, parameters } }`).
- `executeOpsQueryToolCall(name, args, hook)`: validates args with small zod schemas, calls matching hook method, serializes via `JSON.stringify`, if byte length > `24 * 1024` returns bounded compact summary object `{ truncated: true, summary_fields: top-level scalar fields, preview: jsonText.slice(0, 23000) }` (never silently drop `online`/`counts` scalars — put scalar fields top-level in `preview_scalars` alongside truncated preview). Returns plain JS object that `generic-agent.ts` serializes into tool result message using the same helper it uses for other tools (read how `generic-agent.ts` pushes tool result messages around line 780–830 — e.g. `content: JSON.stringify(...)` or redacted string — reuse exact local helper).
- `task-execution-engine.ts` `opsQuery` implementation when `effectiveRole.id === 'ops/operator'`:
  - Construct via `this.buildOpsQueryHook({ taskRunId: runId, parentRunId: auditContext.parentRunId ?? null, traceId: auditContext.traceId ?? null })` on `dispatcher` (implement on `KestrelDockDispatcher` next to `buildOpsToolRuntimeForContext` from Task 9 — reuse `opsRuntime` methods and `executeReadOnlyOperationRunbook` with `{ getDiagnosticBundle: (o) => this.getDiagnosticBundle(o) }`, `LifecycleManager.status()` + `plan()` for local storage (and Hub `ops_fleet_snapshot` summary or Hub read note for `'hub'` scope — pin `storageOverview('hub')` returns Hub storage via Hub MCP `ops_storage`? Keep simple and truthful: `'hub'` scope returns `{ scope: 'hub', summary: ... }` from Hub `ops_fleet_snapshot` storage/health fields if present else returns `{ scope: 'hub', note: 'use ops_fleet_overview for node health; detailed Hub disk via W2 workflow' }` — better implement local `storage_growth` service on Hub via `ops_fleet_snapshot`? Don't fake fields: `storageOverview({ scope: 'local' })` returns real local `LifecycleManager.status()` + `plan()` counts; `scope: 'hub'` when off-Hub returns explicit `{ available: false, reason: 'use local scope on Hub or inspect W2 workflow report' }` — clean honest contract, documented in tool description `"Local node storage & retention plan (scope='local' inspects the node executing this turn)"`. Simpler: drop `scope` param from `ops_storage_overview` tool — zero args `{}`, description explicitly says "查看当前执行节点本地磁盘与 Retention 计划；全网节点磁盘请用 `ops_fleet_overview` 或工作流 W2"! Pin: `ops_storage_overview` takes `{}` only.)
  - `incidentList` reads existing state store operations incident repository method — grep `listOperationsIncidents` in `dispatcher/core/state-store.ts` / `operations-repository.ts` for exact method name during implementation and map returned rows compactly (cap fields).
  - `autonomyStatus` returns `{ config: loadOpsAutonomyConfig(...).config, source, circuits: [7 action kinds circuit states], recent_ledger: last 20 compact rows }`.

- [ ] **Step 1: Write failing tests**
  - `ops-query-tools.test.ts`: pure `buildOpsQueryToolDefinitions` returns exactly the 6 names with `additionalProperties: false`; `executeOpsQueryToolCall` routes args correctly to mock hook and truncates >24 KiB payload to bounded size keeping scalar fields; rejects extra key with validation error.
  - `ops-chat-tools-isolation.test.ts`: instantiate dispatcher context builder or run `GenericAgentAdapter` tool assembly — to avoid heavy LLM loop, extract exported pure helper or test via `buildGenericAgentToolDefs`? Keep simple: test that `task-execution-engine` hook condition builds `opsQuery` for `role.id === 'ops/operator'` and NOT for `general-assistant`'s role (`general/researcher`) by calling a small exported pure predicate `shouldEnableOpsQueryForRole(roleId: string): boolean` from `ops-query-tools.ts` (`roleId === 'ops/operator'`) AND running one real `generic_agent` turn with a fake `InferenceBackend` that emits one `ops_fleet_overview` tool call then final text — find how existing `general-assistant-chat.test.ts` or `generic-agent` unit tests mock `InferenceBackend` (`grep -n "chatCompletion\|complete" tests/unit/*generic* tests/integration/general-assistant-chat.test.ts`) and reuse that harness to assert `ops-assistant` executes `ops_fleet_overview` via hook and `general-assistant` never receives `ops_*` tool definitions in its LLM request payload (fake backend captures `tools` array passed in!). Strong end-to-end isolation test with fake backend.

- [ ] **Step 2: Run RED** — compile & run both → FAIL.
- [ ] **Step 3: Implement** `ops-query-tools.ts`, `OpsQueryRuntimeHook` type + dispatcher `buildOpsQueryHook` (and `getDiagnosticBundle` bridge check on `KestrelDockDispatcher` — method exists per `operation-runbooks.ts:80`), wire `ctx.opsQuery` and `generic-agent.ts` tool defs + handler, update `ops_storage_overview` schema to `{}`. Add both tests to `SECURITY_TEST_FILES`.
- [ ] **Step 4: Run GREEN** — run new tests + `general-assistant-chat.test.js` + `p42` delegation tests (`node --test dist/tests/integration/general-assistant-chat.test.js`) → PASS. Also run `npm run typecheck`.
- [ ] **Step 5: Checkpoint** — `git diff --check`.

---

## Slice 4 — Five Exclusive Workflows & Idempotent Bootstrap

### Task 12: Five Workflow JSON Templates in `dispatcher/config/ops-workflows/`

**Files:**
- Create: `dispatcher/config/ops-workflows-definitions.ts` (exports `export const OPS_WORKFLOW_DEFINITIONS: readonly Record<string, unknown>[] = [ ...5 definition objects in fixed order... ]`)
- Test: `tests/unit/ops-workflow-templates.test.ts` (new)
- Modify: `scripts/run-tests.mjs`

**Exact JSON envelope conventions:**
Use `dispatcher/config/ops-workflows-definitions.ts` exporting plain TS objects (NOT `.json` files — do not create JSON files for templates). Check `workflows/topic-to-narrated-video.v4.json` top-level keys AND `workflow-definition.ts` validation entry (`validateWorkflowDefinition` / `parseWorkflowDefinition` — grep exports in `workflow-definition.ts` and `WorkflowCoordinator` publish signature in `workflow-coordinator.ts` before writing files). Top-level fields must match `WorkflowDefinition` TS interface (`workflowId` vs `workflow_id` — check `workflows/topic-to-narrated-video.v4.json` actual keys with `python3 -c "import json; print(list(json.load(open('workflows/topic-to-narrated-video.v4.json')).keys()))"` and `node id/kind/dependsOn` field casing in that file! Earlier python printed nodes with camelCase `roleId`/`toolArgs`? We saw `node['subworkflowId']` in `workflow-binding-preflight.ts` and `workflow-coordinator.ts` — so camelCase internal TS shape; confirm from `v4.json` keys). `version: '1.0.0'`, `workflowId` per IDs below (`ops.fleet-patrol` — verify workflow ID regex accepts dots: builder review earlier said `SAFE_ID_RE` accepts `ops.*` and `AGENT_ALLOWED_WORKFLOW_ID_RE` accepts dots — confirmed by reviewer, still run validator test in Step 1 to prove it).
Common fields per workflow: `workflowId`, `version: '1.0.0'`, `title` (Chinese descriptive title), `description`, `maxParallel: 4` (W5 `maxParallel: 4`, others `maxParallel: 4`), `inputSchema` matching `workflow-definition.ts` input schema format (copy shape from `v4.json` `inputSchema` — fields map `{ type: 'string', required: ... }` — check `p15-workflow-platform.test.ts:293` example `inputSchema: { fields: { item: { type: 'string', required: true } } }` — use that exact `inputSchema` shape; for enum fields check `inputSchema` allowed keys (`enum` supported? Check `workflow-definition.ts` input field schema — if `enum` unsupported, use `description` + runtime zod validation in tools to reject bad enum values and test), `nodes`, `edges`). Every node includes `dependsOn: []` (or exact upstream ids — remember `getDependencies` unions `dependsOn` and edge `from`, so make `dependsOn` match incoming edge `from` ids to keep it obvious and never introduce an unintended parent), `id`, `kind`, plus kind-specific fields. Every `approval` node sets `approverPolicy`. Every `worker_tool` node sets `toolName` and `toolArgs` (object) and `timeoutSeconds` generous enough for job duration (`ops_remediate` release rollout `timeoutSeconds: 1800`, restart `timeoutSeconds: 180`, local hygiene `timeoutSeconds: 600`, read stages `timeoutSeconds: 120`). All `worker_tool` nodes omit remote `nodeId` so `isLocal` is true on coordinator node (verify field that triggers non-local in `workflow-coordinator.ts` — `isLocal` computed from node target/placement fields; check lines ~3730–3778 so omitted field guarantees `isLocal === true`).

**Exact node graphs** (all `condition` nodes' expressions only use single-quoted string literals, numeric literals, `true`/`false` and `$node.*`/`$input.*` dot paths — Task 1 walker active):

1. **`ops.fleet-patrol.json`** (`workflowId: 'ops.fleet-patrol'`):
   - Inputs `inputSchema.fields`: `patrol_source` optional string (default `''`).
   - Nodes/edges:
     - `collect_snapshot` (`worker_tool`, `ops_fleet_snapshot`, `toolArgs: { refresh: true }`, `dependsOn: []`).
     - `analyze_patrol` (`agent`, `roleId: 'ops/operator'`, `maxTurns: 4`, `dependsOn: ['collect_snapshot']`, `inputMappings: { fleet_snapshot: '$node.collect_snapshot.stats', preflight_offline_ids: '$input.offline_node_ids' }` — careful: on manual run `offline_node_ids` not in `$input` → `missing_mapped_inputs`! **Never map optional preflight-only `$input` fields without guaranteed defaults!** Put optional defaults via inputSchema `default` if supported — check `resolveNodeInputMappings` resolves `$input.field` against raw `run.inputs` BEFORE defaults? Safer rule: **never reference optional `$input` keys in `inputMappings` directly** — reference only required inputs or prebuilt `stats` fields from `collect_snapshot`/`ops_release_dry_run` which always emit keys! So `analyze_patrol` maps only `fleet_snapshot: '$node.collect_snapshot.stats'` — snapshot `stats` itself contains `anomaly_summary`/`counts` incl. offline node ids — all present on manual and scheduled runs!). `inputMappings` for `input` parameter name on agent node: check how agent nodes receive task prompt (`workflow-coordinator.ts` builds prompt from node `description` + mapped inputs — `v4.json` agent node uses `inputMappings` — builder checks `v4.json` agent node field names e.g. `inputMappings` works as context inputs; verify by reading `v4.json` `agent` node JSON before writing).
     - `save_report` (`artifact`, `artifactName: 'ops-patrol-report'`, `dependsOn: ['analyze_patrol']`, `inputMappings` mapping `summary`/`snapshot` per `artifact` node convention — check `workflow-runtime-policy.ts:371-393` what keys `artifact` `inputMappings` expects (`mapped.resolved` fields used for artifact content — read lines 371–395 during implementation and map matching keys like `content` or `sections`)).
     - `cond_has_critical` (`condition`, `dependsOn: ['collect_snapshot']`, `conditionExpression: "$node.collect_snapshot.stats.counts.newly_offline_managed_count > 0 || $node.collect_snapshot.stats.hub_healthy == false"`).
     - `rem_policy` (`worker_tool`, `ops_policy_evaluate`, `dependsOn: ['cond_has_critical']`, `toolArgs: {}`, `inputMappings: { action_kind: '$node.collect_snapshot.stats.suggested_remediation.action_kind', target_node_id: '$node.collect_snapshot.stats.suggested_remediation.target_node_id', params: '$node.collect_snapshot.stats.suggested_remediation.params' }` — **watch `null` value for `target_node_id` when `action_kind === 'none'`:** `resolveNodeInputMappings` finds `null` (`found: true`, since `hasOwnProperty` true and value null) → `resolved.target_node_id = null` → zod schema on `ops_policy_evaluate` must allow `target_node_id: z.string().nullable().optional()` and `params: z.record(z.string(), z.unknown()).nullable().optional()` normalizing `null` to undefined! **Pin zod schemas for `ops_policy_evaluate` and `ops_remediate` `target_node_id`/`params` to accept `.nullable()` and normalize via `.transform` or internal `?? undefined`**, so `'none'` snapshot case never throws zod error — but `rem_policy` `ops_policy_evaluate` returns `empty: true, decision: 'blocked'` for `'none'`, so branch goes noop, never `ops_remediate`).
     - Three `condition` nodes `dependsOn: ['rem_policy']`: `cond_rem_noop` (`$node.rem_policy.stats.empty == true || $node.rem_policy.stats.decision == 'blocked'`), `cond_rem_auto` (`$node.rem_policy.stats.decision == 'auto' && $node.rem_policy.stats.empty != true`), `cond_rem_manual` (`$node.rem_policy.stats.decision == 'require_approval' && $node.rem_policy.stats.empty != true`).
     - `rem_noop_report` (`artifact` `artifactName: 'ops-patrol-remediation'`, `dependsOn: ['cond_rem_noop']`) + edge `{ from: 'cond_rem_noop', to: 'rem_noop_report', condition: 'true' }`.
     - `exec_rem_auto` (`worker_tool`, `ops_remediate`, `dependsOn: ['cond_rem_auto']`, `toolArgs: { step_key: 'w1_remediate' }`, `inputMappings: { action_kind: '$node.collect_snapshot.stats.suggested_remediation.action_kind', target_node_id: '$node.collect_snapshot.stats.suggested_remediation.target_node_id', params: '$node.collect_snapshot.stats.suggested_remediation.params' }`) + edge `'true'` from `cond_rem_auto`; → `rem_auto_report` (`artifact` `artifactName: 'ops-patrol-remediation'`, `dependsOn: ['exec_rem_auto']`).
     - `rem_human_gate` (`approval`, `approverPolicy: 'ops_autonomy_review'`, `dependsOn: ['cond_rem_manual']`, `inputMappings` mapping `reasons` from `$node.rem_policy.stats.reasons`, `diagnosis` from `$node.analyze_patrol.summary`) + edge `'true'` from `cond_rem_manual`; → `exec_rem_manual` (`worker_tool`, `ops_remediate`, `dependsOn: ['rem_human_gate']`, `toolArgs: { step_key: 'w1_remediate', approval_node_id: 'rem_human_gate' }`, same 3 `inputMappings` as `exec_rem_auto`) → `rem_manual_report` (`artifact` `artifactName: 'ops-patrol-remediation'`, `dependsOn: ['exec_rem_manual']`).
     - Edges list MUST include all non-unconditional control edges: for every branch head after `condition` add `{ from: condId, to: childId, condition: 'true' }` (and `dependsOn` includes `condId`). Other edges plain `{ from, to }` or omitted because `dependsOn` already links them (remember `effectiveEdges` = `def.edges` if array else `dependsOn` — **if `def.edges` array is present, `incomingEdgesByNode` uses ONLY `def.edges`**, while `getDependencies` unions `node.dependsOn` and incoming edges! So if `def.edges` provided, include ALL logical edges in `def.edges` — plain edges for normal links, conditioned edges for branch links — and `dependsOn` consistent).

2. **`ops.node-remediate.json`** (`workflowId: 'ops.node-remediate'`) — 0 LLM stages:
   - `inputSchema.fields`: `node_id` required string; `symptom` optional string; `requested_action` optional string (validate enum at runtime in `ops_suggest_action` zod — `inputSchema` field `enum` if supported else tool validates; tool throws `invalid_requested_action` on bad value → stage fails cleanly). Default values: ensure `run.inputs.requested_action` always set — set `inputSchema` `default: 'auto_suggest'` if supported (check `workflow-definition.ts` `inputSchema` default application — verify `startWorkflowRun` applies input defaults! If it does NOT apply defaults, **avoid mapping optional `$input.requested_action` directly** — instead `ops_suggest_action` accepts optional `requested_action` (`z.enum(...).optional()` defaulting to `'auto_suggest'` when undefined) — so map `requested_action` from `$input.requested_action`? Still `missingReferences` if `$input.requested_action` undefined! **Pin robust solution:** put all optional inputs handling inside tools via `preflight`? No — cleanest: make `inputMappings` NOT map optional `$input.*` at all; instead pass workflow input values into `worker_tool` via **`inputMappings` only for required fields, and for optional fields read them through a tiny pure helper?** Simpler: check `resolveNodeInputMappings` — only keys listed in `node.inputMappings` are looked up; if we omit `requested_action` from `inputMappings` then `tool_args` lacks it — we want optional passthrough of `$input` without failing when absent. Check `startWorkflowRun` input default/normalization code (`grep -n "defaults" -n dispatcher/core/workflow-coordinator.ts | head` / `validateAndNormalizeWorkflowInputs`) — verify whether inputSchema `default` is applied to `run.inputs` before stages run. Builder must run 10-line node check during Task 12 Step 1 and choose: if defaults applied → set `inputSchema` defaults `requested_action: 'auto_suggest'`, `target_tag: ''`, `target_nodes: []`, `promote_remaining: 'manual'`, `symptom: ''` AND test with `{}` or partial inputs that `run.inputs` contains defaults; if defaults NOT applied → extend input normalization (or avoid optional `$input` mappings by mapping optional fields in `ops_*` input from prebuilt `$node.dry_plan` etc.). Plan pins: **verify defaults application first and add explicit test `startWorkflowRun` with `{}` inputs yields resolved mappings without `missing_mapped_inputs`.**
   - Remaining nodes exactly per spec §7.5 (after our cleanup): `diag` (`ops_node_diagnostics`, maps `node_id` from required `$input.node_id`) → `suggest_action` (`ops_suggest_action`, static `toolArgs: {}`, maps `requested_action`, `node_id`, and `diag.stats.*` booleans/numbers) → `policy_gate` (`ops_policy_evaluate`, maps `action_kind`/`params` from `suggest_action.stats.*`, `target_node_id` from `$input.node_id`) → `cond_blocked`/`cond_auto`/`cond_manual` (`dependsOn: ['policy_gate']` + exact expressions) → 3 terminal branches (`report_noop` artifact; `exec_auto` `ops_remediate` `step_key: 'w3_remediate'` → `report_auto`; `human_gate` approval `approverPolicy: 'ops_autonomy_review'` → `exec_manual` `ops_remediate` `step_key: 'w3_remediate'`, `approval_node_id: 'human_gate'` → `report_manual`). All `ops_remediate` map `target_node_id` from `$input.node_id`, `action_kind`/`params` from `$node.suggest_action.stats.*`.

3. **`ops.hub-guardian.json`** (`workflowId: 'ops.hub-guardian'`):
   - Inputs `{}` (empty `inputSchema: { fields: {} }`).
   - `cache_audit` (`ops_hub_cache_audit`, `toolArgs: {}`, `dependsOn: []`), `hub_probe` (`ops_fleet_snapshot`, `toolArgs: { refresh: true }`, `dependsOn: []`).
   - Three `condition` nodes `dependsOn: ['cache_audit', 'hub_probe']`: `cond_ok` (`$node.hub_probe.stats.hub_healthy == true && $node.cache_audit.stats.cache_healthy == true`), `cond_cache_repair` (`$node.hub_probe.stats.hub_healthy == true && $node.cache_audit.stats.cache_repairable == true`), `cond_service_issue` (`$node.hub_probe.stats.hub_healthy == false`). (Expressions mutually exclusive: make `cond_ok` also require `cache_repairable == false` and `cond_cache_repair` `cache_repairable == true && cache_healthy == false` so no two branches overlap — pin: `cond_ok`: `hub_healthy == true && cache_healthy == true`; `cond_cache_repair`: `cache_repairable == true` (make `cache_healthy` and `cache_repairable` mutually exclusive in `buildHubCacheAudit`: `cache_repairable = !cache_healthy && latestTagReachable`); `cond_service_issue`: `hub_healthy == false` — if both hub down and cache broken, `cond_cache_repair` also needs `hub_healthy == true` so only service branch runs! Expressions: `cond_ok`: `$node.hub_probe.stats.hub_healthy == true && $node.cache_audit.stats.cache_healthy == true`; `cond_cache_repair`: `$node.hub_probe.stats.hub_healthy == true && $node.cache_audit.stats.cache_healthy == false && $node.cache_audit.stats.cache_repairable == true`; `cond_other_issue` (`cond_service_issue`): `$node.hub_probe.stats.hub_healthy == false || ($node.hub_probe.stats.hub_healthy == true && $node.cache_audit.stats.cache_healthy == false && $node.cache_audit.stats.cache_repairable != true)` — add fourth noop/report branch `cond_other_report` for non-repairable cache issue so every boolean combination routes to EXACTLY ONE branch — clean total partition!). Also add fallback condition node for completeness so tests prove exactly 1 of 4 branches active for any inputs.
   - Branch `ok` → `ok_report` (`artifact`). Branch `cache` → `warm_policy` (`ops_policy_evaluate` static `toolArgs: { action_kind: 'hub_cache_warm' }`) → `cond_warm_auto`/`cond_warm_manual` → `warm_auto` (`ops_remediate` `action_kind: 'hub_cache_warm'`, `step_key: 'w2_warm_auto'`) → `warm_auto_report`; and `warm_approval` (`approval`, `approverPolicy: 'ops_autonomy_review'`) → `warm_manual` (`ops_remediate` `action_kind: 'hub_cache_warm'`, `step_key: 'w2_warm_manual'`, `approval_node_id: 'warm_approval'`) → `warm_manual_report`. Branch `service_issue` → `restart_hub_policy` (`ops_policy_evaluate` `action_kind: 'hub_service_restart'`) → `restart_hub_approval` (`approval`, `approverPolicy: 'ops_autonomy_review'`) → `restart_hub_exec` (`ops_remediate` static `toolArgs: { action_kind: 'hub_service_restart', step_key: 'w2_restart_hub', approval_node_id: 'restart_hub_approval', params: { service: 'kdk-serve.service' } }`) → `restart_hub_report`.

4. **`ops.release-rollout-supervisor.json`** (`workflowId: 'ops.release-rollout-supervisor'`):
   - `dry_plan` (`ops_release_dry_run`, maps `target_tag`/`target_nodes` from `$input` once default application verified or prebuilt from `ops_release_dry_run` optional inputs handled via defaults test) → `cond_plan_ok` (`$node.dry_plan.stats.plan_ok == true && $node.dry_plan.stats.eligible_count >= 1`) → `'false'` edge → `plan_empty_report` (`artifact` `artifactName: 'ops-release-rollout'`), `'true'` edge → `approve_phase1` (`approval`, `approverPolicy: 'release_manager'`, `dependsOn: ['cond_plan_ok']`) → `exec_phase1` (`ops_remediate`, `toolArgs: { action_kind: 'release_rollout', step_key: 'w4_phase1', approval_node_id: 'approve_phase1' }`, `inputMappings: { params: '$node.dry_plan.stats.phase1_release_params' }`) → `cond_canary_ok` (`condition`, `$node.exec_phase1.stats.verified == true`, `dependsOn: ['exec_phase1']`) → `'false'` edge → `canary_fail_report` (`artifact` `artifactName: 'ops-release-rollout'`) and `'true'` edge into two branches `cond_manual_promote` (`$input.promote_remaining != 'after_canary'`, `dependsOn: ['cond_canary_ok']`) and `cond_after_canary_promote` (`$input.promote_remaining == 'after_canary'`, `dependsOn: ['cond_canary_ok']`) → respective leaves (`approve_remaining` (`approverPolicy: 'release_manager'`) → `exec_remaining` (`step_key: 'w4_remaining_manual'`, `approval_node_id: 'approve_remaining'`, `inputMappings: { params: '$node.dry_plan.stats.remaining_release_params' }`) → `report_manual`; `exec_remaining_auto` (`step_key: 'w4_remaining_auto'`, `approval_node_id: 'approve_phase1'`, `inputMappings: { params: '$node.dry_plan.stats.remaining_release_params' }`) → `report_auto`).
   - Add `ops_remediate` special scope rule for `exec_remaining_auto`: `release_rollout` `require_approval` verification accepts `approval_node_id: 'approve_phase1'` only when `host.getWorkflowInput(workflowRunId, 'promote_remaining') === 'after_canary'` (add `getWorkflowInput` helper to `OpsServiceHost` reading `stateStore.getWorkflowRun(id)?.inputs`); `phase1_release_params` vs `remaining_release_params` differ (`scope: 'all'` with canary vs `scope: 'nodes'` with remaining) so `approve_phase1` action_hash check must compare against `phase1_release_params` when verifying approval at `approve_phase1`? Careful: `isWorkflowStageApproved` checks approval stage status only — approval review inputs (`inputMappings` on `approve_phase1`) include `remaining_node_ids` and `promote_remaining` so human explicitly approved plan + auto-promotion mode. Keep stage status check (consistent across branches) and document review inputs on `approve_phase1` include both `phase1` and `remaining` target lists.

5. **`ops.system-hygiene.json`** (`workflowId: 'ops.system-hygiene'`, `maxParallel: 4`):
   - `plan_clean` (`ops_hygiene_plan`, `toolArgs: {}`, `dependsOn: []`).
   - Subtree A `temp_policy` (`ops_policy_evaluate` static `action_kind: 'hygiene_temp_cleanup'`, `inputMappings: { preview: '$node.plan_clean.stats.temp_preview' }`) → `cond_temp_noop`/`cond_temp_auto`/`cond_temp_manual` → `temp_noop_report`, `exec_temp_auto` → `temp_auto_report`, `temp_human_gate` (`approverPolicy: 'ops_autonomy_review'`) → `exec_temp_manual` → `temp_manual_report` (all `ops_remediate` static `action_kind: 'hygiene_temp_cleanup'`, `step_key: 'w5_temp'`, `inputMappings: { params: '$node.plan_clean.stats.temp_apply_params' }`).
   - Subtree B `ret_policy` rooted `dependsOn: ['plan_clean']` (`ops_policy_evaluate` static `action_kind: 'retention_quarantine_apply'`, `inputMappings: { preview: '$node.plan_clean.stats.retention_preview' }`) → mirrors with `ret_*` ids and `exec_ret_*` static `action_kind: 'retention_quarantine_apply'`, `step_key: 'w5_retention'`, `inputMappings: { params: '$node.plan_clean.stats.retention_apply_params' }`.

- [ ] **Step 1: Write failing template validation & smoke test `tests/unit/ops-workflow-templates.test.ts`**
  - Before writing JSONs, run small node check (in test setup or one-off bash) to confirm `inputSchema` default application and `artifact` node field mapping keys (`workflow-runtime-policy.ts:371-393`).
  - Test assertions:
    - Import `OPS_WORKFLOW_DEFINITIONS` from `../../dispatcher/config/ops-workflows-definitions.js` and run real workflow definition validator on each of the 5 exported objects (`validateWorkflowDefinition` or `WorkflowCoordinator` publish into temp store — check exact exported validator in `workflow-definition.ts` and use it) → zero errors (assert `errors` empty with messages printed on failure).
    - Every `approval` node has non-empty `approverPolicy` and every `condition` node has non-empty `conditionExpression` that `evaluateWorkflowConditionExpression` evaluates with `ok: true` on representative mock `upstreamOutputs` (test each condition expression with dummy values so typos in `$node.*` paths or disallowed characters fail the test — note `$node.*` path unknown returns `undefined` with `ok: true`, so ALSO assert all `$node.<id>.` references in `inputMappings` and `conditionExpression` regex-extract target existing node ids in `nodes` and their referenced `stats.<key>` field exists in a static field allowlist table maintained in this test for the emitting tool's documented `stats` keys! Static schema-path lint in test catches typos like missing `.stats` segment or wrong `counts` nesting at unit-test speed).
    - For W3: `agent` stage count === 0 (0 LLM inside W3), no `quality_gate` nodes in any template, no `subworkflow` referencing W3.

- [ ] **Step 2: Run RED** — compile & run template test → FAIL (files missing).
- [ ] **Step 3: Write the 5 workflow definitions in `dispatcher/config/ops-workflows-definitions.ts`** using exact graphs above and verified `inputSchema`/`artifact` schema shapes. Adjust test allowlist ONLY to match the documented §5.1 `stats` keys from `ops-fleet-tools.ts` (do not loosen test to pass typos — cross-check against actual tool `stats` keys by exporting a const `OPS_TOOL_STATS_KEYS` map from `ops-fleet-tools.ts` and asserting template references exist in `OPS_TOOL_STATS_KEYS[toolName]`! That's much stronger than hand-copied test allowlist — export `OPS_TOOL_STATS_KEYS: Record<string, readonly string[]>` listing known top-level `stats` keys per tool and for nested `counts.newly_offline_managed_count` allow nested path check against a sample `stats` skeleton exported by tools `OPS_TOOL_STATS_SAMPLE` — simplest: export `OPS_TOOL_STATS_SAMPLE: Record<string, Record<string, unknown>>` from `ops-fleet-tools.ts` with representative sample `stats` objects and have template test verify every `$node.<nodeId>.stats.<path>` resolves in the sample for that node's `toolName` using `resolvePathValue`! Brilliant — guarantees template paths match real sample output shape). Implement `OPS_TOOL_STATS_SAMPLE` export in Task 9's `ops-fleet-tools.ts` (or add in this task and cross-check).
- [ ] **Step 4: Run GREEN** — template test PASS.
- [ ] **Step 5: Checkpoint** — `git diff --check`.

---

### Task 13: Real Engine Workflow Runs & `ensureOpsBuiltinAssets` Bootstrap

**Files:**
- Create: `dispatcher/core/ops-builtin-assets.ts`
- Modify: `dispatcher/web/server.ts` (after `await this.dispatcher.init();` at line ~93 call `await ensureOpsBuiltinAssets(this.dispatcher)` with non-fatal catch logging warning — web daemon startup) and `dispatcher/core/remote-server.ts` (after `await this.dispatcher.init();` at line ~1152 same guarded call — ensure runs once per process via module Set of `dispatcher` instances or idempotent store check so both web & serve don't race publish: wrap internal check with `stateStore` atomic workflow publish handling — catch `already exists` conflict on concurrent creation and re-read, never crash startup). Do NOT call from `dispatcher.init()` itself so short-lived `kdk` CLI processes never write workflows/schedules!
- Test: `tests/integration/ops-workflows-engine.test.ts` (new) and `tests/integration/ops-builtin-assets.test.ts` (new)
- Modify: `scripts/run-tests.mjs`

**Interfaces:**
- `ensureOpsBuiltinAssets(deps: { dispatcher: KestrelDockDispatcher; templatesDir?: string; logger?: (msg: string) => void }): Promise<{ publishedWorkflowIds: string[]; createdScheduleIds: string[] }>`
  - Resolves `templatesDir` default `new URL('../../config/ops-workflows/', import.meta.url)` → compiled file is `dist/dispatcher/core/ops-builtin-assets.js`, so `../../config/ops-workflows/` from `dist/dispatcher/core/` resolves to `dist/dispatcher/config/ops-workflows/` — **check `tsconfig.json` `resolveJsonModule` / asset copy**: `tsc` does NOT copy `.json` files from `dispatcher/config` into `dist/dispatcher/config` unless imported with `with { type: 'json' }` or copied by build! Verify: check `dist/dispatcher/config/` contents (`ls dist/dispatcher/config`) — if `tsc` doesn't copy non-imported JSON, either (a) import JSON statically with `with { type: 'json' }` (check Node >=22.5 supports import attributes `with` — package engines `node >=22.5`, import attributes stable in Node 22 — verify tsconfig `module` setting supports import attributes `module: NodeNext` supports `with { type: 'json' }`), or (b) add JSON copy step to `npm run build` script (`node -e` fs.cpSync from `dispatcher/config/ops-workflows` to `dist/dispatcher/config/ops-workflows`), or (c) embed workflow definitions in a TypeScript file `ops-workflows-definitions.ts` (plain TS object constants — zero JSON copy/packaging issues, type-checked by `tsc`!). **Choose (c): define the 5 workflow definitions as typed TypeScript constants in `dispatcher/config/ops-workflows-definitions.ts` (export `OPS_WORKFLOW_DEFINITIONS: readonly Record<string, unknown>[]`), not `.json` files** — eliminates build asset-copy and packaging pitfalls completely! Adjust Task 12 files to create `dispatcher/config/ops-workflows-definitions.ts` instead of `.json` files (`templatesDir` param becomes `definitions?: readonly unknown[]` default `OPS_WORKFLOW_DEFINITIONS`). Update Task 12 instructions accordingly when implementing: Task 12 creates `.ts` module exporting array, template test imports it directly.
  - Publish flow for each def: check `stateStore` existing published version `1.0.0` via `workflowCoordinator`/dispatcher existing publish API (grep `publishWorkflowVersion(` signature in `dispatcher/core/workflow-coordinator.ts` and dispatcher wrapper — call exact method with `workflowId`, draft saved first via `saveWorkflowDraft`/`upsert` — read existing tests like `p40-synergy-api.test.ts` or `p34` tests for how they save+publish a workflow programmatically via dispatcher — grep `publishWorkflowVersion` in `tests/integration` and copy exact call sequence!). If `1.0.0` already published (or any active published version exists for that `workflowId`) → skip and do NOT modify. Only catch concurrent duplicate-version error from another daemon (`E...` unique constraint / conflict message) → verify now exists then continue.
  - Schedules: create 3 schedules via `dispatcher.agentScheduler.createSchedule` (check method name on `AgentScheduleService` around line 275 — `createSchedule` or `upsertSchedule` — grep `  async create` / `  createSchedule` in `agent-scheduler.ts` and use exact signature; explicit `scheduleId` supported per Task reviewer — pass fixed ids `sch_ops_fleet_patrol`, `sch_ops_hub_guardian`, `sch_ops_system_hygiene` if schema supports, else lookup `stateStore.listSchedules({})` by exact `name` before create and skip if existing):
    1. W1: `name: 'Ops 全网巡检'`, `enabled: false`, `targetKind: 'workflow'`, `targetId: 'ops.fleet-patrol'`, `triggerKind: 'interval'`, `intervalSeconds: 300`, `preflightTool: 'ops_fleet_preflight'`, `overlapPolicy: 'skip'`, `misfirePolicy: 'skip_stale'`, `maxDailyRuns: 288`, `dailyTokenBudget: 200000`.
    2. W2: `name: 'Ops Hub 守护'`, `enabled: false`, `targetKind: 'workflow'`, `targetId: 'ops.hub-guardian'`, `triggerKind: 'interval'`, `intervalSeconds: 900`, `preflightTool: 'ops_fleet_preflight'`, `overlapPolicy: 'skip'`, `misfirePolicy: 'skip_stale'`, `maxDailyRuns: 96`, `dailyTokenBudget: 100000`.
    3. W5: `name: 'Ops 每日系统隔离清理'`, `enabled: false`, `targetKind: 'workflow'`, `targetId: 'ops.system-hygiene'`, `triggerKind: 'cron'`, `cronExpr: '40 3 * * *'`, `timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'`, `preflightTool: 'ops_hygiene_preflight'`, `overlapPolicy: 'skip'`, `misfirePolicy: 'skip_stale'`, `maxDailyRuns: 4`, `dailyTokenBudget: 100000`.
    - `ensureOpsBuiltinAssets` called only when operator/node runs web/serve daemon; in tests call directly on isolated temp dispatcher. **Protected node safety:** even if operator enables schedules on `mac-m5` (non-managed), W1 auto-remediation only targets remote managed VPS via Hub (`mac-m5` itself excluded by policy `blocked`), and W5 only runs when preflight threshold crossed and cleans only stale local sandbox temp dirs/quarantine-retention into quarantine. Default `enabled: false` still safe on first boot.

- [ ] **Step 1: Write failing engine tests** (use real isolated `KestrelDockDispatcher` on temp config dirs — copy minimal setup from `tests/integration/p15-workflow-platform.test.ts` or `p40-synergy-api.test.ts` that boots temp dispatcher with real `WorkflowCoordinator` — reuse that harness helper; stub side-effect boundary by injecting/overriding `opsRuntime` methods on the built `opsRuntime` or overriding `ops-fleet-service` host? Cleanest seam: `dispatcher.setOpsToolRuntimeFactoryForTests`? Avoid test-only production methods — instead tests override `host` methods on the underlying `OpsServiceHost` or stub `nodeFederation` methods on dispatcher (`dispatcher.nodeFederation.restartNode = spyFn`, `probeNode` stubbed) — real `opsRuntime` and real tools run against temp `stateStore` with only `nodeFederation` network I/O stubbed! For local `LifecycleManager` hygiene tests point dispatcher `config.paths` / tmp dirs to temp sandbox dirs (`KESTRELDOCK` config `paths` resolved in temp dir + pass custom `tmpdir` to hygiene via `opsRuntime` context — plan `opsRuntime` for tests uses `deps.tmpDir` from env `KESTRELDOCK_HYGIENE_TMP_DIR` override if set in test env, otherwise `os.tmpdir()` — additive env override documented and only used by tests). Simpler: W3 tests use `restart_managed_node_service` action with `nodeFederation.probeNode`/`restartNode` spies stubbed on dispatcher instance — zero real filesystem/network side effects!).
  - `ops-builtin-assets.test.ts`:
    - Run `ensureOpsBuiltinAssets({ dispatcher })` twice → second run `publishedWorkflowIds: []`, `createdScheduleIds: []`; 5 workflows published with active version `1.0.0` (verify via `dispatcher` workflow list/get API); 3 schedules exist and all have `enabled === false` and expected `preflightTool` strings. Manually `PATCH`/update schedule `enabled: true` on one, call `ensureOpsBuiltinAssets` again → still `enabled: true` (operator setting never reset).
  - `ops-workflows-engine.test.ts` (real published templates via `ensureOpsBuiltinAssets`):
    - **W3 auto path:** prefill `<userDataDir>/ops-preflight-state.json` (or stub `opsRuntime` host preflight probe state) so target `vps1` has 3 failures/200s offline; stub `probeNode` to return offline on precheck and online on postcheck; stub `restartNode` success spy. `startWorkflowRun('ops.node-remediate', { inputs: { node_id: 'vps1', requested_action: 'restart_managed_node_service' } })` → `waitForWorkflowRun` → assert run `status === 'succeeded'`, `restartNode` called exactly once, stages `exec_auto: 'succeeded'`, `exec_manual: 'skipped'`, `human_gate: 'skipped'`, `report_noop: 'skipped'`.
    - **W3 manual/approval path (cooldown active or threshold below auto):** configure policy config `ops-autonomy.yaml` in temp dir so `restart_managed_node_service.auto: false` → run pauses `status === 'awaiting_approval'` at `human_gate`, `restartNode` spy 0 calls. Reject approval via `dispatcher.approveWorkflowStage(runId, 'human_gate', { status: 'rejected', approverId: 'op', note: 'no' })` → wait run settles → assert `exec_manual` `skipped` and `restartNode` still 0 calls. New run → approve with `status: 'approved'` → assert `exec_manual` `succeeded` and `restartNode` called once and run `status === 'succeeded'`.
    - **W3 `requested_action: 'diagnose_only'`** (omit optional input test with `{}` for optional fields — pass `node_id` only and confirm defaults) → run `succeeded` with `report_noop` `succeeded` and zero `ops_remediate` execution.
    - **W5 mixed branches:** make `hygiene_temp_cleanup` over-cap (or config `auto: false` → `temp_human_gate` pauses) while `retention_quarantine_apply` has `0` items (`empty` noop branch) → assert `ret_*` branch completes while `temp_human_gate` is `awaiting_approval` and workflow `status === 'awaiting_approval'` (sibling branch not skipped!); approve `temp_human_gate` → completes `succeeded`, quarantine job manifest exists, zero purge.
    - **W1 branch reachability & non-subworkflow:** stub `ops_fleet_snapshot` source (`nodeFederation.probeAllNodes`) returning offline managed node so `suggested_remediation.action_kind` is restart and `counts.newly_offline_managed_count` — compute `counts.newly_offline_managed_count` in snapshot service as `nodes.filter(n => !n.online && managed non-dev).length` (simple live count — no cursor dependency needed for count! Rename field meaning `offline_managed_count`? Keep documented `newly_offline_managed_count` but compute live count of offline managed nodes with anomaly streak ≥1 from preflight state — deterministic and non-zero in test; pin: `newly_offline_managed_count` = count of offline managed non-protected nodes whose preflight failure count > 0 or online probe offline; simplest reliable definition = number of currently offline managed non-protected nodes — name slightly conservative, document formula explicitly so condition triggers whenever managed nodes are offline!) → assert W1 `cond_has_critical` `matched: true` and `exec_rem_auto` runs once (or reaches `rem_human_gate` when policy manual). Also assert W1 has no `subworkflow` node.

- [ ] **Step 2: Run RED** — compile & run two integration test files → FAIL (`ensureOpsBuiltinAssets` missing).
- [ ] **Step 3: Implement** `ops-builtin-assets.ts` (and Task 12's `dispatcher/config/ops-workflows-definitions.ts` if split — if Task 12 already created `workflows/ops` JSONs, convert/import via TS module or keep `.ts` constants in `dispatcher/config/ops-workflows-definitions.ts` now and have Task 12 test import from there — keep single source `dispatcher/config/ops-workflows-definitions.ts`), wire non-blocking startup calls into `web/server.ts` and `remote-server.ts` after `dispatcher.init()`, ensure `package.json` `files` already covers compiled code in `dist` (yes `dist` in `files` so compiled definitions ship automatically — zero JSON asset issue!). Add both tests to `SECURITY_TEST_FILES`.
- [ ] **Step 4: Run GREEN** — run `ops-workflows-engine`, `ops-builtin-assets`, `ops-workflow-templates` tests + existing `p15-workflow-platform.test.js` → all PASS.
- [ ] **Step 5: Checkpoint** — `git diff --check`.

---

## Slice 5 — REST, Dashboard, CLI & End-to-End Gates

### Task 14: REST API for Autonomy Config, Ledger & Hub Connection

**Files:**
- Create: `dispatcher/web/routes/ops-autonomy.ts`
- Modify: `dispatcher/web/server.ts` (import `handleOpsAutonomyRoutes`, add to handler array after `handleSystemFleetRoutes` at line ~41)
- Test: `tests/integration/ops-autonomy-api.test.ts` (new — find existing route test harness in `tests/integration/p32-role-skills-api.test.ts` or `system-fleet` tests and reuse how they start temp web server and call fetch with auth token)
- Modify: `scripts/run-tests.mjs`

**Interfaces:**
- Endpoints (all require normal web auth already enforced by server wrapper; write endpoints `PUT` additionally require platform operator scope — check how `system-fleet.ts` or `agents.ts` checks `apiPrincipal`/operator for mutating routes: `ctx.apiPrincipal` fields — read `dispatcher/web/http.ts` `WebRouteContext` and one guarded route like `system-fleet.ts` POST `/api/system/upgrade` to match exact auth behavior):
  - `GET /api/ops/autonomy` → `{ config, source, circuits: Record<string, { open_until: string | null, consecutive_failures: number }>, hub_configured: boolean, hub_node_id: string | null }`. `hub_configured` true if local node is Hub direct mode or valid `ops-hub.yaml` with resolvable token (`try/catch resolveOpsHubToken` boolean — never return token).
  - `PUT /api/ops/autonomy` → body = full config object (validate `saveOpsAutonomyConfig` strict schema — catch zod error → `sendJson(res, 400, { error: { code: 'invalid_ops_autonomy', message: safeMessage } })`; success → `{ config, saved: true }`). Path from `dispatcher.config.paths.userDataDir + '/ops-autonomy.yaml'`.
  - `GET /api/ops/autonomy/ledger?limit=50&action_kind=...` → `{ items: [...compact ledger rows...] }` via `stateStore.opsListRecentLedger(limit, actionKind)` (map fields camelCase consistent with `OpsLedgerRecord`).
  - `GET /api/ops/hub-connection` → `{ configured, hub_url: string | null, hub_node_id: string | null, token_env: string | null, has_token: boolean }` (`has_token` via try `resolveOpsHubToken`).
  - `PUT /api/ops/hub-connection` → body `{ hub_url, hub_node_id?, token_env?, token? }` → `saveOpsHubConnection` (validates URL & schema, writes `0600` files); returns safe `GET` shape `{ saved: true, ...safeView }`. Never returns `token` string.
  - `POST /api/ops/hub-connection/test` → body optional `{ hub_url, token? }` draft override (uses saved config/token if body empty); instantiates `OpsHubClient` in `try/finally close()`, calls `ops_fleet_snapshot` `{ refresh: false }` (or `tools/list` then `ops_fleet_snapshot` — calling `ops_fleet_snapshot` verifies tool presence too), returns `{ ok: true, hub_node_id, node_count }` on success or `{ ok: false, code: err.code ?? 'test_failed', message: redactSensitiveText(...) }` with HTTP 200 or 400 (`200` with `ok:false` simpler for UI test button — use `200` always for test result except invalid URL 400).

- [ ] **Step 1: Write failing test `tests/integration/ops-autonomy-api.test.ts`** using temp `userDataDir` (never real home): GET defaults → PUT valid config with `hygiene_temp_cleanup.max_items_per_run: 10` → GET reflects 10; PUT `release_rollout: { auto: true }` → HTTP 400; `GET .../ledger` returns array shape; PUT `/api/ops/hub-connection` with `token: 'secret-abc'` writes file `0600` and response JSON text `!includes('secret-abc')`; `POST .../test` against unreachable `127.0.0.1:1` returns `{ ok: false }` quickly (<5s) without throwing 500 stack trace.
- [ ] **Step 2: Run RED** → FAIL (404 on `/api/ops/autonomy`).
- [ ] **Step 3: Implement** route + register in `dispatcher/web/server.ts` + test in `SECURITY_TEST_FILES`.
- [ ] **Step 4: Run GREEN** — new API test + `system-fleet`/web route smoke tests → PASS.
- [ ] **Step 5: Checkpoint** — `git diff --check`.

---

### Task 15: Dashboard `运维自动化` Panel & `ops-assistant` Linkage

**Files:**
- Create: `web/src/features/ops/ops-autonomy-model.ts` (pure TS functions: `buildDefaultAutonomyDraft`, `validateAutonomyDraftLocal(draft)` client pre-check mirroring hard floors/ceilings, `buildHubConnectionPayload(form, includeToken)` omitting empty token so leaving password blank preserves saved token — careful: `saveOpsHubConnection` on `PUT` when `token` omitted and `token_env` omitted MUST preserve existing `token_file` if config exists! Update Task 14 `saveOpsHubConnection` behavior: when `input.token` undefined and `input.token_env` undefined and existing `ops-hub.yaml` has `token_file` and same/new URL, keep existing `token_file` — pin in Task 15 model payload + add test assertion in Task 14 or `ops-autonomy-model.test` — include in `ops-autonomy-api.test.ts` extra check or model test; put explicit test in `ops-autonomy-api.test.ts` via Edit in this task if missing).
- Create: `web/src/features/ops/OpsAutonomyPanel.tsx`
- Modify: where `节点与运维` workbench tabs are defined (find via `grep -rn "节点与运维" web/src` during implementation — read parent component and add sub-tab key `'ops_automation'` label zh `'运维自动化'` / en `'Ops Automation'`, render `<OpsAutonomyPanel />`).
- Modify: `web/src/features/agents/AgentConfigForm.tsx` or `AgentsWorkbench.tsx` (only if simple: `ops-assistant` `allowed_workflows` chips already render via existing form; add small link button `'运维自动化设置'` switching workspace/tab — keep optional if routing complex, do NOT overcomplicate routing. Minimum: `ops-assistant` already renders via standard system overlay form from Task 10; panel lives under `节点与运维` so discoverable without fragile cross-workspace nav). Pin: place panel under `节点与运维` sub-tab and DO NOT touch agent routing logic in this task (avoid regressions to existing navigation).
- Test: `tests/unit/ops-autonomy-view-model.test.ts` (new, VM pure model test following `tests/unit/chat-project-workspace.test.ts` pattern — read that test file first to reuse its TS transpile+vm loader helper or copy its approach).

**Model functions (exact signatures):**
- `isAutoEditableActionKey(key: string): boolean` → true only for `'hygiene_temp_cleanup'`, `'retention_quarantine_apply'`, `'restart_managed_node_service'`, `'hub_cache_warm'`.
- `normalizeAutonomyDraftForSave(draft: unknown): unknown` — keeps `release_rollout`/`hub_service_restart`/`set_role_concurrency_limit` forced to `{ auto: false }` even if UI draft tampered.
- `validateAutonomyDraftLocal(draft: any): string[]` — returns array of Chinese error strings (empty = valid): checks `min_age_hours >= 24`, `max_items_per_run` 1..50, `max_bytes_per_run` ≤ 5 GiB positive, `min_consecutive_probe_failures >= 3`, `min_offline_seconds >= 180`, `cooldown_minutes >= 30`, `max_per_node_per_day` 1..2, `circuit_breaker.max_consecutive_failures` 1..5. UI disables save button when `errors.length > 0` and displays error text (mirrors Task 3 server schema so user never gets surprise 400).
- `buildHubConnectionPayload(input: { hub_url: string; hub_node_id?: string; token_env?: string; token?: string }): Record<string, unknown>` — trims strings, omits `token` when empty/undefined so server preserves saved token file, omits `token_env` when empty.

**Panel UI (`OpsAutonomyPanel.tsx`, Preact functional component using project `api` fetch wrapper — find `web/src/lib/api.ts` helper function name e.g. `apiFetch`/`apiJson` and reuse so auth headers & error handling match):**
- Sections (use existing CSS classes from sibling panels — check `FleetWorkbench.tsx` for card/table/button classes like `.card`, `.kdk-btn` etc. and match them):
  1. **Hub 连接**: shows current URL/hub_node_id/token_env or token file status chip (`已配置 Token` / `未配置 Token`), inputs for `hub_url`, `hub_node_id` (default `kdk-hub`), password input for new token (`placeholder="留空则保留已有 Token"`). Buttons: `保存连接` (`PUT /api/ops/hub-connection`), `测试连接` (`POST .../test` shows result text `ok` + node count or red error message).
  2. **自治白名单与熔断**: checkbox `enabled`; for 4 whitelist actions toggle `auto` + numeric inputs for limits (temperature/restart thresholds shown with hard min labels); 3 hard-floor actions shown with read-only chip `始终需人工审批`. Circuit breaker banner if any circuit `open_until` in future (shows action kind and 截止时间 + 连续失败次数). Save button calls `PUT /api/ops/autonomy` disabled while local validation errors exist.
  3. **定时巡检与最近记录**: lists 3 ops schedules via existing schedules API (grep `listSchedules`/`fetchSchedules` in `web/src/lib/api.ts` — reuse existing function so shape matches real schedule fields `schedule_id` vs `scheduleId` — normalize with existing schedule normalizer if present) with checkbox/switch toggling `enabled` via existing schedule update API (`PATCH /api/schedules/:id` body `{ enabled }` — verify exact endpoint in `dispatcher/web/routes` via grep `schedules/`); `ledger` recent 20 rows table (时间、动作、目标节点、决策 `auto`/人工、结果 `succeeded`/`failed`、摘要 reasons).

- [ ] **Step 1: Write failing test `tests/unit/ops-autonomy-view-model.test.ts`** using VM loader pattern from `chat-project-workspace.test.ts`:
  - `validateAutonomyDraftLocal` flags `min_offline_seconds: 60` (<180), `max_items_per_run: 100` (>50), `cooldown_minutes: 10` (<30), `max_per_node_per_day: 5` (>2); returns `[]` on valid defaults.
  - `normalizeAutonomyDraftForSave` forces `release_rollout.auto` false even if input true.
  - `buildHubConnectionPayload` omits `token` key when `token: ''` or whitespace, includes trimmed `token` when provided.
- [ ] **Step 2: Run RED** — `node --test` (VM test runs TS directly via transpile — check command used in `chat-project-workspace.test.js` compiled test: `npx tsc -p tsconfig.json && node --test dist/tests/unit/ops-autonomy-view-model.test.js`) → FAIL (module missing).
- [ ] **Step 3: Implement** model + panel + tab registration + `saveOpsHubConnection` preserve-existing-token-file rule (with extra assertion in `ops-autonomy-api.test.ts` run too).
- [ ] **Step 4: Run GREEN** — model test PASS, `npm run typecheck:web` PASS, `npm run build:web` (or full `npm run build`) succeeds producing Vite bundle.
- [ ] **Step 5: Checkpoint** — `git diff --check`.

---

### Task 16: `kdk ops` CLI, Full Test Gates & Live Mac↔Hub Verification

**Files:**
- Modify: `dispatcher/cli/index.ts` (add help lines in usage text near `fleet` help ~line 93 and `case 'ops':` in command switch near `case 'fleet':` at line ~1966)
- Test: `tests/integration/ops-cli.test.ts` (new — runs compiled CLI via `spawnSync(process.execPath, [cliPath, ...], { env: isolated HOME/temp config })` or unit-tests command handler function if exported; CLI integration test against `ops status --json` on isolated temp HOME where `ops-hub.yaml` points at a local stub Hub MCP server or asserts clean `hub_not_configured` JSON error instead of crash) — follow existing CLI spawn tests in `tests/integration` (`grep -l "spawnSync.*index.js" tests/integration | head -3` and copy pattern).
- Modify: `scripts/run-tests.mjs` (add test to `SECURITY_TEST_FILES`)
- Modify: `docs/dev/roadmap.md` (`§11z` Status update to `In Progress / Delivered` per actual outcome at completion — mark P44.1–P44.4 completed with evidence and P44.5 separate follow-up if not implemented; update Progress tracking table P44 row and Change log row), `docs/dev/bug-tracker.md` (add any P44 self-found fixed bugs if discovered during live run — only real verified bugs, don't invent).

**CLI contract:**
- `kdk ops status [--json]` → uses dispatcher `opsRuntime.getFleetSnapshot({ refresh: true })`: if Hub-client mode with valid snapshot prints table (node id, online, version, pressure, managed) or JSON via `--json`; when Hub not configured prints clear Chinese message on stderr/stdout with exit code 0 and JSON `{ ok: false, code: 'hub_not_configured', hint }` under `--json` (never crash stack trace, never show local-only list as fleet).
- `kdk ops autonomy [--json]` → prints effective autonomy config + circuit states (human-readable summary or `--json` object).
- `kdk ops ledger [--limit <n>] [--json]` → prints recent autonomy ledger rows (default 20, max 100).

**Full verification gates (all MUST run fresh and exit 0):**
- [ ] **Step 1: CLI test RED → implement `case 'ops':` + help → CLI test GREEN**
  - Run `npx tsc -p tsconfig.json && node --test dist/tests/integration/ops-cli.test.js` before implementation (FAIL: `Unknown command: ops`), implement, re-run (PASS). Note `cli/index.ts` `case 'ops':` handler must avoid starting background scheduler (use `dispatcher.init({ recoverOrphaned: false })` only if needed by methods, or call `buildOpsToolRuntimeForContext` without `init()` so read-only `ops status` never mutates pid files — prefer `opsRuntime` calls that don't need `init()`, close resources, and let process exit naturally or explicit `process.exit` matching other CLI cases like `fleet` at line 1974 which prints and returns without hanging — check how `case 'fleet':` exits cleanly at end of `main` and do same, ensure `OpsHubClient` closed in `finally` so sockets don't keep Node alive!).
- [ ] **Step 2: Typecheck + unit/integration full suite + security gate + build**
  - Run: `npm run typecheck` → exit 0.
  - Run: `npm test` → exit 0 (`fail 0` across all files). Also run `npm run test:security` → exit 0. Run `npm run build` → exit 0 (also verifies `dist/dispatcher/cli/index.js` remains `0755` per earlier build script).
  - Check test leakage: `git status --short` must show no stray tracked config changes (`~/.kestreldock` files never touched — verify `git status` and confirm `roles/` only intended files changed, no `fair_queue_test` etc.). Never touch `outputs/`.
- [ ] **Step 3: Deploy on local non-managed Mac (`mac-m5`)**
  - Restart 8790 `kdk serve` via `launchctl kickstart -k "gui/$(id -u)/com.kestreldock.serve"`.
  - Restart 8787 `kdk web`: kill PID listening on 127.0.0.1:8787, wait 2s, launch `PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.omlx/bin:$PATH" nohup node /opt/homebrew/bin/kdk web > /tmp/kdk-web-p44.log 2>&1 &`, sleep 4.
  - Verify `curl --noproxy '*' -s http://127.0.0.1:8790/health` ok with `managed: false`, and 8787 serves dashboard HTML and `/` assets. Confirm `ensureOpsBuiltinAssets` created 5 published workflows and 3 disabled schedules on local machine (query `GET /api/schedules` or `kdk workflow list` / sqlite read-only — schedules remain disabled until operator enables).
- [ ] **Step 4: Live Hub connection & real ops query acceptance (non-destructive read-only)**
  - Read Hub `master_token` from Hub `~/.kestreldock/gateway.yaml` via `ssh -o BatchMode=yes ubuntu@100.104.252.87` (in memory / write directly into Mac `~/.kestreldock/secrets/hub-token` via stdin over ssh — NEVER print token to output or pass as visible argv; write with mode `0600`), OR configure via `PUT /api/ops/hub-connection` over local authenticated loopback API sending token in JSON body over `127.0.0.1` (response contains no token — verify response redaction!). Prefer API `PUT /api/ops/hub-connection` with token in body over loopback, then `POST /api/ops/hub-connection/test` → assert `ok: true`, `hub_node_id: 'kdk-hub'`, `node_count` covers Hub-registered nodes (6).
  - Verify `kdk ops status` (real CLI) lists real online fleet nodes (`gcp-us`, `nanjing-vps`, `shanghai-vps`, `tokyo-vps`, `mac-m5`, `kdk-hub`, plus `allen-laptop` offline) with `managed` flags and `kdk ops autonomy` prints defaults.
  - Trigger read-only W1 `ops.fleet-patrol` or `ops.node-remediate` with `requested_action: 'diagnose_only'` via API or Dashboard and verify it runs to `succeeded` against real Hub snapshot and produces report without executing any restart.
  - Leave `ops` schedules at operator's chosen state (default disabled — do not auto-enable auto-restart on production fleet without explicit operator ask; report how to enable in Dashboard).
- [ ] **Step 5: Docs, diff check & report**
  - Update `docs/dev/roadmap.md` P44 section/status + change log and Progress tracking row; run `git diff --check`.
  - Report to operator: files changed, test counts/exit codes, live verification outputs (redacted), schedule states (`enabled: false` by default), how to use `ops-assistant` in Dashboard chat, and that code is uncommitted pending operator instruction to commit/push. Note P44.5 (`X-KestrelDock-Via`/`Hop` propagation) status honestly — implement only if clean context propagation was added without churn; otherwise state it remains an open follow-up item.

---

## Plan Self-Review Notes (Completed by Author)

- **Spec coverage map:**
  - `resolvePathValue` nested walker & `stats` envelope → Tasks 1, 5 (result schema in Task 9 tests), 12 sample cross-check.
  - `owner_pid` ledger vs ops ledger separation → Task 2 uses new tables `ops_autonomy_ledger`/`ops_autonomy_circuit`, does not interfere with BUG-046 `owner_pid` subagent proposal logic (BUG-046 tests kept green in full `npm test`).
  - Quarantine-first sandbox hygiene (never `fs.rm` in new flow) & restore → Task 4 + Task 7 + Task 13.
  - `LifecycleManager` bounded apply → Task 5 + Task 7.
  - `OpsHubClient` & 4 Hub MCP tools (`ops_fleet_snapshot`, `ops_node_diagnostics`, `ops_hub_cache_audit`, `ops_execute_action` incl. `dry_run`) → Tasks 6, 7, 8, 9.
  - Preflight `_memory` & `stats` fallback in `agent-scheduler.ts` → Task 8 test + Task 9 cursor test.
  - `ops/operator` + `ops-assistant` system overlay, chat isolation from `general-assistant`, `delegation_enabled: false` → Tasks 10, 11.
  - 5 workflows obeying non-converging P15 rules, `approverPolicy` on all approvals, `condition` instead of `quality_gate`, no `subworkflow` pause trap, 0-LLM W3 → Tasks 12, 13.
  - Idempotent bootstrap with `enabled: false` schedules from web/serve startup only (never CLI) → Task 13.
  - REST/Dashboard/CLI surfaces & non-echo token + preserve-token-on-blank-update → Tasks 14, 15, 16.
- **Type consistency check:** `OpsAutonomyRepository` methods prefixed `ops*` on `StateStore` match Task 7 `OpsServiceHost` usage (`opsGetLedgerByIdempotencyKey`, `opsInsertLedger`, `opsGetLedger`, `opsClaimLedgerForExecution`, `opsFinishLedger`, `opsListRecentLedger`, `opsListRecentTerminalByAction`, `opsCountAutoAttemptsSince`, `opsGetCircuit`, `opsUpsertCircuit`, plus `reopenFailedLedger` added in Task 7 via `opsReopenFailedLedger` on `StateStore`). `OpsServiceHost.getApprovalStageState` and `getWorkflowInput` (added in Task 7 Interfaces) have explicit return shapes. Task 12 templates stored in `dispatcher/config/ops-workflows-definitions.ts` (TS module) — Task 12 test updated to import that module (`OPS_WORKFLOW_DEFINITIONS`) rather than reading `.json` files; Task 12 creates ONLY `dispatcher/config/ops-workflows-definitions.ts` exporting `OPS_WORKFLOW_DEFINITIONS` (no `.json` files).
