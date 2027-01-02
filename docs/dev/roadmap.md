# KestrelDock 统一研发路线图（现行版）

> - **定位**：日常维护的唯一现行路线图（仅保留产品方向、规范规则、里程碑状态总表与下阶段演进计划）。
> - **当前基线**：`main`（已发布 **`v0.16.2`** 并完成 Hub + 4 台在线 VPS 全网托管升级；已完成 **P48–P57** + **P58.0–P58.2b/3a/4a**（实时流式输出与 Token/费用仪表、统一 Diff/安全快照回滚、零模型远程运维与裸机 VPS 装机）+ **P59.1–P59.3**（下线旧版 `agent_workflow` 双轨、声明式 `.kdk/` 项目扩展与 Dashboard 可视化脚手架、零依赖 Preact 组件行为契约测试框架）+ **P60**（新手开箱即用、`kdk setup`/`doctor`/`update`）+ `BUG-001`–`BUG-151` 全量安全与功能硬化，全库 **零开放缺陷**，安全门禁 **265** 个测试文件全绿）。
> - **最近核对日期**：2027-01-02（`v0.16.2` 发布与全网托管升级验收完成；全库 54 份文档 0 死链）。
> - **详细历史记录**：P0–P45 每个阶段的逐项验收清单、原始基线快照与完整变更日志表（原 2564 行版本）已原样归档在 [`docs/archive/roadmap-history-2026-12.md`](../archive/roadmap-history-2026-12.md)，避免现行路线图膨胀难读。各专题设计原理以 `docs/dev/` 下核心工程文档及 [`docs/dev/architecture-map.md`](./architecture-map.md) 为准。
> - **产品定位**：面向个人与小团队的分布式 Agent + Workflow 控制平面；默认个人优先（`trust_mode: personal`），团队治理（`trust_mode: team`）按需开启。

---

## 1. Product direction

KestrelDock (KDK) is moving toward a **distributed Agent and Workflow execution platform**.

The target system combines two execution engines that share the same control plane, security model, worker adapters, tools, nodes, artifacts, and observability:

1. **Agent Engine — adaptive execution.** Agents reason within explicit task boundaries, select authorized tools, react to observations, recover from bounded failures, and delegate work to other registered Agents when appropriate.
2. **Workflow Engine — repeatable production.** Versioned workflows define stable business processes, typed inputs/outputs, dependencies, quality gates, approvals, retries, and deliverables. Workflow nodes may invoke Agents, deterministic Workers, tools, or nested approved workflows.

The engines are complementary, not competing. A workflow can invoke an Agent for a creative or uncertain step. An Agent may request an approved workflow for a repeatable sub-process. Both remain subject to KDK policy and resource limits.

### 1.1 Responsibility boundary

| Layer | Primary responsibility | Must not become |
|---|---|---|
| Cloud Supervisor / customer-facing model | Understand customer intent, own the business objective, agree acceptance criteria, create the top-level task, communicate with the customer, decide business-level trade-offs | A component that must micromanage every tool call and machine-level operation |
| KDK Control Plane | Validate Task Contracts, select execution mode, resolve Agent/workflow versions, enforce policy, route work, allocate nodes, persist state and audit evidence | A second customer-facing planner with conflicting business goals |
| KDK Agent Runtime | Make bounded execution-level decisions, use authorized tools, interpret results, propose subtask delegation, verify progress | An unrestricted agent with authority to redefine the customer goal or bypass policy |
| KDK Workflow Runtime | Execute a version-pinned process, enforce dependencies and gates, manage artifacts, retries, approvals and resumability | An opaque script chain without typed contracts or execution evidence |
| Worker / Tool / Model adapters | Perform concrete model, CLI, MCP, script, media, build, test and file operations | An independent authority that changes task intent or permissions |
| Node infrastructure | Provide CPU/GPU, memory, storage, OS isolation, networking and runtime capacity | A source of implicit permissions |

**Core rule:** the cloud owns *what outcome is required*; KDK owns *how the authorized execution is carried out safely and efficiently*.

KDK may adapt the execution plan inside the submitted constraints. Changes to business goals, acceptance criteria, protected data scope, permission level, production deployment or other high-impact actions require explicit authorization or a new Cloud Supervisor decision.

### 1.2 Execution modes

Every submitted task should resolve to one of four explicit modes:

| Mode | Use when | Execution behavior |
|---|---|---|
| `deterministic` | The operation is known and repeatable: build, test, file conversion, fixed script, media rendering | Directly execute a deterministic Worker or tool |
| `agent` | The path is uncertain: diagnosis, research, code understanding, investigation | Run one or more bounded Agents with tool use and feedback |
| `workflow` | The business process is mature and repeatable | Execute a published, versioned workflow |
| `hybrid` | The process is fixed but includes uncertain steps | Workflow controls the stages; Agent nodes handle bounded decisions inside individual stages |

Do not force simple deterministic operations through an LLM. Do not let an Agent improvise the structure of a production workflow that should remain fixed.

### 1.3 Workflow portability and compute-node placement

Workflow portability and execution mode are separate dimensions. A Workflow can be fixed and repeatable while still being portable across the fleet, or deliberately restricted to a specific node or node pool.

Every published Workflow must declare an execution scope:

| Scope | Meaning | Placement behavior |
|---|---|---|
| `fleet_portable` | No fixed node identity; runs anywhere that satisfies its declared requirements | Scheduler selects compatible healthy nodes across the enabled fleet |
| `pool_restricted` | Runs only within an explicitly allowed node pool, tag set or policy-defined group | Scheduler selects only from the permitted pool |
| `node_restricted` | Runs only on one or more explicitly allowed node IDs | Scheduler may choose only from the allowlisted nodes; a strict single-node pin must not silently move elsewhere |

A Workflow also declares a placement strategy independently:

| Strategy | Meaning | Typical use |
|---|---|---|
| `single_node` | Keep all nodes of the Workflow on one eligible node | Local data, tightly coupled tools or a single-node runtime |
| `per_stage` | Select an eligible node independently for each stage | Most heterogeneous workflows |
| `multi_node` | Intentionally distribute stages or parallel branches across multiple nodes | Parallel generation, batch processing and multi-stage production |

This separation permits a general Workflow, a Workflow restricted to GPU-capable nodes, and a Workflow restricted to a specific node group to use the same Workflow engine and contracts.

**Node requirements must be capability-based, not hostname-based by default.** A Workflow or node may declare:

- Hard requirements: OS/architecture, CPU and memory floor, GPU class or memory, required backend/model, installed executable/tool version, enabled Worker role, storage floor, data residency/trust zone, network policy, device availability and required local assets.
- Soft preferences: preferred accelerator, model/backend, region, cache locality, available capacity, lower queue pressure or cost/latency preference.
- Stage overrides: requirements stricter or different from the Workflow-level defaults.

Hard requirements determine eligibility. Soft preferences affect ranking only after eligibility is established. Missing, stale or unverified evidence for a hard requirement is **unknown** and must fail closed; it must never be interpreted as a match. Use the existing ResourceProfile, WorkerHealth, storage telemetry, Role/Agent capability evidence and federation metadata as inputs, with freshness and confidence preserved.

**Placement and fallback rules:**

1. A general Workflow may run on any compatible node; it must not be tied to a machine name.
2. A restricted Workflow may run only on its declared pool or node allowlist. A caller cannot broaden that scope through a task request.
3. A distributed Workflow resolves placement per stage or branch, but each stage must satisfy both Workflow-wide and stage-specific constraints.
4. On node failure, fail over only to another eligible node inside the original scope. A strict single-node pin, local-only data boundary, licensed runtime or device-bound task must stop or request intervention rather than silently move.
5. The run snapshot records the declared scope, hard/soft requirements, eligible-node evidence, selected node per stage, reason codes and any reassignment.
6. Artifacts cross node boundaries by authorized artifact references and verified checksums, not assumptions about a shared filesystem. Data policy and trust-zone restrictions apply to every transfer.
7. Node identity is an execution decision, not an Agent permission. Selecting a capable node never grants additional tools, credentials, network access or permission tier.

**Examples:** a document-summary Workflow can be `fleet_portable`; an image/video-generation Workflow can be `pool_restricted` to GPU-capable nodes; a Workflow requiring a locally licensed editing application can be `node_restricted`; a video production Workflow can use `per_stage` placement, sending planning to general nodes, generation to accelerator nodes and deterministic assembly to nodes with the required media toolchain.

---

## 2. Normative Rules & Execution Discipline

### 2.1 Built-in Role Permission Governance

Built-in role permission configuration is a product security contract, not an operator-side deployment tweak. The canonical source of truth is each built-in roles/**/role.yaml file in the repository. Safe defaults must ship with the product; a fresh install or upgrade must never require a manual post-deployment permission edit to become safe or usable. User-level role overrides continue to take precedence for intentional customization, but they must not be used to conceal unsafe built-in defaults.

Every built-in role must explicitly declare permission_tier, sandbox_profile, write_access, and data_policy. Apply least privilege using the monotonic tier hierarchy read < write < execute < deploy < admin: inspection roles receive read; artifact/file creation roles receive only write; local code/test execution is constrained to execute and an isolated no-network workspace; fixed-purpose fleet operations receive deploy; no built-in role receives admin. Higher tiers must never be assigned merely to make a tool appear available.

The role tool allowlist, permission tier, sandbox profile, workspace write mode, and data policy must agree. Every deterministic tool must have an explicit registered minimum permission tier; unknown tools fail closed. A role must not advertise deterministic operations above its grant. `write_access: none` means no workspace writes; `artifacts_only` permits only run artifact output and not project-workspace mutation; `workspace_direct` permits confined direct workspace operations inside `allowed_workspaces` without requiring a Git repository (used by `general/tool_runner`, while `/mcp/ro` still blocks mutating tools individually); `isolated_worktree` is allowed only with `sandbox_profile: worktree_rw_no_net`. `local_only` is the default data boundary. `cloud_allowed` is an explicit exception reserved for documented integrations that need remote service access (currently the Google Workspace assistant and the Kimi Code ACP coding worker `general/kimi_code_writer`, which runs only after explicit user channel selection).

Any addition or modification of a built-in role, tool allowlist, permission tier, sandbox profile, write mode, or data policy must update the complete built-in role permission matrix and regression tests, pass the role-policy and type/build test suites, and receive review before release. Tests must load the built-in registry with an empty user-override directory so local overrides cannot mask the shipped defaults.

### 2.2 Execution Rules

These rules apply to every numbered work item below.

1. Work on one numbered item at a time. Do not start the next item until the current item is implemented, reviewed and its required verification is complete.
2. Before each item, inspect the current source and existing contracts. Reuse completed P8–P12/P11 modules rather than creating parallel implementations.
3. Keep CLI, HTTP, MCP, configuration and persisted-state contracts backward-compatible unless a versioned migration is part of the item.
4. Every item must include focused tests, `npm run typecheck`, `npm test`, `git diff --check` and a security/diff review. Run platform-specific tests on the relevant host. Record skipped tests and blockers accurately.
5. Update this document after each item with status, implementation notes, changed files, verification commands/results, and deferred issues. This document becomes the forward-planning source of truth after it is accepted.
6. Do not weaken permission tiers, sandbox boundaries, trust zones, credential controls or data-policy enforcement to make a feature work.
7. Unknown, missing, stale or unreachable telemetry is unknown—not zero, success or healthy.
8. Do not execute destructive operations, production deployments, release publication, credential rotation or live service configuration changes without separate explicit authorization.
9. External model/tool calls must be bounded by timeout, retry, concurrency, token/cost and output-size budgets.
10. Preserve execution evidence. Never report a workflow or Agent run as succeeded solely because a process returned zero; verify its declared outputs and acceptance criteria.
11. If a prerequisite environment is unavailable, record the blocker and retain the item as incomplete. Do not silently skip or mark it complete.
12. Keep the existing P8/P9/P11 functionality operational throughout the migration.

### 2.3 Required implementation record per item

For each completed item, record:

- Status and date.
- Objective and acceptance criteria.
- Design decision and compatibility impact.
- Changed files and public API/schema changes.
- Focused tests and results.
- Typecheck/build/full-suite results.
- Platform-specific validation.
- Security and failure-mode review.
- Deferred issues and known limitations.

---

## 3. Milestone Summary（P0–P60 里程碑总表）

> 只记录阶段级状态与对应现行设计文档；逐项验收清单与历史验证数据请查阅 [完整历史路线图快照](../archive/roadmap-history-2026-12.md) 与 [`bug-tracker.md`](./bug-tracker.md)。

| 阶段 | 主题 | 当前状态 / 首次发布 | 现行设计参考 |
| :--- | :--- | :--- | :--- |
| P0–P12 | 基础派发、MCP 网关、角色与 Worker、生命周期、日志/指标/追踪基础 | 已完成 | `architecture.md`, `dispatcher-and-security.md` |
| P13（含 P13.1–P13.9） | 安全沙箱收口、可观测性（日志/追踪/指标/事件/受控运维）、节点能力契约与部署平台 | 已完成（P13.8 经操作者确认已验证关闭） | `sandboxes-and-platforms.md`, `observability-assets-and-lifecycle.md`, `federation-and-deployment.md` |
| P14 | Agent Execution Fabric（契约、上下文装配、委派守卫、验收与运行状态机） | 已完成 | `agent-runtime-and-registry.md` |
| P15 | Workflow Platform Core（版本化 DAG、三门禁审批、质量门禁） | 已完成 | `workflow-platform-design.md` |
| P16 | 标杆工作流 `topic-to-narrated-video`（v2–v4 模板与门禁） | 模板/契约/集成测试已完成；全网含三道人工审批的完整实跑**按操作者决定暂缓（暂时不做）** | `workflow-platform-design.md` |
| P17 | KDK 版型（Lite / Standard / Pro）与 Hub 控制平面 | 运行时版型档案、MCP 工具分组过滤与 Hub 控制已完成；**静态三包独立拆分（`P17.2–P17.3/P17.7`）由 P47 正式替代**（改采单包 + UI 简洁/专业双模式 + 边缘运行模式） | `architecture.md` |
| P18 / P19A | Dashboard v2 与 Session Hub / 系统优化基础 | 已完成（v2 界面后在 P41 被 v3 完全替代并退役） | `observability-assets-and-lifecycle.md` |
| P20–P25 | 多 Worker 执行、`.kdkwf` 便携包、多 Key 池与探活、Windows 沙箱、自适应放置、凭据与就绪治理 | 已完成 | `worker-routing-and-readiness.md`, `workflow-platform-design.md` |
| P26（Phase 1） | 统一托管升级 `DeploymentCore`、Watchdog 回滚、滚动发布 | 已完成 | `federation-and-deployment.md`, `upgrade-management.zh-CN.md` |
| P27–P30 | 三层任务分配（Tool 优先/能力放置/显式降级）、Role-first 渐进披露、三层健康 `Node/Tool/Worker Ready`、Worker 推理模式 | 已完成 | `worker-routing-and-readiness.md` |
| P31 | Hub 校验 Release 缓存与内网签名 URL 升级（解决大陆节点访问 GitHub 超时） | 已完成（`v0.14.0` 全量 4 VPS 内网缓存升级验证通过） | `upgrade-management.zh-CN.md`, `federation-and-deployment.md` |
| P32 / P33 | 共享技能 `SKILL.md` v1、Role→Agent tighten-only MCP 范围与预算守卫 | 已完成 | `agent-runtime-and-registry.md` |
| P34 | 工作流执行加固与基准参考工作流 | 已完成 | `workflow-platform-design.md` |
| P35–P39 | 常驻定时 Agent（Sleep–Wake 预检与记忆）、差异化画像与 `compete` 竞争、共享黑板与运行时委派、团队/Arena、Agent 全栈自定义（Soul/Skill/MCP/记忆） | 已完成 | `agent-runtime-and-registry.md` |
| P40 | Agent ↔ 工作流双向协同（跨节点黑板、记忆合并、白名单 `invoke_workflow`、工作流 `team` 阶段） | 已完成 | `agent-runtime-and-registry.md`, `workflow-platform-design.md` |
| P41 | Conversation-First Web Dashboard v3（Vite + Preact + TS，替代并退役 v2） | 已完成（v2 完全退役，`/legacy` 302 跳 `/`） | `dashboard-guide.zh-CN.md` |
| P42 | 动态运行时子代理与上下文治理（`delegate_subtask`、`auto_review` 提案确认） | 已完成（随 `v0.13.0` 发布） | `agent-runtime-and-registry.md` |
| P43 | 对话线程 ↔ 专属执行会话 1:1 绑定（`cht_`）与三档删除 | 已完成（随 `v0.13.0` 发布；后续按操作者要求改为弹窗确认、无需输入完整标题） | `dashboard-guide.zh-CN.md` |
| P44 | 运维专属 Agent `ops-assistant`（`ops/operator`）与 5 个内置 `ops.*` 工作流、自治策略、CLI/Dashboard | **全部完成（P44.1–P44.5）**：P44.1–P44.4 随 `v0.14.0` 发布，P44.5 多跳防环路请求头硬化随 P54.1 收口完成；运维定时计划默认 `enabled: false` | `agent-runtime-and-registry.md`, `cli-reference.zh-CN.md` |
| P45 | 工作流会话归属/级联删除与通用助手→运维管家同会话专家转交（`consult_ops_assistant`） | 已完成（随 `v0.14.0` 发布；已确立为后续新增领域专属 Agent 的标准范式） | `agent-runtime-and-registry.md` §2.5 |
| P46 | 权限档位（Permission Profile）与分层职责精简（权限一次配置） | **已完成（P46.1–P46.3）**：权限模型与持久化、默认「跟随 Role 基线」+ 显式三档覆盖、运行时按 Agent 显式档位裁决、会话级子代理同类免问授权、审批批量处理、Role 基线折叠 | `permission-profiles-design.md` |
| P47 | 开箱体验收敛：Agent 树形单/群聊、两层配置、简洁/专业双模式与单包边缘运行模式 | **已完成（P47.1–P47.4）**：左侧 Agent/群聊树形导航与原地建 Agent/建群（`c54272b`）、设置与权限两层化 + 系统默认助手（`general-assistant` / `ops-assistant`）开箱引导与一键还原、Dashboard 全局「简洁模式 / 专业模式」一键切换、`kdk serve --mode edge` 边缘轻量运行模式（替代 P17 静态三包拆分） | `dashboard-guide.zh-CN.md`, `architecture.md` |
| P48 | 工程严谨度、实证验证与多模型治理增强（参考 `cursor/plugins/pstack`） | **已完成（P48.0–P48.6，2026-12-30）**：双语 README 开源致谢条款、脱盲跨厂商 Arena/Pick+Graft 与 `interrogate` 实证对抗审查、追加式 Decision Trail + 事件流 `Attention` 审计与门禁防自审/放宽会签、项目级实证验证契约（`.kdk/verification.yaml` + Feature Map + REST API）、全局推理预算档位（`small`/`medium`/`large`）+ L1 执行底线 + Fresh Subagent 交接包、提示词反膨胀审计（`npm run audit:prompts`）与 2 份核心并发状态机 TLA+ 规格，以及 **Web Dashboard v3 全量 UI 接入**（模型设置全局预算档位、团队页脱盲擂台/对抗审查发起器与详情视图、审批抽屉/详情页 `Attention` 风险与决策轨迹、项目详情页验证契约自动脚手架与编辑器） | `p48-rigor-verification-and-governance.md` |
| P49 | 跨节点多 Agent 群聊协作（成员级节点绑定、联邦选路与跨节点产物回传） | **已完成（P49.1–P49.4，2026-12-30）**：群成员 `nodeId` 维度（本机/指定远端节点/`auto` 联邦选路/默认跟随）、成员级并行跨节点派发与超时轮询、远端任务 `childRuns`/`files` 卡片预生成与 Hub→Peer 签名鉴权文件流代理（含 CSP 安全预览头）、群成员弹窗逐成员节点选择器与成员芯片节点徽标、前端群聊 `target_node` 透传与本地节点 ID 归一 | 下文 P49 任务拆解 |
| P50 | 跨节点 Agent 目录发现、能力缓存与精确远程调用 | **已完成（P50.1–P50.4，2026-12-30）**：Agent 级 `federation_exposure`（`off`/`metadata_only`/`callable`）显式暴露配置与调用方/并发上限；联邦 Agent 目录脱敏卡片 Schema、内容 `digest` 与 `if_digest` 未修改短路协议、`/federation/info` 摘要广播；节点本地内存+持久化双层目录缓存（TTL + digest 失效 + single-flight + stale 标记）；`remote_target_agent_id` 远端精确寻址与 Peer 本机 `callable` 二次校验后按真实 `agent_id` 执行；群成员直接拉取其他节点 Agent 入群并行协作 | 下文 P50 任务拆解 |
| P51 | 安全边界加固、联邦并发收口与 `pi_worker` Linux UDS 真隔离桥接 | **已完成（P51.1–P51.4，2026-12-30）**：基于 `v0.14.6` Code Review 落地全量修复——联邦文件代理租户/软链接/流式限额/Hub 侧安全响应头与零正文探测、`remote_target_agent_id` 可信来源验签与能力信封透传、`federation_max_concurrent` 单例预占限流、多租户路由补齐与目录缓存并发硬化、群聊产出物 CRUD 修复，以及 `pi_worker` Linux UDS/netns 真 `--unshare-net` 桥接与防循环替代无差别缓存 | 下文 P51 任务拆解 |
| P52 | Agent 输出质量闭环、定点修复升级与群级预算早停 | **已完成（P52.1–P52.4，2026-12-31）**：可插拔确定性交付物校验器矩阵（报告引用路径/行号核验、HTML 首屏空白/水平溢出/动画校验、`.kdk/verification.yaml` 联动、JSON/密钥泄漏检查）、结构化 `VerificationFinding[]` 定点最小修复（Surgical Rework）与返工推理自动升档（`reasoningMode: 'high'`）、群聊轮次级耗时/Token 预算硬顶与收敛早停、Dashboard 验证/预算徽标透出 | 下文 P52 任务拆解 |
| P53 | 多 Agent 协作结构化交接、只读取证讨论与三层记忆演进 | **已完成（P53.1–P53.4，2026-12-31）**：`AgentHandoffEnvelopeV1` 结构化交接包替代裸文本截断、讨论期 0-token 确定性工作区/Git/验证契约预取证、运行中 `Mid-Flight Steering` 中途纠偏（API + 多租户鉴权 + Dashboard 实时注入条）、SQLite FTS5 混合记忆检索与待确认规则记忆（`proposed → active`）闭环 | 下文 P53–P55 规划 |
| P54 | 分布式联邦流式事件、质量感知自适应选路与容错切换 | **已完成（P54.1–P54.3 + P44.5，2026-12-31）**：Peer 鉴权 SSE 任务事件流 `GET /federation/tasks/:runId/stream` 与 Hub 订阅客户端、`P44.5` 多跳 `X-KestrelDock-Via` 追加与 `X-KestrelDock-Hop` 递增防环路硬化、`NodeQualityLedger` 质量感知选路打分与 3 连续失败自动冷却熔断、只读/幂等任务自动 Failover（写任务 fail-closed）、`/federation/task-file` SHA-256 ETag 与 `304 Not Modified` 零字节缓存命中 | 下文 P53–P55 规划 |
| P55 | Golden Eval 回归评测、Agent → Workflow 一键沉淀与可观测成本账本 | **已完成（P55.1–P55.3，2026-12-31）**：`GoldenEvalStore` 评测套件持久化/线程录制/确定性校验与 A/B 对比裁决、`distillThreadToWorkflowDraft` 对话/群聊轨迹一键提炼可编辑 Workflow DAG 草案（含 `quality_gate`/`artifact`）+ Dashboard「⚡ 提炼工作流」按钮、`buildTaskTraceTimeline` + `computeReworkCostLedger` 返工损耗账本与任务详情 Trace 时间线可视化 | 下文 P53–P55 规划 |
| P56 | 全链路功能闭环与运维自愈增强（Eval 控制台、单聊对齐、远端观测、自动规则沉淀、事件驱动自愈与质量账本持久化） | **已完成（P56.1–P56.7，2026-12-31）**：Golden Eval Web 控制台 + `team` 用例真实团队评测、单聊工作流提炼/评测录制/成本账本对齐、联邦远端任务 Trace Timeline 与线程成本统计、记忆自动沉淀与群聊纠偏自动提议 `proposed` 规则、内部关键生命周期事件（工作流终态/节点熔断）驱动事件日程自愈、`NodeQualityLedger` 磁盘持久化跨重启保留、远端联邦群成员产出物自动拉回 Hub 快照与 HTML 浏览器验收 | 下文 P56 任务拆解 |
| P57 | 核心大文件模块化拆分（`BUG-020` 架构债务收敛） | **已完成（Wave 1–3c 全量收官，2026-12-31）**：四大超大核心文件全部完成无环模块化拆解与合理目录重构：① `workflow-coordinator.ts`（`5,518 → 1,466` 行，-73.4%）→ `dispatcher/core/workflow/` 5 模块；② `mcp-server.ts`（`3,618 → 128` 行，-96.5%）→ `dispatcher/core/mcp/` 四域 1:1 对称目录；③ `task-execution-engine.ts`（`3,716 → 1,042` 行，-72.0%）→ `dispatcher/core/dispatcher/execution/` 3 模块；④ `web/src/App.tsx`（`2,328 → 1,497` 行，-35.7%）→ `web/src/hooks/` 6 个自定义 Hooks + `ThreadDialogs.tsx` + `command-actions.ts`；全链路在 `module-boundaries.test.ts` 锁定无反向依赖、对称性与行数上限，`BUG-020` 正式 **Fixed** | 下文 P57 进展 / `architecture-map.md` |
| P58 | `v0.15.x / v0.16.x` 日常高频主路径打磨（Token 级流式与费用仪表、一键产物 Diff/回滚、远程节点运维、IM/移动端审批、3 概念上手收敛） | **主干已完成（P58.0–P58.2b + P58.3a + P58.4a 已落地并随 `v0.16.2` 全网部署，2027-01-02）**：已完成 `v0.15.0`/`v0.15.1` 发布、零模型 `run_node_shell` / `ops_ssh` / `ops.host-change` / `bootstrap_vps_node`；已落地 **P58.1b Token 级实时流式输出与实时 Token/费用仪表**（`LiveTextStreamBus` 纯内存合批总线、`OpenAICompatBackend` SSE 解析、前端流式 Markdown 气泡、`[data-working-token-meter]` 本地 `$0`/云端预估费用与 `TaskDetailModal` 明细）与 **P58.2b 交付物统一 Diff 与安全快照回滚**（`RunFileJournal` 写前快照、`changes.diff` 自动归档、冲突检测回滚 API、抽屉内一键回滚与群聊版本 Diff/无损恢复）；剩余 **P58.3b**（IM 通知/移动端审批）与 **P58.4b**（3 套王牌开箱场景模板）进入下一阶段 | 下文 P58–P59 记录 |
| P59 | `v0.16.x` 轻装演进：旧双轨兼容清理、`.kdk/` 项目级标准扩展契约与测试行为契约化 | **已完成（P59.1–P59.3 全量随 `v0.16.2` 发布，2027-01-02）**：① **P59.1** 正式下线旧版 `agent_workflow` 双轨代码（移除 `agent-workflow-runner.ts` / `agent-workflow-repository.ts`、5 条 `/api/agent-workflows*` 路由与旧 MCP 工具，总 MCP 工具收口至 86 个，保留历史表与 `migrateLegacyWorkflowSpec`）；② **P59.2 / P59.2b** 落地非侵入声明式 `.kdk/` 项目扩展契约（只读加载 `instructions.md`/`skills/`/`workflows/`，严格禁软链与零代码执行，租户隔离注入，`GET /api/projects/:id/extensions`、`POST .../scaffold` 非破坏性脚手架与 Dashboard `ProjectExtensionsSection` 可视化）；③ **P59.3** 落地零依赖 Preact 组件行为契约测试框架（`tests/helpers/web-test-harness.ts`），迁移 6 组核心 UI 源码正则测试为真实组件渲染与交互断言，同时保留 `module-boundaries.test.ts` 与静态安全门禁 | 下文 P58–P59 记录 |
| P60 | 新手开箱即用与全链路体验收口（后端真·就绪探测与 1-Step 配通、Web 配置向导/聚光灯导览/结构瘦身、CLI `setup`/`doctor`/`update`、场景化快速开始文档） | **已完成（P60.1–P60.4 + `kdk update`，2027-01-02 · 随 `v0.16.1 / v0.16.2` 全网发布）**：彻底解决全新安装占位后端「假就绪」问题，落地 `onboarding-service.ts` 本地推理自动探测 + 1-Step 原子配通 API、Web 3 步首次配置向导 + 上手清单 + 页面聚光灯导览 + 概念速查 + 报错自愈卡、简洁模式深度减负、`kdk setup`/`doctor`/`web --open`/`update`（自动识别 Hub/成员/单机身份并支持交互或 `--source` 手动选源）、分层 `--help` 与 3 路径快速开始文档 | 下文 P60 记录 |
| P61 | 日常内置助手矩阵、通用 Skills 扩充、开箱群聊模板与一键免 Key 联网搜索 | **已完成（P61.1–P61.4，2027-01-02）**：将内置系统助手从 2 个扩展为 4 个日常高频专家（新增 `coding-assistant` 编程助手与 `office-assistant` 文档与数据助手，单节点简洁模式下 `ops-assistant` 自动收纳至「更多助手」减噪）；扩充 `roles/_skills/` 通用技能库（`5 → 9`）；群聊创建弹窗新增 3 套一键场景模板；新手上手清单新增「🌐 一键开启免 Key 搜索」（DuckDuckGo MCP 自动装配并授权 `general-assistant`） | 下文 P61 记录 |
| P62 | 外部 Worker 与内置 Role 解耦（厂商无关 `general/cli_writer`、动态文件写入通道、能力标签选路与一键建助手） | **已完成（P62.1–P62.4，2027-01-02）**：消除 `kimi_code` 硬编码进 built-in Role/文件通道/群聊正则的耦合——新增厂商无关内置角色 `general/cli_writer`（`allowed_workers: [external:*]`，将 `general/kimi_code_writer` 降级为向后兼容别名）；为外部 Worker 增加声明式 `capabilities` 标签，文件写入通道改为按 `WorkerRegistry` + `data_policy` 动态发现所有可用外部 Worker（清理残留个人称谓）；群聊主写手打分改按能力/外部 Worker 属性而非厂商正则；Web 外部 Worker 卡片新增「🤖 一键建为日常助手」按需创建用户级助手 | 下文 P62 记录 |
| P63 | 对话多模态附件即贴即问、长会话上下文一键压缩与消息分叉/重生 | **已完成（P63.1–P63.3，2027-01-02）**：补齐日常高频对话主路径——`OmniComposer` 支持剪贴板截图粘贴（`Ctrl+V`/`⌘V`）、拖拽与文件选择（图片走无污染 `inputs.inline_images` 多模态直传，`.docx`/`.xlsx`/`.pptx` 自动 OOXML 提取，代码/CSV/日志有界摘录注入）；后端与对话头部新增实时上下文占用仪表与一键 `POST /api/agent-chat/threads/:id/compact` 历史压缩检查点（`buildConversationContext` 自动接管）；支持从任意消息 `⑂ 分叉新话题`（`POST /api/agent-chat/threads/:id/fork`）与最新回复 `↻ 重新生成` | 下文 P63 记录 |

---

## 4. Current Open / Deferred / Scoped-Out Inventory（现行待办与暂缓清单）

### 4.1 下一阶段优先开发项（Open · 聚焦做减法与高频主路径）

| 编号 / 项目 | 具体内容 | 优先级 / 目标版本 |
| :--- | :--- | :---: |
| **P58.3b 轻量级 IM / 移动端审批与通知通道** | 对接 Telegram / 飞书 / 企微等轻量 Webhook/Bot（及移动端适配极简审批页），实现节点离线、长任务完成与审批门禁的离屏触达与一键放行 | **P1 · `v0.17.0`** |
| **P58.4b 新手前 5 分钟 3 概念收敛与 3 个王牌日常场景** | 在 P60 开箱向导基础上进一步沉淀「隐私本地+云端混排 / 自动验收交付流水线 / 多机 VPS 运维值班」3 套开箱闭环模板 | **P2 · `v0.17.0`** |
| **`mac-m5` 占位部署档案清理（可选）** | 代码已修复 `not-configured` 占位档案不再误报 `managed=true`；可选从 Hub `deployment-profiles.yaml` 删除占位块 | 纯整洁性可选项 |


### 4.2 等待外部环境或操作者触发（Blocked / Pending External Condition）

| 编号 / 项目 | 当前状态 | 触发条件 |
| :--- | :--- | :--- |
| **`P26.8` Windows 原生 `.ps1` 解析与 `-DryRun` 冒烟** | 代码与 Linux/macOS 门禁早已完成，仅剩 Windows PowerShell 5.1/7 原生冒烟未跑 | **等待 Windows 主机上线**（`allen-laptop` 上线后顺带可把该机升级到最新版本 `v0.16.2+` 并执行冒烟） |
| **运维定时巡检计划启用** | 5 个 `ops.*` 工作流及 3 个对应预置定时计划已部署（默认 `enabled: false`） | 需操作者确认后手动开启（防止后台自动动作） |

### 4.3 操作者明确暂缓 / 不做（Deferred / Out-of-Scope）

| 项目 | 操作者决定（截至 2026-12-28） |
| :--- | :--- |
| **P16 `topic-to-narrated-video` 全网三道审批完整实跑** | **暂时不做**（模板与自动化测试已就绪，按需再做） |
| **Dashboard 登录 UX 重新设计** | **暂不考虑**（保持现有个人优先 / 本机直连模型；远程既有 Gateway Token / OAuth 鉴权继续有效） |
| **Dashboard 待办审批登录/公网多租户治理（P19 Track B `trust_mode: team`）** | 暂缓（团队/企业场景再开启） |
| **`P26.7` 自动滚动升级调度器（`FleetAutoRolloutScheduler`）后台实跑** | 暂缓 / 按需开启（默认 `plan_only`） |
| **`P17.2–P17.3 / P17.7` 静态三包独立 npm 发行（`dist/lite`/`dist/standard`/`dist/pro`）** | **正式替代（2026-12-30）**：为避免选型门槛与 3 倍发版/托管升级维护成本，由 **P47 单一发行包 + Dashboard 简洁/专业双模式 + `kdk serve --mode edge` 边缘运行模式** 替代；仅在未来出现商业闭源付费墙或嵌入式极小体积硬约束时再重估 |
| **`video.product_promo@1.0.0` MVP 模板** | 暂缓（输入输出契约与阶段未建，按需立项） |
| **`P21` Bundle 签名与离线 wheelhouse / `P22` 每 Key RPM 令牌桶** | 可选加固项，暂不排期 |
| **安装 `pi_worker` 为默认组件** | 不作为默认必装项；用户需要时通过 `kdk` 自行安装后启用 |

---

## 5. Architecture Decisions to Preserve（需长期保留的架构决策）

1. **Cloud Supervisor + KDK execution autonomy.** Cloud owns the business objective; KDK makes bounded execution decisions.
2. **Workflow controls process; Agent handles uncertainty.** Do not replace predictable steps with unnecessary model calls.
3. **Reuse existing P11 primitives.** Registry, capability profiles, routing, versioning, quality metrics and DAG execution are the foundation.
4. **Prefer typed contracts over prompt-only conventions.** Task, Workflow, node, artifact and quality result schemas are versioned.
5. **Pin versions for reproducibility.** Workflow, Agent, prompt/skill, Worker/tool and model configuration must be captured in each run snapshot.
6. **Make autonomy bounded.** Limits apply to turns, tools, child Agents, delegation depth, time, tokens, retries, concurrency and data scope.
7. **Treat artifacts as first-class outputs.** Large files move by reference; lineage and checksums are recorded.
8. **Use deterministic checks wherever possible.** File format, duration, codec, schema, test results and integrity should not depend solely on an LLM judgement.
9. **Keep human approval at consequential boundaries.** Agent autonomy must not implicitly grant deploy/admin or destructive permissions.
10. **No unsupported guarantees.** Generative outputs can vary; promise stable contracts and quality controls, not identical bytes.
11. **Node diversity is explicit.** A general Workflow uses capability-based fleet placement; a node-restricted Workflow declares its allowed node scope; a distributed Workflow can assign stages to different compatible nodes. Never hide these differences in a prompt or hard-code a hostname when a capability/pool requirement is sufficient.
12. **Hard requirements and preferences are different.** Unknown hard capability evidence blocks placement; soft preferences rank eligible candidates but never override security, scope or hard constraints.

13. **One unified package, progressive UI modes, and explicit runtime deployment modes.** Ship a single distribution package to eliminate edition-selection friction and 3× release/upgrade overhead. Separate user ergonomics via Dashboard `simple` (default out-of-the-box) vs `pro` (full fleet/governance) UI modes, and separate machine footprints via runtime deployment modes (`full` Hub/standalone vs `edge` lightweight worker node via `kdk serve --mode edge` / `KESTRELDOCK_EDITION=lite`) over shared federation contracts.
14. **Edition, capability and authorization are orthogonal.** Edition determines shipped features, capability evidence determines technical compatibility, and explicit policy determines permission/deployability; none may grant another.
15. **Separate Role policy from optional inference.** Role permissions, sandbox and tool constraints remain common; model/backend bindings and multi-turn inference are optional edition capabilities.
16. **Hub is the normal control plane; Workers stay minimal.** Prefer authenticated star-oriented federation and keep local diagnostics available without exposing every Worker Dashboard or proxy.
17. **MCP groups classify exposure, not authority.** core, workflow and ops decide which tools are mounted in an edition/profile; every invocation still requires independent authorization, tenant checks, audit and sandbox enforcement.
18. **Artifacts move by reference with integrity and tenant isolation.** Prefer registered artifact references and authenticated streaming over copying large payloads into model context; verify ownership, checksums, expiry and lineage.
19. **Personal-first ergonomics with opt-in team governance.** Default to `trust_mode: personal` (master operator access, relaxed everyday ops Shell policy with destructive-command denylist preserved, compact external MCP responses, lightweight `tool_runner` fast-path, direct `set_role_concurrency` and `upsert_agent`, runtime `modules.*` toggles) while preserving full `trust_mode: team` multi-tenant isolation and peer-to-peer `audit_context` propagation (`verbose: true` on internal federation RPCs).
20. **Role owns the worker allowlist and network ceiling; task/Agent selection can only tighten.** A Role may authorize multiple local and network-enabled Workers via `allowed_workers` (or group inheritance) when `data_policy: cloud_allowed`, while `local_only` Roles reject any `allow_egress` Worker. Agent preferences, task-level `constraints.worker` / `constraints.network_scope`, and runtime fallback must remain strictly inside the Role's allowlist and never widen network egress.
21. **Workflow dependencies are declared and installed out-of-band; shared bundles are sanitized on export and quarantined on import.** Never run package managers inside runtime workflow stages. Bundle custom tools, lockfiles, and OS recipes in `.kdkwf` archives with SHA-256 verification, scan exports with `secret-hygiene`, strip host pins for cross-user sharing, and require explicit code/egress/preflight review in Web Dashboard or CLI before installing tools or creating a `draft` version.
22. **Model routing is two-tier, policy-bounded, and sandbox-isolated.** Key rotation and model fallback chains operate strictly inside the Role's effective `data_policy` and task `network_scope` (a `local_only` task never fails over to a cloud backend). Active probing runs only on explicitly enabled models with recent-success skip guards to protect free API quotas. Sandboxed CLI workers (`pi_worker`) talk to an ephemeral, run-authenticated `127.0.0.1` loopback router proxy so real cloud API keys never touch disk and `no_net` OS sandboxes remain intact.
23. **Windows sandbox boundaries are honest, layered, and fail-closed.** On Windows hosts without Docker, `windows_restricted` enforces canonical path/junction confinement, per-run temp isolation, credential sanitization, and Windows Job Object process-tree containment while explicitly reporting host-network status (`windows_job_restricted_host_net:<profile>`); requesting `docker` without a live daemon fails closed without silent downgrade.
24. **Workflow placement is capability/readiness-driven and federated tool evolution is Hub-anchored and explicit.** Stages route by resolved Role/Worker readiness, applying bound-backend health only to Workers that declare an inference dependency rather than treating it as a node-wide availability switch; custom tools synchronize incrementally from Hub to nodes (`sync-tools`) and promote from nodes back to Hub (`pull-tool`) via SHA-256 diffs, secret-hygiene gates, dry-run previews, and explicit operator authorization.
25. **Worker credential ownership and layered readiness are explicit, secret-redacted, and idempotency-safe.** Built-in `pi_worker` keys remain strictly node-owned through per-run loopback proxies (`ready` vs `degraded_fallback` vs `unavailable`); external CLIs use zero-token L1/L2/ACP pre-checks with TTL caching and passive runtime circuit breaking (`auth_failed`/`quota_exceeded`) that fails fast without bypassing `fallback_on_error` / `idempotent` role guards; `protocol: 'acp'` executes over structured stdio JSON-RPC (`plan` for read-only roles, `auto` for write roles) with `session/cancel` on abort and mandatory `redactSensitiveText` across `auth_hint`, circuit reasons, and federation telemetry.
26. **Task allocation selects eligible execution pairs, and degradation has explicit fulfillment semantics.** Backend health constrains only model-dependent Workers. Direct deterministic work uses `tool_worker`; reasoning work selects an authorized healthy built-in, CLI, or model-bound Worker through requirement-driven `(node, worker)` planning. When no reasoning Worker remains, automatic `tool_runner` degradation is permitted only inside the original policy/workspace boundary and must report `complete`, `partial`, or `context_only` fulfillment independently of process execution success.
27. **Role-first ergonomics and ephemeral DAG convergence preserve strict Core/Pro and permission boundaries.** Daily workflows and Dashboard primary views lead with Roles and `(node, worker)` placement while preserving `list_agents` backward compatibility via opt-in `explicit_only` filtering; ephemeral P11.4 DAGs converge onto P15 exclusively through `dispatcher/core/workflow-platform-hook.ts` (never importing Pro modules from Core); declarative Role `fallback_plan` entries remain bounded by Role sandbox/policy ceilings; and Fleet Readiness remediation integrates with P13.6 Advisory Proposals with one-click automation strictly limited to SHA-256-verified P24 `sync_workflow_tools`.
28. **Node health is explicitly layered into `Node Ready`, `Tool Ready`, and `Worker Ready`.** Control-plane liveness/protocol compatibility (`Node Ready`), verified sandboxed local tool execution (`Tool Ready`), and verified model/CLI inference with result validation (`Worker Ready`) are tracked independently in `readiness_layers`. Passive successful real traffic refreshes verification cheaply to protect API quotas, while broken sandboxes or empty/mismatched inference replies fail closed instead of producing false-positive routing.
29. **Resident agents run on a bounded Sleep–Wake model, and multi-agent collaboration stays strictly tighten-only.** Always-on agents never run infinite LLM loops; Hub-owned durable schedules/events wake bounded runs only after optional zero-token deterministic preflight checks, budget caps, and circuit-breaker checks, persisting incremental watermarks/memory across runs and routing external side effects through `approvalContext`. Agent differentiation profiles, `compete` tournaments, Shared Blackboards, and runtime `delegate_subtask` calls must remain strictly bounded in depth/budget/size and may never widen Role permissions or `data_policy`.
30. **Conversation and domain-specialist session ownership.** Every chat thread binds 1:1 to a `cht_` session and pins its `targetId` from the first user message. Workflows launched in a chat (Agent `invoke_workflow` or composer Workflow mode) and specialist child tasks must inherit the thread's `sessionId`/`chatThreadId`; standalone workflows get a `wfs_` session first and never pollute the chat list.
31. **General + domain specialist handoff over domain-tool sprawl.** Domain tools (such as `ops_*` read-only tools) stay bound to their domain Role and are never mounted onto `general-assistant`. The general assistant delegates domain questions via a narrow, allowlisted, per-run-capped specialist consult tool targeting that specialist assistant inside the same thread; mutating actions still pass autonomy policy and operator approval gates.
32. **Blinded, cross-vendor evaluation and evidence-backed adversarial review (P48.1).** Multi-agent Arena comparisons must blind candidate identities, eliminate verbosity/length bonuses from deterministic scoring, surface cross-vendor judge checks and optional A/B position-bias swaps, and support optional Pick+Graft synthesis. Adversarial `interrogate` runs keep only findings backed by reproducible command + observed output evidence.
33. **Writer/verifier separation, gate-relaxation countersigning, and auditable decision trails (P48.2).** A producer Agent must never satisfy an independent semantic quality gate for its own output, and any gate relaxation requires an independent countersignature. Long-running workflows and approvals attach append-only, formula-injection-safe Decision Trails cross-checked against actual runtime events to surface `Attention` flags.
34. **Verification harness as a first-class project contract (P48.3).** Projects declare repeatable `Launch / Doctor / Drive / Evidence / Cleanup` harnesses and user-POV Feature Maps in `.kdk/verification.yaml` so testing, UI inspection, and quality gates prove real behavior while guaranteeing cleanup never destroys proof artifacts or kills unrelated processes.
35. **Opt-in rigor with low-spec / local-model ergonomics (P48.4–P48.5).** Global reasoning budget presets (`small` / `medium` / `large`) shift unpinned capability defaults without overwriting user pins or breaking low-spec VPS / 32K local-model budgets; prompt/skill prose is continuously audited by deterministic hygiene checks rather than unbounded text growth, and high-stakes concurrent state machines maintain code-aligned TLA+ formal specifications.
36. **Capability-brokered `pi_worker` execution preserves OS network isolation without downgrading to `generic_agent` (P51.4).** External MCP tools execute inside the KDK Host process while the `pi` worker remains inside OS isolation (`--unshare-net` on Linux via Unix Domain Socket bridge + isolated-netns loopback shim for model proxy, Seatbelt loopback rules on macOS). `data_policy: local_only` governs whether data may leave the host, whereas `sandbox_profile: worktree_rw_no_net` prevents arbitrary worker shell/code from making direct outbound or host-localhost connections. The MCP bridge never blindly caches mutating/stateful tool calls; it caches only tools explicitly annotated `readOnlyHint: true` and guards loops via consecutive identical-call circuit breaking while preserving image outputs.

---

## 6. 参考文档与归档索引

- 现行设计专题（`docs/dev/`）：[`architecture.md`](./architecture.md)、[`dispatcher-and-security.md`](./dispatcher-and-security.md)、[`worker-routing-and-readiness.md`](./worker-routing-and-readiness.md)、[`agent-runtime-and-registry.md`](./agent-runtime-and-registry.md)、[`workflow-platform-design.md`](./workflow-platform-design.md)、[`federation-and-deployment.md`](./federation-and-deployment.md)、[`sandboxes-and-platforms.md`](./sandboxes-and-platforms.md)、[`observability-assets-and-lifecycle.md`](./observability-assets-and-lifecycle.md)
- 开发与缺陷记录：[`development.zh-CN.md`](./development.zh-CN.md)、[`development.md`](./development.md)、[`bug-tracker.md`](./bug-tracker.md)、[`prompt-engineering-guidelines.md`](./prompt-engineering-guidelines.md)
- 历史路线图快照（P13–P45 逐项清单与完整变更日志）：[`docs/archive/roadmap-history-2026-12.md`](../archive/roadmap-history-2026-12.md)
- 已完成迁移核对单与历史 SDD 设计/计划稿：[`docs/archive/V3_V2_PARITY_CHECKLIST.md`](../archive/V3_V2_PARITY_CHECKLIST.md)、[`docs/archive/superpowers/`](../archive/superpowers/)
- 早期基线与旧版发布说明：[`docs/archive/PHASE0_BASELINE.md`](../archive/PHASE0_BASELINE.md)、[`docs/archive/`](../archive/)

> 本文件只描述计划与阶段状态，不作为新功能已实现的证明。任何待办项只有在满足验收标准并通过全量/安全门禁后才可标为完成；过程性任务书与临时核对单在完成后归档到 `docs/archive/`，不要堆放在 `docs/dev/` 根下。


---

## P49 跨节点多 Agent 群聊协作：开发任务拆解与验收标准（2026-12-30）

**背景与目标**：此前群成员模型没有节点维度，群聊前端遗漏 `target_node` 透传，`'auto'` 在成员派发中被过滤退化为本机，且远端联邦任务不在 Hub `stateStore` 本地表中导致群气泡无远端文件卡、下载 404。P49 目标：允许在群成员花名册中拉入绑定不同节点（或 `auto` 联邦选路）的 Agent 成员并行跨节点协作，交付结果、执行状态与文件卡片统一汇聚回群线程，同时不放宽任何 canonical Role 权限、沙箱与 `data_policy` 约束。

### 任务拆解
- **P49.1 数据模型与成员级选路（后端）**
  - `agent_chat_group_members` 新增可空列 `node_id`（建表定义 + `PRAGMA table_info` 兼容迁移），`GroupChatMemberRecord` / `GroupMemberInputItem` 增加 `nodeId`；成员节点标识白名单校验（`'auto'` / `'local'` / 合法节点 ID 字符集）。
  - `POST /api/agent-chat/group/send` 与 `PUT /api/agent-chat/threads/:id/group` 支持 `nodeId` / `node_id` 字段透传。
  - `GroupChatOrchestrator` 按成员派发目标节点：`member.nodeId ?? options.targetNode ?? null`；`dispatchAndAwaitMember` 透传 `'auto'`（触发 `selectBestNodeForRole`）；`task-execution-engine` 将 `target_node == localNodeId` 归一为本机执行，避免误走远端。
  - 成员执行轮询与取消沿用联邦 run_id（`node:<id>::run_...`）的 `getTaskAsync` / `cancelTask` 通道。
- **P49.2 跨节点产物与文件下载代理（Hub ↔ Peer）**
  - Peer `KestrelDockRemoteServer` 新增 `GET /federation/task-file`（Bearer 鉴权 + 防环路）：`kind=workspace` 复用 `resolveSafeWorkspaceFileForDelivery` 路径/软链接/工作区边界校验，`kind=artifact` 严格 basename 与 runDir 边界校验，单文件 ≤50MB，响应带安全 CSP/inline 头。
  - Hub `NodeFederationManager.fetchRemoteTaskFile` 使用节点配置 URL（SSRF 防护）+ 节点 Bearer 凭证拉流（30s 超时、redirect manual、50MB 上限）；Hub `/api/tasks/:runId/workspace-file/download` 与 `/artifacts/:name/download` 识别联邦 run_id 并做租户归属核验后代理转发。
  - 新增 `buildFederatedTaskFileAttachments`：从远端任务 `artifacts` 与摘要/结果中安全相对文件名生成附件项，随成员气泡与总结气泡（及 `childRuns`）落盘，前端照常渲染卡片与预览链接。
- **P49.3 前端成员节点选择与透传**
  - `GroupMemberView` 增加 `nodeId`；`GroupMembersModal` 支持逐成员选择执行节点（默认跟随 / `auto` 联邦自动选路 / 本机 / 各已登记远端节点，弹窗自取 `api.getNodes()`）。
  - `GroupChatBar` 成员芯片显示节点徽标，`use-group-chat-controller` 保存配置透传 `nodeId`；`App.tsx` 群聊发送透传 `payload.nodeId` 到 `target_node`，自定义草稿成员映射带 `nodeId`。
  - 节点角色权限边界保持：远端只收 canonical Role + 有界 Agent 人格 overlay，远端本地强制 Role 工具/沙箱/`data_policy`。
- **P49.4 测试与验收**
  - 单元/集成测试覆盖：DB 列迁移与 `nodeId` 持久化、按成员不同节点派发参数、`'auto'` 透传、本地节点 ID 归一、防路径穿越的远端文件代理鉴权、跨节点附件卡片 URL 生成与下载链路（含真实第二进程联邦 peer 服务器联调）。

### 安全与约束
1. `nodeId` 仅作为联邦已知节点 ID 或 `'auto'`/`'local'` 标识，绝不允许直接传主机 URL/IP；节点必须在本地 `nodes.yaml` 已登记且启用。
2. 远端执行仍遵循 `remotePayload` 去 `agent_id` 规则，远端只按 canonical Role 和自身策略执行。
3. 跨节点文件下载不经未授权匿名通道：Hub 校验登录主体与任务租户归属，Peer 校验节点 Bearer 凭证，工作区路径做 `realpath` 防软链接逃逸。

### P49 验收记录（2026-12-30）
- **代码与类型检查**：`npm run typecheck`、`npm run build` 通过；`npm test` 全量测试 **exit 0，0 个失败文件**（含 P48 修正后的全量清单）。
- **新增测试**：`tests/unit/cross-node-group-chat.test.js`（纳入默认全量与安全清单）覆盖：
  1. `node_id` 建表与旧库 `ALTER TABLE` 迁移、成员 `nodeId` 持久化重开库读取、非法节点字符串拒绝；
  2. 编排器按成员各自目标节点派发（成员 `nodeId` 覆盖轮次级 `targetNode`、无配置时继承、`'auto'` 保留）与成员 `files` 聚合到总结气泡；
  3. `buildFederatedTaskFileAttachments` 生成 Hub 代理下载/预览 URL 并剔除 `../`、绝对路径等越界候选；
  4. **真实第二节点 `KestrelDockRemoteServer` 联调**：Hub 侧经 `callRemoteMcpTool('get_task')` 读取远端任务成功；`fetchRemoteTaskFile` 带凭证拉取工作区 `match3.html` 返回正确字节、`text/html` 与沙箱 CSP 预览头；`../outside` 路径穿越被拒；无 Bearer 直接访问 peer `/federation/task-file` 返回 401/403；
  5. `AgentTeamService` 层 `'auto'` 原样作为 `target_node` 传入派发请求并持久化成员 `nodeId`。
- **HTTP 与浏览器实测**：`PUT /api/agent-chat/threads/:id/group` 写入 `['tokyo-vps','auto']` 后 `GET` 原样返回（测试合成行已清理）；无头 Chrome 打开群成员弹窗确认每位成员行均渲染执行节点下拉框，选项包含 `默认（跟随本轮或本机）`、`联邦自动选路（auto）`、`本机（mac-m5）`。
- **运维注意**：本机（`mac-m5`）`~/.kestreldock/nodes.yaml` 当前 `nodes: {}` 未登记远端 peer，因此本机界面远端下拉默认只显示 `auto` 和本机；需跨节点派到具体 VPS 节点时，须先在本机 `nodes.yaml` 登记对应联邦节点，或在已配置集群 `nodes.yaml` 的 Hub 界面上操作。


---

## P50 跨节点 Agent 目录发现、能力缓存与精确远程调用：开发任务拆解（2026-12-30）

**目标**：让节点上配置的 Agent 可通过显式配置允许被其他节点发现与调用；各编排节点自动发现在线对端节点的 Agent 目录并缓存能力画像（秒级读取、按 digest 增量刷新、本地落盘兜底）；远端调用使用对端真实 `agent_id` 解析执行（使用其自身模型/Worker/权限绑定），而非退化为通用 Role。

### 任务拆解与验收
- **P50.1 Agent 暴露配置项**：`AgentDefinitionSchema`、`AgentOverlayEntrySchema`、`AgentOverlayPatchSchema` 与 `AgentRegistryEntry` 增加 `federation_exposure`（默认 `'off'`）、`federation_allowed_callers?: string[]`、`federation_max_concurrent?: number`；Overlay 持久化白名单同步；Agent 设置高级区提供「联邦发现/远程调用」开关。
- **P50.2 目录协议与脱敏能力卡片**：`FederatedAgentDirectoryEntryV1` 严格 Schema（不含密钥、路径、MCP 命令/env，禁 `UNSAFE_VALUE_PATTERN`），稳定 JSON 序列化计算 `digest`；`buildLocalAgentDirectory` 聚合本机 `AgentCapabilityProfile` 声明能力（与轻量状态）；MCP `list_agent_directory` 支持 `if_digest` 返回 `not_modified`；`remote-server` 提供 `/federation/agent-directory` HTTP 端点，`/federation/info` 携带 `agent_directory_summary`（计数+digest）。
- **P50.3 目录缓存与精确执行**：
  - `FederationAgentDirectoryCache`（内存 Map + JSON 原子持久化缓存文件，默认 TTL 120s 可配置；`if_digest` 刷新；single-flight 并发去重；`nodeFederation.probeNode` digest 对比秒级延长有效期；stale/离线标记）。
  - 远端派发增加受控 `remote_target_agent_id`（要求显式远端 `target_node`；Hub `planDispatchItem` 对该字段跳过本地 `unknown_agent` 检查并在 `remotePayload` 保留该字段；MCP `dispatch_task` schema 放行）。
  - Peer `dispatch_task` 处理二次强校验：本机 Agent 存在启用、`federation_exposure === 'callable'`、调用方在白名单内（若配置）、跨节点并发不超上限；通过后以本机 `agent_id` 调本地 `dispatchTask` 执行。
- **P50.4 聚合 API 与群聊拉远端 Agent 入群**：REST `GET /api/federation/agent-directory` 合并缓存与实时在线态（含 `stale`/`cacheAgeMs`/`source`）；群成员模型新增 `remoteAgentId` 字段（仅会话级，`nodeId` 指定远端节点，`agentId` 置空避免本地规范化误解析），`GroupMembersModal` 增加「从在线节点拉取远端 Agent」分组（展示模型/能力标签/缓存新鲜度并支持手动刷新目录）；`GroupChatOrchestrator`/`runMember` 支持 `remoteAgentId` 派发并复用 P49 跨节点结果与文件回群。
- **验收**：真实双节点联邦测试（两个真实 `KestrelDockDispatcher` + `KestrelDockRemoteServer`）证明：A 能发现并缓存 B 的可调用 Agent；默认 `off` 与 `metadata_only` 不可被调用；Peer 改为 `off` 后即使缓存未过期也被 Peer 拒绝；调用执行落在 B 的该 Agent 真实角色配置；目录 `if_digest` 命中不返回明细；缓存 TTL 内查询零网络请求；全量 `npm test` 通过。

### P50 验收记录（2026-12-30）
- **全量测试**：`npm test` **exit 0，0 个失败文件**（MCP 工具总数同步更新为 86，`list_agent_directory` 已加入 `core` 工具组）。
- **新增测试**：`tests/unit/federation-agent-directory.test.ts`（纳入安全清单，共 6 组全部通过）：
  1. 本地自定义 Agent `upsertAgent` 与系统 Overlay `upsertAgentOverlay` 三字段读写、null 清除回默认 `'off'`、非法枚举拒绝；
  2. 目录脱敏（剔除 URL 与绝对路径、隐藏 `'off'` 与禁用 Agent）、digest 与输入顺序无关；
  3. 缓存 TTL 命中零重复拉取、冷启动并发 single-flight 合并为 1 次请求、刷新失败保留旧数据 `stale=true` 并进入 30s 退避、重启后磁盘缓存对离线节点兜底返回；
  4. **真实双节点 Peer `KestrelDockRemoteServer` 联调**：MCP `list_agent_directory` 正确隐藏 `'off'`、`if_digest` 命中返回 `notModified` 空列表；`remote_target_agent_id` 调用在 Peer 上转化为该 Agent 的真实本机 `agent_id` 执行（`dispatchedReqs[0].agent_id === 'peer_callable_bot'` 且无二次转发 `target_node`）；`metadata_only` 与 `off` 远程调用被拒；`federation_allowed_callers` 绑定验签后的 `delegatedPrincipal.origin_node_id`；撤销为 `'off'` 后 probe 刷新触发缓存 digest 自动更新且立即调用被拒；
  5. 群成员 `remoteAgentId` 派发验证：`AgentTeamService` 透传 `remote_target_agent_id` 与目标 `nodeId` 且不设置本地 `agent_id`，成员 `agentId` 保持为 null；前端 `agent-form-payload` 往返保留 `federation_exposure` 与并发上限。
- **实机与浏览器验证**：`GET /api/federation/agent-directory` 实测 200（返回 `ttlMs: 120000` 与 `items`）；REST `PUT /api/agents/ops-assistant` 实测 `off → callable(并发2) → off` 往返一致；无头 Chrome 打开群成员弹窗确认「从在线节点拉取远端 Agent」卡片与刷新按钮正常渲染。本机服务已重启运行新代码。
- **运维与启用说明**：
  1. 远端 Agent 默认 `federation_exposure='off'` 不可见不可调，需在对应节点的 Agent「系统与高级设置 → 联邦发现与跨节点调用」中开启为「仅可发现」或「可远程调用」；
  2. 跨节点发现与执行依赖对端节点升级到含 P50 的版本（P50 之前版本的 peer 无 `list_agent_directory` 与 `remote_target_agent_id` 支持，缓存会优雅降级并记录错误、不中断其他节点查询）；
  3. 本机 `nodes.yaml` 若未登记远端 peer，聚合目录返回空列表；登记节点或于 Hub 界面使用即可发现。


---

## P51 安全边界加固、联邦并发收口与 `pi_worker` Linux UDS 真隔离桥接（2026-12-30）

**背景与目标**：在 `v0.14.6`（P49/P50/群聊版本化产出物/`pi_worker` MCP Bridge 落地后）的全面 Code Review 中识别出若干安全边界、并发竞态、群聊产出物状态机及 Linux 沙箱网络隔离问题。P51 在**不降级 `pi_worker`**、不破坏现有 CLI/HTTP/MCP 契约的前提下完成逐项加固与回归测试覆盖。

### 任务拆解
- **P51.1 联邦文件代理、远端 Agent 鉴权与并发限流加固**
  - `GET /federation/task-file`（支持 `HEAD` 与 `stat=1` 零正文探测）：增加租户与平台操作者隔离校验（非 `platformOperator` 必须匹配 `taskRow.auditContext?.tenantId`），`kind=workspace` 校验 `this.allowedWorkspaces`，`kind=artifact` 增加 `fs.realpathSync` 防止软链接逃逸。
  - `NodeFederationManager.fetchRemoteTaskFile` 改为流式读取并在超 50 MB 时立即中止（防止 `arrayBuffer()` 先 OOM），并新增 `statRemoteTaskFile`（`HEAD` 探测）供 `verifyRemoteWorkspaceFile` 零文件体校验，消除单次回复 12×50 MB 带宽/内存放大。
  - Hub 代理 `/api/tasks/:id/workspace-file/download` 与 `/api/tasks/:id/artifacts/:name/download` 统一在 Hub 侧使用 `getWorkspaceFileResponseHeaders(...)` 强制生成响应头，消除远端缺失 CSP 导致的同源 XSS 风险及大小写同名响应头重复问题。
  - `remote-server.ts` / `mcp-server.ts` 分离已验签的 `trustedOriginNodeId`（仅来自验签通过的 `delegatedPrincipal.origin_node_id`，不认未签名 `X-KestrelDock-Via`）用于 `federation_allowed_callers` 白名单校验，并在 `remote_target_agent_id` 分支透传 `inheritedCapabilityRequirements`。
  - `federation_max_concurrent` 跨节点并发计数下沉到 `KestrelDockDispatcher` 单例，并在 `await dispatchTask` 前同步预占槽位、终态或异常时释放，修复每次 HTTP `/mcp` 新建 Server 导致限流失效及 TOCTOU 竞态。
- **P51.2 多租户路由补齐、目录缓存并发修复与前端错误透出**
  - `isTenantScopedApiPath` 补齐 `GET /api/tasks/:id/workspace-file/download`、`GET /api/agent-chat/threads/:id/artifact-file` 与 `GET /api/federation/agent-directory`。
  - `FederationAgentDirectoryCache` 修复 `persistDisk` 同进程临时文件碰撞（追加随机 nonce）、`forceRefresh` 覆盖时旧 `inflight` `.finally` 误删新条目、以及 `notModified` 分支持久化刷新后的 `expiresAtMs`。
  - `GroupMembersModal` 展示联邦 Agent 目录加载失败错误提示，不再静默吞错。
- **P51.3 群聊版本化产出物流程修复**
  - `group-artifact-store.ts` 修复无扩展名文件（如 `Makefile`）`slice(0, -0)` 截断重命名问题；写入与快照目标前做 `realpathSync` 边界校验防软链接覆盖工作区外文件。
  - `group-artifact-flow.ts`：移除硬编码 `'tetris.html'` 默认名（改为 `'deliverable.html'`）；`artifact_crud` 增量修改失败时不推进版本、不覆写 `setThreadArtifact`、不谎报已更新；`trySnapshotLocalTarget` 仅快照目标文件或本轮启动后变更的文件避免误抓工作区既有无关文件；`ensureAtLeastOneCard` 防软链接并在无活跃产出物时登记 `setThreadArtifact` 避免回退卡片 404；`listChatMessages` 补传 `tenantId`；清理死函数 `discussionChildFallback`。
  - `teams.ts` `/api/agent-chat/threads/:id/artifact-file` 补齐 50 MB 文件体积上限校验。
- **P51.4 `pi_worker` MCP Bridge 升级与 Linux 真 `--unshare-net` UDS 沙箱桥接**
  - `PiMcpBridgeSession`：支持 Unix Domain Socket（Linux 默认）与 TCP loopback 双传输；`kdk-mcp-bridge.ts` 在 UDS 模式下用 `node:http` `http.request({ socketPath })` 通信；HTTP/UDS 请求增加读超时防护。
  - `PiMcpBridgeSession` 取消无差别整轮结果缓存：仅对显式声明 `annotations.readOnlyHint === true` 的 MCP 工具做缓存，其余有状态/写操作工具不缓存；改为**连续 3 次完全相同参数调用熔断**防死循环；透传 `callRes.images` 多模态内容（含 `ResolvedMcpTool.readOnlyHint` 元信息透传）。
  - Linux `bwrap` 沙箱升级：新增 `mcpBridgeSocketPath` 与 `inferenceBridgeUpstreamUrl`（面向 `worktree_rw_no_net` 的真 `--unshare-net` + UDS 桥接 + 独立 netns 内轻量回环转发器），使绑定联网 MCP 或 `loopbackProxy` 的 `pi_worker` 在 Linux 上**既不降级到 `generic_agent`，又完整保留 `--unshare-net`**（子进程任意 bash/代码无法直连外网或宿主机端口）。
  - `cli-worker.ts` 对 ACP `session/request_permission` 自动放行补充明确事件审计记录。

### 验收标准
- `npm run typecheck`、`npm run audit:prompts`、`npm test`（含 `npm run test:security`）全部通过。
- 新增/扩展单元测试覆盖 P51.1–P51.4 每一项修复（含跨租户 403、软链接拦截、未签名头伪造绕过拦截、跨 HTTP 请求并发上限、零正文 `HEAD` 探测、UDS MCP Bridge + 连续调用熔断 + 图片透传 + Linux `bwrap --unshare-net` 参数校验、无后缀文件快照、失败编辑不升版等）。

### P51 验收记录（2026-12-30）
- **静态检查与构建**：`npm run typecheck`（后端 + Web）、`npm run build`、`npm run audit:prompts`（`souls=20, skills=5, findings=0`）与 `git diff --check` 全部 0 错误通过。
- **专项单测与真实 Linux 沙箱实测**：
  - `tests/unit/p51-security-and-hardening.test.ts`（已纳入 `SECURITY_TEST_FILES` 安全清单）：6/6 通过（覆盖 `/federation/task-file` 跨租户拦截与 artifact 软链接拦截、零正文 `HEAD` 探测、`remote_target_agent_id` 伪造头拦截与跨 HTTP 请求并发限流、Hub 侧强制 CSP 无重复头、多租户路由白名单、目录缓存并发落盘/`forceRefresh`/`notModified` 持久化、无后缀文件名快照、软链接写拦截与编辑失败不升版）。
  - `tests/unit/pi-mcp-bridge.test.ts`：12/12 通过，含真实 Linux `bwrap --unshare-net` 端到端实测——验证 `pi_worker` 零降级运行、经 UDS MCP Bridge 与独立 netns 推理代理完成调用，同时沙箱内直连宿主机回环被 `--unshare-net` 拦截（`sandboxType: linux_bwrap_network_none_broker:worktree_rw_no_net`）。
  - 关联回归（`group-artifact-store`、`group-artifact-flow`、`federation-agent-directory`、`cross-node-group-chat`、`cli-worker-acp-permission`）全部通过。
- **全量回归说明（314 个测试文件）**：312/314 直接通过；仅 2 个与 P51 无关的既有环境/偶发项——`hub-release-cache.test.js` 出现 1/4096 随机末尾 `aa` 碰撞（重跑 6/6 通过），`subagent-proposal-contract-inheritance.test.js` 因未隔离本机 `~/.kestreldock/nodes.yaml` 触发发往远端 `mac-m5` 节点的既有环境依赖（已在 `BUG-098` 修复）。


---

## P52 Agent 输出质量闭环、定点修复升级与群级预算早停（已完成 · 2026-12-31）

**背景与目标**：系统全面进入以 Agent 为主的工作方式后，除 HTML 动画外，代码/技术报告/配置等高频交付物仍主要依赖 LLM 互审；返工阶段依赖 3,000 字截断摘要整段重写，易引发回归退化与同档位死循环；多轮群聊缺少轮次级总耗时/Token 预算与收敛早停。P52 在严格保持现有沙箱、`data_policy` 与向后兼容契约的前提下，补齐确定性质量门禁、结构化定点修复与群级预算治理。

### 任务拆解
- **P52.1 可插拔交付物校验器矩阵（`dispatcher/core/deliverable-verifiers.ts`）与 HTML 校验增强**
  - 定义统一 `VerificationFinding`（`id`、`verifierId`、`severity`、`location`、`expected`、`observed`、`reproHint`）与 `DeliverableVerificationReport` 契约。
  - **报告引用真实性校验器（`report_citation_verifier`）**：扫描交付正文/Markdown 中的 `file://` 路径、反引号相对路径与 `#L..` / `:line` 行号引用，在工作区边界内（含 `realpath` 越界/符号链接防护）确定性校验文件是否存在、行号是否越界，并检出未完成占位符（`TODO:`、`FIXME:`、`TBD`）。
  - **JSON & 敏感信息校验器（`structured_and_secret_verifier`）**：对 `.json` 交付物做严格语法校验，并复用 `secret-hygiene` 扫描交付正文与文本文件是否包含明文密钥/Token 泄漏。
  - **HTML 校验器增强（`html-artifact-verifier.ts`）**：在既有动画/报错/SSRF 拦截基础上新增**首屏空白检测**（`visibleContentRatio` / 文本与绘制体可见性）与**水平溢出检测**（`horizontalOverflow`），并接入统一 `VerificationFinding[]`。
  - **项目验证契约联动（`project_contract_verifier`）**：若目标工作区存在 `.kdk/verification.yaml`，复用 `loadProjectVerificationSpec` + `validateVerificationSpec` 提示项目验证契约状态并输出结构化建议/阻断项。
  - 提供 `formatSurgicalReworkPrompt(findings, passedChecks)`：把确定性缺陷转为定点修复清单，并显式列出“必须保持通过的既有检查项”防止回归。
- **P52.2 结构化定点返工（Surgical Rework）与返工自动升档（Rework Escalation）**
  - `GroupRunMemberParams` 增加可选 `reworkRound?: number` 与 `reasoningModeOverride?: ReasoningMode`。
  - `GroupChatOrchestrator`（`host_plan`/`coordinator_loop`）与 `group-artifact-flow.ts`（`all_discuss` 交付验收）接入 `runDeliverableVerification`：交付产物存在确定性 `high`/`critical` 缺陷时自动生成结构化 `VerificationFinding[]` 驱动返工；返工轮自动提升推理档位（第 1 轮返工提升至 `high`，严格受 `data_policy` 约束不越界），透传至 `AgentTeamService` → `dispatchAndAwaitMember(reasoningMode)`。
  - 在 `host_plan` 复审与 `all_discuss` 交付总结气泡 metadata 中持久化 `deliverableVerification` 摘要（含 `ok`、`verifiers`、`findingCount`、`reworked`、`escalatedReasoningMode`）。
- **P52.3 群聊轮次级预算硬顶与收敛早停（Budget Cap & Convergence Early-Stop）**
  - `RunGroupTurnOptions` 与 `POST /api/agent-chat/group/send` 支持可选预算参数 `max_total_wall_clock_ms` / `max_total_tokens`（或驼峰形式），带合理默认保护上限，并在群轮次执行过程中累加各子任务耗时与真实 `tokensUsed`（从 `stateStore.getTask(runId)` 读取）。
  - `group-artifact-flow.ts` 讨论阶段引入 `assessDiscussionConvergence(prevItems, currentItems)` 确定性收敛检测 + 预算水位守卫：当① 剩余时间/Token 预算低于 30%，或② 连续两轮未出现实质新增观点/分歧（文本归一化 Jaccard 相似度高且无新开放议题）时，自动提前收敛并进入交付/定稿阶段，避免无效空转。
  - 最终汇总气泡 metadata 写入 `turnBudget`（`elapsedMs`、`tokensUsed`、`maxWallClockMs`、`maxTotalTokens`、`earlyStopped`、`earlyStopReason`）。
- **P52.4 Web Dashboard 可视化透出与全量验收**
  - [ConversationStage.tsx](../../web/src/components/ConversationStage.tsx) 在群聊总结/交付气泡上简洁展示确定性校验徽标（通过/发现 N 项缺陷/已定点返工升档）与轮次预算/早停摘要芯片（悬浮查看详细 `findings` 与预算数据）。
  - 新增专项单元测试 `tests/unit/p52-quality-verifiers-and-budget.test.ts` 并纳入 `SECURITY_TEST_FILES`；通过 `npm run typecheck`、`npm run build`、`npm run test:security` 与 `git diff --check`。

### P52 验收记录（2026-12-31）
- **静态检查与构建**：`npm run typecheck`（后端 + Web）、`npm run build`（前端入口包 `276.97 kB` / gzip `89.07 kB`）、`npm run audit:prompts`（`souls=20, skills=5, findings=0`）与 `git diff --check` 全部 0 错误通过。
- **专项回归**：`tests/unit/p52-quality-verifiers-and-budget.test.ts`（已纳入 `SECURITY_TEST_FILES`）6/6 通过——覆盖工作区引用路径/行号真实性与越界符号链接安全忽略、JSON 语法/密钥泄漏（不回显密文）/项目验证契约联动、真实 Playwright Chromium 首屏空白与水平溢出检测、确定性校验阻断 LLM 橡皮图章验收并触发 `high` 推理升档定点返工、群轮次 Token/时间预算早停与讨论收敛检测、以及 Dashboard 徽标契约。
- **全量安全门禁**：`npm run test:runner` **16/16 pass**；`node scripts/run-tests.mjs --security --jobs 2`（249 文件）**1,471 pass / 0 fail / 5 skipped**（退出码 0）。


---

## P53–P55 阶段实施与验收记录（全部已完成 · 2026-12-31）

### P53 多 Agent 协作结构化交接、只读取证讨论与三层记忆演进（已完成 · 2026-12-31）
- **P53.1 结构化交接包（`AgentHandoffEnvelopeV1`）**：新增 `dispatcher/core/agent-handoff.ts`，在 `GroupChatOrchestrator` 与 `group-artifact-flow.ts` 中用结构化 `{ goalContract, summary, verifiedFacts, artifactRefs, openRisks, acceptanceChecks }` 替代裸文本截断，并内置 `redactSensitiveText` 防凭据外泄。
- **P53.2 讨论期 0-token 确定性预取证**：`collectWorkspacePreEvidence` 在 `all_discuss` 首轮前自动采集有界目录树（跳过 `node_modules`/`.git`/`dist`）、`.kdk/verification.yaml` 摘要与有界 `git status --short` / `git diff --stat`，为纯文本讨论提供真实代码底座。
- **P53.3 运行中中途纠偏（`Mid-Flight Steering`）**：`GroupChatOrchestrator.steerTurn` + `POST /api/agent-chat/threads/:id/group/steer`（已纳入 `isTenantScopedApiPath` 与跨租户隔离）+ `GroupChatBar.tsx` 实时注入栏，支持不取消在途任务直接追加高优先级纠偏约束并持久化 `stage: 'steering'` 轨迹。
- **P53.4 三层记忆与 SQLite FTS5 混合检索**：`agent_memory_entries` 向前兼容新增 `status`（`active`/`proposed`）与 `kind: 'rule'`；建立 `agent_memory_fts` 虚拟表（支持中英文 CJK bigram + BM25 检索与优雅降级），新增 `GET /api/agent-memory/:namespace/search`、`POST /api/agent-memory/:namespace/rules`、`POST /api/agent-memory/:namespace/rules/:key/confirm`，激活规则自动提权召回。
- **P53 验收记录（2026-12-31）**：`npm run typecheck`、`npm run build`（前端入口包 `278.52 kB` / gzip `89.57 kB`）、`npm run test:runner`（16/16 pass）与 `git diff --check` 全部通过；新增 `tests/unit/p53-handoff-steering-and-memory.test.ts`（纳入 `SECURITY_TEST_FILES`，4/4 pass）；全量 250 文件安全门禁 **1,475 pass / 0 fail / 5 skipped**。

### P54 分布式联邦流式事件、质量感知自适应选路与容错切换（已完成 · 2026-12-31）
- **P54.1 跨节点 SSE 实时事件流 + `P44.5` 多跳防环路收口**：Peer `remote-server.ts` 新增鉴权且租户隔离的 `GET /federation/tasks/:runId/stream` SSE 端点（推送 `snapshot`/`task_event`/`status`/`done`），`node-federation.ts` 提供 `subscribeRemoteTaskStream` 流式订阅客户端；`buildFederationMultiHopHeaders` 与 `TaskAuditContext.federationVia`/`federationHop` 完整实现入站 `X-KestrelDock-Via` 追加与 `X-KestrelDock-Hop` 递增，杜绝多跳转发覆盖绕过 HTTP 508 环路守卫。
- **P54.2 Quality-Aware 联邦选路与局部熔断**：新增 `dispatcher/core/federation-quality-routing.ts`（`NodeQualityLedger`），按 `(nodeId, roleId)` 追踪滚动成功率、EMA 延迟与连续失败数；3 次连续失败自动开启冷却熔断（`quality_circuit_open`），`selectBestNodeForRole` 融合历史质量调分并在冷却期内自动跳过不稳定节点。
- **P54.3 只读/幂等无感 Failover 与 CAS 产物去重**：`task-execution-engine.ts` 对 `'auto'` 路由的只读/幂等任务在遇传输/节点瞬时错误时按 `excludeNodeIds` 自动切换备用节点（非幂等写任务严格 fail-closed 不静默重放）；`/federation/task-file` 返回 `ETag` 与 `X-KestrelDock-Sha256` 并支持 `If-None-Match` 触发 `304 Not Modified` 零字节缓存命中。
- **P54 验收记录（2026-12-31）**：`npm run typecheck`、`npm run build`、`git diff --check` 全部通过；新增 `tests/unit/p54-federation-streaming-quality-and-failover.test.ts`（纳入 `SECURITY_TEST_FILES`，4/4 pass，含真实双节点 SSE 实流 + 508 环路 + CAS 304 联调）；全量 251 文件安全门禁 **1,479 pass / 0 fail / 5 skipped**。

### P55 Golden Eval 回归评测、Agent → Workflow 一键沉淀与可观测成本账本（已完成 · 2026-12-31）
- **P55.1 Golden Eval Harness**：新增 `dispatcher/core/golden-eval-harness.ts`（`GoldenEvalStore` 原子落盘 `<userDataDir>/evals/*.json`、`captureGoldenEvalCaseFromThread`、`evaluateGoldenCase` 联动 P52 确定性校验器、`runGoldenEvalSuite` 与 `compareGoldenEvalRuns` A/B 对比裁决）及 REST API（`GET/POST /api/evals/suites`、`POST /api/evals/suites/:suiteId/capture-thread`、`POST /api/evals/compare`）。
- **P55.2 Agent 轨迹 → Workflow 草案提炼**：新增 `dispatcher/core/agent-workflow-distiller.ts`（`distillThreadToWorkflowDraft`），自动解析群聊 `plan` 依赖分工、子代理 `childRuns` 或单 Agent 轨迹，自动追加 `quality_gate` 与 `artifact` 节点并产出合法 `schemaVersion: 1` Workflow DAG；开放 `POST /api/agent-chat/threads/:id/distill-workflow`（支持 `save_draft: true` 直接写入目录草稿），并在 Dashboard `GroupChatBar.tsx` 提供一键「⚡ 提炼工作流」按钮。
- **P55.3 Trace 时间线与返工成本账本**：新增 `dispatcher/core/trace-cost-analytics.ts`（`buildTaskTraceTimeline` 分类耗时火焰条 + `computeReworkCostLedger` 返工损耗率/早停/纠偏/验证统计）与 REST API（`GET /api/tasks/:id/timeline`、`GET /api/agent-chat/threads/:id/analytics`）；独立路由模块 `dispatcher/web/routes/p55-eval-distill.ts` 避免大文件膨胀；Dashboard `TaskDetailModal.tsx` 事件页新增可视化 `Trace Timeline` 耗时条。
- **P55 验收记录（2026-12-31）**：`npm run typecheck`、`npm run build`（前端入口包 `279.61 kB` / gzip `89.92 kB`）、`npm run test:runner`（16/16 pass）与 `git diff --check` 全绿通过；新增 `tests/unit/p55-eval-distill-and-analytics.test.ts`（纳入 `SECURITY_TEST_FILES`，3/3 pass）；全量 252 文件安全门禁 **1,482 pass / 0 fail / 5 skipped**。

---

## P56 全链路功能闭环与运维自愈增强（已完成 · 2026-12-31）
- **P56.1 Golden Eval Web 控制台 + `team` 用例真实执行**：`POST /api/evals/suites/:suiteId/run` 对 `targetKind === 'team'` 的回归用例调用真实 `agentTeams.runTeam(...)` 执行；在「智能体与团队 → 运行与质量（`AgentOpsPanel`）」新增独立 `GoldenEvalSection` 子页签，支持浏览套件与用例、自定义标签一键运行、查看历史 Run 指标与 A/B 对比裁决（`improved`/`regressed`/`neutral`）。
- **P56.2 单聊与群聊功能对齐**：`AgentChatHeader` 支持在有消息的单 Agent 对话中直接「⚡ 提炼工作流」、「📌 录为评测」并展示会话成本账本徽标。
- **P56.3 联邦远端任务 Trace Timeline 与线程成本统计**：`/api/tasks/:runId/timeline` 改用 `getTaskAsync` + `getTaskEvents` 完整兼容联邦远端任务；`/api/agent-chat/threads/:id/analytics` 补齐远端任务 Token 读取。
- **P56.4 自动提议 `proposed` 规则闭环**：`consolidateAgentMemoryEntry` 解析 Agent 返回的 `rule_proposals` 字段自动落盘 `status: 'proposed'` 待确认规则；`GroupChatOrchestrator.steerTurn` 自动把用户中途纠偏沉淀为团队命名空间的 `proposed` 规则候选，由操作者在 `MemoryPanel` 审核确认后正式生效。
- **P56.5 内部生命周期事件驱动事件日程自愈**：`WorkflowPlatformCoordinator` 工作流终态（`workflow.failed` / `workflow.succeeded`）与 `NodeFederationManager` 节点熔断事件（`node.circuit_opened`）自动调用 `dispatcher.emitScheduleEvent(...)` 触发匹配的 `triggerKind: 'event'` 常驻日程（防递归且异步非阻塞）。
- **P56.6 `NodeQualityLedger` 磁盘持久化**：为 `NodeQualityLedger` 增加原子 JSON 持久化（`<userDataDir>/node-quality-ledger.json`），Hub 重启后保留有效质量画像、EMA 延迟与熔断状态。
- **P56.7 远端联邦群成员产出物自动拉回 Hub 快照与 HTML 验收**：`group-artifact-flow.ts` 在本地未检出目标交付文件但远端成员产出对应附件时，经 `fetchRemoteTaskFile` 安全拉回 Hub 工作区并纳入 `verifyAndReworkTargetIfNeeded` 浏览器验证与 `v1/v2` 版本快照链。
- **P56 验收记录（2026-12-31）**：`npm run typecheck`（后端 + Web）、`npm run build`（前端入口包 `284.78 kB` / gzip `91.08 kB`，零分包告警）、`npm run test:runner`（16/16 pass）与 `git diff --check` 全绿通过；新增 `tests/unit/p56-closure-and-self-healing.test.ts`（纳入 `SECURITY_TEST_FILES`，4/4 pass）；全量 255 文件安全门禁核心回归全通（含 `remote-federation.test.js` 7/7 复验全绿）。

---

## P57 核心大文件模块化拆分（已完成 · `BUG-020` 关闭 · 2026-12-31）
- **P57 Wave 1（已完成）**：在不改变任何对外导出签名与行为的前提下，将 `dispatcher/core/workflow-coordinator.ts` 从 **5,518 行压降至 3,450 行（-2,068 行 / -37.5%）**，形成单向无环分层 `workflow/types.ts` ← `workflow/catalog-service.ts` ← `workflow/fleet-bundle-service.ts` ← `workflow-coordinator.ts`：
  - `dispatcher/core/workflow/types.ts`（329 行）：集中托管对外导出的接口契约与 `applyStageFulfillmentPolicy` 纯策略工具（由 `workflow-coordinator.ts` 原样 `export type` 再导出，100% 向后兼容）。
  - `dispatcher/core/workflow/catalog-service.ts`（818 行）：承接 P15.1–P15.2 工作流目录、绑定预检、旧版迁移、草稿/校验/发布/废弃/归档/回滚/版本删除及角色绑定/自定义工具提取逻辑。
  - `dispatcher/core/workflow/fleet-bundle-service.ts`（1,154 行）：承接 P21/P24 可移植 Bundle 导出/检疫/安装/卸载、舰队就绪度矩阵、建议提案执行与联邦自定义工具同步/拉回。
  - 边界守卫：`tests/unit/module-boundaries.test.ts` 新增断言禁止 `dispatcher/core/workflow/*` 反向依赖 `workflow-coordinator.ts`、约束 `workflow/types.ts` 保持纯叶子模块，并锁定 `workflow-coordinator.ts <= 3,600` 行。
- **P57 Wave 1 验收记录（2026-12-31）**：`npm run typecheck`、`npm run build`（前端入口包 `284.78 kB` / gzip `91.07 kB`）、工作流与边界定向套件（18/18 pass）、`npm run test:runner`（16/16 pass）、260 文件全量安全门禁（**1,514 pass / 0 fail / 5 skipped**）与 `git diff --check` 全绿通过（已提交 `b6cf747`）。
- **P57 Wave 2（已完成，2026-12-31）**：将 `dispatcher/core/workflow-coordinator.ts` 由 **3,450 行进一步压降至 1,466 行（较原始 5,518 行累计 -4,052 行 / -73.4%）**，抽出两个互不耦合的无环子模块：
  - `dispatcher/core/workflow/approval-artifact-service.ts`（473 行）：`WorkflowApprovalArtifactService`，承接审批上下文构建与截断、待审批列表、`approveWorkflowStage`（含交互式 `redoStages` 与输入覆写）、一等产物注册/血缘追踪/跨节点传输授权/保留期评估与 `evaluateWorkflowQualityGateDirect`。
  - `dispatcher/core/workflow/stage-executors.ts`（1,681 行）：`WorkflowStageExecutorService`，承接 `single`/`compete`/`team`/子工作流/`quality_gate`/`approval` 阶段执行、`finalizeStageFulfillment` 降级门禁、Blackboard CAS 合并及工作流到 Agent 记忆沉淀。
  - 边界守卫升级：`tests/unit/module-boundaries.test.ts` 锁定 `dispatcher/core/workflow/` ≥ 5 个子模块、零反向依赖 `workflow-coordinator.ts`、`types.ts` 纯叶子、`approval-artifact-service.ts` 与 `stage-executors.ts` 双向解耦，以及 `workflow-coordinator.ts <= 1,600` 行上限。
- **P57 Wave 2 验收记录（2026-12-31）**：`npm run typecheck`、`npm run build`、工作流定向回归（23/23 pass）、P15/P16/ops-workflows 全链路集成与单测（33/33 pass）、`npm run test:runner`（16/16 pass）、260 文件全量安全门禁（**1,514 pass / 0 fail / 5 skipped**）与 `git diff --check` 全绿通过（已提交 `30dbcc9`）。
- **P57 Wave 3a（已完成，2026-12-31）**：按清晰易读的 1:1 四域对称目录结构拆分 `dispatcher/core/mcp-server.ts`（**3,618 → 128 行，-96.5%**，100% 保持对外导出兼容）：
  - `dispatcher/core/mcp/context.ts`（219 行）：共享 `McpServerOptions`/`McpHandlerContext`、平台专有工具集合、租户/Trace 访问守卫、`compactTaskView`/`compactListNodesResult` 序列化器与审计辅助函数。
  - `dispatcher/core/mcp/definitions/{index,core-tasks,agents-schedules,workflows,ops-telemetry}.ts`：4 个领域 JSON Schema 定义模块（每文件 281–445 行）+ `index.ts`（50 行，负责聚合、分组校验与租户可见性过滤）。
  - `dispatcher/core/mcp/handlers/{index,core-tasks,agents-schedules,workflows,ops-telemetry}.ts`：与 `definitions/` 文件名 1:1 对称的 4 个领域处理器模块（每文件 412–677 行）+ `index.ts`（30 行分发器）。
  - 边界守卫：`tests/unit/module-boundaries.test.ts` 新增断言锁定 `dispatcher/core/mcp/` 无反向依赖、`context.ts` 纯叶子、`definitions/` 与 `handlers/` 双向解耦且文件名 1:1 对称、`mcp-server.ts <= 200` 行。
- **P57 Wave 3a 验收记录（2026-12-31）**：`npm run typecheck`、`npm run build`、MCP 与边界定向套件（41/41 pass）、`npm run test:runner`（16/16 pass）、260 文件全量安全门禁（**1,515 pass / 0 fail / 5 skipped**）与 `git diff --check` 全绿通过（已提交 `b9c8cfa`）。
- **P57 Wave 3b（已完成，2026-12-31）**：将 `dispatcher/core/dispatcher/task-execution-engine.ts` 由 **3,716 行压降至 1,042 行（-2,674 行 / -72.0%）**，在 `dispatcher/core/dispatcher/execution/` 下形成清晰的 3 模块无环结构（100% 保持对外导出兼容）：
  - `dispatcher/core/dispatcher/execution/types-and-helpers.ts`（505 行）：纯叶子契约、审计归一化、资源/存储预算解析、并发控制与子代理提案辅助函数。
  - `dispatcher/core/dispatcher/execution/dispatch-planner.ts`（800 行）：`TaskDispatchPlanner`，承接派单路由规划、Agent/Worker 选路、远端联邦 payload 组装与多跳自动 Failover。
  - `dispatcher/core/dispatcher/execution/task-lifecycle-runner.ts`（1,424 行）：`TaskLifecycleRunner`，承接本地任务执行生命周期、校验/后处理流水线、子代理委派钩子与有界退避重试。
  - 边界守卫与测试清理：`tests/unit/module-boundaries.test.ts` 锁定 `dispatcher/core/dispatcher/execution/` 无反向依赖、`types-and-helpers.ts` 纯叶子、`dispatch-planner.ts` 与 `task-lifecycle-runner.ts` 双向解耦及 `task-execution-engine.ts <= 1,150` 行；同步消除 3 个白盒单测的 `TaskExecutionEngine.prototype` 反射调用，改为直接调用公开模块化类方法。
- **P57 Wave 3b 验收记录（2026-12-31）**：`npm run typecheck`、`npm run build`、任务执行/故障切换/边界定向套件（53/53 pass）、`npm run test:runner`（16/16 pass）、260 文件全量安全门禁（**1,516 pass / 0 fail / 5 skipped**）与 `git diff --check` 全绿通过（已提交 `db67c90`）。
- **P57 Wave 3c（已完成 · `BUG-020` 正式收官，2026-12-31）**：将前端顶层壳层 `web/src/App.tsx` 由 **2,328 行压降至 1,497 行（-831 行 / -35.7%）**，建立清晰的 `web/src/hooks/` 顶层 Hooks 层与独立弹窗/命令模块（零 UI 行为变更、保留全部懒加载分包）：
  - `web/src/hooks/useDashboardCatalogs.ts`（273 行）：会话鉴权、16 接口全量目录刷新、`/api/stream` SSE 实时流与断线重连横幅、分页线程加载。
  - `web/src/hooks/useChatTreeActions.ts`（251 行）：侧栏对话树展开持久化、Agent/群聊节点选择与右键菜单动作（置顶/编辑/记忆/删除）。
  - `web/src/hooks/useThreadDialogs.ts`（229 行）+ `web/src/components/ThreadDialogs.tsx`（216 行）：删除会话预览/取消后台任务/确认与关联/转项目弹窗状态与视图解耦。
  - `web/src/hooks/useSubagentProposals.ts`（157 行）：子代理提案轮询、会话免问授权与审批决策流程。
  - `web/src/hooks/useHashRouteSync.ts`（137 行）：URL Hash 双向同步、初始路由恢复与抽屉工作流运行实时轮询。
  - `web/src/hooks/useWorkingProgress.ts`（103 行）：发送中活跃任务事件进度轮询与 `pendingTaskCompletion` 后台消息补偿轮询。
  - `web/src/lib/command-actions.ts`（156 行）：纯函数构建 `⌘K` 命令面板动作清单；同步去重 `App.tsx` 内单聊/群聊重复的提炼工作流与录制评测回调。
  - 边界守卫：`tests/unit/module-boundaries.test.ts` 新增断言锁定 `web/src/hooks/*`、`ThreadDialogs.tsx`、`command-actions.ts` 零反向依赖 `App.tsx` 及 `web/src/App.tsx <= 1,550` 行天花板。
- **P57 Wave 3c 验收记录（2026-12-31）**：`npm run typecheck`、`npm run build`（前端入口包 `290.18 kB` / gzip `93.06 kB`，零分包告警）、前端与边界定向套件（77/77 pass）、`npm run test:runner`（16/16 pass）、260 文件全量安全门禁（**1,517 pass / 0 fail / 5 skipped**）与 `git diff --check` 全绿通过。至此 **P57 全量完成，`BUG-020` 关闭**。

---

## P58 `v0.15.x–v0.16.x` 高频主路径打磨与远程运维闭环（主干已完成 · 2027-01-02）

> **阶段原则**：暂停横向堆叠新概念，先发布 `v0.15.0` 并通过真实日常高频使用（Dogfooding）收敛摩擦点，把现有强架构打磨成“前 5 分钟即上手、执行过程全透明、离开浏览器也能审批”的顺手工具。

- **P58.0 `v0.15.0` 发版前收口（已完成，2027-01-01）**：
  - 补齐 `dispatcher/core/mcp/handlers/ops-telemetry.ts` 中缺失的 `set_role_concurrency` 工具处理器（复用 `getTrustedApprovalActor` 鉴权与 `dispatcher.setRoleConcurrency` + 操作审计事件），并在 `tests/unit/bug-hardening-131-134.test.ts` 补齐单测。
  - 新增一页纸架构与目录导览图 [`docs/dev/architecture-map.md`](./architecture-map.md)（并接入 `docs/dev/README.md`），反映 P57 拆分后的 `workflow/`、`mcp/`、`dispatcher/execution/`、`web/src/hooks/` 清晰目录边界与不变量。
  - 发布 `v0.15.0` GitHub Release 并执行 Hub 全网托管升级，进入 1–2 周稳定实跑期。
- **P58.1 全链路实时流式过程与实时费用透出（已完成）**：
  - *P58.1a（已完成，2027-01-01）*：`extractToolProgressFromEvents` 扩展记录最近 6 步结构化工具/轮次轨迹与完成计数，`useWorkingProgress` 透出运行 `runId`/`nodeId`，`ConversationStage` 等待气泡新增实时计时器（`tabular-nums`）、执行节点标签、直达运行轨迹按钮以及默认折叠的原生 `<details>` 实时轨迹卡（不打扰短问答、长任务随时展开看进度）。
  - *P58.1b（已完成，2027-01-02 · `v0.16.0 / v0.16.x`）*：落地 `LiveTextStreamBus` 纯内存增量合批总线、`OpenAICompatBackend` SSE 解析与无损降级、任务 SSE `text_delta` 推送、前端实时 Markdown 流式气泡，以及实时 Token 计数 / 预估费用透出（对话进度气泡 `[data-working-token-meter]` + `TaskDetailModal` Token/费用明细）。
- **P58.2 交付物一等公民体验（已完成）**：
  - *P58.2a（已完成，2027-01-01）*：统一 `web/src/lib/artifact-preview.ts` 文件预览分类器，消息附件卡新增「抽屉预览 / 查看 Diff / 查看源码」按钮（不离开当前会话即可审阅代码、Markdown、JSON、Diff、图片与视频，HTML 同时保留浏览器打开与抽屉源码预览），`ArtifactPreviewDrawer` 扩展支持 `.tsx/.jsx/.css/.sql/.toml/.html/.svg` 等格式并增强键盘可滚动无障碍支持。
  - *P58.2b（已完成，2027-01-02 · `v0.16.0`）*：落地 `RunFileJournal` 写前快照、`changes.diff` 自动归档、冲突检测回滚 API（含运行中 409 防护）、抽屉内一键安全回滚与群聊产物版本 Diff/无损恢复。
- **P58.3 轻量级 IM / 移动端审批与通知通道（及云端 MCP 远程运维闭环）**：
  - *P58.3a（已完成，2027-01-01）*：落地 MCP 动态 `initialize.instructions`（覆盖 `core`/`workflow`/`ops` 与无模型节点 `backends_ok=false` 降级规则）、`run_node_shell` 零模型工具、Hub 专用 `ops_ssh` 密钥白名单底座（含明文 `sudo -S` 密码硬拦截与节点级 `allow_remote_shell` 开关）、内置 100% 零模型审批工作流 `ops.host-change`（接入 `ops-assistant` 白名单，定时巡检维持只读）、`bootstrap_vps_node` + `scripts/linux/bootstrap-new-node.sh`（支持公钥与一次性密码双模式零到一装机 Tailscale + KDK + 纳管 + 可选禁用密码登录）以及 `scripts/linux/setup-ops-ssh.sh` / `install-service.sh --ops-ssh-pubkey`。
  - *P58.3b（待推进）*：接入 Telegram / 飞书 / 企微等 Webhook/Bot 通知及移动端友好极简审批页，实现节点掉线、长任务完成与审批门禁的离屏触达。
- **P58.4 新手前 5 分钟 3 概念收敛与 3 个王牌场景（进行中 — P58.4a 已完成）**：
  - *P58.4a（已完成，2027-01-01）*：新增 `web/src/lib/starter-prompts.ts`，在空会话欢迎卡片中按当前对象（通用助手 / 运维管家 / 自定义 Agent / 群聊）提供 3 条中英文定制开场提示词，点击仅填入输入框并聚焦、绝不自动发送，零打扰活跃会话。
  - *P58.4b（待推进）*：简洁模式下外显概念收敛与 3 大高频闭环模板打磨。

---

## P59 `v0.16.0–v0.16.2` 轻装演进、`.kdk/` 扩展契约与测试行为契约化（已完成 · 2027-01-02）

- **P59.1 历史双轨债务清理（已完成 · `v0.16.0`）**：正式下线旧版 `agent_workflow` 双轨代码（移除 `agent-workflow-runner.ts` / `agent-workflow-repository.ts`、5 条 `/api/agent-workflows*` 路由与旧 MCP 工具，保留历史表与 `migrateLegacyWorkflowSpec`），统一收敛至 P15 Workflow 平台。
- **P59.2 `.kdk/` 项目级标准扩展契约（已完成 · `v0.16.0 / v0.16.x`）**：落地 `dispatcher/core/project-extensions.ts`，以只读、零代码执行、禁符号链接、有界字节截断方式加载项目 `.kdk/`（`instructions.md`、`skills/*/SKILL.md`、`workflows/*.yaml`、`verification.yaml`），按租户作用域自动注入非特权上下文，暴露 `GET /api/projects/:id/extensions` 与非破坏性脚手架 `POST /api/projects/:id/extensions/scaffold`，并在 Dashboard 项目详情弹窗（`ProjectExtensionsSection.tsx`）提供可视化状态、折叠预览与一键生成示例 `.kdk/`。
- **P59.3 测试体系行为契约化（已完成 · `v0.16.x`）**：新增零依赖 Preact 组件行为契约测试框架 [`tests/helpers/web-test-harness.ts`](../../tests/helpers/web-test-harness.ts)，将 P60 新手引导、P58 实时流式/预览、P47 简洁/专业分层、推理模式选择器、Dashboard UX 与 `TaskDetailModal` 取消确认等核心 UI 单测从 `fs.readFileSync` 源码正则迁移为真实组件渲染与交互断言，同时完整保留 `module-boundaries.test.ts` 的无环依赖与行数天花板门禁及静态 CSS/安全护栏。

---

## P60 新手开箱即用、CLI 升级与全链路体验收口（已完成 · `v0.16.1–v0.16.2` · 2027-01-02）

> **阶段目标**：消除全新安装“假就绪”与配置 20+ 工程字段的劝退墙，让任何用户在安装后 **60 秒内**即可接通大模型并成功发出第一轮对话，同时保留全部专业模式能力。

- **P60.1 后端真·就绪探测与 1-Step 原子配通 API**：
  - 新增 `dispatcher/core/onboarding-service.ts`，修复 Profile 占位本地后端（`local_primary`）未启动却误判 `ready: true` 的“假就绪”问题。
  - 新增 `GET /api/onboarding/status`：450ms 并行回环扫描本地推理服务（Ollama `11434` / oMLX `8800` / LM Studio `1234` / llama.cpp `8080` / vLLM `8000`），仅以布尔值安全检测云端环境变量（绝不回传 Key 原文），并汇总 4 项上手清单实时进度。
  - 新增 `POST /api/onboarding/quick-setup`：一次调用原子完成连通测探、推荐模型自动选择、后端写入、云端默认策略授权与 4 个核心能力槽位绑定；连通失败绝不写入脏配置并返回人话排障提示。
- **P60.2 Web Dashboard 首次配置向导、上手清单、概念速查与报错自愈**：
  - 新增 `SetupWizardModal.tsx`：仅在未检测到真实可用模型时自动弹出（可跳过，可从顶部 `? 引导` 重开），3 步完成场景选择 → 1 步云端 Key / 本地自动探测接入 → 选定开场任务直达对话。
  - 新增 `OnboardingChecklistCard.tsx`：对话欢迎区轻量可折叠/可关闭的 4 步上手进度卡（接通模型 / 首次对话 / 挂载项目 / 启用联网搜索或工具）。
  - 新增 `web/src/lib/chat-error-recovery.ts`：识别 `ECONNREFUSED` / `401` / `429` / `model_not_found` 等典型新手报错，渲染人话解释与一键修复操作按钮。
  - 顶部栏新增 `? 引导` 下拉菜单（配置向导 / 页面导览 / 30 秒核心概念速查卡 / `⌘K` 命令面板）。
- **P60.3 非侵入式页面聚光灯导览与 Dashboard 简洁模式深度瘦身**：
  - 新增零外部依赖的 `GuidedTourOverlay.tsx`（`data-tour` 锚点 + 聚光灯遮罩 + 键盘导航 + 自适应简洁/专业模式）。
  - `OmniComposer` 瘦身：单节点（`nodes.length <= 1`）自动隐藏节点下拉；简洁模式将「允许委派 / 思考深度」收入折叠选项气泡，主工具栏聚焦 `# 项目`、`⚡ 工作流`、`发送`。
  - `ModelsSettingsPanel` 与 `BackendEditorModal` 分层：基础模型页将「快速配置默认模型」与厂商预设卡片置顶，推理预算档位后置/折叠；编辑弹窗默认仅展示 4 项核心字段，将 `driver`/多 Key 池/`Probe & Compat` 收入 `<details>` 折叠高级区。
  - `WorkflowsWorkbench` 接入 `uiMode`（简洁模式隐藏 `.kdkwf` 打包与 `Fleet & Tools` 标签并折叠内置运维工作流）；移除左侧栏底部重复的简洁/专业模式切换器。
- **P60.4 CLI 开箱体验与场景化快速开始文档重构**：
  - 新增 `kdk setup`（零依赖 `node:readline/promises` 60 秒交互式配置）、`kdk doctor`（6 项一键体检与可复制修复命令，支持 `--json`）、`kdk update` / `kdk upgrade`（自动按节点身份区分 Hub 托管升级与 GitHub 直连校验升级，支持交互或 `--source auto|hub|github` 手动选源）与 `kdk web --open`（自动打开浏览器）。
  - `kdk --help` 顶部突出 6 条高频新手命令；更新 `scripts/install.sh` / `install.ps1` 安装完成收尾提示优先引导 `kdk setup` 与 `kdk web --open`。
  - 重塑 `README.md` / `README.zh-CN.md`、重写 `docs/user/getting-started(.zh-CN).md`（3 条独立 5 分钟路径 + 1 分钟模型配置 + 清理“v2 控制平面”等陈旧表述）并同步更新 `dashboard-guide(.zh-CN).md` 与 `docs/README.md`。

---

## P61 日常内置助手矩阵、通用 Skills 扩充、开箱群聊模板与一键免 Key 联网搜索（已完成 · 2027-01-02）

> **阶段目标**：在不膨胀底层 Role（保持 7 组 20 Role 精简边界、零破坏既有权限上限）的前提下，将日常高频对话能力从“单通用助手 + 运维管家”升级为开箱即用的 4 助手日常矩阵、9 项跨场景共享 Skills、3 套一键多 Agent 群聊模板与一键免 Key 联网搜索。

- **P61.1 内置系统助手扩充（`2 → 4`）与单节点简洁模式减噪**：
  - 统一受保护系统助手清单 `BUILTIN_SYSTEM_ASSISTANT_IDS`：`general-assistant`（✦ 通用助手）、`coding-assistant`（💻 编程助手，基于只读 `coding/scout` 基线 + `coding/code-review` & `coding/root-cause-debug`）、`office-assistant`（📄 文档与数据助手，基于 `office/doc_assistant` + Office 全套读写生成工具 + 4 项文档/表格/PPT/简报 Skills）、`ops-assistant`（🛡 运维管家）。
  - 均为系统内置可覆盖助手（支持自定义昵称/头像/SOUL/模型/工具覆盖与一键还原默认，禁止删除或隐藏，对应 Role 组关闭时优雅降级隐藏）。
  - 单节点（`localNodeOnly`）且处于简洁模式（`uiMode === 'simple'`）下，若 `ops-assistant` 尚未产生对话且未被用户显式置顶，自动收纳至侧栏「更多助手」折叠区，避免非多机运维用户视觉干扰；专业模式或多节点集群下仍常驻主列表。
- **P61.2 共享通用 Skills 扩充（`roles/_skills/`：`5 → 9`）**：
  - 新增 4 项高复用且严格通过 `npm run audit:prompts`（`findings=0`）的共享技能：`coding/root-cause-debug`（根因排障与回归验证）、`writing/structured-brief`（结构化文档/汇报与周报）、`data/csv-log-audit`（本地 CSV/JSON/日志统计核查）、`research/web-fact-check`（多源事实验证与时效标注）。
- **P61.3 群聊创建弹窗 3 套开箱场景模板**：
  - 新增 `web/src/features/chat/group-starter-templates.ts` 并在 `CreateGroupModal` 顶部提供一键填充预设卡片：①「💻 代码评审与修改组」、②「📊 深度方案与交付组」、③「🛡 跨节点排障与运维组」，自动回填群名称、协作策略、共享指令、协调者与当前节点可用成员。
- **P61.4 新手一键免 Key 联网搜索（DuckDuckGo MCP）**：
  - 新增后端 `enableKeylessWebSearch` 服务与 `POST /api/onboarding/enable-web-search` 接口：幂等装配内置 `duckduckgo` MCP 预设至用户配置，通过用户层 Role 覆盖授权 `general/researcher`（不改动仓库内置 `roles/general/researcher/role.yaml` 默认只读/本地基线），并为 `general-assistant` 启用 `cloud_allowed` + `duckduckgo` MCP 绑定。
  - 前端 `OnboardingChecklistCard` 步骤 4 新增「🌐 一键开启免 Key 搜索」按钮与状态提示。

---

## P62 外部 Worker 与内置 Role 解耦（已完成 · 2027-01-02）

> **阶段目标**：彻底解耦“底层 Role 职责边界”与“具体第三方 CLI/ACP Worker 厂商”，让任何用户配置的外部 Worker（Claude Code / Codex / Kimi Code / Gemini CLI / Hermes / 自定义本地 CLI）自动接入文件写入通道、群聊协作与按需日常助手创建，未配置对应工具的用户不再看到死选项。

- **P62.1 厂商无关内置角色 `general/cli_writer` 与 `external:*` 通配策略**：
  - 新增 `roles/general/cli_writer/role.yaml` 与 `SOUL.md`（`adapter: cli_worker`，`allowed_workers: [external:*]`，不绑定任何特定厂商 ID），将 `general/kimi_code_writer` 降级为向后兼容的废弃别名。
  - `WorkerRegistry` 与 `worker-health.ts` 原生支持 `external:*` 动态展开与安全校验（仍严格强制校验 Worker 已注册、已启用且满足 `data_policy` / `local_only` 网络边界）。
- **P62.2 Worker 声明式能力标签与动态文件写入通道**：
  - 为 `ExternalWorkerConfig` 新增可选 `capabilities`（如 `code_edit` / `file_write` / `shell` / `acp` / `general`）与 `workerSupportsFileWrite()` 判定。
  - `SubagentProposalChannelId` 泛化新增 `'external_worker_write'`（携带 `workerRef` 并在执行时透传 `constraints.worker`，保留 `'kimi_code_write'` 兼容旧库记录）；`file-write-channels.ts` 接入 `WorkerRegistry` 动态生成本机实际可用且符合 `parentDataPolicy` 的外部写入通道，并清理个人称谓残留。
- **P62.3 能力驱动的群聊选路打分**：
  - 移除 `group-artifact-flow.ts` 中的 `/kimi_code|claude|codex/i` 硬编码厂商正则，改按外部 Worker 能力与角色写权限打分。
- **P62.4 外部 Worker 一键创建用户级日常助手**：
  - 新增 `POST /api/workers/:id/create-assistant` 与 `WorkersSettingsPanel` 卡片「🤖 建为日常助手」按钮，按需在用户层 `~/.kestreldock/agents.yaml` 生成绑定 `general/cli_writer` + `preferred_worker` 的可自由编辑/删除日常助手。

---

## P63 对话多模态附件即贴即问、长会话上下文一键压缩与消息分叉/重生（已完成 · 2027-01-02）

> **阶段目标**：围绕“每天最常做的 3 个对话动作”深度打磨——截图直接 `Ctrl+V` / 拖文档即问、长会话一键瘦身省 Token、从任意节点分叉新话题或重新生成回复。

- **P63.1 聊天输入多模态附件全链路（剪贴板粘贴 + 拖拽上传 + 零污染多模态直传）**：
  - 新增 `dispatcher/core/chat-input-attachments.ts` 与严格校验的 `DispatchRequest.inputs.inline_images`（单次最多 5 个、单文件 `<= 4 MB`、白名单 MIME `image/png|jpeg|webp|gif`），`GenericAgentAdapter` 原生直传 `image_url` 多模态内容而不向用户 Git 工作区写入临时文件。
  - 办公文档（`.docx`/`.xlsx`/`.pptx`）自动经内置 OOXML 提取器解析结构化 Markdown，代码/CSV/日志/JSON 自动做有界安全摘录注入请求上下文；用户气泡展示附件元数据芯片。
  - `OmniComposer` 新增 `📎 附件` 按钮、剪贴板截图粘贴（`onPaste`）、拖拽高亮投放（`onDragOver`/`onDrop`）与缩略图预览移除条。
- **P63.2 长会话上下文占用仪表与一键 `/compact` 压缩检查点**：
  - 新增 `dispatcher/core/chat-context-compaction.ts`：估算当前线程活跃上下文 Token 占用比与压缩建议，提供确定性结构化摘要蒸馏（保留目标需求、关键结论、涉及文件路径与待办，严格有界），并支持 `POST /api/agent-chat/threads/:id/compact` 写入压缩检查点消息。
  - `buildConversationContext` 自动从最近一次压缩检查点续接（摘要 + 检查点后的最新轮次），大幅降低长对话 Token 消耗；`AgentChatHeader` 展示上下文占用徽标与「🗜 压缩上下文」按钮，对话流以折叠检查点卡展示压缩记录。
- **P63.3 消息级分叉与重新生成**：
  - 新增 `POST /api/agent-chat/threads/:id/fork`（租户隔离复制截至目标消息的完整前缀为独立新线程，继承项目与目标 Agent）。
  - `ConversationStage` 在消息头提供轻量化 `⑂ 分叉` 按钮及最新助手回复的 `↻ 重新生成` 按钮。

---

## P64 Agent 独立 MCP 自主绑定与交互简化（已完成 · 2027-01-03）

> **阶段目标**：消除“先改底层 Role 蓝图、再给日常助手绑 MCP”的两步割裂体验，让所有已配置 Agent 直接绑定全局 `McpClientPool` 内已启用且符合 `data_policy` 的 MCP Server，同时保留非独立运行期子代理的严格收窄上限。

- **P64.1 解耦独立 Agent 的 Role MCP 上限，保留全局池与 `data_policy` 双重安全红线**：
  - `resolveEffectiveAgentRuntime`（`dispatcher/core/agent-effective-config.ts`）对独立配置的 Agent（4 个内置日常助手、自定义助手、自定义 Subagent 与显式覆盖层）允许直接绑定 `McpClientPool` 中已注册启用的 MCP Server，并通过 `validateMcpBindings` 严格强制校验 Server 存在/启用与 `local_only` 禁止外网 `allow_egress` MCP；非独立调用（如 LLM 动态创建的 `agent_spec` 运行期子代理）继续走 `narrowMcpSubset` 严格收窄基线。
  - `updateAgentPersona` / `upsertAgentOverlay` / `upsertAgent` 在变更 `data_policy` 时同步强制复检既有 `mcp_tools`，防止先绑外网 MCP 再降级 `local_only` 的绕过路径；`updateAgentPersona` 支持可选原子切换 `data_policy`。
  - `enableKeylessWebSearch`（P61.4）简化为直接绑定至 `general-assistant`，不再污染共享底层 Role `general/researcher`。
- **P64.2 Dashboard Agent MCP 卡片化勾选与一键策略自愈**：
  - `PersonaConfigSection.tsx` 将“收窄 Role 白名单”下拉升级为直观的全局已注册 MCP Server 勾选卡片清单（标明 `仅本地` / `联网 egress` / `已禁用` 状态，支持内联工具白名单过滤与 `发现工具`）；遇到 `local_only` 冲突时内联提供「一键切换为允许云端 (`cloud_allowed`)」操作并随人设保存原子提交。
- **P64.3 单聊日常助手同轮 Subagent 真并行 Fan-Out**：
  - `GenericAgentAdapter`（`dispatcher/adapters/generic-agent.ts`）识别同轮连续发出的多条 `delegate_subtask` 调用，按 `MAX_CONCURRENT_DELEGATIONS = 4`（对齐底层 `maxConcurrentChildren: 4`）有界并行执行，同时严格保持单轮 `MAX_DELEGATIONS_PER_RUN = 6` 预算、`AgentSession` 工具追踪、单子任务异常隔离与按原始 `tool_call_id` 顺序回填结果，并发出 `delegation_parallel_batch_start/end` 可观测事件。

