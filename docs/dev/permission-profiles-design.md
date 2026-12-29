# 权限档位（Permission Profile）与分层职责设计

> 目标：权限细节只配置一次，每一层只关心自己的职责；避免 Role、Agent、团队、会话重复配置权限导致用户困惑。
> 状态：**Phase 1 已落地**（配置模型、Agent 持久化与表单、Role 基线折叠、审批批量处理）；Phase 2–3 见第 4 节。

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

旧配置推断规则（`inferPermissionProfileFromLegacy`）：
- `permission_tier` 为 `admin` / `deploy` / `execute` → `trusted_auto`；
- `write_access` 为 `none` 且 `permission_tier` 为 `read`（含缺省） → `read_only`；
- 其余 → `daily_collab`。

## 3. Phase 1（已实现）范围与边界

- **Agent 持久化**：`AgentDefinition` / `AgentOverlayEntrySchema` / `AgentOverlayPatchSchema` 均增加可选 `permission_profile`；`PUT /api/agents/:id` 校验合法值（非法返回 `400`），支持传 `null` 清除并回退为按 Role 基线推断的 `effective_permission_profile`。
- **接口返回**：`GET /api/agents/:id`（`getAgentConfigView`）返回 `permission_profile`（显式值或 `null`）与 `effective_permission_profile`（显式值优先，否则由 Role 四元组推断）。
- **Agent 表单**：新增「权限配置（一次配置）」卡片——「权限档位」下拉 + 中文「数据与外网策略」下拉；切换档位时联动设置推荐的 `subagent_policy`。`network_scope` 收进「高级网络范围」，子代理委派与白名单收进「高级：子 Agent 委派与白名单」折叠面板。从 Role 模板新建助手时按模板基线自动推断初始档位。
- **Role 表单**：`data_policy`、`sandbox_profile`、`write_access`、`permission_tier` 统一收进「高级：权限与沙箱基线」折叠面板，标题显示当前推断的推荐档位；原有保存字段与校验逻辑不变，不会丢失值。
- **团队表单**：本身不含权限数值字段，保持只配成员/组长/协作模式。
- **审批抽屉（Inbox）**：工作流审批新增「全选 / 批量批准 / 批量拒绝」，带二次确认和失败明细汇总，解决数十条待办审批需逐条点击的问题。

**Phase 1 明确边界**：本阶段保存的 `permission_profile` 已持久化并驱动表单默认值与 `subagent_policy` 联动，但底层执行的四元组仍由 Role 基线 + 现有策略决定（保证旧行为零回归）。把四元组切换为由 Agent `permission_profile` 直接裁决属于 Phase 2。

## 4. 后续阶段计划（P46.2 / P46.3）

- **Phase 2（运行时统一裁决）**：
  - 在 `resolveEffectiveAgentRuntime` / `task-execution-engine.ts` 中，当 Agent 显式设置了 `permission_profile` 时，按 Profile 目标四元组生成 `effectiveExecRole`（并与 Role 工具清单/安全红线做只收紧交集：`tools` 取交集，`data_policy` 不允许被 Profile 放宽）。
  - 增加会话级审批授权记忆（`session_grant`）：用户在审批弹窗选择「本次会话同类不再询问」后，同一 `threadId/sessionId` + 同类操作键（如工具名+风险级别或 `workflowId+stageId`）在会话内自动放行；会话删除或结束时授权同步失效。对 `admin`/部署类操作不允许免确认记忆。
- **Phase 3（清理与迁移收尾）**：
  - 将未显式设置 `permission_profile` 的存量 Agent 一次性迁移为显式值；Role YAML 权限字段标记废弃并仅作为兼容读取回退；更新中英文用户文档。
