# KestrelDock 统一研发路线图（现行版）

> - **定位**：日常维护的唯一现行路线图（仅保留产品方向、规范规则、里程碑状态总表与未结/暂缓事项）。
> - **当前基线**：`main`（已同步合并远端 `origin/main` `v0.14.4` / `d43f0c7`；已完成 **P48 工程严谨度、实证验证、多模型治理与 Dashboard 前端接入**）。
> - **最近核对日期**：2026-12-30（已合并远端 `v0.14.4` 更新；完成 P48.0–P48.6 前后端与 Dashboard 全链路接入并在双语 README 增设开源致谢条款）。
> - **详细历史记录**：P0–P45 每个阶段的逐项验收清单、原始基线快照与完整变更日志表（原 2564 行版本）已原样归档在 [`docs/archive/roadmap-history-2026-12.md`](../archive/roadmap-history-2026-12.md)，避免现行路线图膨胀难读。各专题设计原理以 `docs/dev/` 下 8 份现行设计文档为准。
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

### 4.1 Required implementation record per item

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

---

## 3. Milestone Summary（P0–P45 里程碑总表）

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
| P44 | 运维专属 Agent `ops-assistant`（`ops/operator`）与 5 个内置 `ops.*` 工作流、自治策略、CLI/Dashboard | P44.1–P44.4 已完成（随 `v0.14.0` 发布）；**仅 P44.5 多跳请求头硬化未做**；运维定时计划默认 `enabled: false` | `agent-runtime-and-registry.md`, `cli-reference.zh-CN.md` |
| P45 | 工作流会话归属/级联删除与通用助手→运维管家同会话专家转交（`consult_ops_assistant`） | 已完成（随 `v0.14.0` 发布；已确立为后续新增领域专属 Agent 的标准范式） | `agent-runtime-and-registry.md` §2.5 |
| P46 | 权限档位（Permission Profile）与分层职责精简（权限一次配置） | **已完成（P46.1–P46.3）**：权限模型与持久化、默认「跟随 Role 基线」+ 显式三档覆盖、运行时按 Agent 显式档位裁决、会话级子代理同类免问授权、审批批量处理、Role 基线折叠 | `permission-profiles-design.md` |
| P47 | 开箱体验收敛：Agent 树形单/群聊、两层配置、简洁/专业双模式与单包边缘运行模式 | **已完成（P47.1–P47.4）**：左侧 Agent/群聊树形导航与原地建 Agent/建群（`c54272b`）、设置与权限两层化 + 系统默认助手（`general-assistant` / `ops-assistant`）开箱引导与一键还原、Dashboard 全局「简洁模式 / 专业模式」一键切换、`kdk serve --mode edge` 边缘轻量运行模式（替代 P17 静态三包拆分） | `dashboard-guide.zh-CN.md`, `architecture.md` |
| P48 | 工程严谨度、实证验证与多模型治理增强（参考 `cursor/plugins/pstack`） | **已完成（P48.0–P48.6，2026-12-30）**：双语 README 开源致谢条款、脱盲跨厂商 Arena/Pick+Graft 与 `interrogate` 实证对抗审查、追加式 Decision Trail + 事件流 `Attention` 审计与门禁防自审/放宽会签、项目级实证验证契约（`.kdk/verification.yaml` + Feature Map + REST API）、全局推理预算档位（`small`/`medium`/`large`）+ L1 执行底线 + Fresh Subagent 交接包、提示词反膨胀审计（`npm run audit:prompts`）与 2 份核心并发状态机 TLA+ 规格，以及 **Web Dashboard v3 全量 UI 接入**（模型设置全局预算档位、团队页脱盲擂台/对抗审查发起器与详情视图、审批抽屉/详情页 `Attention` 风险与决策轨迹、项目详情页验证契约自动脚手架与编辑器） | `p48-rigor-verification-and-governance.md` |

---

## 4. Current Open / Deferred / Scoped-Out Inventory（现行待办与暂缓清单）

### 4.1 仍开放的可开发项（Open）

| 编号 / 项目 | 具体内容 | 前置条件 / 优先级 |
| :--- | :--- | :--- |
| **P44.5 联邦多跳循环请求头硬化** | 在 `callRemoteMcpTool` 中对入站 `X-KestrelDock-Via` 追加本机节点 ID（而非覆盖），并基于入站值递增 `X-KestrelDock-Hop`，防止多跳转发重盖请求头绕过 HTTP 508 环路守卫 | 独立安全硬化项，可随时排期（低优先级，当前星型拓扑未触发） |
| **`mac-m5` 占位部署档案清理（可选）** | 代码已修复 `not-configured` 占位档案不再误报 `managed=true`（已在 `v0.14.0` Hub 验证 `mac-m5 managed=false`）；可选地从 Hub `deployment-profiles.yaml` 中删除该占位块使档案表更干净 | 纯整洁性可选项，非 Bug |


### 4.2 等待外部环境或操作者触发（Blocked / Pending External Condition）

| 编号 / 项目 | 当前状态 | 触发条件 |
| :--- | :--- | :--- |
| **`P26.8` Windows 原生 `.ps1` 解析与 `-DryRun` 冒烟** | 代码与 Linux/macOS 门禁早已完成，仅剩 Windows PowerShell 5.1/7 原生冒烟未跑 | **等待 Windows 主机上线**（`allen-laptop` 上线后顺带可把该机升级到 `v0.14.0` 并执行冒烟） |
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

---

## 6. 参考文档与归档索引

- 现行设计专题（`docs/dev/`）：[`architecture.md`](./architecture.md)、[`dispatcher-and-security.md`](./dispatcher-and-security.md)、[`worker-routing-and-readiness.md`](./worker-routing-and-readiness.md)、[`agent-runtime-and-registry.md`](./agent-runtime-and-registry.md)、[`workflow-platform-design.md`](./workflow-platform-design.md)、[`federation-and-deployment.md`](./federation-and-deployment.md)、[`sandboxes-and-platforms.md`](./sandboxes-and-platforms.md)、[`observability-assets-and-lifecycle.md`](./observability-assets-and-lifecycle.md)
- 开发与缺陷记录：[`development.zh-CN.md`](./development.zh-CN.md)、[`development.md`](./development.md)、[`bug-tracker.md`](./bug-tracker.md)、[`prompt-engineering-guidelines.md`](./prompt-engineering-guidelines.md)
- 历史路线图快照（P13–P45 逐项清单与完整变更日志）：[`docs/archive/roadmap-history-2026-12.md`](../archive/roadmap-history-2026-12.md)
- 已完成迁移核对单与历史 SDD 设计/计划稿：[`docs/archive/V3_V2_PARITY_CHECKLIST.md`](../archive/V3_V2_PARITY_CHECKLIST.md)、[`docs/archive/superpowers/`](../archive/superpowers/)
- 早期基线与旧版发布说明：[`docs/archive/PHASE0_BASELINE.md`](../archive/PHASE0_BASELINE.md)、[`docs/archive/`](../archive/)

> 本文件只描述计划与阶段状态，不作为新功能已实现的证明。任何待办项只有在满足验收标准并通过全量/安全门禁后才可标为完成；过程性任务书与临时核对单在完成后归档到 `docs/archive/`，不要堆放在 `docs/dev/` 根下。
