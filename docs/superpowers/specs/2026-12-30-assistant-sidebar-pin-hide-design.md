# 对话首页左侧助手「隐藏助手 + 常驻对话框」设计（短稿）

日期：2026-12-30

## 目标与意图

让对话首页左侧「助手 (Agents)」列表只展示用户常用、想固定的助手；不常用或不想看到的助手可以隐藏起来，但保持可恢复，且不影响其运行、群聊和派发能力。

- 用户已选定交互模型：**统一为「常驻对话框」开关 + 默认收起的「已隐藏/非常驻助手 (N)」折叠收纳区**。
  - Agent 配置里「常驻对话框」勾选默认开启。
  - 侧边栏节点 `⋯` 菜单里的「隐藏助手」等价于取消常驻；隐藏后的助手进入折叠收纳区，可一键恢复常驻。
  - 收纳区内助手的展开与历史会话仍挂在该助手节点下，不落入底部历史孤儿区。
  - `general-assistant` 与 `ops-assistant` 也允许取消常驻/从侧边栏隐藏（仅影响界面展示，不影响内置身份、群聊、派发或删除保护）。

## 非目标 / 不做的事

- 不复用、不改动现有墓碑化 `hidden` 字段的语义（它用于把 `builtin:*`/`role:*` 从注册表隐藏/删除）。
- 不修改 `agents.yaml`、自定义 Agent 的不可变 release 或 SemVer；不启用/禁用 Agent（`enabled` 不变）。
- 不删除或隐藏已有群聊模板中的成员，不改变任何 Agent 的运行时权限、模型、SOUL。

## 备选方案

1. **（已选）纯展示偏好字段 `chat_pinned` 存于 `agent-overlays.yaml`**：与墓碑 `hidden` 完全解耦；默认 `true` 向后兼容，现有所有助手显示不变；自定义 Agent 与系统 Agent 共用同一 overlay 机制。
2. 复用旧 `hidden: true` 墓碑机制：会把 Agent 从注册表抹除、破坏群聊引用和派发，且自定义 Agent 不支持，排除。
3. 本地浏览器 localStorage 存隐藏状态：换浏览器/换设备即丢失，也不符合“助手配置里加常驻对话框选项”的多端一致预期，排除。

## 数据模型与后端改动

- 新增 overlay 可选布尔字段 `chat_pinned`（默认 `true`，即 `chat_pinned !== false` 视为常驻）。
- `AgentRegistryEntry` 增加 `chat_pinned?: boolean`；`buildEntry` 统一输出 `chat_pinned`（默认 `true`），三个 `reload` 分支（builtin/role、系统助手、本地自定义 catalog）都从 overlay 读取传入。
- `mergeOverlayFields` 与 `hasRuntimeOverlayFields` 排除 `chat_pinned`（纯展示字段，不进 `AgentDefinition`、不触发运行时覆盖标记）。
- `AgentOverlayEntrySchema` 与 `AgentOverlayPatchSchema` 增加 `chat_pinned: z.boolean().optional()`。
- 写入入口（复用现有接口，不新增路由）：
  - `updateAgentPersona`（`PATCH /api/agents/:id/persona`）：`allowed` 集合加入 `chat_pinned`，与 `nickname`/`avatar` 一样只写 `currentOv` overlay（自定义 Agent 分支本就已支持写 `nextOverlays`），并允许在仅改 `chat_pinned` 时正常工作。
  - `upsertAgent` / `upsertAgentOverlay`（`PUT /api/agents/:id`）：input/patch 支持 `chat_pinned`；自定义 Agent 分支在 `commitCatalogs` / `updateAgentIdentity` 之后把 `chat_pinned` 单独写入 overlay 并 reload 返回；不进 release `definition`。
- 读取暴露：
  - `GET /api/agents` 返回的 entry 自带 `chat_pinned`。
  - `getAgentConfigView`（`GET /api/agents/:id/config` 等）返回 `chat_pinned: entry?.chat_pinned ?? true`。
  - 原有删除保护（`isProtectedSystemAssistantId` 禁止 `deleteAgent` 和墓碑 `hidden`）保持不变，只放行 `chat_pinned`。

## 前端改动

- `web/src/lib/api.ts`：`AgentSummary`、`AgentConfigDetail` 增加 `chat_pinned?: boolean`。
- `chat-tree-model.ts`：`buildChatTree` 继续用全部 `isDailyChatAgent` 建立 `threadsByAgent`（保证历史会话归属不变、不落入 `orphanThreads`），再拆分为：
  - `agentNodes`：`chat_pinned !== false` 的助手（主列表，排序逻辑不变）。
  - `unpinnedAgentNodes`：`chat_pinned === false` 的助手（非常驻/已隐藏）。
  - `ChatTreeModel` 增加 `unpinnedAgentNodes` 字段（检查并同步相关测试构造类型）。
- `AgentChatTree.tsx`：
  - `NodeMenuAction` 增加 `'toggle_pin'`。
  - 助手节点 `⋯` 菜单在「配置 Agent」下方新增一项：常驻助手显示「隐藏助手」，非常驻助手显示「恢复常驻」；菜单项按节点当前 `chat_pinned` 状态渲染文案。
  - 在「助手 (Agents)」区块底部（`groupNodes` 区块之前）渲染折叠收纳区：仅当 `unpinnedAgentNodes.length > 0 && !showArchived` 时显示，默认收起，标题 `▸ 已隐藏/非常驻助手 (N)`，展开后复用 `renderAgentNode` 渲染（历史会话正常展开显示）。
- `App.tsx` `handleAgentNodeMenuAction`：处理 `'toggle_pin'`，计算 `nextPinned = ag?.chat_pinned === false`，调用现有 `api.updateAgentPersona(agentId, { chat_pinned: nextPinned })`，toast 提示隐藏或已恢复（隐藏时提示可在底部收纳区找回），刷新列表；若隐藏的是当前正在查看的助手，保留右侧已打开的会话不强行打断。
- Agent 配置表单「常驻对话框」选项：
  - `agent-form-payload.ts`：`AgentFormSubmitValues` 增加 `chat_pinned: boolean`；`agentDetailToFormValues` 取 `detail.chat_pinned !== false`；`personaValuesToPatchBody` 与 `formValuesToUpsertBody` 均带上 `chat_pinned`。
  - `PersonaConfigSection.tsx`：在「昵称」下方（或紧邻的网格行）加复选框「常驻对话框（固定在首页左侧助手列表）」，附简短说明「取消勾选或点『隐藏助手』后，会收起到侧边栏底部『已隐藏/非常驻助手』」。同步 `v` / `patch` 的字段类型。
  - 这样侧边栏「配置 Agent」弹窗（`QuickAgentModal`）和「智能体与团队」页的配置表单同时获得该选项。

## 测试与验收

- 后端单测（沿用 `tests/unit` 现有 agent registry/overlay 测试模式）：
  - 默认 `chat_pinned === true`；设置 `false` 后 `listAgents` / `getAgent` 仍返回该 Agent、`enabled` 不变、`agents.yaml` release 不变、overlay 文件持久化 `chat_pinned: false`。
  - 对 `general-assistant`、`ops-assistant`、自定义 Agent（`local_registry`）分别测试 `updateAgentPersona` 与 `upsertAgent` 写入 `chat_pinned: false` 均可生效且不被 `AgentDefinitionSchema` 拒绝、不破坏 `nickname`/`hidden` 墓碑保护。
- 前端单测（`chat-tree-model` 相关测试）：`buildChatTree` 把 `chat_pinned: false` 分到 `unpinnedAgentNodes`，其历史 threads 仍挂在该节点 `threads` 下而不进 `orphanThreads`。
- 运行 `npm run typecheck` 与相关单测 + 前端测试。
- 本机重新构建并在 mac-m5 实测：侧边栏点「隐藏助手」旺财/KDK运维或 Kimi → 主列表消失、进入底部默认收起分组且历史不丢失 → 展开点「恢复常驻」或配置弹窗勾回「常驻对话框」→ 恢复主列表；截图核验。

## 留给实现者的细节

- 收纳区行内可同时提供小的「恢复」快捷按钮（点击直接恢复常驻，无需先展开找菜单）。
- 样式沿用现有 `tree-legacy-toggle` / `tree-section` / `thread-menu-item` 类，不新增配色体系。
