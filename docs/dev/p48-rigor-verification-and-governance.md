# P48 工程严谨度、实证验证与多模型治理增强设计

> **参考来源**：本阶段设计借鉴自开源项目 [`cursor/plugins/pstack`](https://github.com/cursor/plugins/tree/main/pstack)（Lauren Tan / `@poteto`，MIT License）中的工程验证、反偏置裁判、写者/验证者分离、决策轨迹审计、提示词反膨胀与形式化规格方法论，并针对 KestrelDock 的 **跨节点联邦、OS 强沙箱、32K 本地模型与低配 VPS 弹性调度** 约束做了原生适配。
> **核心原则**：所有高成本多模型能力均为 **Opt-in（按需启用）**，保持现有 CLI / HTTP / MCP / SQLite 契约 100% 向后兼容，绝不放松任何现有权限、沙箱或 `data_policy` 边界。

---

## 1. 背景与定位互补

| 维度 | KestrelDock（既有强项） | `pstack`（借鉴补充） | P48 融合落点 |
| :--- | :--- | :--- | :--- |
| **多 Agent 竞优与审查** | `AgentTeamService.runTeamArena` 并行跑团队 + 裁判/兜底打分 | 匿名脱盲、跨厂商裁判、A/B 换序消偏、Pick+Graft 嫁接、实证对抗 `interrogate` | **P48.1**：`arena-governance.ts` + `agent-team-service.ts` + `/api/team-runs/interrogate` |
| **质量门禁与长程可审查性** | `quality-gates.ts` 三维门禁 + `workflow-coordinator.ts` 审批上下文 | 写者≠验证者、放宽门禁须独立会签、追加式 `decisions.tsv` + 事件流对账 `Attention` | **P48.2**：`decision-trail.ts` + `quality-gates.ts` + `approvalContext` 增强 |
| **端到端行为验证** | `ProjectManager` + `coding/tester` + `general/ui_inspector` | `create-verification-skill` 五段式（Launch/Doctor/Drive/Evidence/Cleanup）+ Feature Map | **P48.3**：`project-verification.ts` + `.kdk/verification.yaml` + 项目 API |
| **预算分级与子代理纪律** | P47 双模式设置 + `prefix.ts` 三层冻结前缀 + `delegation-runtime.ts` | `setup-pstack` 三档预算阶梯 + `# defaults` 迁移 + `worker.md` 极简底线 + Fresh Subagent | **P48.4**：`reasoning-budget.ts` + `prefix.ts` + `delegation-runtime.ts` |
| **反膨胀工程与并发验证** | 19 个 Role `SOUL.md` + `roles/_skills/` + 复杂分布式状态机 | `/correct` + `/no-prose` 结构化编码 + TLA+ 并发不变量建模 | **P48.5**：`scripts/audit-prompts-hygiene.mjs` + `docs/dev/formal/*.tla` |

---

## 2. 分项设计规范

### P48.1 脱盲跨厂商 Arena、Pick+Graft 合成与 `interrogate` 实证对抗审查

1. **脱盲匿名化（`dispatcher/core/arena-governance.ts`）**：
   - 将参赛团队映射为匿名标签 `Candidate A`、`Candidate B`...，剥离 `teamName`、`teamId`、`coordinationMode`、`durationMs` 等偏置信息。
   - 兼容既定裁判格式：支持解析 `winner_label` / `winner_team_id` / `winnerTeamId`，并反查回真实 `teamId`。
2. **跨厂商校验与 A/B 位置偏置检测**：
   - `inferModelVendor(hint)` 归并厂商家族（`claude` / `fable` / `anthropic` 同属 `anthropic`；`gemini` / `google` 属 `google`；`gpt` / `o1` / `o3` / `o4` / `openai` 属 `openai`；`deepseek`、`qwen`、`llama` 等独立归类）。
   - `swapOrder: true`（可选）时对参赛顺序进行反转二判：两次胜者一致确认采信，若发生换序翻转则标记 `positionBiasDetected: true`，退回加权均值或人工裁决。
3. **移除确定性字数偏置**：
   - 彻底删除原 `richnessBonus = Math.min(10, Math.floor(o.finalSummary.length / 200))`。
   - 确定性兜底分仅基于：完成态（`succeeded` / `partial` / `failed`）、成员通过率、结构化输出/证据完整性信号（非字数长度）以及执行耗时平手决胜。
4. **Pick + Graft（择优嫁接，Opt-in）**：
   - `runTeamArena` 支持 `graft?: boolean`（及可选 `graftRoleId` / `graftAgentId`）。选定 Base 团队后，向合成者提供 Base 与落选团队差异要点，产出融合后的 `graftSummary` 并记录 `graftedFromTeamIds`。
5. **`interrogate` 实证对抗审查**：
   - 新增 `AgentTeamService.runTeamInterrogate(...)` 与 `POST /api/team-runs/interrogate`。
   - 并行派发多个对手（team 或 role/agent 列表）试图破坏目标改动/方案；解析结构化 findings 后执行严格实证过滤：**仅保留同时具备非空 `command`、`observed_output` 与 `expected_behavior`（或 `breaks_intent`）的条目**，统计每位审查者被丢弃的空泛条目数（`droppedByReviewer`），并按 `root_cause` / 位置去重合并输出。

### P48.2 结构化 Decision Trail 与审批门禁防自审/放宽会签

1. **追加式决策轨迹（`dispatcher/core/decision-trail.ts`）**：
   - `DecisionTrailEntry` 包含 `ts`, `runId`, `phase`, `decision`, `why`, `evidenceRef`, `result`, `actorId`, `supersedesIndex?`。
   - `formatDecisionTrailTsv` / `parseDecisionTrailTsv` 强制单行清洗（去 `\t`/`\r`/`\n`）并对以 `=`、`+`、`-`、`@` 开头的单元格加 `'` 转义，防止表格工具公式注入。
2. **对照真实事件流的事后审计（`auditDecisionTrailAgainstEvents`）**：
   - 扫描决策轨迹与真实运行时事件流，输出高信号 `DecisionTrailAttentionFlag[]`：
     - `missing_evidence`：非 `start` 关键条目缺失 `evidenceRef`；
     - `unverified_claim`：条目宣称通过验证/测试，但事件流中无对应工具/测试/产物执行证据；
     - `gate_relaxation_without_countersign`：条目记录放宽阈值/跳过门禁但无独立会签；
     - `repeated_premise_failure`：同一 `phase` 连续失败 ≥2 次未切换策略（`Attack the Premise`）。
3. **质量门禁强化（`dispatcher/pro/quality-gates.ts`）**：
   - 写者≠验证者：当提供 `producerAgentId` 且 `semanticEvaluation.evaluatorAgentId === producerAgentId` 时，判定 `contentQuality = 'unknown'` 并写入阻断原因 `self_review_not_allowed`（fail-closed）。
   - 门禁放宽会签：当 `gateRelaxed === true` 时，必须存在 `countersignedByAgentId` 且 `countersignedByAgentId !== producerAgentId`，否则 `canDeliverFinalOutput = false` 并写入 `gate_relaxation_countersign_required`。
   - 基线已知失败隔离：`baselineKnownFailures` 中显式列出的已知基线问题不阻塞新改动（仅对新引入失败项阻断）。
4. **审批上下文集成（`dispatcher/core/workflow-coordinator.ts`）**：
   - `buildWorkflowApprovalContext` 自动聚合当前运行已完成的阶段决策轨迹与 `attentionFlags`，随 `approvalContext` 呈现给操作者与 MCP 宿主。

### P48.3 项目级实证验证契约（Project Verification Harness & Feature Map）

1. **验证契约 Schema（`dispatcher/core/project-verification.ts`）**：
   - 持久化于 `<project_root>/.kdk/verification.yaml`，严格路径受控（拒绝路径穿越与软链逃逸）。
   - 包含五段式验证契约：`surface`、`launch`、`doctor`、`drive`、`evidence`（声明独立证据目录与保留要求）、`cleanup`（要求按实例/PID 回收）以及用户视角 `features[]`（Feature Map）。
   - `validateVerificationSpec` 主动拦截高危反模式：如 `cleanup.command` 使用 `pkill` / `killall`、`cleanup` 路径覆盖 `evidence.outputDir`、或残留 `TODO` / `<placeholder>` 占位符。
2. **代码库只读自动脚手架（`scaffoldVerificationSpecFromWorkspace`）**：
   - 只读探测 `package.json`、`pyproject.toml`、`Cargo.toml`、`Makefile` 等文件，自动推导 `surface`、`launch`、`doctor` 与初始 `features[]` 草案，方便用户在项目初始化时一键生成。
3. **项目管理与 HTTP API 集成**：
   - 扩展 `ProjectManager` 与 `dispatcher/web/routes/gateway-projects-sessions.ts`：`GET /api/projects/:id/verification`、`PUT /api/projects/:id/verification`、`POST /api/projects/:id/verification/scaffold`。

### P48.4 全局推理预算档位与子代理极简底线契约

1. **全局推理预算档位（`dispatcher/core/reasoning-budget.ts`）**：
   - 支持 `ReasoningBudgetPreset = 'small' | 'medium' | 'large'`（默认 `'large'` 保持 100% 现有配置零变化）。
   - 在阶梯 `['off', 'low', 'medium', 'high']` 上按规则平移未 pin 的 capability 基准档位（`large` +0、`medium` -1、`small` -2，下限 `off`）；显式 `pinned` 的配置永不被全局预算覆盖。
   - 提供 `reconcileDefaultedRoleMap`（带 `defaultsVersion` 语义），区分旧版本自动默认值与用户自定义项。
   - 接入 `dispatcher/core/config.ts` 与 `dispatcher/core/backend-store.ts`。
2. **L1 冻结前缀极简执行底线（`dispatcher/core/prefix.ts`）**：
   - 在 L1 冻结层尾部追加 5 行以内高信号 `## Execution Discipline`（只报工具实证证据、基线已有问题单行汇报不误阻断、未运行检查不得宣称通过、长日志外置产物），严格保持确定性以维持 Prefix Cache 命中率。
3. **Fresh Subagent 冷启动交接包（`dispatcher/core/dispatcher/delegation-runtime.ts`）**：
   - 新增 `buildFreshSubagentHandoff`，为返工/重试/接力子代理构造精简交接包（原始目标、最新约束、前次尝试失败证据与产物引用），避免复用受污染的旧上下文。

### P48.5 提示词反膨胀审计门禁与核心并发状态机 TLA+ 规格

1. **提示词反膨胀自动化审计（`scripts/audit-prompts-hygiene.mjs`）**：
   - 扫描全部内置 `roles/*/*/SOUL.md`、`roles/_skills/**/SKILL.md`、`docs/integrations/AGENT_SKILL.md`；
   - 校验：单文件字节/Token 上限、不与 `prefix.ts` 统一防注入/语言段落重复、不混用 XML 标签与 Markdown 标题、共享技能 Frontmatter 合规。
   - 配套单测纳入 `SECURITY_TEST_FILES`，让提示词规范真正实现 `Encode Lessons in Structure`。
2. **核心并发状态机 TLA+ 规格（`docs/dev/formal/`）**：
   - `WorkflowApprovalAndDeletion.tla` + `.cfg`：建模工作流阶段、三门禁审批、`redo_stages` 返工、取消与会话删除 `session_has_blockers` 竞态。
   - `HubRolloutAndRollback.tla` + `.cfg`：建模 Hub `scope: all` 滚动升级（先节点后 Hub）与 Watchdog 崩溃回滚状态机。
   - 配套一致性单测验证规格语法、源码路径映射真实性与不变量声明完整性。

---

## 3. 实施与验收记录（2026-12-30）

- **状态**：P48.0–P48.6（含 Web Dashboard v3 前端接入与远端 `origin/main` `v0.14.4` 合并）全部完成，6 套专项测试已登记至 `scripts/run-tests.mjs` 的 `SECURITY_TEST_FILES` 安全回归白名单。
- **Dashboard v3 前端新增/改动（P48.6）**：
  - 全局推理预算档位：`dispatcher/core/backend-store.ts`、`dispatcher/web/routes/roles-workers.ts`、`web/src/features/settings/models/ModelsSettingsPanel.tsx`、`web/src/features/settings/models/backend-form-model.ts`
  - 脱盲擂台 / Pick+Graft / 实证对抗审查 UI：`web/src/lib/api.ts`、`web/src/lib/domain-normalizers.ts`、`web/src/features/agents/TeamsPanel.tsx`、`web/src/components/ArenaRunDetailModal.tsx`
  - 工作流审批 `Attention` 风险与决策轨迹：`web/src/features/workflows/ApprovalAuditBanner.tsx`、`web/src/features/workflows/WorkflowRunDetailModal.tsx`、`web/src/components/InspectorDrawer.tsx`
  - 项目验证契约面板：`web/src/features/work/ProjectVerificationSection.tsx`、`web/src/features/work/ProjectsPanel.tsx`
  - 前端/HTTP 端到端单测：`tests/unit/p48-dashboard-ui-integration.test.ts`
- **合并远端后全量验证结果（基于 `origin/main` `d43f0c7` / `v0.14.4`）**：
  - `npm run typecheck`（`tsc --noEmit -p tsconfig.json` + `tsc --noEmit -p web/tsconfig.json`）：通过（0 错误）。
  - `npm run build`（`tsc` + `vite build`，134 模块）：通过（0 错误）。
  - `npm run audit:prompts`：通过（`souls=20, skills=5, totalBytes=31706, estTokens=7935, findings=0`）。
  - 6 套 P48 测试 + 前端/配置回归测试（共 43 项用例，含 `dashboard-v3-retire-legacy`、`dashboard-ux-polish`、`two-tier-settings-and-oob`、`reasoning-mode-selector-ui`、`user-backends`、`module-boundaries`）：**43/43 全部通过**。
  - `git diff --check`：通过。
- **核心新增/改动文件**：
  - 文档与致谢：`README.md`、`README.zh-CN.md`、`docs/dev/roadmap.md`、`docs/dev/README.md`、`docs/dev/p48-rigor-verification-and-governance.md`
  - P48.1：`dispatcher/core/arena-governance.ts`、`dispatcher/core/agent-team-service.ts`、`dispatcher/core/store/team-repository.ts`、`dispatcher/web/routes/teams.ts`、`dispatcher/web/auth.ts`
  - P48.2：`dispatcher/core/decision-trail.ts`、`dispatcher/pro/quality-gates.ts`、`dispatcher/core/workflow-platform-hook.ts`、`dispatcher/core/workflow-coordinator.ts`
  - P48.3：`dispatcher/core/project-verification.ts`、`dispatcher/core/project-manager.ts`、`dispatcher/web/routes/gateway-projects-sessions.ts`、`dispatcher/web/auth.ts`
  - P48.4：`dispatcher/core/reasoning-budget.ts`、`dispatcher/core/backend-store.ts`、`dispatcher/core/prefix.ts`、`dispatcher/core/dispatcher/delegation-runtime.ts`
  - P48.5：`scripts/audit-prompts-hygiene.mjs`、`package.json`、`docs/dev/formal/{README.md,WorkflowApprovalAndDeletion.tla,WorkflowApprovalAndDeletion.cfg,HubRolloutAndRollback.tla,HubRolloutAndRollback.cfg}`
  - 专项测试：`tests/unit/p48-{arena-governance-and-interrogate,decision-trail-and-gates,project-verification,reasoning-budget-and-contract,prompt-hygiene-and-formal-specs}.test.ts`
- **验证结果**：
  - `npm run build`（`tsc -p tsconfig.json` + `vite build`）：通过（0 错误）。
  - `npm run audit:prompts`：通过（`souls=19, skills=5, totalBytes=30071, estTokens=7526, findings=0`）。
  - 5 套 P48 专项测试：17/17 全部通过；核心关联单测与集成测试（`p38-agent-teams-and-arena`、`p38-command-center-api`、`p15-quality-gates`、`p15-workflow-platform`、`projects`、`user-backends`、`role-policy/policy`、`module-boundaries`）：全部通过。
  - `node scripts/run-tests.mjs --security --jobs 4`：237/240 文件通过（全部 5 套 P48 测试与全部受影响模块 100% 通过）；3 个非 P48 既有基线/宿主环境项按实记录（`dashboard-v3-retire-legacy` 因 P47 新增 Settings Tab、`subagent-proposal-contract-inheritance` 受本机 `nodes.yaml` 影响、`web/src/features/chat/QuickAgentModal.tsx:171` 既有 `typecheck:web` 报错）。
  - `git diff --check`：通过（无空白/冲突标记错误）。
  - 已知环境限制：本机未安装 Java/TLC，TLA+ 规格已通过静态语法/源码路径/不变量一致性测试，待具备 Java 环境后可按 `docs/dev/formal/README.md` 运行 TLC 穷举状态检测。
