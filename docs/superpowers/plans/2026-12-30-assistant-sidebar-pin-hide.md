# 对话首页左侧助手「隐藏助手 + 常驻对话框」Implementation Plan

> **For agentic workers:** Execute inline task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a persistent sidebar-only `chat_pinned` option (default `true`) so users can hide less-used assistants into a recoverable collapsed group and pin preferred ones via the Agent config checkbox.

**Architecture:** Store `chat_pinned` in `agent-overlays.yaml` via existing overlay mechanisms (`AgentOverlayEntrySchema` / `AgentOverlayPatchSchema`), exposed on registry entries and agent config views, and persisted through existing `PATCH /api/agents/:id/persona` and `PUT /api/agents/:id` endpoints. Frontend `buildChatTree` splits daily assistants into pinned `agentNodes` and `unpinnedAgentNodes` without orphaning their threads; sidebar renders a collapsed recovery section and menu action, and `PersonaConfigSection` renders the `常驻对话框` checkbox.

**Tech Stack:** TypeScript, Node.js `node:test`, Preact, Vite.

**Spec:** `docs/superpowers/specs/2026-12-30-assistant-sidebar-pin-hide-design.md`

## Global Constraints

- Do NOT reuse or alter tombstone `hidden` semantics; `isProtectedSystemAssistantId` protection against `deleteAgent` and `hidden: true` stays intact.
- `chat_pinned` is UI-display-only: never enters `AgentDefinition`, `agents.yaml` releases, or `hasRuntimeOverlayFields`.
- Default `chat_pinned` is `true` (`detail.chat_pinned !== false`) so existing assistants remain visible by default.
- No `git commit` / `git push` (user has not requested git commits for this feature).

## Review Focus

- `chat_pinned` set alongside runtime fields on custom `upsertAgent` must not throw strict-schema errors or lose `chat_pinned` on subsequent catalog commit: covered by Task 1 test asserting `upsertAgent` and `updateAgentPersona` persistence on `local_registry`.
- Tombstone `hidden` on system overlay agents with `chat_pinned: false` must not be bypassed: `hidden: true` path unchanged (tombstoned), `chat_pinned: false` never tombstones — covered by Task 1 tests.
- Unpinned assistant with existing threads must keep threads attached and NOT push them into `orphanThreads` — covered by Task 2 test in `tests/unit/agent-chat-tree.test.ts`.
- Custom agent (`local_registry`) `updateAgentPersona({ chat_pinned })` with ONLY `chat_pinned` in patch must not fail runtime/overlay change detection (line 1232 checks `Object.keys(currentOv).length > 0`) — covered by Task 1 test.
- `AgentConfigForm` saves under all three scopes (`persona` PATCH, `basic` PUT, `all` PUT): include `chat_pinned` in `personaValuesToPatchBody`, `basicValuesToUpsertBody`, `formValuesToUpsertBody` — covered by Task 3 payload test assertions in `tests/unit/agent-persona-payload.test.ts`.

---

### Task 1: Backend `chat_pinned` overlay field and persistence

**Files:**
- Modify: `dispatcher/core/agent-display.ts:65-68` (`hasRuntimeOverlayFields`)
- Modify: `dispatcher/core/agent-registry.ts` (schemas lines 172/206; `AgentRegistryEntry` line 377; `mergeOverlayFields` line 701; `buildEntry` lines 564-615 and 3 call sites lines 748, 781, 796; `upsertAgentOverlay` lines 986-1000 & patch handling; `updateAgentPersona` lines 1093-1099, 1159-1168; `upsertAgent` input type line 1312-1347, system keys line 1357, custom tail lines 1544-1553)
- Modify: `dispatcher/core/dispatcher/agent-operations-service.ts` (`getAgentConfigView` return block around lines 587-612)
- Modify: `dispatcher/web/routes/agents.ts` (`PUT /api/agents/:id` `upsertAgent` call around line 446 pass `chat_pinned`)
- Test: `tests/unit/agent-persona-update.test.ts` (or `agent-overlay-and-hierarchy.test.ts` — add a new focused test block in `tests/unit/agent-persona-update.test.ts` matching existing harness pattern)

**Interfaces:**
- Produces: `AgentRegistryEntry.chat_pinned?: boolean` (always populated `true`/`false` on built entries); `getAgentConfigView(id)` -> `{ agent: { ..., chat_pinned: boolean } }`; `PATCH persona` and `PUT` accept `chat_pinned: boolean`.

- [ ] **Step 1: Write failing backend tests** in `tests/unit/agent-persona-update.test.ts` (reuse its temp-dir registry setup):
  - default `getAgent('general-assistant')!.chat_pinned === true`, custom agent default `true`.
  - `updateAgentPersona('ops-assistant', { chat_pinned: false })` -> `getAgent('ops-assistant')` still defined, `chat_pinned === false`, `tombstonedIds` unchanged; reload new `AgentRegistry` from same dir still `false`; restore `true` works.
  - custom `local_registry` agent: `updateAgentPersona(customId, { chat_pinned: false })` works with ONLY that key, persists in `agent-overlays.yaml`, and does not write `chat_pinned` into `agents.yaml` release definition (`getAgent(customId)` role/description unchanged).
  - `upsertAgent` with `chat_pinned: false` (system and custom) persists; `deleteAgent('general-assistant')` and `upsertAgentOverlay('general-assistant', { hidden: true })` still throw protected error.

- [ ] **Step 2: Run backend tests to verify failure**

Run: `npx tsc -p tsconfig.json && node --test dist/tests/unit/agent-persona-update.test.js`
Expected: FAIL on missing `chat_pinned` support.

- [ ] **Step 3: Implement backend support**
  - `hasRuntimeOverlayFields`: also exclude `k !== 'chat_pinned'`.
  - `AgentOverlayEntrySchema` / `AgentOverlayPatchSchema`: add `chat_pinned: z.boolean().optional()`.
  - `AgentRegistryEntry`: add `chat_pinned?: boolean;`.
  - `mergeOverlayFields`: skip `'chat_pinned'` alongside `'hidden'`, `'nickname'`, `'avatar'`.
  - `buildEntry`: metadata param adds `chatPinned?: boolean`; return object includes `chat_pinned: metadata.chatPinned !== false`; pass `chatPinned: ov?.chat_pinned` / `sysOv?.chat_pinned` / `localIdOv?.chat_pinned` at the 3 call sites.
  - `upsertAgentOverlay`: allow `chat_pinned` in `AgentOverlayPatchSchema` (already parsed by `cleanPatch`); for non-system overlay ids, allow keys subset of `{ nickname, avatar, chat_pinned }` and merge `chat_pinned` into overlay record via `readOverlays`/`writeOverlays`/`reload` (or extend `upsertAgentOverlay` system path logic) so non-runtime keys never hit runtime validation. Ensure `cleanPatch.hidden !== true` protection check only guards `hidden`.
  - `updateAgentPersona`: add `'chat_pinned'` to `allowed` set; validate boolean when non-null (`patch['chat_pinned'] === null || typeof patch['chat_pinned'] === 'boolean'`), set/delete `currentOv['chat_pinned']` (null removes key -> default true); keep out of `mergedRec` catalog fields.
  - `upsertAgent`: input type add `chat_pinned?: boolean | null`; system branch key list add `'chat_pinned'`; custom branch after `commitCatalogs(next)` apply overlay `chat_pinned` via overlay map write (before/alongside `updateAgentIdentity`) and return fresh `this.getAgent(definition.id)!`.
  - `getAgentConfigView` agent return object: add `chat_pinned: entry?.chat_pinned ?? true`.
  - Web `PUT /api/agents/:id` `upsertAgent` body: pass `'chat_pinned' in body ? { chat_pinned: body['chat_pinned'] as boolean | null } : {}`.

- [ ] **Step 4: Run backend tests to verify pass**

Run: `npx tsc -p tsconfig.json && node --test dist/tests/unit/agent-persona-update.test.js dist/tests/unit/agent-overlay-and-hierarchy.test.js dist/tests/unit/agent-registry.test.js`
Expected: all PASS, 0 fail.

---

### Task 2: Frontend types and `buildChatTree` split

**Files:**
- Modify: `web/src/lib/api.ts` (`AgentSummary` line 304 add `chat_pinned?: boolean;`, `AgentConfigDetail` line 472 add `chat_pinned?: boolean;`)
- Modify: `web/src/lib/chat-tree-model.ts` (`ChatTreeModel`, `AgentTreeNode`, `buildChatTree` lines 31-36, 112-171)
- Test: `tests/unit/agent-chat-tree.test.ts` (note: tests import compiled `dist/web/...` or TS? Check how `agent-chat-tree.test.ts` imports — follow its import convention and build via `npm run build` or project test build step so vite-built module available if imported from dist; check `tsconfig` / existing test import path first).

**Interfaces:**
- Consumes: Task 1 `chat_pinned` on agent summaries.
- Produces: `ChatTreeModel.unpinnedAgentNodes: AgentTreeNode[]`; `AgentTreeNode.chatPinned: boolean`; `tree.agentNodes` now contains only pinned agents, and threads of unpinned agents stay on their `AgentTreeNode.threads`.

- [ ] **Step 1: Write failing tests** in `tests/unit/agent-chat-tree.test.ts` using `buildChatTree` with a pinned default agent and a `chat_pinned: false` agent that has existing `targetKind: 'agent'` threads:
  - pinned appears in `agentNodes`, not in `unpinnedAgentNodes`; unpinned in `unpinnedAgentNodes` with `chatPinned === false`.
  - unpinned threads are on `unpinnedAgentNodes[0].threads` and `orphanThreads` does NOT contain them.

- [ ] **Step 2: Verify tests fail** after building web module (run `npm run build:web` or `npx tsc -p tsconfig.json` depending on test import target — inspect top of `tests/unit/agent-chat-tree.test.ts` before running). Expected: assertion failure on missing `unpinnedAgentNodes` / filtering.

- [ ] **Step 3: Implement split**
  - In `chat-tree-model.ts`: add `unpinnedAgentNodes: AgentTreeNode[]` to `ChatTreeModel`; add `chatPinned: boolean` to `AgentTreeNode`.
  - Keep `dailyAgents = input.agents.filter(isDailyChatAgent)` and `agentIdSet` over all `dailyAgents` (so threads never orphan).
  - In sorted loop compute `const chatPinned = agent.chat_pinned !== false;` push node into `agentNodes` when `chatPinned` else `unpinnedAgentNodes` (search query `q` filter applies equally to both).

- [ ] **Step 4: Verify tests pass** (run `agent-chat-tree.test.js` and `team-chat-navigation-model.test.js`).

---

### Task 3: Sidebar menu, collapsed recovery section, and config checkbox

**Files:**
- Modify: `web/src/features/chat/AgentChatTree.tsx` (`NodeMenuAction` line 16, props line 18-38 unchanged signature `'toggle_pin'`, menu items lines 379-421, section render lines 283-307)
- Modify: `web/src/App.tsx` (`handleAgentNodeMenuAction` lines 731-767)
- Modify: `web/src/features/agents/agent-form-payload.ts` (`AgentFormSubmitValues`, `agentDetailToFormValues`, `basicValuesToUpsertBody`, `personaValuesToPatchBody`, `formValuesToUpsertBody`)
- Modify: `web/src/features/agents/PersonaConfigSection.tsx` (`v` type near line 21-28 and checkbox below nickname grid lines 179-201)
- Test: `tests/unit/agent-persona-payload.test.ts` (payload mapping assertions)

**Interfaces:**
- Consumes: `ChatTreeModel.unpinnedAgentNodes`, `AgentSummary.chat_pinned`, `api.updateAgentPersona(id, { chat_pinned })` (Task 1 & 2).
- Produces: `NodeMenuAction` includes `'toggle_pin'`; `AgentFormSubmitValues.chat_pinned: boolean`.

- [ ] **Step 1: Write failing payload tests** in `tests/unit/agent-persona-payload.test.ts`:
  - `agentDetailToFormValues({ chat_pinned: false }, 'assistant').chat_pinned === false` and default `true` when omitted.
  - `personaValuesToPatchBody`, `basicValuesToUpsertBody`, `formValuesToUpsertBody` all include `chat_pinned` matching input.

- [ ] **Step 2: Run payload test to verify failure** (`npx tsc -p tsconfig.json && node --test dist/tests/unit/agent-persona-payload.test.js` — verify import path in file first).

- [ ] **Step 3: Implement UI & payload changes**
  - `agent-form-payload.ts`: add `chat_pinned: boolean` to `AgentFormSubmitValues`, `chat_pinned: detail.chat_pinned !== false` to mapper, and `chat_pinned: v.chat_pinned` in `basicValuesToUpsertBody`, `personaValuesToPatchBody`, `formValuesToUpsertBody` (for `formValuesToUpsertBody` note `basicValuesToUpsertBody` spread already covers it).
  - `PersonaConfigSection.tsx`: extend `v` type with `chat_pinned: boolean`; add a checkbox row directly below nickname/description grid: label `常驻对话框（显示在首页左侧助手列表）`, `checked={v.chat_pinned}`, `data-field="chat-pinned"`, `onChange={(e) => patch({ chat_pinned: e.currentTarget.checked })}`, plus muted hint text `取消勾选后收起到左侧「已隐藏/非常驻助手」折叠组，不影响群聊和任务调用`.
  - `AgentChatTree.tsx`:
    - `NodeMenuAction = 'new_thread' | 'edit' | 'memory' | 'delete' | 'toggle_pin'`.
    - Add local state `const [unpinnedOpen, setUnpinnedOpen] = useState(false);`.
    - `FloatingNodeMenu` add optional `chatPinned?: boolean` (pass from node in `openNodeMenu`).
    - Add `⋯` menu item for `kind === 'agent'` right after「配置 Agent」: icon `👁`/`◌`, label `nodeMenu.chatPinned === false ? (zh ? '恢复常驻到侧边栏' : 'Pin to sidebar') : (zh ? '隐藏助手（取消常驻）' : 'Hide from sidebar')`, calls `onAgentMenuAction(m.id, 'toggle_pin')` and closes menu.
    - Render pinned `tree.agentNodes` in main list (empty hint when both pinned and unpinned empty; if pinned empty but unpinned exist show small muted hint `当前无常驻助手，可在下方展开恢复`).
    - Below main list in same `tree-section`: when `!showArchived && tree.unpinnedAgentNodes.length > 0`, render toggle button `class="tree-legacy-toggle"` with `data-toggle-unpinned-agents` showing `▸/▾ 已隐藏/非常驻助手` + count badge; when open render `tree.unpinnedAgentNodes.map(renderAgentNode)` plus on each unpinned node row a quick restore? Simpler: inside unpinned expanded block, each node renders via `renderAgentNode` (its `⋯` menu offers「恢复常驻到侧边栏」) AND add a small inline「恢复常驻」button next to label? Keep clean: use `renderAgentNode` plus `⋯` menu recovery, and make chevron-clickable expand show threads. (To make recovery 1-click per design's留给实现者建议, we can add a small `恢复` pill button in `renderAgentNode` actions when `!node.chatPinned` with `data-restore-pin={node.id}` calling `onAgentMenuAction(node.id, 'toggle_pin')`.)
  - `App.tsx` `handleAgentNodeMenuAction`: handle `action === 'toggle_pin'`:
    - `const nextPinned = ag?.chat_pinned === false;`
    - `await api.updateAgentPersona(agentId, { chat_pinned: nextPinned });`
    - `showToast('ok', nextPinned ? '已恢复常驻到助手列表：' + label : '已隐藏助手：' + label + '（可在底部「已隐藏/非常驻助手」中恢复）')`
    - `await refreshAll();` (do not change `selectedAgentId` or active open thread).

- [ ] **Step 4: Run typecheck, build:web, and targeted unit tests**

Run: `npm run typecheck && npm run build:web && npx tsc -p tsconfig.json && node --test dist/tests/unit/agent-persona-payload.test.js dist/tests/unit/agent-chat-tree.test.js dist/tests/unit/agent-persona-form-structure.test.js dist/tests/unit/team-chat-navigation-model.test.js`
Expected: all PASS.

---

### Task 4: Full verification and local live UI verification

- [ ] **Step 1: Run broader agent/sidebar tests** covering `agent-registry`, `agent-persona-*`, `agent-chat-tree`, `team-chat-*` to ensure no regressions from changed `agentNodes` semantics or overlay fields.

- [ ] **Step 2: Restart local mac-m5 services with freshly built dist**
  - `npm run build` (ensures `dist` compiled and chmod'd)
  - `launchctl kickstart -k "gui/$(id -u)/com.kestreldock.serve"`
  - restart `kdk web` process (same command pattern used earlier: `/opt/homebrew/bin/node /opt/homebrew/bin/kdk web` with nohup to `~/.kestreldock/kdk-web.log`).
  - Verify `127.0.0.1:8790/health` and `127.0.0.1:8787/api/status` both `0.14.5` and `GET /api/agents` entries carry `chat_pinned`.

- [ ] **Step 3: Real headless Chrome end-to-end verification via CDP**
  - Open Dashboard (`http://127.0.0.1:8787/`):
    1. `KDK运维` / `Kimi` 助手行 `⋯` 菜单里出现「隐藏助手（取消常驻）」，点击 `Kimi` 的「隐藏助手」→ 主列表 `agentNodes` 不再有 Kimi，底部出现「已隐藏/非常驻助手 (1)」折叠行，默认收起，历史孤儿区不增加 Kimi 会话。
    2. 展开折叠行 → Kimi 显示且历史线程挂在其下方 → 点击行内「恢复常驻」按钮 → Kimi 回到主列表，收纳区消失。
    3. 打开 Kimi 的「配置 Agent」弹窗 → 人设 tab 下昵称附近有「常驻对话框」复选框且为勾选态 → 取消勾选保存 → Kimi 进入收纳区 → 再打开该收纳区助手的配置勾回「常驻对话框」保存 → 恢复主列表。
    4. 测试 `旺财`（`general-assistant` 系统保护助手）也能通过菜单隐藏并恢复，验证后恢复原始状态（旺财、KDK运维、Kimi 均常驻可见），截图核对。
