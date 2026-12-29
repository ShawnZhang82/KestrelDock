# Agent 基础配置与拟人化配置分离设计

- 日期：2026-12-29
- 状态：待评审确认（Draft）
- 背景版本：`main@c54272b`（Web Dashboard 会话改为按 Agent / 群组树组织）

## 1. 意图与背景（Why）

Web Dashboard 的最新会话界面以 Agent 为一等公民组织单聊、群聊和话题线程（`AgentChatTree`、`AgentChatHeader`、`ConversationStage`、QuickAgentModal）。但现有 Agent 配置模型与表单仍沿用了“角色蓝图 + 版本注册条目”的思路，导致用户创建一个对话伙伴时需要面对 30 多个扁平字段，且昵称、头像、Soul、技能、工具之间边界混乱、显示不一致。

本次目标：把 **Agent 配置在数据展示、接口语义、运行时合成和表单结构上明确拆成「基础配置」与「拟人化（人设与能力）配置」**，并保证“以 Agent 为中心”的会话各处（左侧树、聊天头部、消息气泡、群成员）展示统一的昵称与头像。

## 2. 现状问题（已核实代码）

1. **名称与头像模型缺失且前后端不一致**
   - `AgentDefinition`（`dispatcher/core/agent-registry.ts:112`）无 `nickname`、`avatar`、`name` 字段。
   - 前端 `agentDisplayName()` 把 `description` 当助手显示名（`web/src/lib/domain-normalizers.ts:198`），但 `chatAgentCompactLabel()` 优先读 `agent.name`（后端从不返回该字段），导致左侧树退回显示原始 `id`（如 `kimi_code_assistant`），而聊天头部显示 `description`（`chatAgentLabel` 对 `general-assistant` 还硬编码中文文案）。
   - 树和头部头像硬编码为 `✦ / 🛡 / 🤖`（`AgentChatTree.tsx:46`、`AgentChatHeader.tsx:29`）。
   - 单聊 assistant 消息的 `senderLabel` 写入 `resolved.agentId` 原始 ID（`dispatcher/core/agent-team-service.ts:1482` 及后台完成回写处），气泡只显示文字标签、不显示头像（`web/src/components/ConversationStage.tsx:295-300`）。
2. **人格指令被拆成两套互不理解语义的字段**
   - `soul`（≤12000 字）：非空时**整体替代** Role `SOUL.md`（`agent-effective-config.ts:159`）。
   - `persona_overlay`（≤2000 字）+ `reasoning_style` + `focus_bias`：组装成独立的 `## Agent Profile` 块注入上下文（`agent-registry.ts:223`）。
   - 表单中 `persona_overlay` 叫“附加微调”，用户无法区分 Soul 与它的职责。
3. **Skills / Tools 入口分散、合成规则随模式变化**
   - 表单内技能 `skills`、MCP `mcp_tools`（手填逗号分隔 `allow`）与藏在“高级执行参数”折叠区的 `extra_tools` 分离。
   - `resolveEffectiveAgentRuntime`（`agent-effective-config.ts:128-156`）：
     - `independent=true` 时调用 `resolveSkillsIndependent`，把 Skill 声明的 `required_tools` **自动并入** Agent 工具集；
     - 非独立时调用 `resolveSkillsForRole`，要求 `required_tools ⊆ role.tools`，否则报错；
     - `independent=true` 时 `mcp_tools` 不做 `narrowMcpSubset`，可直接绑定 Role `mcp_tools` 之外的 MCP Server。
   - 跨节点远端派发时（`task-execution-engine.ts:842-928`）剥离 `agent_id`，只把 `persona_overlay/reasoning_style/focus_bias/memory` 与部分额外 Skill 文本拼入 `task`，**自定义 `soul` 没有下发到远端**（远端使用目标节点 Role 的 `soulContent`），本地/远端人格不一致。

## 3. 目标、非目标与反目标

### 目标
- 基础配置与拟人化配置在表单 Tab 与语义上彻底分开，各自职责单一。
- 新增 `nickname`（昵称）、`avatar`（头像）持久化，且修改昵称/头像**不覆盖 SemVer release、不清空 rollout、不改变子 Agent 运行模式**。
- 所有会话展示位置（树、头部、单聊/群聊气泡、成员列表、选择器）使用统一的昵称与头像解析规则；历史消息中的原始 ID 气泡也能兼容显示昵称。
- 个人 Skills / 内置 Tools / MCP Tools 统一为**安全上限内选配**（继承 / 自定义收窄 / 禁用），禁止 Skill 隐式扩权；提供“最终生效预览”。
- 补齐远端派发时的 Agent Soul 人设注入，并明确远端工具边界提示。

### 非目标（首版不做）
- 不做本地头像文件上传与图片裁剪（首版支持 Emoji、内置预设图标、`http(s)` 图片 URL）。
- 不改 `owner` 跨版本不可变、SemVer 发布/回滚/废弃/灰度等版本治理流程本身。
- 不改变远端 Worker “本地 Role 沙箱/权限/工具策略自主执行”的安全原则（远端不强加 Hub 工具授权）。
- 不删除或重命名旧字段 `description`、`persona_overlay`、`extra_tools`（保持 API 与 YAML 向后兼容）。

### 反目标（不允许出现）
- 仅改昵称/头像就触发“覆盖版本并清空灰度”。
- 因 overlay 新增昵称导致 `builtin:xxx` 子 Agent 的 `has_local_override` 变为 `true`，进而把 `independent` 运行时分支意外翻转。
- 为了统一收窄导致已有本地助手在**不做任何编辑**时行为发生变化（升级后未触碰的配置保持原运行时结果，保存新配置时执行新规则）。

## 4. 方案对比（Approaches）

### 方案 A：平铺扩展 + Overlay 身份层 + 人设局部更新接口（已选，推荐）
- `nickname` / `avatar` 存入现有 `agent-overlays.yaml` 扩展字段（所有 Agent 类型可用），在 `AgentRegistryEntry` 与 HTTP API 上平铺输出；不写进 SemVer `AgentDefinition`。
- `soul` / `persona_overlay` / `skills` / `mcp_tools` / `extra_tools` / 新增可选 `tools` 仍属于执行定义：系统/builtin/role 前缀存 overlay，`local_registry` 存 active release。
- 新增 `PATCH /api/agents/:id/persona` 人设局部接口：身份字段写 overlay，执行人设字段按来源更新，保留 `rollout`。
- 优点：完全避开版本治理严格键测试与 SemVer 嵌套 schema 迁移；改昵称零发布副作用；复用 `agent-overlays.yaml` 现有原子读写。
- 缺点：local Agent 的昵称/头像与 release 分离存储，读取视图需合并（由 `AgentRegistry` 统一合并解决）。

### 方案 B：嵌套 `persona` 子对象写进 `AgentDefinition`
- 概念分层最纯，但需同时修改 `AgentDefinitionSchema`、`AgentReleaseSchema`、`AgentOverlay*`、`version-governance-model.ts` 严格键集合测试、POST/PUT 白名单与联邦序列化，回归面大。未选。

### 方案 C：纯前端分组 Tab + 仅加两个字段
- 无法解决昵称覆盖版本、工具隐式扩权、远端丢 Soul 与气泡 ID 标签问题。未选。

## 5. 数据模型与存储设计

### 5.1 昵称与头像（展示身份层，不进 SemVer Release）

扩展 `AgentOverlayEntrySchema`（`dispatcher/core/agent-registry.ts`）：
- `nickname`：`z.string().trim().min(1).max(32).optional()`。
- `avatar`：`z.string().trim().min(1).max(512).optional()`，取值规则：
  - 以 `preset:` 开头：内置头像预设 ID，如 `preset:sparkles`、`preset:shield`、`preset:robot`、`preset:fox`、`preset:owl` 等（前端维护 12–16 个内置 SVG/Emoji 头像预设）。
  - 以 `http://` 或 `https://` 开头：外部图片 URL（前端 `<img>` 渲染，`referrerPolicy="no-referrer"`，加载失败回退默认图标）。
  - 其他字符串：视为 Emoji / 短符号（限制 ≤ 16 个 Unicode code point，禁止换行与控制字符）。
  - 后端用 helper `validateAvatarValue(v)` 统一校验，PUT/PATCH/overlay 三处共用。
- `AgentOverlayPatchSchema` 对应增加 `nickname: z.string().trim().max(32).nullable().optional()`（空串或 null 清除昵称）、`avatar` 同结构（null/空串清除头像）。

`AgentOverlayPatchSchema` 现状不含 `nickname`/`avatar` 以外的限制；对 `local_registry` Agent 的 overlay 限制：
- `upsertAgentOverlay` 目前拒绝非系统前缀 ID（`isSystemOverlayAgentId`）。改造为支持 local Agent 的**受限身份覆盖**：当目标为 `local_registry` 时，只允许 patch 键集合为 `{nickname, avatar}`，其余键（尤其 `hidden`、运行配置键）拒绝；overlay 文件可存在 `overlays[localAgentId] = { nickname?, avatar? }`。
- `reload()` 处理本地 catalog 时（`agent-registry.ts:733-748`），若 `overlays[id]` 存在，只把合法的 `nickname`、`avatar` 两个字段合并到 `AgentRegistryEntry`（**不覆盖 release 上的 `soul/skills/...`、不设置 `hasLocalOverride=true`**，并跳过合并后的 runtime 重校验，因为展示字段不影响 runtime）。
- `AgentRegistryEntry` 新增输出字段（在 `buildEntry` 中统一生成）：
  - `nickname?: string`
  - `avatar?: string`
  - `name: string`（填入最终 `display_name`，顺带修复旧前端 `agent.name` 恒空问题）
  - `display_name: string`
- `hasLocalOverride` 计算（`agent-registry.ts:699` 以及系统助手分支 `:730` 两处都要改）：仅当 overlay 含**除 `nickname`/`avatar` 之外**的运行键时才算 `true`，确保仅设置昵称/头像绝不翻转 `independent` 分支。

### 5.2 内置工具显式选择字段 `tools`

在 `AgentDefinitionSchema`、`AgentOverlayEntrySchema`、`AgentOverlayPatchSchema` 增加：
- `tools`: `z.array(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)).max(64).optional()`（Patch schema 允许 `.nullable()` 恢复默认）。

三态语义（与 `mcp_tools` 一致）：
- `undefined`（缺省，默认）：保持现有行为——`role.tools` 合并当前生效 `extra_tools`（再按权限 envelope 约束），保证旧数据零行为漂移。
- 数组（可为空 `[]`）：显式指定最终内置工作区工具集合。必须是允许工具上限的子集（见 6.1），且不再叠加 `extra_tools`（`extra_tools` 视为旧版叠加写法；当 `tools !== undefined` 时 `extra_tools` 被忽略，表单保存显式 `tools` 的同时把 `extra_tools` 清空为 `[]` 以避免混淆）。
- `null`（仅 patch）：删除 `tools` 键，回到 `undefined` 继承默认。

### 5.3 其余字段归属（全部平铺保持兼容）

| 配置分区 | 字段 | 存储位置 |
|---|---|---|
| 基础配置 | `id`（只读）、`role`、`enabled`、`chat_exposure`、`preferred_worker`、`model_backend`/`model_id`、`model_tier`、`max_turns`、`permission_profile`、`data_policy`、`network_scope`、`compatibility`、`delegation_enabled`、`allowed_subagents`、`subagent_policy`、`allowed_workflows`、`memory_namespace`、`version`/`owner`（治理信息只读展示） | 现有位置不变（`local_registry` → release catalog；系统/builtin → overlay） |
| 拟人化：身份 | `nickname`、`avatar` | `agent-overlays.yaml`（全类型，不触发版本写入） |
| 拟人化：人格与表达 | `soul`、`persona_overlay`（UI 标签改为“语气与表达补充”）、`reasoning_style`、`focus_bias` | 现有位置不变 |
| 拟人化：技能与工具 | `skills`、`tools`（新，显式内置工具集）、`mcp_tools`（三态） | 现有位置不变（`tools` 同上） |
| 描述 | `description` | 回归“职责简介/擅长什么”语义，用于搜索与分工展示；昵称未设时的兼容回退之一 |

`version` 与 `owner` 仍在基础配置表单隐藏或只读展示（普通用户编辑时不作为主输入项；版本治理 Tab 保留 `version-governance-model.ts` 原有逻辑，并把 `tools` 加入 `buildRegisterVersionPayload` 与 `AgentFormSubmitValues`）。

## 6. 运行时合成与安全上限（统一收窄规则）

### 6.1 工具上限定义（用户已选定“安全上限内选配”）

工具天花板分两层校验：
1. **Role + 权限档位 / 数据策略天花板**：
   - 基础候选池：`role.tools ∪ AGENT_WORKSPACE_EXTRA_TOOLS`。
   - 写类工具约束（与 `dispatcher/adapters/workspace-tools.ts:152-158,716-725` 的实际执行拦截完全一致）：`write`/`edit` 要求最终 envelope `write_access` 为 `workspace_direct` 或 `isolated_worktree`；`office_create_docx/xlsx/pptx` 要求 `write_access` 为 `workspace_direct`、`isolated_worktree` 或 `artifacts_only`（`general/researcher` 的 `artifacts_only` 因此允许 Office 生成，保持 `general-assistant` 默认工具可用）；`read_only` 档位（`write_access: 'none'`）禁用以上全部写工具并在 UI 置灰说明。
   - `data_policy` 与 `network_scope` 规则保持现有校验（如 `local_only` 下禁止 `network_scope: any` 和外网 MCP）。
   - `resolveEffectiveAgentRuntime` 增加可选参数或入参约定：调用方传入**已应用 `applyPermissionProfileEnvelope` 后的 role**（或内部先应用 `agent.permission_profile` 再算工具），返回值中增加 `effectiveTools` 的最终过滤结果，杜绝 envelope 只改 `write_access` 而 `tools` 数组里仍挂写工具的不一致（需在 `generic-agent` 工具挂载处确认写工具同时受 envelope `write_access` 拦截，若已有拦截则在文档测试中固化验证）。
2. **MCP 工具上限**：
   - 对统一后的安全收窄模式，`mcp_tools` 非空自定义列表必须是 `role.mcp_tools` 的子集（复用现有 `narrowMcpSubset`），`[]` 表示禁用，`undefined` 表示继承。
   - **行为变更与迁移说明**：当前 `independent=true` 的助手允许绑定 `role.mcp_tools` 之外的 MCP Server。新规则下保存配置时会拒绝超上限绑定并提示“该 MCP Server 不在绑定 Role 的 mcp_tools 白名单内，请先在 Role 蓝图放行”。为避免存量助手升级即坏：运行时仅在**本次保存的新配置**或显式 `tools`/严格收窄模式上强制执行超集拒绝；存量未改动的 `mcp_tools` 在读取预览时标记 `warnings`（“超出 Role MCP 上限，建议调整”），不阻塞正常对话运行。`tools` 显式设置与 `skills` 新增/变更保存时执行严格校验。

### 6.2 `resolveEffectiveAgentRuntime` 合成顺序与双模式分支

给 `resolveEffectiveAgentRuntime` 增加可选参数 `strictCapabilityCeiling?: boolean`（**缺省 `false`**）。两种模式的规则边界如下：

1. **权限 envelope**：先对 role 应用 `applyPermissionProfileEnvelope(role, agent.permission_profile)`（幂等，与现有 `task-execution-engine` 上游已应用一次的结果一致），`data_policy` 由 `agent.data_policy ?? role.data_policy` 决定。
2. **当 `strictCapabilityCeiling === false`（默认；运行时执行、`reload()` 可用性校验、远端载荷计算全部走此模式）**：
   - `agent.tools !== undefined` 时：`tools = unique(agent.tools)`（显式新字段按所选集合生效，仍须是合法工具枚举/角色已知工具，见下）。
   - `agent.tools === undefined` 时：**完全执行现有 legacy 分支代码**——`independent` 为真时继续用 `resolveSkillsIndependent(role.tools, agent.skills ?? [])` 自动并入 `required_tools` 并叠加 `extra_tools`，`mcp_tools` 保持现有独立直通逻辑；`independent` 为假时保持现有 `narrowMcpSubset` + `resolveSkillsForRole` 分支。
   - 这样未编辑的存量助手**绝不会丢工具、不会因技能/MCP 校验抛错在 `reload()` 时从列表消失**，严格落实反目标 #3。
3. **当 `strictCapabilityCeiling === true`（仅保存/更新/注册预检传 `true`）**：
   - 内置工具：`tools` 若显式给出则必须是 `allowedBuiltinPool(roleEnvelope)`（`role.tools ∪ AGENT_WORKSPACE_EXTRA_TOOLS`，剔除被 envelope `write_access === 'none'` 或 `permission_tier === 'read'` 禁用的写工具）的子集；未给 `tools` 时以 `roleEnvelope.tools ∪ 合法 extra_tools`（经权限过滤）作为最终工具集。
   - 技能：合并 `role.skillContents` 与 Agent `skills`（按 ID 去重、总字节预算不变），并校验每个 Skill 的 `required_tools ⊆ 最终工具集`，缺失即报错 `Skill '<id>' 需要工具 [...]`，**绝不自动并入 `tools`**。
   - MCP：`mcp_tools` 强制 `narrowMcpSubset` 收窄到 `role.mcp_tools` 上限（`undefined` 继承、`[]` 禁用、非空子集）。
4. **保存预检的改动范围容错（避免存量历史配置卡死无关修改）**：
   - `upsertAgentOverlay` / `upsertAgent` / `PATCH /persona` 预检时，若本次 patch **未显式包含** `tools` / `skills` / `mcp_tools` 中某键，则该历史字段不做超上限硬阻断（用运行时 `strict: false` 结果做兜底并记入 `warnings`）；本次显式提交的 `tools` / `skills` / `mcp_tools` 必须满足第 3 条 strict 规则。`registerAgent`（新建）与注册新版本因全是用户本次提交，按全量 strict 校验。
   - 仅修改 `nickname` / `avatar` 时不触发任何 runtime 能力重校验（纯展示字段）。
   - `getAgentConfigView` 中显式列出字段的位置（`agent-operations-service.ts:551-592`）必须补上 `...(d.tools !== undefined ? { tools: [...d.tools] } : {})`，让表单区分显式 `[]` 与缺省继承。
5. Soul 保持兼容语义不变：
   - `agent.soul` 非空 → `agent.soul.trim()`；
   - `id === 'general-assistant'` 且无自定义 `soul` → `GENERAL_ASSISTANT_DEFAULT_SOUL`；
   - 其他 → `role.soulContent`。
   - `persona_overlay` / `reasoning_style` / `focus_bias` 仍通过 `buildAgentProfileOverlayText` 注入上下文（保留原有 `## Agent Profile:` 标题避免破坏现有测试与解析，仅当设置了 nickname 时在标题行后括号附昵称）。
6. `chat_exposure === 'assistant'` 时 `prePipeline: []`、`resultSchema: undefined` 的行为保持现状（仅真正独立助手）；由于 `has_local_override` 已排除纯身份覆盖，子 Agent 行为不受影响。

### 6.3 跨节点远端一致性

`task-execution-engine.ts` 远端 `remotePayload` 构造处（约 855–927 行）：
- 当 `selectedAgent` 有非空自定义 `soul` 时，在 `overlaySections` 中、记忆块之前插入有界块：
  `## Agent Soul（个人人格设定）\n<custom soul>`（上限 12000 字符，超出截断并标注）。
- `buildAgentProfileOverlayText` 块标题含显示昵称（如 `## Agent Profile: 小 K (agent_id)` 仅在设置了 nickname 时附加，避免默认输出膨胀），让远端模型自我称呼与展示昵称一致。
- 工具与沙箱仍由远端节点本地 Role 策略执行，在拟人化工具区 UI 固定提示：“跨节点远端执行时，工具挂载与写权限以目标节点的 Role/沙箱策略为准。”

## 7. API 与接口契约

### 7.1 列表与详情输出增强

- `GET /api/agents`：每项自动带有 `nickname?`、`avatar?`、`name`（等于 `display_name`）、`display_name`（由 `buildEntry` 提供，`/api/agents` 无需另改路由）。
- `GET /api/agents/:id`（`getAgentConfigView`）的 `agent` 对象增加：
  - `nickname`、`avatar`、`display_name`、`name`（同列表规则）；
  - `effective` 预览对象（由新的纯函数 `buildAgentEffectivePreview` 生成，复用 `resolveEffectiveAgentRuntime`）：
    ```ts
    effective: {
      display_name: string;
      avatar?: string;
      soul_source: 'custom' | 'role_default' | 'system_default';
      soul: string;                    // 实际生效 soulContent
      builtin_tools: string[];         // 生效内置工具
      skills: Array<{ id: string; name?: string; source: 'role' | 'agent' }>;
      mcp_tools: Array<{ server: string; allow: string[] }>;
      warnings: string[];              // 存量超上限、写工具被权限拦截等说明
      tool_ceiling: {                  // 供前端渲染勾选器与置灰原因
        builtin_options: Array<{ id: string; enabled_by_ceiling: boolean; reason?: string }>;
        mcp_role_allowlist: Array<{ server: string; allow: string[] }>;
      };
    }
    ```

### 7.2 新增人设局部更新接口 `PATCH /api/agents/:id/persona`

- 路由位置：`dispatcher/web/routes/agents.ts`（在通用 `agentItemMatch` PUT 分支之前匹配 `/persona` 后缀）。
- 请求体（严格白名单，未知键忽略或报 400，建议未识别的人设字段报 400 防止拼写静默丢失）：
  - 身份与简介字段：`nickname`（string|null）、`avatar`（string|null）、`description`（string，≤512 字，trim；允许空串表示清空简介，走 `PATCH /persona` 而非基础 PUT）
  - 人设执行字段：`soul`、`persona_overlay`、`skills`、`tools`（string[]|null）、`extra_tools`、`mcp_tools`、`reasoning_style`、`model_tier`、`focus_bias`（均为可选，语义与 `upsertAgent` patch 一致：null 清除回退）。
  - 注意：`description` 在 `local_registry` 上位于 release 中，因此走 `updatePersonaDefinition` 路径与执行人设字段一起更新并保留 rollout；在系统/builtin overlay 上直接合并进 `agent-overlays.yaml`。
- 服务端行为：
  1. 先校验 Agent 存在（404），再构造合并后的候选定义并执行严格预检（`resolveEffectiveAgentRuntime(..., strictCapabilityCeiling: true)`、`assertModelOverridePair`、字段 Zod schema、MCP `data_policy` 校验）。**预检全部通过后才写盘**，避免身份已改但工具失败的半提交状态。
  2. `nickname` / `avatar` 写入 `agent-overlays.yaml` 对应 ID（local Agent 也只写这两键）。
  3. 人设执行字段：
     - 系统 / `builtin:` / `role:` 前缀：合并进 overlay（与身份字段同一次 overlay 文件读写完成，一次 reload）。
     - `local_registry`：在 `AgentRegistry` 新增内部方法 `updatePersonaDefinition(id, patch)`，合并 active release 的对应字段并保留其余 release 字段与 `version`、`owner` 不变，**保留原 `rollout`（不清空灰度）**，写入 `agents.yaml`（复用 `commitCatalogs`）后重载。
  4. 响应 `200`：返回 `{ agent: <完整 getAgentConfigView 同构 agent 对象> }`，前端直接刷新本地缓存与列表。
  5. 前端 `api.ts` 增加 `updateAgentPersona(id, body)`。

- 兼容保留：现有 `PUT /api/agents/:id` 继续可用（`AgentConfigForm` 在“基础配置”保存走 `PUT` 时**只提交基础配置字段 + 透传未修改的人设字段原值**，或者更稳妥：基础配置 Tab 保存也走 `PUT`，由表单从 `initial` 合并人设原值；人设 Tab 保存一律走 `PATCH /persona`）。当“基础配置”保存本地 Agent 时，沿用原 `PUT` 覆盖当前版本行为，提示文案保留。

## 8. 显示名与头像统一解析（前后端一致）

### 8.1 解析优先级

新建共享逻辑（后端 `dispatcher/core/agent-display.ts` 导出纯函数 `resolveAgentDisplayMeta`，前端 `web/src/lib/agent-display.ts` 同名规则并单测）：
- `nickname`（非空 trim 后）最优先。
- 未设 `nickname` 时回退：
  - `general-assistant`：保持默认文案（zh 下“通用助手”/ compact，长标题可沿用现有或统一为“通用助手”，此处统一默认 `nickname` 缺省展示为「通用助手」与英文 `General Assistant`，消除现有多处硬编码不一致）；
  - `ops-assistant`：默认「运维管家」（若原描述不同，保持现状文案 `KDK 网络运维管家…` 过长，compact 取默认短名；推荐后端在 `computeBaseSystemDefinition` 给 `ops-assistant` 设默认 `description` 不变但 `display_name` 回退取 `agentDisplayName` 规则——为减少文案争议，规则定为：**未设 nickname 时沿用现有 `agentDisplayName` 逻辑结果**（即 assistant 取 `description`、其余取 `name || id`），仅当 `description` 为空才取 `id`；前端 compact 标签则取 `nickname || (description 短文本 ≤16 字 ? description : id)` 逻辑会导致树与头部不一致，故**统一 compact 与完整 label 都用同一个 `display_name`**，不再单独搞一套 `name<=16` 的 compact 分支，仅 CSS 省略号截断视觉宽度）。
  - 总结为唯一公式：
    `display_name = nickname?.trim() || (chat_exposure === 'assistant' && description?.trim() ? description.trim() : (existingBuiltinNameOrId))`
    其中 `existingBuiltinNameOrId`：对 `general-assistant` 为 `'通用助手'`（zh）/`'General Assistant'`（en 由前端按语言显示，后端给稳定默认 `'通用助手'`）、`ops-assistant` 为 `'运维助手'` 还是沿用 description？——**定稿为简单确定规则**：后端 `display_name = nickname || (chat_exposure === 'assistant' ? (description || id) : id)`；前端现有特判 `general-assistant` 在**未设置 nickname** 时保持用户已习惯的“通用助手”，一旦用户给 `general-assistant` 设置了 `nickname`，所有位置立即显示该昵称（覆盖旧的 `general-assistant` 硬编码）。这条规则简单、确定、向后兼容且满足个性化。
- `avatar` 回退：显式 `avatar` → `general-assistant` 默认 `✦` → `ops-assistant` 默认 `🛡` → 其余默认 `🤖`。

### 8.2 消费位置改造

1. 新建前端组件 `web/src/components/AgentAvatar.tsx`：根据 `avatar` 字符串渲染 Emoji 文本 / 预设内联 SVG / `<img>` URL（失败回退默认 emoji），统一尺寸（sm 20px 气泡、md 28px 树、lg 36px 头部）。
2. `domain-normalizers.ts`：`chatAgentLabel` / `chatAgentCompactLabel` / `agentDisplayName` 统一走 `agent.display_name || agent.name || ...` 公式，移除 `chatAgentLabel` 对 `general-assistant` 无视 nickname 的硬编码。
3. `chat-tree-model.ts`：搜索 haystack 加入 `nickname` 与 `display_name`。
4. `AgentChatTree.tsx` 与 `AgentChatHeader.tsx`：替换硬编码 `agentIcon()`，使用 `AgentAvatar`。
5. 群成员默认 label：
   - 前端拉群弹窗（`CreateGroupModal.tsx` / 群成员管理）添加 Agent 成员时默认 `label` 填 `display_name`（用户仍可自定义群内称谓，团队 `member.label` 属于群内称谓快照，设计如此）。
   - `agent-team-service.ts` `ensureGroupFromTeam` / 默认成员生成处把 `m.label || ...` 回退改为优先 Agent `display_name`。
6. 单聊消息 `senderLabel` 与气泡：
   - 后端 `agent-team-service.ts` 写入 assistant 消息（含 pending 消息 line 1482、正常完成 line 1611、ops-assistant 转交 line 1633）时，`senderLabel` 写目标 Agent 的 `display_name`，并在 `metadata` 中写入 `agentId` 与 `senderAvatar`（快照头像值）。
   - `team-repository.ts` 若对 `metadata` 透传无需改 schema（核实 metadata JSON 字段可直接存 `senderAvatar` 与 `agentId`）。
   - 前端 `ConversationStage.tsx`：
     - assistant 气泡 meta 行在昵称前渲染 `<AgentAvatar>`（尺寸 sm）；头像来源优先级：`m.metadata?.senderAvatar` → 按 `m.metadata?.agentId || m.targetId` 在当前 `agents` 列表中查到的最新 `avatar`（也可优先当前 Agent 最新头像使换头像后历史也刷新，昵称同理：若历史 `senderLabel` 等于 `targetId` 或匹配该 Agent 的旧默认名，则显示当前 `display_name`；若用户手动改过气泡 label 或无匹配则保留 `senderLabel`）。为简单一致：**有 `agentId`（或 `targetKind==='agent'` 的 `targetId`）且能在 agents 中查到时，单聊气泡优先显示该 Agent 当前 `display_name` 与当前 `avatar`**；群聊气泡保留 `member.label` 与群内颜色点，但 `agentId` 可解析到 Agent 时头像使用该 Agent 最新头像（未传 `agentId` 时用成员 `agentId` metadata）。

## 9. 前端配置表单重构（UI 结构）

复用位置：`AgentConfigForm.tsx` 共有 **3 个使用方**——聊天 `QuickAgentModal`、Agent 工作台 `AssistantsPanel`（`mode="assistant"`）、以及 `SubagentsPanel.tsx:174`（`mode="subagent"`）。三者都切到新 Tab 结构。
- `AgentConfigForm` 新增可选 prop `defaultTab?: 'persona' | 'basic'`，缺省规则：`mode === 'assistant'` 默认 `'persona'`（人设与能力），`mode === 'subagent'` 默认 `'basic'`（基础配置，因为子 Agent 无独立单聊界面，用户首要改的是执行配置）。
- `PersonaConfigSection` 接收 `mode` prop：子 Agent 模式下同样显示昵称、头像、Soul、技能、个人工具（昵称/头像用于子 Agent 列表、群成员和委派展示），仅顶部预览卡标题改为「身份预览（用于子 Agent 列表与群成员展示）」，不显示“单聊气泡”字样，也不显示仅助手适用的委派说明。
- 所有 Tab 共享同一个草稿 state（`AgentFormSubmitValues` 扩展），切换 Tab 不丢草稿（现有 `versionsEverOpened` keep-alive 机制保留）：

为降低用户理解成本并契合 PATCH 接口，采用**每个可编辑 Tab 底部各自保存按钮 + 顶部草稿状态提示**：
- Tab 1：**人设与能力**（`PersonaConfigSection`，从 `AgentConfigForm` 拆出独立文件）
  - 身份卡片实时预览（左侧大号头像 + 昵称 + `description` 职责简介预览，旁边放一个模拟对话气泡示意头像与名字效果）。
  - 头像：Emoji 快捷选择 + 预设头像网格（点击填入 `preset:xxx`）+ 自定义 Emoji/URL 输入框。
  - 昵称：`nickname`（0–32 字，留空回退提示）、职责简介：`description`（说明“描述 Agent 擅长做什么，不再作为昵称”）。
  - Soul：标签明确“Soul 人格指令”，右侧徽标显示当前来源（`个人自定义` / `继承 Role SOUL` / `系统默认`），按钮「从当前 Role SOUL 导入」「清空恢复继承」，textarea + 字数统计。
  - 语气与表达补充：`persona_overlay`（说明“在 Soul 之上补充口吻、风格或特别要求，≤2000 字；不会扩大权限”）、`reasoning_style`、`focus_bias`（逗号/标签输入）。
  - 个人技能 `skills`：支持按名称/ID 搜索过滤的多选列表（解决技能变多后满屏 checkbox 难找问题）、已选 chips、显示每个技能的 `required_tools` 依赖，「新建/管理 Skill」按钮保留。
  - 个人工具：
    - 内置工具：`tools` 选择器（三态或简化：默认“跟随 Role 默认工具集”，点击“自定义工具”后展示分组 checkbox 树——文件读取、写入编辑、办公文档、Role 特有工具；写工具按 `permission_profile`/`data_policy` 自动置灰并给原因；保存显式 `tools` 数组，切回默认则传 `tools: null`）。若选中的 Skill 需要某工具而未勾选，保存前本地即时红字提示，不自动偷偷勾选。
    - MCP 工具：保留 `inherit / custom / none` 三态；`custom` 模式提供「从服务器拉取工具」按钮（调用已有 `POST /api/mcp-servers/:id/test` 返回的工具列表做勾选，支持全选 `*`）并保留手动输入兜底；显示 Role 上限交集提示与 `data_policy` 冲突红字。
  - 最终生效预览卡：读取 `initial.effective`（编辑已保存值）并在草稿变更时本地即时预览工具/Soul 差异，保存成功后刷新预览；下方「记忆命名空间与记忆管理」入口改为一个按钮（打开现有 memory modal），不再在表单内嵌整块 `MemoryPanel`。
- Tab 2：**基础配置**（`BasicConfigSection`）
  - ID（只读提示）、启用开关、`chat_exposure`（系统助手锁定）、绑定 Role（系统助手锁定）、权限档位 + 摘要、数据与外网策略 + network_scope。
  - 模型与执行：`model_backend`/`model_id`、`model_tier`、`max_turns`、`preferred_worker`。
  - 协作与治理边界：委派开关、`subagent_policy`、子 Agent 白名单、`allowed_workflows`、兼容性 `compatibility`、记忆命名空间 `memory_namespace` 文本设置。
  - `owner` / `version` 作为只读治理信息展示（不再让普通编辑者误改版本号触发覆盖；需要新版本去「版本治理」Tab 注册）。`local_registry` 基础配置保存仍走 `PUT`，把当前表单合并后的完整人设字段一并传入以免清空人设（因为 `upsertAgent` 对未传 `persona_overlay` 等会沿用 `activeExisting`，但 `skills`/`mcp_tools` 表单若传空数组会覆盖，因此 `formValuesToUpsertBody` 必须只在对应 Tab 显式编辑时提交人设键——拆分 payload 构造函数为 `basicFormValuesToUpsertBody` 与 `personaFormValuesToPatchBody`，**基础保存 body 绝不带 `soul/skills/mcp_tools/tools` 等人设键**，后端 `upsertAgent` 对 `undefined` 已自动保留 `activeExisting` 原值，验证 `skills: undefined` 在 line 1109 分支为 `activeExisting?.skills`，安全；而 `soul` 未传时 `soulRaw = activeExisting?.soul` 也安全，注意当前 `formValuesToUpsertBody` 在 `isEdit` 时总发 `soul:null` 会误清 soul，必须拆分后修掉这个隐患）。
  - 注意：系统/builtin Agent 的 `PUT` 也是 overlay patch（`dispatcher.upsertAgent` 仅把 `input[key] !== undefined` 放进 patch），所以基础 PUT 不带人设键同样不会清空 overlay 人设，行为一致。
  - 基础配置 body 同样**不发送 `description`**（`description` 唯一编辑入口在「人设与能力」Tab，避免两个 Tab 都能改同一字段产生保存覆盖歧义；`basicValuesToUpsertBody` 生成 body 时从 `initial.description` 原值透传或不传 `description` 键——后端 `upsertAgent` 对 `description === undefined` 在 local 分支会回退 `activeExisting?.description ?? ""`（安全），在 overlay 分支因 `undefined` 跳过（安全），故直接省略 `description` 键即可）。
- Tab 3：**版本治理**：保留 `AgentVersionPanel` 原功能（非系统 overlay 且非 builtin/role 时可用），`buildRegisterVersionPayload` 同步支持 `tools` 字段，避免注册新版本时丢失 `tools` 或把 persona Tab 的草稿误合并。

文件结构建议：
- 新增 `web/src/features/agents/PersonaConfigSection.tsx`
- 新增 `web/src/features/agents/BasicConfigSection.tsx`
- `AgentConfigForm.tsx` 保留外层容器、草稿 state、Tab 切换、Modal 管理（SkillEditorModal / McpServerFormModal / 记忆 modal）与保存分发，控制在 ~250 行内。
- `agent-form-payload.ts` 拆出 `basicValuesToUpsertBody` 与 `personaValuesToPatchBody`，保留 `formValuesToUpsertBody` 兼容旧测试引用（内部改为组合两者或标 deprecated 并迁移测试）。

## 10. 安全与权限边界核对

- 昵称/头像字段进入 prompt 时的风险：`nickname` 只进 `## Agent Profile: <display>` 一行文本（转义换行，schema 限制单行无控制字符），头像不进 prompt。
- `soul` 自定义覆盖 Role SOUL 的既有行为保留，但 Role 的权限校验、沙箱、工具白名单、MCP `data_policy` 检查仍在 `policy` / `mcpPool.assertRoleBindingsAllowed` / 工具拦截层独立强制执行，Soul 文本本身不构成提权。
- `avatar` URL 前端渲染仅 `<img src>`，不使用 `dangerouslySetInnerHTML`；预设图标为前端硬编码 SVG 组件映射，不渲染用户传入的 SVG 字符串（防 XSS）。
- `PATCH /persona` 复用现有 Dashboard API 认证中间件（与 PUT 同级路由，确认 `auth.ts` 没有只放行特定 method 的规则——实现时需检查 `dispatcher/web/auth.ts` 对 `/api/agents/` 的 method/path 匹配是否默认覆盖 PATCH，若仅列 PUT/POST 需把 PATCH 加入受保护写方法）。

## 11. 测试与验收计划

### 单元测试（后端）
1. `AgentOverlay` / `AgentDefinition` schema：`nickname`/`avatar`/`tools` 合法与非法值（长度、换行 emoji 数、未知工具名格式、allow 上限）。
2. 身份覆盖隔离：给 `local_registry` Agent 仅设置 nickname/avatar → release `version`、原 `soul`、`rollout` 完全不变，`has_local_override` 仍为 false，`independent` 分支不变；给 `builtin:xxx` 设 nickname → `hasLocalOverride` 仍 false。
3. 名称解析：`nickname` → 回退规则优先级；`general-assistant` 未设 nickname 默认「通用助手」、设昵称后 `display_name`/`name` 均为昵称。
4. 运行时工具与技能：`tools` 显式子集生效；超上限 `tools` 拒绝；写工具在 `read_only` profile / `permission_tier: read` 下被拦截或拒绝；Skill `required_tools` 不在 `tools` 内时严格预检报错且不隐式扩权；`tools: undefined` 的存量配置运行时结果与改造前一致。
5. `updatePersonaDefinition` / `PATCH /persona`：原子性（不合法 tools 时 nickname 也不会被写入）、local release 更新保留 rollout 与其他字段、overlay 更新合并。
6. 远端载荷构造：`soul` 非空时 `remotePayload.task` 包含自定义 Soul 块；`soul` 为空时不重复注入 Role SOUL。

### 单元测试（前端）
- `agent-display` / `domain-normalizers`：树 label 与 header label 同源一致；昵称优先；头像回退。
- `personaValuesToPatchBody` / `basicValuesToUpsertBody`：基础 body 不含人设键、人设 body 三态（`tools: null` / `[]` / 数组，`mcp_tools` 三态）正确。
- `version-governance-model`：`tools` 进入注册新版本 payload。

### 集成与端到端验证
- `npm run typecheck`、`npm run build`、`node --test ...`（运行相关 unit/integration 测试文件，必要时全量 `npm test`）。
- 重启本机 `kdk web` 与 `com.kestreldock.serve`，用浏览器/API 实测：
  1. 新建 Agent → 在人设 Tab 设置昵称「小 K」与预设头像 → 左侧树、聊天头部、发送消息后的气泡三处同步显示「小 K」与头像，且 `agents.yaml` release 版本与 `agent-overlays.yaml` 内容符合预期。
  2. 改昵称后群聊成员与单聊历史气泡标签符合设计规则。
  3. 选一个需要未勾选工具的 Skill → 保存被明确拦截且提示缺哪个工具；勾选对应工具后保存成功。
  4. `read_only` 权限档位下 `write/edit` 置灰，保存不会带入。
  5. 原有 `kimi_code_assistant` 不做任何编辑直接对话，行为与升级前一致。

## 12. 设计评审后敲定的默认决策汇总（供确认）

以下为设计作者在 builder-check 后自行敲定的实现取舍（无需用户额外回答，但审阅时可纠正）：
1. `strictCapabilityCeiling` 默认 `false` 严格保留 legacy 运行时分支；`true` 仅用于保存预检，且未在本次 patch 中改动的历史超上限 `mcp_tools` 只产生 warning 不阻塞保存。
2. `description` 唯一编辑入口在「人设与能力」Tab，走 `PATCH /persona`；基础配置保存省略 `description` 键。
3. `SubagentsPanel` 同步纳入新表单结构，子 Agent 默认 Tab 为「基础配置」，人设 Tab 对子 Agent 同样开放昵称/头像。
4. 昵称/头像 overlay 不计入 `hasLocalOverride`（含 `general-assistant`/`ops-assistant` 分支）；`getAgentConfigView` 显式返回原始 `tools` 字段以区分三态。

## 13. 留给实现者的细节（Builder discretion）

- 预设头像具体 12–16 个 SVG/Emoji 图案与命名。
- `AgentAvatar` 具体 CSS 类名与像素微调（遵循现有 `shell.css` 变量体系）。
- 内置工具在 `allowedBuiltinPool` 中分组标签的中英文案（功能分组逻辑按工具名前缀/固定映射表即可）。
- 若 `resolveSkillsIndependent` 无其他调用方可保留并标注不再由 runtime 主路径调用，或内部改为非扩权逻辑；不得破坏公开导出导致外部编译失败。
