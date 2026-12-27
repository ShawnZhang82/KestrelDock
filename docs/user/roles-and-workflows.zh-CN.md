# 角色、自定义技能与工作流使用指南

> 🌐 **Language / 语言**: [English](./roles-and-workflows.md) | **简体中文**

KestrelDock 通过 **角色组与角色（Role Groups & Roles）** 定义“谁来执行、拥有何种隔离与工具权限”，通过 **工作流（Workflows）** 将多个角色、质量门禁、产物交接和跨节点工具执行串联为可复用的 DAG 流水线。

---

## 1. 内置角色组与角色一览

KestrelDock v0.11.0 内置 **7 个角色组、18 个开箱即用角色与 5 个标准化共享技能（`roles/_skills/`）**：

| 角色组 | 内置角色 | 典型场景 | 沙箱与权限特征 |
| :--- | :--- | :--- | :--- |
| **`coding`** | `scout`, `reviewer`, `tester`, `writer` | 代码勘探、变更审查、测试验证、隔离分支改代码 | `scout`/`reviewer` 只读；`tester` 限项目内跑测；`writer` 独立 `git worktree` + 补丁审批 |
| **`copywriting`** | `drafter`, `copy_editor` | 长文起草、提纲设计、润色校对 | 只读 / 仅输出文本与产物 |
| **`data-analysis`** | `analyst` | 数据分析、定量核验、结构化摘要 | 只读 + 沙箱内分析工具 |
| **`general`** | `tool_runner`, `researcher`, `ui_inspector` | 确定性本地工具执行（`tool_runner`）、综合调研（`researcher`）、截图/UI 审查（`ui_inspector`） | `tool_runner` 走 `ToolWorker`，无需大模型后端即可运行 |
| **`office`** | `doc_assistant`, `sheet_analyst`, `slide_designer`, `slide_reviewer`, `gworkspace_assistant` | `.docx`/`.xlsx`/`.pptx` 生成与校验、幻灯片视觉审阅、Google Workspace 协作 | 作用域隔离 + Office OOXML / 渲染工具 |
| **`ops`** | `deployer` | 节点升级发布、托管升级编排、健康与预检 | 受策略保护的运维工具集（`ops-deployment-tools`） |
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

- **Agent 级 MCP 绑定**：外部 MCP 工具与调用次数预算绑定在 **Agent 层**（`~/.kestreldock/agents.yaml` 或 Dashboard **Agent Studio**），与底层 Role 解耦，避免共享角色跨任务触发 MCP 限流。
- **持久化记忆与常驻定时**：每个 Agent 可配置租户隔离的 `memory_namespace`（`episodic` / `semantic` / `procedural`），并通过 `Schedules` 执行 Cron / 固定间隔 / 单次定时任务。
- **团队协作、竞争与工作流双向协同**：支持将多个 Agent 编排为 `sequential` / `parallel` / `debate` / `compete` 团队并通过跨节点 **Blackboard（黑板）** 共享中间结论；工作流支持原生 `kind: 'team'` 阶段，Agent 也可在白名单（`allowed_workflows`）内触发已发布工作流并在 **Command Center** 内联审批。

你可以通过 CLI 查看合并后的最终角色配置，或在 Web Dashboard 的 **Agent Studio** 中可视化编辑：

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
- [Web 控制台使用指南](./dashboard-guide.zh-CN.md) — 使用 Agent Studio、Workflow Studio 与节点运维视图。
- [CLI 命令参考](./cli-reference.zh-CN.md) — 完整 `kdk` 子命令与参数清单。
- [工作流平台设计文档](../dev/workflow-platform-design.md) — 深入了解 DAG 引擎、版本控制、`.kdkwf` 打包与自适应调度原理。
