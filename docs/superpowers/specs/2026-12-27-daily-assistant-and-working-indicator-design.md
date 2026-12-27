# Daily Assistant Separation and Working Indicator Design

Date: 2026-12-27
Baseline: `main@dfbd296`, Dashboard v0.11.0

## Intent

Give daily conversation a clear, immediate “message sent / Agent working” state and separate user-facing assistants from subagent templates. Daily chat shows a General Assistant plus user-created assistant Agents; built-in role Agents work as subagents for teams, workflows, and delegation rather than direct daily-chat targets.

## Agent Taxonomy and Contracts

- Add optional `chat_exposure: 'assistant' | 'subagent'` to `AgentDefinitionSchema` (no default in persisted YAML). Catalog/API responses always include an effective `chat_exposure`:
  - explicit `chat_exposure` wins;
  - otherwise `local_registry` Agents default to `'assistant'`;
  - other sources default to `'subagent'`.
- Ship one special built-in General Assistant definition:
  - ID: `'general-assistant'` (plain Agent ID compatible with `AGENT_ID_RE`)
  - Role: `'general/researcher'`
  - `chat_exposure: 'assistant'`
  - `description: '通用助手（日常对话）'`
  - version `'1.0.0'`, owner `'kestreldock'`.
- `isDailyChatAgent(agent)` is true only for `effective_enabled !== false` and effective `chat_exposure === 'assistant'`. UI selectors filter with this predicate; labels use the existing description/custom display-name logic extended for `'assistant:general'`.
- `getAgentActionPolicy(agent)` denies direct `canChat` when `chat_exposure === 'subagent'` (or explicit built-in subagent source with no exposure), while ordinary custom agents without a field remain chat-enabled for compatibility.
- Direct chat endpoint (`target_kind: 'agent'`) rejects a resolved registry subagent (`chat_exposure === 'subagent'`) before creating or mutating a chat thread with `PolicyViolationError('agent_is_subagent_only', ...)`. Target resolution moves before `appendChatMessage` so rejection never writes a user message. Raw Role IDs (legacy TUI / operator role chat targets, not Agent registry entries) keep their existing compatibility behavior; new Dashboard selectors never expose them. Team (`target_kind: 'team'`) and Arena runs are unaffected: their internal member dispatch may use built-in subagents. Workflow and task `agent_id` subagent dispatch are also unchanged.
- Existing historical threads remain readable with their stored `senderLabel`; opening a thread whose target is now a subagent does not replace the current daily-chat Agent with that subagent. Submitting while viewing a thread whose `(targetKind, targetId)` differs from the current selected target omits the old `thread_id` and starts a new thread, preventing cross-target history mixing. A pure `resolveAppendableThreadId(activeThreadId, threads, target)` helper encapsulates and tests this rule.

## Daily Chat UI

- Keep `agents` unfiltered for Agents Workbench, Teams, and Schedules, and derive `chatAgents` for daily Conversation Home, target selector, mentions, and default selection.
- On initial load or refresh, if `selectedAgentId` is empty, missing from `chatAgents`, or disabled, select `chatAgents[0]` (`general-assistant`). When user switches target, update normally. Legacy TUI (`command-center.ts`) remains out of Dashboard scope and continues working because raw Role IDs retain compatibility.
- Agents Workbench labels each Agent with `日常对话` or `子 Agent` exposure, offers a custom Agent `chat_exposure` selector (`assistant` = 日常对话助手, `subagent` = 子 Agent), and only shows `发起对话` for chat-exposed Agents.
- Selector labels for the General Assistant use `通用助手（日常对话）`, not an internal technical ID as the only label. It is still safe to show the short ID secondarily if needed, but no `builtin:` or `role:` subagent options appear.

## Working Indicator

- On submit, immediately append the canonical user message (`role: 'user'`, `senderLabel: 'You'`) and set `sending: true` (already partially present).
- While `sending` is true, render an explicit `role="status"` and `aria-live="polite"` working bubble at the end of the message list, after the user bubble:
  - primary text: `消息已发送`
  - secondary text: `{目标显示名} 正在处理，请稍候…` (English equivalents under EN)
  - visible CSS spinner, with `@media (prefers-reduced-motion: reduce)` disabling rotation.
- Clear `sending` in `finally` after messages reload or on error. Keep existing error card visible on failure; never show the working bubble after completion or failure.
- Add a component/helper-level test for the pure status text and a real browser test with a controlled delayed response to prove the indicator appears before the backend reply and disappears after.

## Approaches

### Chosen: explicit effective exposure + backend direct-chat guard

An explicit `chat_exposure` field avoids guessing from Role names, supports custom subagent-only Agents, and keeps built-in subagents usable internally. The special General Assistant is the only pre-existing registry-style entry exposed for daily chat.

### Rejected: hide only by ID prefix in the selector

This would hide built-ins visually but allow direct chat/API calls and offer no way to classify custom subagent-only Agents or ship the General Assistant without special cases in several components.

## Test and Acceptance

1. Unit tests for default General Assistant presence in catalog, computed exposures for local vs built-in Agents, `isDailyChatAgent`, policy `canChat`, labels, and `agentDisplayName`.
2. Backend integration tests: direct chat to `builtin:coding/scout` or `role:...` returns fail-closed subagent rejection and creates no thread; direct chat to `general-assistant` succeeds; Team with a built-in subagent still runs through internal dispatch; task/workflow subagent dispatch remains valid; `resolveAppendableThreadId` returns undefined when viewing a subagent's historical thread while a different daily assistant is selected.
3. Working-status tests: pure text/status state and delayed real browser response showing user bubble + working bubble simultaneously, then removal after reply. Error path removes working bubble and displays the error.
4. Full `npm test`, `npm run test:security`, typecheck/build, `git diff --check`, independent review.
5. Real Kimi Computer Use verification: daily selector contains General Assistant and custom assistant but zero `builtin:`/`role:` options; working indicator appears immediately and disappears; custom Agent defaults to chat; custom subagent option hides its direct chat entry; subagents still run inside a Team.

## Constraints

- Do not delete or alter existing subagent definitions, Role policy, or user custom Agents.
- No commit/push unless requested. Leave `outputs/` and unrelated worktrees untouched.
- Cleanup all test Agents, teams, threads, memory, and schedules created during acceptance.
