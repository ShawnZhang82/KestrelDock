# 角色、自定义技能与工作流使用指南

> 🌐 **Language / 语言**: [English](./roles-and-workflows.md) | **简体中文**

KestrelDock 通过 **角色组与角色（Role Groups & Roles）** 定义“谁来执行、拥有何种隔离与工具权限”，通过 **工作流（Workflows）** 将多个角色、质量门禁、产物交接和跨节点工具执行串联为可复用的 DAG 流水线。

---

## 1. 内置角色组与角色一览

KestrelDock 内置 **7 个角色组、21 个开箱即用角色与 9 个标准化共享技能（`roles/_skills/`）**：

| 角色组 | 内置角色 | 典型场景 | 沙箱与权限特征 |
| :--- | :--- | :--- | :--- |
| **`coding`** | `scout`, `reviewer`, `tester`, `writer` | 代码勘探、变更审查、测试验证、隔离分支改代码 | `scout`/`reviewer` 只读；`tester` 限项目内跑测；`writer` 独立 `git worktree` + 补丁审批 |
| **`copywriting`** | `drafter`, `copy_editor` | 长文起草、提纲设计、润色校对 | 只读 / 仅输出文本与产物 |
| **`data-analysis`** | `analyst` | 数据分析、定量核验、结构化摘要 | 只读 + 沙箱内分析工具 |
| **`general`** | `tool_runner`, `researcher`, `ui_inspector`, `cli_writer` *（含向后兼容废弃别名 `kimi_code_writer`）* | 确定性本地工具执行（`tool_runner`）、综合调研（`researcher`）、截图/UI 审查（`ui_inspector`）、厂商无关外部 CLI/ACP 执行写手（`cli_writer`，`allowed_workers: [external:*]`） | `tool_runner` 走 `ToolWorker`，无需大模型后端即可运行；`cli_writer` 动态对接任意已启用且符合 `data_policy` 的外部 Worker |
| **`office`** | `doc_assistant`, `sheet_analyst`, `slide_designer`, `slide_reviewer`, `gworkspace_assistant` | `.docx`/`.xlsx`/`.pptx` 生成与校验、幻灯片视觉审阅、Google Workspace 协作 | 作用域隔离 + Office OOXML / 渲染工具 |
| **`ops`** | `operator`, `deployer` | `operator`：KDK 网络运维（只读诊断、巡检、受控维护）；`deployer`：节点升级发布、托管升级编排 | `operator` 绑定运维管家助手，挂载只读 `ops_*` 工具与自治策略保护；`deployer` 走受保护的 `ops-deployment-tools` |
| **`video`** | `storyboarder`, `frame_reviewer` | 视频分镜脚本规划与关键帧视觉质检 | 产物导向 + 媒体检查 |

查看当前已加载角色及实时就绪度：

```bash
kdk roles list
kdk roles show coding/reviewer
kdk doctor
```

---

## 2. 角色的分层加载机制（内置 + 用户全局 + 项目级）

无需修改安装目录，KestrelDock 按三层优先级合并角色定义：

1. **内置角色层**：`<install_dir>/roles/<group>/<role>/`
2. **用户全局层**：`~/.kestreldock/roles/<group>/<role>/`
3. **项目本地层**：`<project_root>/.kestreldock/roles/<group>/<role>/`

每个角色目录包含：

- `role.yaml`：元数据（`name`、`group`、`description`）、逻辑能力（`capability`，如 `reasoning` / `fast_coding` / `vision` / `tool_only`）、权限等级（`permission_level`）、允许工具列表、引用的共享技能 `skills`（对应 `roles/_skills/<domain>/<skill>/SKILL.md`，加载时 fail-closed 校验所需工具）、`idempotent` 幂等标记、首选 Worker 以及可选 `fallback` / `output_schema`。
- `SOUL.md`：角色系统提示词（职责边界、约束、输出规范，详见 [提示词编写规范](../dev/prompt-engineering-guidelines.md)）。
- 标准化可复用技能集中维护在 `roles/_skills/`（用户自定义覆盖目录 `~/.kestreldock/roles/_skills/`），采用 v1 Frontmatter，消除跨角色重复拷贝。

### 自定义 Agent、Agent 级 MCP 与多 Agent 协同

- **Agent 级 MCP 绑定**：外部 MCP 工具与调用次数预算绑定在 **Agent 层**（`~/.kestreldock/agents.yaml` 或 Dashboard **智能体与团队**），与底层 Role 解耦，避免共享角色跨任务触发 MCP 限流。
- **持久化记忆与常驻定时**：每个 Agent 可配置租户隔离的 `memory_namespace`（`episodic` / `semantic` / `procedural`），并通过 `Schedules` 执行 Cron / 固定间隔 / 单次定时任务。
- **团队协作、竞争与工作流双向协同**：支持将多个 Agent 编排为 `sequential` / `parallel` / `debate` / `compete` 团队并通过跨节点 **Blackboard（黑板）** 共享中间结论；工作流支持原生 `kind: 'team'` 阶段，Agent 也可在白名单（`allowed_workflows`）内触发已发布工作流并在 **对话页内联审批卡片** 处理审批门。

#### 日常助手分层与通用助手 ↔ 领域专属助手协作（标准用法）

日常对话面向两类「助手层」Agent（`chat_exposure: 'assistant'`），底层 Role 蓝图与内建子 Agent（`chat_exposure: 'subagent'`）不会出现在日常对话下拉框中：

- **通用助手（`general-assistant`）**：默认日常助手，负责日常问答、联网搜索（支持在新手清单内一键免 Key 开启 DuckDuckGo MCP 或自定义 MCP）、Office 文档读写和常规子代理委派。
- **编程助手（`coding-assistant`）**：内置代码与工程日常助手，基于只读 `coding/scout` 基线并装配 `coding/code-review` 与 `coding/root-cause-debug` 技能（独立 `coding_assistant` 记忆空间），专注代码阅读、架构分析、安全评审、根因排障与安全写文件提议/子代理委派。
- **文档与数据助手（`office-assistant`）**：内置办公与写作日常助手，基于 `office/doc_assistant` 并装配全套 Office 读写及 `.docx`/`.xlsx`/`.pptx` 生成工具与 4 项文档/表格/PPT/简报技能（独立 `office_assistant` 记忆空间）。
- **运维管家（`ops-assistant`，KDK 网络运维管家）**：专属领域日常助手，绑定 `ops/operator` 角色，拥有 6 个只读 `ops_*` 运维工具、`ops_assistant` 专属记忆命名空间和 6 个已发布运维工作流白名单（`ops.fleet-patrol`、`ops.hub-guardian`、`ops.node-remediate`、`ops.release-rollout-supervisor`、`ops.system-hygiene`，以及 100% 零模型、人工审批门禁的宿主机配置变更工作流 `ops.host-change`），`delegation_enabled: false`（作为叶子专家不再向下裂变；后台定时巡检仍严格保持 `permission_tier: read`）。单节点简洁模式下若暂无运维会话，会自动收纳至侧栏「更多助手」减少视觉干扰；切到专业模式、接入多节点或产生对话后即常驻主列表。你也可以在通用助手里直接提问，或由云端 AI 通过 MCP `dispatch_task({ agent_id: "ops-assistant", ... })` / `start_workflow_run({ workflow_id: "ops.host-change", ... })` 调度。

**在通用助手里直接问运维问题（同会话专家转交）**：
1. 通用助手识别到 KDK 节点状态、版本一致性、Hub 健康/升级缓存、运维事件或 `ops.*` 工作流请求时，调用专用协作工具 `consult_ops_assistant`（仅挂载在通用助手上，目标写死 `ops-assistant`，每轮最多 3 次）。通用助手自身**不挂载** `ops_*` 运维工具。
2. 运维管家以子任务身份在当前对话线程的 `cht_` 会话内执行（记录父任务 `parentRunId`、携带最近会话片段保证追问上下文连续），用真实运维工具查数据；执行期间页面进度提示会显示「运维管家正在推理分析 / 正在调用工具…」。
3. 完成后对话流中依次出现：通用助手的一条简短交接提示（带子任务完成标记）+ **一条独立的运维管家回复气泡**（完整表格与关联工作流卡片，工作流卡片和右侧抽屉会自动轮询刷新状态与审批门）。全程只有 **1 个会话**，不会新开对话线程；删除该会话会连同运维管家子任务与工作流记录一起级联清理。
4. 运维变更（如节点重启、系统清理、发布升级）始终受自治策略、冷却/熔断和审批门保护；你可以直接在同一会话内联卡片中批准或拒绝。

> **后续新增领域专属助手（如财务管家、内容管家）**：请复用这一模式，而不要给通用助手直接堆领域工具或新建独立对话跳转。标准接入规范见 [Agent 运行时与协作设计 §2.5](../dev/agent-runtime-and-registry.md#25-领域专属助手协作与通用助手转交标准模式)。

你可以通过 CLI 查看合并后的最终角色配置，或在 Web Dashboard 的 **智能体与团队** 中可视化编辑：

```bash
kdk roles show my-group/my-role
```

---

## 3. 使用 `coding/writer` 安全改代码（Worktree 隔离 + 审批合并）

`coding/writer` 永远不会直接篡改你当前的工作区分支：

1. 派发任务时，KestrelDock 自动为该任务创建独立的 `git worktree` 和临时分支。
2. Worker 在隔离目录中完成编辑与测试验证。
3. 由你或 `coding/reviewer` 审查补丁后再决定是否合并：

```bash
# 查看 writer 任务生成的补丁差异
kdk diff <task_id>

# 可选：自动调用 coding/reviewer 审查该补丁
kdk review-patch <task_id>

# 审查通过后合并到目标项目
kdk approve <task_id>
```

上述查看 Diff、评审与审批操作也可以直接在 Web Dashboard 的 **Sessions & Tasks** 页面完成。

---

## 4. 运行与管理工作流（Workflows）

### 工作流运行的会话归属规则（v0.14.0 起）

- **对话内发起的工作流**（Agent 调用 `invoke_workflow` 或对话输入框切到「工作流」选项卡点「启动工作流」）：绑定到当前对话线程及其专属 `cht_` 执行会话；若无当前对话，输入框启动会先创建一个新对话线程再归属。工作流卡片直接出现在对话流中，右侧抽屉与内联卡片实时刷新阶段和审批状态，不再占用或串入无关的空对话主窗口。
- **独立启动的工作流**（工作流页运行台、CLI 或定时计划启动）：在启动前自动创建一个专属执行会话 `wfs_<hash>`（显示在「任务与工作 → 会话管理」），不会伪造聊天线程刷左侧对话列表。
- **子任务与嵌套子工作流继承**：所有阶段派发的子任务与 `subworkflow` 子运行继承同一 `sessionId` / `chatThreadId`，不再散落到 `auto_day_..._workflow-*` 按天桶。
- **随会话级联删除与安全拦截**：会话处于删除操作时，未结束（`queued` / `running` / `awaiting_approval`）的工作流会产生 `active_workflow` 阻断项并拒绝清理/永久删除（需先取消或等待完成）。`cleanup` 模式把工作流与任务的会话归属分离并隔离文件、保留审计行；`all` 模式物理删除 `workflow_runs`、事件与子任务记录并将文件移入可恢复隔离区（`~/.kestreldock/quarantine/`）。


工作流将多个角色阶段与工具阶段组织为有向无环图（DAG），具备以下核心能力：

- **阶段契约、产物传递与三门禁人工审批**：上游阶段的结构化输出与产物路径自动注入下游；人工 `approval` 阶段自动生成结构化 `approvalContext`（可推送至云端主 Agent 或 Web 控制台），支持放行、驳回、指定阶段返工（`redo_stages`）及参数覆盖（`input_overrides`）。
- **质量门禁与原生 `team` 阶段**：支持逐阶段 Schema 校验、审查角色复核、多 Agent `team` 协作阶段及有界重试/降级策略。
- **硬件/波次感知调度与低配 VPS 弹性容错（`v0.11.0`）**：调度器按 **Role 就绪度**、**Tool 就绪度** 与 **宿主机能力需求**（`ffmpeg`、`soffice`、`pdftoppm`、`font.cjk`、GPU/内存）动态匹配节点；并行重型 LLM 波次按硬件规格与模型槽位负载自动打散至不同节点，单低配节点默认限流并发 `<= 2`，远端排队与 `validating` 结构化提取阶段享有独立宽限，真超时自动取消远端任务并允许无外部 MCP 的 `idempotent: true` 角色安全故障转移。

### 常用工作流 CLI 命令

```bash
# 列出已注册工作流及版本
kdk workflow list

# 查看工作流定义与各阶段能力需求
kdk workflow show <workflow_id>

# 校验工作流 YAML/JSON 定义
kdk workflow validate ./my-workflow.yaml

# 执行工作流（可指定项目与 JSON 入参）
kdk workflow run <workflow_id> --project my-app --input '{"topic":"Edge AI"}'

# 查询运行状态、阶段详情与产物清单
kdk workflow status <run_id>
```

### 便携式 `.kdkwf` 工作流包（导出与导入）

工作流连同其依赖的自定义工具脚本与清单可以打包为单个 `.kdkwf` 文件跨集群迁移：

```bash
# 导出工作流及其关联的自定义工具
kdk workflow export <workflow_id> --output ./my-workflow.kdkwf

# 在其他 Hub 或环境导入
kdk workflow import ./my-workflow.kdkwf
```

### 在联邦节点间同步自定义工作流工具

当工作流依赖 Hub 上开发的自定义执行工具时，KestrelDock 会跟踪工具摘要并支持自动分发到联邦节点：

```bash
# 从 Hub 将工作流所需自定义工具同步到在线节点
kdk workflow sync-tools <workflow_id>

# 在目标节点上按需从 Hub 拉取指定工具
kdk workflow pull-tool <tool_name>
```

> **提示**：你也可以在 Web Dashboard 的 **Workflows** 页面可视化编排、发布版本、导入/导出 `.kdkwf` 包并实时查看各阶段执行与产物（详见 [Web 控制台使用指南](./dashboard-guide.zh-CN.md)）。

---

## 5. 相关文档

- [模型、后端与 Worker 配置指南](./models-and-workers.zh-CN.md) — 配置多模型后端、容灾回退链与外部 Worker。
- [Web Dashboard 使用指南](./dashboard-guide.zh-CN.md) — 使用六大工作区（含对话、智能体与团队、Workflow Studio 与节点运维视图）。
- [CLI 命令参考](./cli-reference.zh-CN.md) — 完整 `kdk` 子命令与参数清单。
- [工作流平台设计文档](../dev/workflow-platform-design.md) — 深入了解 DAG 引擎、版本控制、`.kdkwf` 打包与自适应调度原理。
