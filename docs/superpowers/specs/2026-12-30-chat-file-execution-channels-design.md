# 旺财文件生成任务的“固定执行通道 + 用户单选”设计

日期：2026-12-30
状态：待评审

## 1. 背景与目标

事件复盘（`run_my9hmlm1_7a423900` / 子任务 `run_my9hn19u_fb5dea33` / 汇总 `run_my9hn2nv_79549cd7`）确认的根因：

1. 旺财（`general-assistant`，本地 `Qwen4-35B-A3B-Uncensored-MLX-AD-8bit`）要生成 HTML 文件时调用 `delegate_subtask`，把需求写进 `task`，只给 `tool_runner` 传了 `inputs.tool="fs_write"` 和 `tool_args={path}`，漏了 `content`。
2. `tool_runner` 是零模型确定性执行器（`adapter: tool_worker`），不会读 `task` 写代码；`fs_write` 因缺少字符串 `content` 在 1ms 内报错（`dispatcher/adapters/tool-worker.ts:1190`）。
3. 平台放大问题：
   - `delegate_subtask` 的 `inputs` schema 与描述未说明 `tool_runner` 不读 `task`，也未列出 `fs_write` 必填 `content`；
   - 提案入库前不校验 `tool_args` 完整性，坏提案直接进入用户确认卡片；
   - 参数缺失被归为 `worker_error` 且 `idempotent_transient_failure`，用同样坏参数多跑了一次才失败；
   - 子代理失败后汇总阶段禁用委派（`buildSubagentSynthesisPrompt`），旺财改用 `office_create_docx` 把 HTML 装进 `.docx` 交付，并在 `read`/`office_read` 回读失败的情况下声称“内容已验证生成成功”；
   - 旺财默认人设（`dispatcher/core/agent-effective-config.ts:52` 和本机 `~/.kestreldock/agent-overlays.yaml`）只点名了 `builtin:general/tool_runner` 完整 ID，coding 角色只给了泛称；候选 `kimi_code_chat` 描述为“对话专用角色”且当前角色配置为只读（`write_access: none` → ACP `plan` 模式）。

目标：

- 旺财用**它最容易识别的方式**表达“生成文件”意图：调用专用扁平工具 `propose_file_write`，顶层必填 `path` 和完整 `content`（或给 Kimi Code 通道的需求简报），不拼嵌套 `tool_args`。
- 系统预置固定执行通道并负责组装、校验执行参数；用户在聊天内单选卡片中选**一种**执行方式后才开始执行。
- 彻底消除坏参数提案入卡、确定性参数错误空转重试、以及补救阶段产出 `.docx` 或虚报“已验证”的行为。

非目标：

- ~~不改动现有 `kimi_code_chat` 只读对话角色的权限边界~~（已于 2026-12-30 按用户后续决定取代：`kimi_code_chat` 角色已删除，`kimi_code_assistant` 已改绑到可读写且通用化的 `general/kimi_code_writer`，只保留这一个 Kimi 角色）。
- 不改变 `delegate_subtask` 处理非文件类委派（如只读检索、运维查询）的并行多选模型。
- 不强制所有任务都必须询问；只有命中本设计的“生成/写入工作区文件”工具入口才进入单选卡片（用户也可在卡片上选“旺财直接处理”或“取消”）。

## 2. 已确认的硬约束（代码核实）

- 现有 `subagent_proposals` 决策 API 已支持 `decision: 'approve' | 'inline' | 'cancel'` 和 `selectedItemIds`；`executeApproved` 只执行 `selectedItemIds` 命中的 item（`subagent-proposal-service.ts:309-312`），随后运行汇总并把助手消息写回聊天线程。`inline` 已支持“不启动子代理、旺财直接完成”。
- 现有 `SubagentProposalCard` 是**复选框多选并行执行**（含“批准并启动 / 批准，本会话同类免问 / 不用子代理直接做 / 取消”）。单选模式必须去掉复选多跑路径（尤其不能沿用按 `checkedIds` 全量提交的“本会话免问”按钮）。
- 内置角色里目前只有 `general/tool_runner` 是 `write_access: workspace_direct`；`coding/writer` 是 `isolated_worktree`，会执行 `git worktree add`（`dispatcher/platforms/generic.ts:198-205`），在非 git 聊天工作区直接失败。
- `cli_worker` 对 `protocol: acp` 的 worker 走 ACP 子进程，且当 `role.write_access !== 'none'` 且 `permission_tier !== 'read'` 时把会话切为 `auto` 模式（`dispatcher/adapters/cli-worker.ts:523-524, 716`）。本机 `kimi` 可执行文件存在（`~/.kimi-code/bin/kimi`），`workers.yaml` 中 `kimi_code` 已启用且 `protocol: acp`。
- `tool-worker.ts` 已导入 `PolicyViolationError`；`task-execution-engine.ts:3222` 将 `PolicyViolationError` 映射为 `policyViolation: true`，`task-recovery.ts:48-50` 对此直接 `fail`、不重试。
- 新增内置角色涉及角色权限矩阵测试 `tests/role-policy/policy.test.ts`，实现后必须跑通（含内置角色加载空用户覆盖目录的约束）。

## 3. 备选方案与选择（已在对话中确认）

1. **固定通道单选卡片（已选）**：后端预置执行通道并组装参数，旺财只通过结构化工具提供文件路径/内容/简报，卡片单选一个通道执行。最可靠，不依赖旺财现场拼 `tool_args`。
2. 旺财一次提 2–3 个完整方案再单选：方案灵活，但仍依赖模型一次写对多份参数。未选。
3. 仅在现有卡片上增加切换按钮：改动小，但主方案仍可能先变成残缺提案。未选。

通道集合也已确认：**直接写入 + Kimi Code 写入 + 条件工程流**，保留“直接处理”和“取消”。

## 4. 旺财可识别的正确方式：新工具 `propose_file_write`

### 4.1 暴露条件与 Schema

在 `dispatcher/adapters/generic-agent.ts` 中，与 `delegate_subtask` 相同的 `ctx.delegation` 可用且 `mode === 'subagents_only'` 条件下注册该协作工具（普通只读无委派入口不暴露，避免 `allowed_tools_widened` 误报）：

- `name`: `propose_file_write`
- `description`（明确写给模型）：
  - 当用户要求在工作区创建/生成代码、HTML、脚本、配置等文件时，**必须优先调用本工具**，不要用 `delegate_subtask` 给 `tool_runner` 传残缺 `tool_args`。
  - 本工具只生成“执行方式选择卡片”，不会在用户选择前写文件。
  - 若选择直接写入通道，使用模型提供的完整 `content`；若选 Kimi Code 通道，由 Kimi Code 依据 `brief` 自主编写并落盘。
- `parameters`（`additionalProperties: false`）：
  - `path`: `string`，必填。工作区内相对路径，如 `pelican-biking.html`；禁止绝对路径和 `..` 路径段。
  - `content`: `string`，必填，`minLength: 1`。要写入的**完整文件源码**（例如以 `</html>` 结尾的完整 HTML），不得只写大纲或省略号占位。
  - `brief`: `string`，必填（或限制 1–500 字）。向用户展示的简短方案说明，同时作为 Kimi Code 通道的任务要求补充。
- 调用参数处理（`generic-agent.ts` 工具分发处）：仅当后端校验通过并创建提案后计入 `delegationsUsedInRun`；参数校验失败立即把 `{ ok: false, errorCode: 'invalid_file_request', errorMessage }` 作为工具结果返回给模型，让模型在当前回合内自我修正重试，不创建提案、不弹卡片。

### 4.2 后端通道组装与校验

在 `createRuntimeDelegationHook`（`dispatcher/core/dispatcher/delegation-runtime.ts`）所在模块新增 `proposeFileWrite` 方法（或独立 helper 模块 `dispatcher/core/file-write-channels.ts`，由 hook 调用，保持职责清晰），并向 hook 参数补充 `workspaceWorkdir: string | null`（从 `task-execution-engine.ts` 现有的 `workspace?.workdir ?? request.inputs?.workspace` 传入）和 `isGitWorkTree?: (dir: string) => boolean`（默认实现用向上查找 `.git` 目录或文件判断，同步、无 shell 开销，便于单测注入）。

入参校验（后端二次硬校验，不信任模型/前端）：
- `path` trim 后非空、长度 ≤ 240、非绝对路径、不含 `..` 段与 `\0`；
- `content` 为非空字符串且 `content.trim().length > 0`、字节数 ≤ 512 KB；
- `brief` 非空、截断至 500 字。

通道列表（后端生成 `SubagentProposalItem`，均写入可选字段 `channelId`）：

1. `direct_write`（恒可用，默认单选项）
   - `role: 'general/tool_runner'`，`agentId: 'builtin:general/tool_runner'`
   - `label: '直接写入（旺财已生成完整内容，秒级落盘）'`
   - `task`: `写入文件 ${path}（由旺财预先生成完整内容，共 ${bytes} 字节）`
   - **`content` 原文走私有暂存文件，不进 `items_json`（关键防改写设计）**：
     - 原因核实：`subagent-proposal-repository.ts:148` 对 `items_json` 做 `redactSensitiveJson`，且每次更新进度重持久化都会再做一次；`artifact-store.ts:432-437` 对文本 artifact 也会脱敏。若把源码放进 `item.inputs.tool_args.content` 持久化，代码里任何类似 `token: "..."`、`sk-...`、`password` 的字符串都会在落盘前被改写成 `[REDACTED]`，破坏用户文件。
     - 同时核实：`task-execution-engine.ts` 的 `executeTaskLifecycle` 使用内存中的原始 `request` 传给 worker（`task-execution-engine.ts:2155, 2592`），只有 `task-repository.ts:104-105` 写 DB/`request.json` 镜像时脱敏。因此只要在 `runItem` 派发时把原文放进内存 `inputs` 即可原样写盘。
     - 实现：提案创建时把 `content` 用 `fs.writeFile` 写入私有暂存目录 `~/.kestreldock/proposal-staging/<proposalId>-<itemId>.tmp`（目录 `mode: 0o700` 递归创建，文件 `mode: 0o600`）。
     - item 上只保存 `inputs: { tool: 'fs_write', tool_args: { path } }`（不含 `content`）以及元数据字段 `fileContentRef: { stagedPath, sha256, bytes, preview }`（`preview` 仅取前 240 字供 UI 展示，允许被脱敏器打码）。
     - `subagent-proposal-service.ts` 的 `runItem` 在派发 `direct_write` 前，读取 `stagedPath` 原文并用 `sha256` 字段校验完整性（不匹配则抛错拒绝执行），将原文以内存 `inputs.tool_args.content` 传入 `dispatchTask`。子任务结束（含失败/异常）后在 `finally` 中 best-effort 删除对应暂存文件；卡片取消或失败清理时同样清理暂存文件。

2. `kimi_code_write`（条件可用：父级 `dataPolicy !== 'local_only'`、新角色 `general/kimi_code_writer` 已启用）
   - `role: 'general/kimi_code_writer'`，`agentId: null`（`subagent-proposal-service.ts` 的 `runItem` 在 `agentId` 为空时按纯 `role` 派发；实施时用测试确认该路径）
   - `label: 'Kimi Code 自主编写并写入（云端订阅模型）'`
   - `task`: 自包含任务说明——原始用户请求（截断）+ `brief` + 明确目标相对路径 `path`，要求**使用文件工具在 workspace 当前目录真实写入 `${path}`**、写后自行检查文件非空且结构完整（如 HTML 以 `</html>` 结尾）、在回复中报告相对路径与字节数，**禁止只在回复里贴代码而不写盘**。
   - 不传 `inputs.tool`。

3. `worktree_writer`（条件可用：仅当 `workspaceWorkdir` 位于 git 工作树内）
   - `role: 'coding/writer'`，`agentId: 'builtin:coding/writer'`
   - `label: '工程模式（coding/writer 隔离 worktree + 审批合并）'`
   - `task`: 面向代码工程角色的完整需求简报（原始请求 + `brief` + 目标文件 `${path}`，说明由其自行编写完整实现）。
   - 卡片说明文案明确提示：在隔离 git worktree 中修改，需后续审批合并才会进入源目录，不直接改动当前聊天目录文件。
   - 非 git 聊天工作区**不展示**该选项；若外部伪造请求选中非可用通道对应的 item，后端在批准时也拒绝（`subagent_proposals` 创建时只写入实际可用通道，批准时只允许选卡片已有 item）。

提案记录字段：
- `subagent_proposals` 表新增列 `selection_mode TEXT NOT NULL DEFAULT 'multi'`（沿用 `schema.ts:882` `PRAGMA table_info` 检查后 `ALTER TABLE` 的迁移模式）；`SubagentProposalRecord` / `SubagentProposalRepository` 同步支持 `selectionMode: 'multi' | 'single'`。
- `SubagentProposalItem` 新增可选字段 `channelId?: 'direct_write' | 'kimi_code_write' | 'worktree_writer'` 与 `fileContentRef?: { stagedPath: string; sha256: string; bytes: number; preview: string }`（存于 `items_json`，无需额外列）。
  - **注意 `normalizeItems` 白名单陷阱**：`subagent-proposal-repository.ts:49-74` 每次读库/写库都会按固定字段重建 item，必须把 `channelId` 和 `fileContentRef` 显式加入 `normalizeItems`（`stagedPath` 为纯路径字符串不会被脱敏器改写），否则首次进度更新后字段被静默剥离，`direct_write` 就找不到源码。
- 禁止单选提案被“同 run 待审批提案合并”串单：
  - `task-execution-engine.ts:2516-2521` 的 `createProposal` 目前会把同一 `parentRunId` 的新 item 追加到任意 `pending` 提案（`appendItemsToPendingSubagentProposal`）。给 hook 的 `createProposal` 入参增加可选 `selectionMode`：仅当 `selectionMode !== 'single'` 且已存在 `pending` 提案本身也是 `selectionMode === 'multi'` 时才走追加合并；单选提案**每次单独新建一行**。
  - 数据库层双保险：`appendItemsToPendingSubagentProposal` 的 `UPDATE ... WHERE` 条件加 `AND selection_mode = 'multi'`，原子杜绝把普通委派 item 或第二个文件通道混进单选卡片。
- 单选提案通过上述 `createProposal` 创建：`selectionMode: 'single'`，`policy: subagentPolicy`（显式要求用户选择通道，即使用户默认 `auto_review` 也不会跳过卡片——`propose_file_write` 的设计目的就是交用户选择，因此它**始终走提案路径**，不执行 `shouldAutoExecuteUnderPolicy` 自动直跑）。
- 工具返回给旺财：`{ ok: true, decision: 'proposed', proposalId, status: 'awaiting_user_confirmation' }`，旺财沿用现有汇总回复告知用户在卡片中选择。

批准守卫（`subagent-proposal-service.ts` 与对应 Web 路由 `dispatcher/web/routes/teams.ts`）：
- 对 `selectionMode === 'single'` 且 `decision === 'approve'` 的请求，后端要求 `selectedItemIds` 恰好包含 **1 个**属于该提案的 item，否则返回 400（防止前端或 API 调用方一次勾选多个通道并行跑）。
- 决策仍为现有 `'approve' | 'inline' | 'cancel'`，无需新增数据库枚举值。

## 5. 新内置角色 `general/kimi_code_writer`

新增目录 `roles/general/kimi_code_writer/`（`role.yaml` + `SOUL.md`）：
- `name: kimi_code_writer`
- `description: "Kimi Code ACP coding subagent that writes and verifies real files directly in the workspace (uses Kimi cloud subscription inference, cloud_allowed). Prefer for autonomous code/HTML authoring when user chooses Kimi Code."`（这段描述同时改善 `delegate_subtask` 候选池可读性）
- `enabled: true`，`adapter: cli_worker`，`worker_id: kimi_code`，`allowed_workers: [kimi_code]`，`default_worker: kimi_code`
- `capability: coding_deep`，`data_policy: cloud_allowed`，`soul: SOUL.md`，`skill_mode: explicit_only`，`skills: []`，`tools: []`
- `sandbox_profile: worktree_rw_no_net`，`write_access: workspace_direct`，`permission_tier: execute`
- `allow_nested_subagents: false`，`idempotent: false`，`max_retries: 0`，`timeout_seconds: 600`，`max_turns: 4`
- `result_schema: schemas/generic-report.json`

`SOUL.md` 核心要求（中文或中英一致）：
- 当前工作目录即目标工作区；必须调用自身文件写入/编辑工具把完整文件写到指定相对路径，不要只在最终文本里输出代码块。
- 写完后用读取或状态命令确认文件真实存在、非空、包含完整结尾标记；在最终回复给出相对路径、字节数和实际检查结果。
- 不读取/外传工作区无关敏感文件。

权限矩阵合规：按 `tests/role-policy/policy.test.ts` 和 `docs/dev/roadmap.md:104-106` 的要求补齐/通过内置角色矩阵测试（空用户覆盖目录加载内置 registry）。另外 `docs/dev/roadmap.md:104` 目前把原生 `cloud_allowed` 写成仅保留给已文档化的集成（如 Google Workspace assistant）：本次新增 `general/kimi_code_writer`（基于既有 `kimi_code` 自带订阅推理 worker 的可写编码角色，用户在卡片上显式选择后才会运行）属于**已确认的产品决策**，实现时同步更新 `docs/dev/roadmap.md` 该段文字，将其列为文档化的集成例外，使代码与开发规范一致。若矩阵对 `workspace_direct` + `cli_worker` 有固定约束，以实现时测试结果为准微调 `sandbox_profile` / `tools` 声明并记录在本设计修订中。

同时更新 `roles/general/tool_runner/role.yaml` 的 `description`：明确它是 zero-model 执行器，只执行 `inputs.tool` + `inputs.tool_args`，不读 `task` 编写代码，`fs_write` 必须提供 `tool_args.content`。

## 6. 参数预校验与禁止空参数重试

新建共享校验器 `dispatcher/core/tool-args-validation.ts`：
- `validateToolWorkerToolArgs(tool: string, toolArgs: unknown): string | null`（返回错误说明或 `null` 表示通过）。
- 覆盖与 `tool-worker.ts` 执行函数一致的必填检查，首期至少覆盖：`fs_write`（`path` 非空 + `typeof content === 'string'`）、`fs_edit`（按 `runFsEdit` 现有检查参数名）、`fs_mkdir`（`path`）、`fs_read`（`path`）、`shell_exec`（`command` 非空）、`rg_search`（`pattern` 非空）。

三层应用：
1. **旺财调用前自纠**：`delegation-runtime.ts` 的 `delegateSubtask` 在 `childRole.adapter === 'tool_worker'` 且组装完 `effectiveInputs` 后调用校验器；失败则返回 `{ ok: false, decision: 'denied', errorCode: 'invalid_tool_args', errorMessage: '<具体缺失字段>。tool_runner 不读取 task 生成参数，请直接在 inputs.tool_args 中提供完整参数；创建新文件请改用 propose_file_write。' }`，不创建提案、不启动子任务。
2. **直接 dispatch 兜底不重试**：`tool-worker.ts` 中 `runFsWrite`、`runFsEdit` 等参数校验失败改抛 `PolicyViolationError('invalid_request', <原错误信息>)`。这样外部直接 `dispatch_task` 漏传参数时，`policyViolation: true` → 立即失败、不重试，且 `errorMessage` 保留原明确原因。
3. **工具 schema 提示**：`generic-agent.ts` 中 `delegate_subtask` 的 `inputs` 描述补充：`tool_runner is a zero-model executor (never reads task to write code); fs_write requires inputs.tool_args={path, content}. For creating/generating files with user channel selection, use propose_file_write instead.`

## 7. 人设与候选描述更新

- 代码默认人设 `dispatcher/core/agent-effective-config.ts:52` 中“工具诚实与执行委派”条目改为清晰分工：
  - 创建/生成文件（HTML、脚本、代码文件等）→ 调用 `propose_file_write`，在顶层 `path`、`content`、`brief` 中提供完整内容与说明，由用户选择执行方式；
  - 执行 shell 命令或运行确定性本地工具 → `delegate_subtask` 委派 `builtin:general/tool_runner`，且必须在 `inputs.tool` 和 `inputs.tool_args` 传齐该工具全部参数（`tool_runner` 不会读 `task` 自动写代码）；
  - 只读检索、代码审查或纯问答 → 按现有方式回答或委派只读子代理。
- 本机配置 `~/.kestreldock/agent-overlays.yaml` 中 `general-assistant` 的 `soul` 同步替换该条目（这是用户当前实际生效的人设，必须同步改，否则重启后旧人设仍把模型引向 `tool_runner`）。修改前保留原文件备份或确保仅替换对应段落。
- 本机 `~/.kestreldock/roles/general/kimi_code_chat/role.yaml` 属于用户自定义角色，不改它的权限；可在描述中标注“只读对话”，避免与新增的 `general/kimi_code_writer` 混淆（若 role 覆盖机制以用户目录为准，确认新内置角色 `general/kimi_code_writer` 不被用户目录遮蔽——它名字不同，天然不冲突）。

## 8. 前端单选卡片

修改 `web/src/lib/api.ts`、`web/src/features/chat/SubagentProposalCard.tsx`（必要时 `web/src/lib/subagent-cards.ts`）：

- `SubagentProposalView` 增加 `selectionMode: 'multi' | 'single'`，`items` 增加 `channelId`；后端 `subagent-proposal-service.ts` 的 view 映射与 `teams.ts` 查询接口一并返回。
- 当 `proposal.selectionMode === 'single'` 且 `status === 'pending'`：
  - 标题改为“选择文件生成/执行方式”。
  - 用 **radio 单选**替代多选 checkbox，默认选中第一项（后端保证 `direct_write` 排在第一项）。每个选项显示：通道标题、适用标签（`本地 · 零模型秒级` / `云端 · Kimi 订阅推理` / `本地 · worktree 工程流`）、目标相对路径、`brief` 摘要、可展开查看源码/任务详情（源码预览限制高度，不整屏铺开）。
  - 主按钮：“按所选方式执行” → 调现有 `onDecide(proposal.proposalId, 'approve', [selectedItemId])`。
  - 次要按钮：保留 `inline` 与 `cancel`，但把单选模式下的 `inline` 按钮文案改为 **“只在对话中给出代码（不写文件）”**——因为旺财底层角色是 `artifacts_only`（`general/researcher`），它无法直接写工作区文件，原文案“直接做”会让用户误以为文件会落盘（用户已确认保留这个选项，这里把它的真实语义标清楚）。`cancel` 取消时后端清理该提案所有 `fileContentRef.stagedPath` 暂存文件。
  - **不渲染**“批准，本会话同类免问”按钮（它按多选 `checkedIds` 提交，会绕过单选语义）。
- 非 `pending` 状态沿用现有子项状态 chip（`it.run_status`），失败子项在卡片上直接显示失败，与助手消息中的说明一致。

## 9. 结果汇报与诚实约束（去掉 `.docx` 绕道）

在 `dispatcher/core/subagent-proposal-service.ts`：

1. `channelId === 'direct_write'` 的子项跑完后，**不经过 LLM 自由汇总**，直接用子任务落盘结果生成确定性助手消息写回聊天线程（复用现有 `appendChatMessage` 路径）：
   - 成功：根据子任务结果/摘要给出真实文件名（相对路径 + 完整工作区路径）、写入字节数、执行耗时，提示可在浏览器直接打开；不使用“已回读验证”措辞，改为如实表述“已写入磁盘并返回写入字节数”（因为 `runFsWrite` 确实完成了 `writeFile` 并计算了 bytes/sha）。
   - 失败：直接给出失败原因（脱敏后截断）和建议（可重试或选择其他通道），提案终态记为 `failed`（`proposal.error` 记录子任务失败原因），不触发 LLM 去生成 `.docx`。
2. **单选模式下的 `inline` 分支（用户点了“只在对话中给出代码”）**：`buildSubagentSynthesisPrompt` 在 `decision === 'inline'` 且提案 `selectionMode === 'single'` 时（给函数增加可选 `selectionMode` 参数），附加明确指令：直接在回复中用 Markdown 代码块输出完整文件源码，**明确告知用户文件尚未写入工作区**（如需写入文件可重新发起并选择“直接写入”通道），**禁止调用 `office_create_docx` 等文档工具生成 `.docx` 冒充交付**。
3. 其他通道（`kimi_code_write` / `worktree_writer`）仍走 `buildSubagentSynthesisPrompt` 汇总，但当 `channelId` 存在时附加严格规则：
   - 只能基于子代理报告中的真实证据陈述结果；若报告未包含成功的文件回读证据，不得声称“已回读验证/内容已验证完整”。
   - 若子代理失败或目标文件未写入工作区，明确说明未完成及原因，并提示用户可选择其他执行方式重试；**禁止用 `office_create_docx` 等文档工具把 HTML 打包成 `.docx` 冒充文件交付**。
   - 对 `worktree_writer` 通道，明确说明变更在隔离 worktree/补丁中，需审批合并后才进入项目目录。

## 10. 测试与验收

### 自动化测试（项目已有 `node --test` 体系，放 `tests/unit/`）
1. `propose_file_write` 参数校验：空 `content`、纯空白 `content`、绝对路径/`../x.html` 返回 `invalid_file_request`，且 `subagent_proposals` 表无新增记录。
2. 通道组装：
   - 非 git 工作区只生成 `direct_write`（第一）和 `kimi_code_write`（当父级非 `local_only` 且角色启用）；每个 `direct_write` item 的 `inputs.tool_args` 都含完整 `content` 字符串。
   - 父级 `data_policy === 'local_only'` 时不生成 `kimi_code_write`。
   - 注入 git 工作区判断为真时包含 `worktree_writer`。
3. 单选批准守卫：单选提案 `approve` 时 `selectedItemIds` 为 0 个或 2 个返回 400/拒绝；选 1 个只派发该 1 个子任务。`inline` 和 `cancel` 仍正常。
4. `delegateSubtask` 委派 `tool_runner` 且 `fs_write` 缺 `content`：同步返回 `invalid_tool_args`，无提案、无子 run。
5. 直接执行 `tool_runner` `fs_write` 缺 `content`：抛 `PolicyViolationError`，`classifyTaskFailure` 判定 `fail`（不重试）。
6. `direct_write` 通道批准后集成测试：在临时工作区真实写出 `pelican-biking.html`，内容与 `content` 完全一致，聊天线程收到含准确路径的字节数助手消息，且不产生 `.docx`；测试用例的 `content` 中**故意包含类似密钥的文本**（如 `const apiToken = "sk-test1234567890abcdef";`），验证暂存与执行链路未被 `redactSensitiveJson` 改写，且执行完成后暂存文件已清理。
   - 同 run 连续调用两次 `propose_file_write`：生成两张独立的单选提案卡片，不合并成多 item 单选卡；普通 `delegate_subtask` 也不会追加进单选卡片。
7. 新角色 `general/kimi_code_writer` 加入后 `tests/role-policy/policy.test.ts` 全绿；`npm run typecheck` 与 `npm run build` 通过，相关单测通过（全量 `npm test` 视本地环境耗时执行或跑覆盖变更的测试集并说明）。

### 本机端到端验收
- 构建并重启 `com.kestreldock.serve`（launchd，全局 `kdk` 已软链到仓库 `dist`）。
- 在旺财对话中发送“帮我做一个html的鹈鹕骑车”：旺财调用 `propose_file_write`，界面弹出单选卡片，展示“直接写入 / Kimi Code 自主编写并写入”（聊天非 git 目录不显示 worktree 选项）。
- 选“直接写入”并执行：确认工作区出现完整 `pelican-biking.html`（含 `</html>`，非 `.docx`），卡片与助手回复如实报告路径和字节数。
- 选“Kimi Code 自主编写并写入”再测一次（新会话或新文件名）：确认 Kimi Code ACP 以 `auto` 模式真实写盘成功。

## 11. 留给实施者的默认决策

- 工具名定为 `propose_file_write`，首期聚焦单文件生成（最常见、失败案例即单文件）；多文件可后续扩展 `files[]`，不在本次引入复杂度。
- `direct_write` 默认排第一并作为单选默认值。
- 不在本次增加“本会话默认记住所选通道”功能，避免扩大自动执行范围；用户每次在卡片上点选（点击成本低且语义明确）。
