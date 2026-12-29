# 权限档位（Permission Profile）与分层职责设计

> 目标：权限细节只配置一次，每一层只关心自己的职责；避免 Role、Agent、团队、会话重复配置权限导致用户困惑。
> 状态：**P46 全部阶段（P46.1–P46.3）已完成**。采用「默认跟随 Role 基线 + 用户显式选择权限档位才覆盖」的安全模型，不做有风险的批量写库迁移。

## 1. 设计原则

1. **权限单点定义**：权限四元组（`permission_tier`、`write_access`、`sandbox_profile` 及关联委派审批策略）只在「权限档位 Profile」中定义一次。
2. **每层只关心自己的维度**：
   - **Role（角色蓝图）**：领域职责、SOUL/技能、模型/worker 基线、工具功能清单。底层权限四元组作为 Role 基线折叠保留（高级），不再作为主配置面。
   - **Agent（智能体）**：选择一个权限档位（`permission_profile`）+ 数据与外网策略（`data_policy`）。执行权限以 Agent 为准，一次配置后所有会话与团队继承。
   - **Team / 群聊 / 工作流**：只配协作关系与成员（成员/组长/协作模式/执行 worker），不配置权限数值；每个成员按自己 Agent 的权限档位独立执行，团队不放大也不叠加权限。
   - **会话（Session）**：只表达本次对话的临时授权倾向，不改变 Agent 持久权限上限。
3. **只收紧不放宽与高危红线保留**：子代理委派只在父权限包络内收窄；`trusted_auto` 不含 `admin` 层级，部署/系统管理/破坏性操作仍受 `policy.ts` 与运维自治策略约束。
4. **运维自治策略与对话权限分离**：`ops-autonomy-policy.ts` 的 `auto / require_approval / blocked` 面向无人值守设备变更，保留在「节点与运维」单独管理，不与 Agent 对话权限混排。

## 2. 内置权限档位（`dispatcher/core/permission-profile.ts`）

| ID | 中文名 | 目标 `permissionTier` | 目标 `writeAccess` | 目标 `sandboxProfile` | 联动默认 `subagent_policy` |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `read_only` | 只读问答 | `read` | `none` | `readonly_local_only` | `always_ask` |
| `daily_collab` | 日常协作（默认） | `write` | `workspace_direct` | `workspace_test_no_net` | `auto_review` |
| `trusted_auto` | 可信自动 | `execute` | `workspace_direct` | `workspace_test_no_net` | `auto_all` |

推荐档位提示规则（`inferPermissionProfileFromLegacy`，**仅用于展示推荐标签，绝不自动覆盖未设档 Agent 的 Role 基线**）：
- `permission_tier` 为 `admin` / `deploy` / `execute` → 推荐 `trusted_auto`；
- `permission_tier` 为 `read`（含缺省） → 推荐 `read_only`；
- `permission_tier` 为 `write` → 推荐 `daily_collab`。

## 3. Phase 1（已实现）范围与边界

- **Agent 持久化**：`AgentDefinition` / `AgentOverlayEntrySchema` / `AgentOverlayPatchSchema` 均增加可选 `permission_profile`；`PUT /api/agents/:id` 校验合法值（非法返回 `400`），支持传 `null` 清除并回退为按 Role 基线推断的 `effective_permission_profile`。
- **接口返回**：`GET /api/agents/:id`（`getAgentConfigView`）返回 `permission_profile`（显式值或 `null`）与 `effective_permission_profile`（显式值优先，否则由 Role 四元组推断）。
- **Agent 表单**：新增「权限配置（一次配置）」卡片——「权限档位」下拉 + 中文「数据与外网策略」下拉；切换档位时联动设置推荐的 `subagent_policy`。`network_scope` 收进「高级网络范围」，子代理委派与白名单收进「高级：子 Agent 委派与白名单」折叠面板。从 Role 模板新建助手时按模板基线自动推断初始档位。
- **Role 表单**：`data_policy`、`sandbox_profile`、`write_access`、`permission_tier` 统一收进「高级：权限与沙箱基线」折叠面板，标题显示当前推断的推荐档位；原有保存字段与校验逻辑不变，不会丢失值。
- **团队表单**：本身不含权限数值字段，保持只配成员/组长/协作模式。
- **审批抽屉（Inbox）**：工作流审批新增「全选 / 批量批准 / 批量拒绝」，带二次确认和失败明细汇总，解决数十条待办审批需逐条点击的问题。

## 4. Phase 2（P46.2，已实现）

### 4.1 运行时权限四元组裁决（`applyPermissionProfileEnvelope`）
当且仅当 Agent **显式设置**了 `permission_profile`（存于 AgentDefinition 或系统覆盖层，非空）时，对执行 Role 应用 Profile 的权限三要素（`data_policy` 保持独立的数据与外网策略开关，不由 Profile 覆盖）：
- `permission_tier` = Profile 的 `permissionTier`；
- `write_access` = Profile 的 `writeAccess`（特例：当 Role 本身为 `isolated_worktree` 且 Profile 非只读时保留 `isolated_worktree`，保证补丁 diff 审批流水线不被绕过）；
- `sandbox_profile` = 与最终 `write_access` 匹配（`none` → `readonly_local_only`；`isolated_worktree` → 保留 Role 原沙箱；其余 → Profile 的 `sandboxProfile`）。

生效点保证准入与执行完全一致：
1. `buildPreQueueEffectiveRole`（入队前构造 `effectiveRole`）应用该包络；`validateDispatchRequest` 准入校验与 `dispatch_admitted` 审计字段均改用该 `effectiveRole`。
2. `executeTaskLifecycle` 入口处按 `request.agent_id` 的 `permission_profile` 再次应用包络（幂等），保证 workspace 准备、`permission_tier` 工具检查、沙箱与重试任务全部使用同一组权限。
3. **未显式设置** `permission_profile` 的 Agent 完全走原 Role 基线逻辑（零行为回归）。
4. **只收紧边界保留**：工具能否使用仍需同时满足 Role 的 `tools` 白名单与目标工具的权限等级要求；`data_policy` 不由 Profile 放宽；硬排除的高危动作（`admin`/`deploy`、策略拒绝列表）仍被 `policy.ts` 拒绝。

### 4.2 会话级子代理同类免问授权（Session Approval Grants）
- **存储**：SQLite 表 `session_approval_grants`（主键 `thread_id + grant_kind + category + tenant_id`，含 `created_at`、`expires_at`）。默认有效期 **24 小时**；通过 `StateStore.upsertSessionApprovalGrant` / `hasSessionApprovalGrant` / `listSessionApprovalGrants` / `clearSessionApprovalGrants` 访问。
- **类别定义**（`resolveSubagentSessionGrantCategory`）：
  - `subagent_local_analysis`（只读分析类）：`write_access='none'` 的子代理，或 `tool_worker` 中通过 `isAutoReadOnlyToolWorkerTool` 严格白名单校验的只读工具（如 `repo_snapshot`/`rg_search`）。
  - `subagent_workspace_write`（工作区/产物写入类）：非只读、非 admin/deploy 的子代理。
  - **硬排除（永不免问）**：`permission_tier` 为 `admin` 或 `deploy` 的角色、`tool_worker` 中任何不在只读白名单内的工具（包括 `shell_exec`、`fs_write`、`fs_edit`、office 生成、`custom_tool_run` 等全部写入/执行类工具）——这些类别返回 `null`，即使用户点了免问也只会批准当前一次，后续仍会弹确认。
- **产生方式（显式授权，绝不静默创建）**：用户在对话中的子代理确认卡点击「批准，本会话同类免问」（`POST /api/agent-chat/subagent-proposals/:id/decision` 带 `remember_session: true`）时，按本次被勾选项写入对应类别授权；普通「批准并启动」不写入。
- **生效路径**：`delegation-runtime.ts` 在 `shouldAutoExecuteUnderPolicy` 为 `false` 时检查当前 `threadId + category + tenantId` 是否存在有效授权；命中则直接进入原有自动执行分支（复用 `dispatchChildTaskFn`/`delegateChildTaskFn`，不新建提案确认卡）。授权按 `threadId` 与 `tenantId` 双重隔离，不同会话互不影响。
- **撤销与清理**：
  - 对话上方显示透明提示条「本会话已开启子代理同类免确认…」，点击「撤销免问」调用 `DELETE /api/agent-chat/threads/:id/subagent-grants` 立即清除本线程全部免问授权；也可通过 `GET .../subagent-grants` 查询当前生效项。
  - 会话删除（`deleteSubagentProposalsByThread`，含 `chatSessionSync` 清理流程）同步删除该 `threadId` 的所有免问授权；过期记录自动清理。
  - `admin`/工作流三门禁审批与 `isolated_worktree` 补丁合并审批不走此免问通道，保留人工把关；工作流审批可在「待我审批」抽屉用批量批准/拒绝一次处理。

## 5. Phase 3（P46.3，已完成）：默认「跟随 Role 基线」与安全收尾

- **不做批量写库的原因（往返非无损）**：内置 Role 的权限基线差异很大且与三档 Profile 不是一一映射——例如 `general/researcher`（`permission_tier=read, write_access=artifacts_only`）、`ops/deployer`（`permission_tier=deploy, write_access=none`）、`coding/tester`（`execute` + `artifacts_only`）。若按推断强行落盘为 `daily_collab` 或 `trusted_auto` 并套四元组，会**放宽** researcher/tester 的写模式为 `workspace_direct`，或把 deployer 的 `deploy` **降级**为 `execute`。
- **解决方案**：`AgentConfigForm` 权限档位下拉增加首选项 **「跟随 Role 基线（默认，推荐）」**（前端值 `'inherit'`，提交时映射为 `permission_profile: null`）。未显式设置 `permission_profile` 的 Agent 打开编辑弹窗直接点保存也会提交 `null`，运行时完全按 Role 基线执行，**绝不隐式改写角色权限**。
- **三个显式档位只由用户主动选择后生效**，语义清晰递进：
  - `read_only`（`read` + `none` + `readonly_local_only`）：纯只读，CLI ACP 走 `plan` 模式；
  - `daily_collab`（`write` + `workspace_direct`）：文件级读写（`isolated_worktree` 保留补丁审批），不放开需要 `execute` 的 `shell_exec`；
  - `trusted_auto`（`execute` + `workspace_direct`）：允许命令/测试执行（`shell_exec` 为 `execute`），子代理自动委派，仍不含 `admin`/`deploy`。
- **兼容回退与推荐提示**：`getAgentConfigView` 返回 `permission_profile`（显式值或 `null`）、`effective_permission_profile`（同显式值，`null` 表示跟随 Role 基线）和仅作展示参考的 `recommended_permission_profile`（`read` → `read_only` 推荐、`write` → `daily_collab` 推荐、`execute/deploy/admin` → `trusted_auto` 推荐）。Role 的 `permission_tier` / `write_access` / `sandbox_profile` 在 `types.ts` 与文档中正式定位为「未设档 Agent 的 Role 基线回退」；用户主动编辑保存 Agent 时即按自己选择的档位惰性落盘，无需后台批量迁移。
