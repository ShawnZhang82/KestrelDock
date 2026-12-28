# Daily Assistant Separation and Working Indicator Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Provide a General Assistant and custom assistant Agents for daily chat, keep built-in role Agents as subagents, and show immediate “message sent / working” status.

**Architecture:** Compute `chat_exposure` in Agent registry/catalog with a special `general-assistant` entry. Guard direct chat in `AgentTeamService` before message writes; filter daily-chat targets in App while leaving subagents available to teams/workflows. Render a live status bubble driven by `sending`.

**Tech Stack:** TypeScript, Zod, Node test runner, Preact, CSS, Kimi Computer Use.

**Spec:** `docs/superpowers/specs/2026-12-27-daily-assistant-and-working-indicator-design.md`

## Global Constraints

- Default assistant ID is `general-assistant` (Role `general/researcher`, `chat_exposure: 'assistant'`).
- Registry-backed subagents must fail direct chat before any thread/message write; Team, Arena, Workflow, and task subagent dispatch must remain valid.
- Raw Role IDs without a registry entry keep legacy compatibility.
- No commit/push unless requested; leave `outputs/` and unrelated worktrees untouched.

## Review Focus

- User custom Agent without `chat_exposure` defaults to assistant; pinned by Task 1 test.
- Existing local `subagent`-flagged custom Agent is denied direct chat; pinned by Task 1 policy and unit test.
- Historical subagent thread replies must start a new thread instead of mixing; pinned by Task 2 `resolveAppendableThreadId` test.
- Disabled assistant must not become default selected chat target; pinned by `pickDefaultChatAgentId` test and browser.
- Error response must clear working bubble and show error; pinned by browser controlled failure test.

---

### Task 1: Registry Exposure, General Assistant, and Backend Guard

**Files:**
- Modify: `dispatcher/core/agent-registry.ts`
- Modify: `dispatcher/core/dispatcher/agent-operations-service.ts`
- Modify: `dispatcher/core/dispatcher.ts:643-676`
- Modify: `dispatcher/core/agent-team-service.ts:760-825`
- Create: `tests/unit/daily-assistant-policy.test.ts`
- Modify: `scripts/run-tests.mjs` (add suite to `SECURITY_TEST_FILES`)

**Interfaces:**
- `AgentDefinitionSchema` gains optional `chat_exposure: z.enum(['assistant', 'subagent'])`.
- `AgentRegistryEntry` redeclares `chat_exposure: 'assistant' | 'subagent'` as a required effective field (narrowing `AgentDefinition`'s optional field); `AgentCatalogEntryView` also requires it.
- `resolveAgentTarget` results gain optional `chatExposure?: 'assistant' | 'subagent'`.
- Direct chat rejection throws `PolicyViolationError('agent_is_subagent_only', ...)`.

- [ ] **Step 1: Write failing registry and direct-chat guard tests**

In `daily-assistant-policy.test.ts`:
- Load registry with isolated temp `userAgents` path. Assert catalog includes `general-assistant` with role `general/researcher` and `chat_exposure === 'assistant'`; `builtin:coding/scout` has effective `chat_exposure === 'subagent'`; local custom entry without field has effective `'assistant'`; explicit local `chat_exposure: 'subagent'` stays subagent.
- Instantiate `AgentTeamService` with fake `stateStore` recording `appendChatMessage` and fake `resolveAgentTarget` returning `chatExposure: 'subagent'` plus stub `dispatchTask`. Call `sendChatMessage({ targetKind: 'agent', targetId: 'sub', message: 'hi' })` and assert rejection with code `agent_is_subagent_only`, zero `appendChatMessage` and zero dispatch calls.
- Repeat for a subagent rejection when `input.threadId` is an existing thread: verify zero messages appended to that thread too.
- Call with `chatExposure: 'assistant'` using stub dispatch returning succeeded task and assert allowed.

- [ ] **Step 2: Run and verify RED**

Run: `npm run build && node --test dist/tests/unit/daily-assistant-policy.test.js`
Expected: failures for missing General Assistant, missing exposure, or messages written before guard.

- [ ] **Step 3: Implement registry/catalog exposure and pre-write guard**

- Add schema field and compute effective exposure in `buildEntry`: `definition.chat_exposure ?? (source === 'local_registry' ? 'assistant' : 'subagent')`. Ensure `buildEntry` returns the effective value while schema still permits omission in stored files (construct entry with spread override).
- In `reload()`, after role-derived loop and before `readLocalCatalogs()`, add parsed `general-assistant` definition (`owner: 'kestreldock'`, `role: 'general/researcher'`, `description: '通用助手（日常对话）'`, `chat_exposure: 'assistant'`, `version: '1.0.0'`) via `buildEntry(..., 'builtin_role', {activeVersion:'1.0.0'})`. Local ID collision loop will reject a user trying to reuse `general-assistant`.
- In `agent-operations-service.ts`, include `chat_exposure` in view interface and catalog mapping from `entry.chat_exposure` (effective registry entry value).
- In `dispatcher.ts` `resolveAgentTarget` (both agentTeams and scheduler closures for consistency), include `chatExposure: entry.chat_exposure`.
- In `AgentTeamService` dependency type for `resolveAgentTarget`, add optional `chatExposure`. Move target resolution for `input.targetKind === 'agent'` before `buildConversationContext` and `appendChatMessage`; if `resolved.chatExposure === 'subagent'`, throw `new PolicyViolationError('agent_is_subagent_only', 'Built-in role Agents are subagents and cannot be used for direct daily chat')`. Reuse that `resolved` later; raw Role targets with `chatExposure === undefined` stay allowed.

- [ ] **Step 4: Verify focused registry/team tests and typecheck**

Run new test plus `p38-agent-teams-and-arena`, `p39-agent-full-customization`, `agent-registry` tests and `npm run typecheck`.
Expected: all pass.

### Task 2: Daily Selector, Exposure Controls, and Thread Target Safety

**Files:**
- Modify: `web/src/lib/api.ts`
- Modify: `web/src/lib/domain-normalizers.ts`
- Modify: `web/src/features/agents/agent-lifecycle.ts`
- Modify: `web/src/App.tsx`
- Modify: `web/src/features/agents/AgentsWorkbench.tsx`
- Modify: `web/src/features/chat/OmniComposer.tsx`
- Create: `tests/unit/daily-chat-domain.test.ts`

**Interfaces:**
- Produces:
  - `isDailyChatAgent(agent: AgentSummary): boolean` (`effective_enabled !== false && chat_exposure === 'assistant'`)
  - `pickDefaultChatAgentId(currentId: string, agents: AgentSummary[]): string`
  - `resolveAppendableThreadId(activeThreadId: string | null, threads: ChatThreadSummary[], target: { mode: 'agent' | 'team' | 'arena'; agentId?: string; teamId?: string; arenaTeamIds?: string[] }): string | undefined`
  - `chatAgentLabel(agent: AgentSummary): string`

- [ ] **Step 1: Write failing pure tests**

Test General Assistant and local assistant pass `isDailyChatAgent`; `builtin:`/`role:` subagent and disabled assistant fail. `pickDefaultChatAgentId` chooses General Assistant when current is subagent, and preserves a valid chosen custom assistant. `resolveAppendableThreadId` returns old thread ID only when targetKind/targetId match, otherwise `undefined`. `chatAgentLabel` returns `通用助手（日常对话）` for `general-assistant` and description for custom assistant.

- [ ] **Step 2: Run and verify RED**

Run build and `node --test dist/tests/unit/daily-chat-domain.test.js`.
Expected: missing exports failure.

- [ ] **Step 3: Implement predicates, labels, and guards**

- Extend `AgentSummary` with `chat_exposure?: 'assistant' | 'subagent'`.
- `agent-lifecycle.ts` `getAgentActionPolicy`: `canChat = enabled && agent.chat_exposure !== 'subagent' && !(agent.chat_exposure === undefined && (agent.source === 'builtin_role' || agent.source === 'role_alias' || agent.id.startsWith('builtin:') || agent.id.startsWith('role:')))`. Update existing lifecycle tests to pass `chat_exposure: 'assistant'` where they expect chat-capable built-in test objects, and add an explicit subagent denial assertion.
- `domain-normalizers.ts` `agentDisplayName` uses description for `chat_exposure === 'assistant'` as well as custom assistants. Add `chatAgentLabel` returning `通用助手（日常对话）` for `general-assistant`, else `agentDisplayName`.

- [ ] **Step 4: Wire App, Workbench, and Composer**

- In `App`, derive `chatAgents = useMemo(() => agents.filter(isDailyChatAgent), [agents])`. In `refreshAll` after setting agents, set `selectedAgentId` via `pickDefaultChatAgentId(selectedAgentId, list)`. Pass `agents={chatAgents}` to `ConversationStage` (keep `AgentsWorkbench` receiving all `agents`).
- In `handleOmniSubmit`, compute `const appendThreadId = resolveAppendableThreadId(activeThreadId, threads, payload);` and pass `...(appendThreadId ? { thread_id: appendThreadId } : {})` to `sendChatMessage`.
- `selectThread`: only call `setSelectedAgentId(targetAgent)` if `chatAgents.some(a => a.id === targetAgent)` so historical subagent threads do not replace current daily assistant.
- `AgentsWorkbench`: load/save `editChatExposure` initialized from `ag.chat_exposure ?? 'assistant'`, reset to `'assistant'` for new Agent, submit `chat_exposure: editChatExposure`; add a small select `日常对话类型` with `assistant` (日常对话助手) / `subagent` (子 Agent). Badge Agent list/cards with exposure and show `发起对话` only when `activePolicy?.canChat` (policy now handles exposure).
- `OmniComposer`: option label uses `chatAgentLabel(a)` plus id secondarily (`通用助手（日常对话） (general-assistant)`), and imports `chatAgentLabel`.

- [ ] **Step 5: Verify domain/lifecycle tests and web typecheck**

Run build, daily-chat-domain, dashboard-v3-agent-lifecycle, domain tests, and `npm run typecheck:web`.
Expected: all pass.

### Task 3: Immediate Sent and Working Indicator

**Files:**
- Modify: `web/src/components/ConversationStage.tsx`
- Modify: `web/src/App.tsx`
- Modify: `web/src/styles/shell.css`
- Create: `web/src/lib/chat-status.ts`
- Create: `tests/unit/chat-working-status.test.ts`

**Interfaces:**
- Produces `getWorkingIndicatorText(lang: 'zh' | 'en', agentLabel: string): { title: string; detail: string }`.

- [ ] **Step 1: Write failing status-text test**

Assert zh `{title:'消息已发送', detail:'通用助手 正在处理，请稍候…'}` and en equivalents; assert empty label uses fallback `Agent`.

- [ ] **Step 2: Run and verify RED, then implement helper**

Create `chat-status.ts` and verify test GREEN.

- [ ] **Step 3: Render working bubble and styles**

In `ConversationStage` after `.msg-list` (and outside `messages.length === 0` branch so it also renders for first message):
```tsx
{sending && (
  <div class="msg-bubble assistant working-bubble" role="status" aria-live="polite">
    <span class="working-spinner" aria-hidden="true" />
    <div>
      <strong>{working.title}</strong>
      <div>{working.detail}</div>
    </div>
  </div>
)}
```
Compute `working` with target label from `agents.find(a => a.id === selectedAgentId)?.description || selectedAgentId || 'Agent'` (use `chatAgentLabel` if convenient). Add CSS `.working-bubble` flex layout and `.working-spinner` border spinner with keyframes and reduced-motion media query. Ensure user optimistic message in `handleOmniSubmit` sets `senderLabel: 'You'` explicitly.

- [ ] **Step 4: Verify tests and frontend build**

Run status test and `npm run typecheck:web && npm run build:web`.
Expected: all pass.

### Task 4: Full Suites, Review, Deployment, and Real KimiCU Acceptance

**Files:**
- Modify: `docs/dev/bug-tracker.md`, `docs/dev/roadmap.md`, `scripts/run-tests.mjs` (all three new tests in security list).

- [ ] **Step 1: Full suites and docs**

Register BUG-035 (missing working indicator) and BUG-036 (built-in subagents exposed in daily chat). Run `npm test` and `npm run test:security`, record real counts.

- [ ] **Step 2: Independent code review**

Review for thread-write-before-guard, legacy Role compatibility, Team internal subagent compatibility, and `sending` cleanup. Fix Critical/Important findings with TDD.

- [ ] **Step 3: Deploy and Kimi Computer Use verification**

Apply to main, run full suites in main, restart services, and use `mcp__kimi-cu__js` on `http://127.0.0.1:8787/`:
1. Daily combobox contains `general-assistant` and user-created assistant, with zero options starting `builtin:` or `role:`. Default selected is `general-assistant`.
2. Send a simple question via General Assistant. Within 300ms of click, assert user bubble exists with `user` class and `[role="status"]` working bubble says `消息已发送` and `正在处理`. When reply arrives, working bubble disappears and reply appears. Also intercept/delay `window.fetch` for `/api/agent-chat/send` with a 1.5s delayed wrapper in an isolated page load to deterministically verify indicator visibility, and a rejected promise to verify error state clears it.
3. Create custom assistant `chat_e2e_helper` (`chat_exposure: 'assistant'`) with display name `我的日常助手`, verify it appears in daily selector and works in chat. Edit it to `chat_exposure: 'subagent'`, save, verify it disappears from daily selector and direct `POST /api/agent-chat/send` with its ID returns `agent_is_subagent_only` and creates zero threads. Verify direct chat to `builtin:coding/scout` also returns subagent rejection with zero thread creation.
4. Verify a Team containing built-in subagent members still runs via Team chat and returns success.

- [ ] **Step 4: Cleanup and report**

Delete custom Agents, Teams, memory, and threads via REST; verify zero test leftovers. Close test tab and verify `git status` only intended files and pre-existing `outputs/`.
