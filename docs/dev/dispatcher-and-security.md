# 调度器、安全边界与入口层设计

> **适用场景**：排查任务派发失败、权限拦截（`PolicyViolationError`）、角色加载异常、MCP / Remote OAuth 认证错误、并发排队阻塞、任务恢复或配置解析问题。

---

## 1. 模块边界与源码清单（39 个文件）

### 1.1 入口、策略、角色/技能、MCP 与核心调度（26 文件）

| 源码文件 | 核心职责 | 关键导出 / 入口 |
| :--- | :--- | :--- |
| `dispatcher/runtime.ts` | 运行时总装配入口：初始化配置、状态存储、后端路由、平台沙箱、调度器、Pro Hook | `createRuntime` / 启动装配逻辑 |
| `dispatcher/cli/index.ts` | `kdk` 全部 CLI 子命令解析、参数校验与输出格式化 | `main` / 子命令分发器 |
| `dispatcher/core/dispatcher.ts` | 核心调度门面 `KestrelDockDispatcher`：组装子服务、对外暴露任务派发、批量并发扇出 `dispatch_batch`、审批与管理视图 | `KestrelDockDispatcher`, `DispatcherOverrides`, `PatchPreview` |
| `dispatcher/core/dispatcher/task-execution-engine.ts` | 单任务执行内核：准备上下文/沙箱/模型路由、运行 Adapter、`extract_markdown` 结构化提取、Agent 级 MCP 预算与 `invoke_workflow` 工具执行 | `TaskExecutionEngine` |
| `dispatcher/core/dispatcher/worktree-approval-service.ts` | `coding/writer` 补丁审阅、批准合入、驳回与 worktree 清理服务 | `WorktreeApprovalService` |
| `dispatcher/core/policy.ts` | 核心安全门禁：工具权限层级、Shell 命令白/黑名单、工作区路径合法性、禁用覆盖校验、数据合规 | `validateDispatchRequest`, `assertToolPermission`, `assertShellCommandPermission`, `assertWorkspaceAllowed`, `assertNoForbiddenOverrides`, `assertDataPolicyCompliance`, `PolicyViolationError` |
| `dispatcher/core/registry.ts` | 项目、角色、工具与节点元数据总注册表 | 注册表查询与解析接口 |
| `dispatcher/core/role-manager.ts` | 角色生命周期管理：扫描 `roles/`、加载 `role.yaml` / `SOUL.md`、绑定共享 `skills` 并校验所需工具（fail-closed） | `RoleManager` |
| `dispatcher/core/role-layers.ts` | 三层角色叠加解析（内置 `<install>/roles` < 用户 `~/.kestreldock/roles` < 项目 `.kestreldock/roles`） | 分层合并与冲突覆盖规则 |
| `dispatcher/core/skills.ts` | **P32 标准化共享技能引擎**：解析 `roles/_skills/**/SKILL.md` v1 Frontmatter、路径穿越/软链拦截、工具前置条件强校验与 L1 提示词安全注入 | `loadSharedSkills`, `resolveRoleSkills` |
| `dispatcher/core/session-deletion-service.ts` | 会话安全删除与文件隔离清理服务（预览任务/文件/字节数、拒绝活跃/待审批任务、保留项目源码与工作流引用产物） | `SessionDeletionService` |
| `dispatcher/core/scheduler.ts` | 任务并发队列、优先级/槽位控制、超时与取消管理 | 任务队列调度器 |
| `dispatcher/core/prefix.ts` | 提示词前缀构造与 KV-Cache 友好装配（静态系统段前置，动态任务段后置） | 前缀构建函数 |
| `dispatcher/core/schema-validator.ts` | JSON Schema 校验器与 `extract_markdown` 结构化提取器 | Schema 编译与 `validateOrExtract` |
| `dispatcher/core/secret-hygiene.ts` | 敏感凭据扫描与自动打码（API Key / Bearer / Private Key / OAuth Secret） | 脱敏过滤器 |
| `dispatcher/core/tenant-scope.ts` | 多租户作用域边界与跨项目/跨节点访问隔离校验 | Tenant Scope 校验器 |
| `dispatcher/core/edition-profile.ts` | `lite` / `standard` / `pro` 发行版能力矩阵与联邦协议版本协商 | `getRuntimeEditionProfile`, `resolveRuntimeModules`, `negotiateProtocolVersion` |
| `dispatcher/core/mcp-server.ts` | 本地 stdio MCP Server：暴露 KestrelDock 任务、Agent、工作流、定时任务、记忆与运维工具给宿主 | MCP Tool 注册与处理 |
| `dispatcher/core/mcp-tool-groups.ts` | MCP 工具分组与按配置按需裁剪（降低客户端上下文 Token 占用） | 工具组定义与过滤 |
| `dispatcher/core/mcp-client-pool.ts` | 下游外部 MCP Server 连接池（供 Agent 级绑定的外部 MCP 工具按预算调用） | MCP 客户端复用池 |
| `dispatcher/core/remote-server.ts` | 远端 HTTPS MCP / REST / OAuth 2.0 授权服务（含 30 天 Refresh Token 与短期 Auth Token 签发） | Remote HTTP Server + OAuth Handler |
| `dispatcher/core/project-manager.ts` | 已注册项目管理、Git 仓库探测、`coding/writer` 独立 `git worktree` 创建与合并/清理 | `ProjectManager` |
| `dispatcher/core/state-store.ts` | 持久化状态存储门面 `StateStore`（聚合 `dispatcher/core/store/*` 各领域仓储） | `StateStore` |
| `dispatcher/core/task-recovery.ts` | 进程异常退出后的孤儿任务检测、状态收敛与 worktree 清理恢复 | 启动期恢复流程 |
| `dispatcher/core/config.ts` | `~/.kestreldock/config.yaml` 解析、默认值补齐、环境变量覆盖与热更新校验 | 配置加载器 |
| `dispatcher/core/installer.ts` | 本机目录初始化、配置模板生成与服务/环境自检引导 | 初始化安装辅助 |
| `dispatcher/core/types.ts` | 全局核心 TypeScript 类型定义（Task / Role / Agent / Backend / Node / Policy / Fulfillment） | 共享契约类型 |
| `dispatcher/core/version.ts` | 版本号读取与语义化版本比较工具 | `KDK_VERSION` / semver helper |

### 1.2 SQLite 持久化仓储分层（`dispatcher/core/store/` — 11 文件）

| 源码文件 | 核心职责 |
| :--- | :--- |
| `dispatcher/core/store/schema.ts` | SQLite 表结构初始化、增量迁移（含 `BUG-011` `agent_memory_entries` 租户分区主键迁移）与索引维护 |
| `dispatcher/core/store/sqlite-helpers.ts` | WAL 模式配置、事务封装与参数绑定工具 |
| `dispatcher/core/store/task-repository.ts` | `tasks` / `task_events` 读写、状态迁移与活跃任务查询 |
| `dispatcher/core/store/session-repository.ts` | 会话元数据、对话线程（`agent_chat_threads` / `agent_chat_messages`）租户归属校验与倒序分页 |
| `dispatcher/core/store/artifact-store.ts` | 任务产物落盘、摘要哈希计算与安全路径读取 |
| `dispatcher/core/store/agent-workflow-repository.ts` | P11.4 临时 DAG 工作流持久化与事件分页 |
| `dispatcher/core/store/workflow-repository.ts` | P15 工作流目录版本、运行态快照、审批记录、产物血缘持久化 |
| `dispatcher/core/store/schedule-repository.ts` | P35 常驻 Agent 定时任务定义与执行历史仓储 |
| `dispatcher/core/store/team-repository.ts` | P36–P40 多 Agent 团队会话、共享 Blackboard（CAS 乐观锁）与租户隔离持久化记忆（`agent_memory_entries`） |
| `dispatcher/core/store/metrics-repository.ts` | 统一指标采样点与窗口聚合存储 |
| `dispatcher/core/store/operations-repository.ts` | 运维事件、事故单、修复提案与 Runbook 执行记录持久化 |

---

## 2. 核心设计原理与关键流程

### 2.1 `KestrelDockDispatcher` 派发链路

1. **输入标准化与策略前置门禁（`policy.ts`）**：
   - 调用 `assertNoForbiddenOverrides` 拒绝调用方伪造高权限参数。
   - 调用 `validateDispatchRequest` 核验目标角色存在性、项目已注册状态以及租户边界（`tenant-scope.ts`）。
   - 调用 `resolveRealPathOrAncestor` 与 `assertWorkspaceAllowed`，防止符号链接越界读取宿主机敏感路径。
   - 调用 `assertDataPolicyCompliance` 校验敏感数据不得发往未经允许的外部云端后端。
2. **批量派发并发扇出（`dispatch_batch`）**：
   - 早期串行 `for ... await` 导致跨 6 节点 24 任务耗时 ~17s；现按目标节点分组后以 `Promise.all` 并发扇出，将多节点批量派发端到端墙钟耗时压缩至 2s 量级，同时保持单节点内部受 `scheduler.ts` 槽位限流保护。
3. **KV-Cache 友好的提示词装配（`prefix.ts`）**：
   - 固定角色 `SOUL.md` 与稳定 `SKILL.md` 片段作为稳定前缀，确保本地推理后端（如 oMLX / vLLM）最大化复用前缀缓存；易变的任务上下文与文件切片置于尾部。
4. **`coding/writer` 安全写回流程（`project-manager.ts`）**：
   - 派发写任务时自动派生独立 `git worktree`；任务结束后生成 `PatchPreview`，必须经 `kdk diff` / `kdk review-patch` / `kdk approve`（或 Dashboard 审批动作）才合并回目标分支。

### 2.2 权限分层与工具门禁（`policy.ts`）

`policy.ts` 通过 `TOOL_PERMISSION_LEVELS` 与 `DETERMINISTIC_TOOL_PERMISSIONS` 强制区分只读、受限测试、工作区写入和系统运维四档权限：
- 只读角色禁止调用 `MUTATING_DETERMINISTIC_TOOLS`。
- Shell 命令在进入沙箱前还会过 `assertShellCommandPermission`，拦截明显的提权、破坏性删除、凭据外泄或越界访问模式。
- 未配置显式角色组覆盖时，系统遵循“对合法只读/项目内工具放行、对越权写/外联强拦截”的平衡原则，避免过度误杀合法任务。

### 2.3 MCP 与 Remote OAuth 入口

- **本地 MCP（`mcp-server.ts` + `mcp-tool-groups.ts`）**：通过工具分组按需暴露核心调度、工作流、联邦运维等工具集，减少宿主 Agent 的工具上下文开销。
- **远端 MCP + OAuth（`remote-server.ts`）**：面向 ChatGPT / Gemini Web / Claude 等远端客户端，支持短期授权码（例如 2 分钟签发）和延长至 30 天的 Refresh Token，全部经 `secret-hygiene.ts` 屏蔽日志中的明文凭据。

---

## 3. 高频 Bug 定位速查表

| 现象 / 错误码 | 首查源码文件 | 常见根因与排查要点 |
| :--- | :--- | :--- |
| `PolicyViolationError` / 工具被拒 | `dispatcher/core/policy.ts` | 检查 `DETERMINISTIC_TOOL_PERMISSIONS`、`MUTATING_DETERMINISTIC_TOOLS` 与角色 `role.yaml` 中的 `permission_level` |
| 工作区路径合法但报越界 | `dispatcher/core/policy.ts` (`resolveRealPathOrAncestor`) + `dispatcher/platforms/sandbox-paths.ts` | 目录中包含指向项目外的符号链接或 Windows Junction |
| 自定义角色不生效或被覆盖 | `dispatcher/core/role-layers.ts`, `role-manager.ts` | 检查三层优先级顺序及 `role.yaml` 必填字段是否解析失败 |
| `coding/writer` 审批后合并冲突或残留 worktree | `dispatcher/core/project-manager.ts`, `task-recovery.ts` | 检查目标仓库是否 dirty、孤儿 worktree 是否被异常中断锁死 |
| 远端 OAuth 返回 `401` / `invalid_grant` | `dispatcher/core/remote-server.ts` | 核对 `client_id`、`redirect_uri` 精确匹配及 Refresh Token 过期时间 |
| 任务长期卡在 `queued` / `running` | `dispatcher/core/scheduler.ts`, `task-recovery.ts`, `state-store.ts` | 检查并发槽位上限是否占满，或异常退出任务未触发恢复清理 |
| 返回内容出现未脱敏凭据风险 | `dispatcher/core/secret-hygiene.ts` | 新增字段输出路径未经过统一脱敏包装器 |
