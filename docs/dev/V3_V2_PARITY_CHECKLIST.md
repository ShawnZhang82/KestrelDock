# V3 全量替代 v2 — P4A 逐项功能对齐与人工验收清单（P4-Checkpoint 交付物）

> **文档状态**：P4A（P4-A + P4-B + P4-C）已合并本地 `main`（分支基线 `3fedd42`，功能合入至 `099ee1e`，后续 UX/存储并行加载/视觉小修至最新本地 `main`）。**当前停在 spec 规定的人工浏览器验收硬卡点：旧版代码、`/legacy` 路由、`/legacy` 链接以及 Settings `projects` tab 均完整保留未删。** 只有操作员亲手在浏览器确认下表后明确批准，才允许进入 Phase 4B 删除旧版。

## 1. 验收标准与范围说明

- **对齐标准（spec §6.11）**：功能、字段、筛选、搜索、时间窗与刷新/轮询选项对齐 v2；具体布局、卡片样式、内联 SVG 图表与表格呈现采用 v3 原生组件自由设计。
- **6 个顶层工作台**：`对话`、`任务与工作`（本次新增）、`工作流`、`智能体与团队`、`模型与设置`、`节点与运维`。旧版链接（顶栏 `旧版 v2`、Settings `高级编辑 (旧版) ↗`、Fleet `旧版运维页 ↗` 等）在验收期保留作对照入口，Phase 4B 才删除。

## 2. 17 个 v2 视图模块 → v3 对照总表

| # | v2 视图模块 (`dispatcher/web/ui/views/`) | v2 子模式 / 主要区块 | v3 工作台与入口（标签 / 弹窗） | 覆盖的字段、筛选与动作 | 验证状态 |
|---|---|---|---|---|---|
| 1 | `tasks.ts` | 任务列表与侧栏（Queue fairness、Scaling） | `任务与工作` → `任务监控`（顶部折叠卡） | `limit=100` 拉取，**紧凑表格列表 + 客户端分页条**（每页 10/20/50/100 可选默认 10 条、首页/上一页/下一页/末页、筛选变化自动回到第 1 页，条目再多也不拉长页面）；角色过滤（支持 `r.name`/`group/name`）、状态过滤（v2 8 项）、关键词搜索、节点过滤、时间窗过滤（1h/24h/7d 增强）；手动刷新 + 可选 5s 自动刷新；队列公平性卡、Worker 扩缩容建议卡（显式加载） | Phase 4A E2E 实机验证（100 任务渲染、limit=100 URL、筛选 DOM） |
| 1b | `tasks.ts` | 任务详情 5 标签 | `任务监控` 点任务卡 → `TaskDetailModal` | `Overview & Result`（KV 指标/worker/audit/前5路由候选/JSON）；`Diff & Approval`（`patch_diff` 彩色 diff、`review_run_id` 跳转、Reviewer 检查、note 审批合并/拒绝）；`Events`（含任务 SSE 实时追加）；`Worker Log`（快照前64KB + 实时流分段显示）；`Artifacts`（文本预览、图片内联、下载链接）；非终态取消按钮；任务 SSE 与连接清理 | Phase 4A E2E 验证 5 标签切换无错；approve/reject/review/cancel 沿用既有 `api` 方法与后端 `{note}` 契约 |
| 1c | `tasks.ts` | 快速派发弹窗（Projects 也调用） | `任务监控`「+ 快速派发任务」及 `项目`「在此项目中派发任务」→ `QuickDispatchModal` | Role（仅启用角色）、Target node（local/auto/远端节点）、Project、Task、Workspace、Paths（逗号数组）；`POST /api/dispatch` body 与 v2 完全一致（含 `wait_seconds: 2`），返回 runId 自动打开详情（跳过 `node:` 前缀） | Phase 4A E2E 拦截验证 body 与本地必填拦截（未向真实后端发派单以免改任务基线） |
| 2 | `command-center.ts` | 对话指挥台、Teams & Side-by-Side Arena、线程列表 | `对话`（默认首页）+ `智能体与团队` → `团队` / `日常 Agent` | 对话线程与新建对话、@提及/模式切换（Agent/Team/Arena/Workflow）、`allow_runtime_delegation` 开关、内嵌审批卡与 Arena 结果卡（共用 `ArenaRunDetailModal` 查看裁判评分/成员输出/人工选优胜）；团队 CRUD 与协调模式、成员组长、Arena 裁判与 rubric 配置 | Phase 1 已完成并在真实 Chrome 32 项断言验收（BUG-039/040） |
| 3 | `sessions.ts` | 会话列表筛选与卡片 | `任务与工作` → `会话管理` | `node_id` 节点范围（local/all/具体节点）、模式 `active/pinned/session/project/archived`（`archived` 显式 `'false'/'true'`）、`q` 防抖搜索、手动刷新；**紧凑表格列表 + 客户端分页（limit=200 池，每页 10/20/50/100 可切换默认 10 条，页码跳转按钮齐全）**展示 `★` 标题与 sessionId、`workMode`、`lastTaskStatus`、client、node、turns、project、`updatedAt`；`+ 手动新建会话` 弹窗（title/work_mode/client_id/default_node_id/project_id） | Phase 4A E2E 实机创建/查询/更新验证 |
| 3b | `sessions.ts` | 会话详情、操作、派单与删除 | 会话卡 → `SessionDetailModal` | 时间线 `turns`（role/runId/status/task/产物下载链接/脱敏 Markdown `<pre>`）；内联改名（替代 `window.prompt`）、置顶/取消置顶、归档/取消归档、升级为项目（`title`，可拦截预填说明）；会话内续跑（Role/Target node/Follow-up → `{role, task, target_node}` 202）；**两档删除**：`cleanup`（默认安全，文件隔离保审计行）与 `all`（删任务/指标/上下文），均先拉 `?mode=` 预览、展示 blockers 且禁用时禁确认，`all` 额外需输入完整会话标题 | Phase 4A E2E 实机真实删除两个一次性会话验证两档流程，确认原有 37 个用户会话 ID 集合完全未变 |
| 4 | `projects.ts` | 项目列表、新建/关联、详情编辑与移除 | `任务与工作` → `项目`（Settings 旧 `projects` tab 保留至 P4B） | `?all=1` 拉取、显示/隐藏归档、本地搜索、`默认目录/允许工作区根` 展示；新建（`action:'create'`, path/title/id/node/git_init/description）与关联目录（`action:'attach'`）；详情 KV（mode/node/exists/时间/root_path）、编辑 `title/description` PATCH、归档切换、项目内派发、解绑（保留磁盘文件）与 `mode==='managed'` 本地项目 `delete_files=1` 删除文件；Outputs 与 `PROJECT.md` 上下文展示 | Phase 4A E2E 用 `/tmp` 真实临时目录验证 attach→改名 PATCH→解绑且磁盘目录完好保留（测试后清理临时目录） |
| 5 | `agents.ts` | Catalog 就绪度、Agent Runs、Quality、Route | `智能体与团队` → `运行与质量`（子标签：`Agent 运行 (Runs)` / `目录就绪度 (Catalog)` / `质量报告` / `路由模拟器`） | Runs 6 条件筛选与详情弹窗（契约/计划/检查点/子运行跳转与父运行安全返回/产物下载/验证与恢复 JSON）；Catalog `verify=true` 实时校验、`查看 Runs` 联动、`links.quality_report` 联动、`能力画像` 弹窗；质量报告真实 schema 边界校验；路由模拟器修正 v2 坏字段（`task_class`/`required_tools`） | Phase 3 E2E 37 项断言已实机验证；Phase 4A 补充 Hub 节点 `node_id` 上下文过滤联动 |
| 6 | `agent-studio.ts` | Soul/Skill/MCP 编辑、持久记忆、版本治理、灰度回滚 | `智能体与团队` → `日常 Agent` 或 `子 Agent` → `配置`（`AgentConfigForm` 内嵌 `基本配置 / 版本治理`） | Soul/Skill 选择预览/MCP `mcp_tools_mode`（inherit/custom/none）/记忆管理/`owner`/`compatibility`/`chat_exposure` 切换；`版本治理` 版本表（owner/deprecation_note/兼容/灰度徽标）、激活/回滚/废弃（行内 3–512 字说明与 `allow_deprecated`）、两步注册不自动激活且 owner 锁定、percentage/allowlist 灰度（剥离 salt、候选过滤）、审计事件分页 | Phase 3 E2E 验证（真实激活/回滚/废弃/灰度保存往返/事件展示） |
| 7 | `roles.ts` | Role 蓝图 CRUD、Group 管理、MCP/Skill/Worker 配置 | `智能体与团队` → `Role 蓝图` | Group/Role 新建、启停、删除（引用保护）、恢复默认；Soul 编辑、adapter/worker 绑定、`mcp_tools` 按工具子集精确白名单（不放宽 `['*']`）、Skill chips 与预览弹窗、`queue_priority`/`max_concurrent_tasks`/`worker_id`、能力绑定值展示与「前往能力绑定」跳转 Settings 高亮定位 | Phase 1 E2E 32 项断言验证（BUG-039）；跳转在 Phase 2 接入实际滚动高亮 |
| 8 | `schedules.ts` | 定时任务 CRUD、触发与熔断、运行与记忆 | `智能体与团队` → `定时任务` | 完整创建/编辑（agent/workflow 目标、cron/interval/event 三触发、timezone、overlap/misfire、日次数/token/熔断上限、inputs/预检工具 JSON、`memory_namespace`）、cron 校验与预设、立即执行、重置熔断、启停、删除、运行记录摘要、`MemoryPanel` 查看记忆、手动发送事件 | Phase 1 E2E 验证（interval 创建/PATCH/熔断/删除） |
| 9 | `workflows.ts` | Catalog 版本管理、Studio DAG、运行审批、模板/导入导出、Fleet 同步 | `工作流`（4 个标签：目录与编辑 / 运行与审批 / 模板与导入 / 集群 Fleet）+ Inbox/Drawer 运行详情弹窗 | 全字段与全 9 种节点类型编辑、执行器 Subagent/Role 绑定预检、原生 JSON 模式、版本草稿/校验/发布/回滚/废弃/归档/删除（含 active 与非终态引用保护）；运行列表/详情/事件/血缘/协作/Resume/Cancel/完整审批表单；模板库、JSON 导入、3 步 Bundle 导入向导（修复 `install_tools`）；Fleet 就绪表格、dry-run 同步与工具拉取；Inbox 一键跳转详情 | BUG-038 阶段已在真实 Chrome 全面验收；Phase 4A 通过脚本测试确认 `workflows.ts` 全部静态 API 前缀在 `web/src` 零遗漏 |
| 10 | `nodes.ts` | 节点卡片/健康矩阵、节点编辑、Gateway 详情与 OAuth | `节点与运维`（原 `算力集群`）→ `节点与网关` | 保留三层健康矩阵（Node/Tool/Worker、硬件、模型槽位、探活/复位熔断）；远端节点列表（`?refresh=1` 强制刷新）、新增/编辑（id/url/title/trust_zone/priority/RO/allow_private_http 三态 keep/default_workspace/timeout/tags/token 留空保留省略）、启停 PATCH、测试连接、复位熔断、删除；Gateway 结构化信息卡、`kdk serve` 无 token 命令与复制、完整/只读配对码生成与到期展示、Token 轮换强确认（ack 勾选才启用，一次性显示新 token）、OAuth 客户端列表/创建一次性显示 `client_secret`/撤销 | Phase 4A E2E 实机验证（一次性节点写入/空 token 编辑后 YAML 中 token 未丢且 `allow_private_http:true` 保留/删除恢复基线；配对码生成；轮换弹窗取消未触发；OAuth 创建一次性 secret 并撤销） |
| 11 | `node-ops.ts` | 升级演练与执行、Fleet 健康、Sync Plan、能力快照、Placement Matcher | `节点与运维` → `升级与同步`（4 标签之一） | 升级向导扩展：`scope`（`nodes/hub/all`）、`target_tag`、`force`、`target_nodes` 多选、`restart_hub_services`、`continue_on_node_failure`；Dry-Run 结构化节点计划表（`nodes[]` 版本/action/reason 与 `artifact_source`）；真实升级弹窗确认 + 显式 ack 勾选后 `confirm:true` 才发请求（202 job），3 秒轮询状态在父组件保持不因切标签中断；检查最新版本（已修 `{release}` 解包）与 Release Notes；Fleet Verify、Sync Plan（`ref`/`include_dev`）、本地与联邦能力快照 JSON 展示；Placement Matcher 使用后端真实契约（7 个合法 operator、canonical unit、值类型校验） | Phase 4A E2E 验证（拦截保护下 Dry-Run 计划表渲染与真实升级 ack+confirm 载荷、Sync Plan 加载、真实 Placement Matcher 返回 `validationStatus=valid` 200）；升级轮询逻辑由独立审查核实 |
| 12 | `backends.ts` | 模型池/Key 池/模型目录/能力绑定与预设 | `模型与设置` → `模型池` | 7 个后端预设；完整编辑弹窗（密码框不回填掩码、留空保留密钥、`is_local`/`api_key_env` 完整发送、`models` 不误传覆盖、多 Key 池增删改与启停策略、`compat`/`probe` 字段、草稿测试错误透传）；连接测试、Profile override 恢复默认/删除引用错误展示；模型目录合并/过滤/启停/单模型与批量探活/快速绑定（先拉最新配置再合并保留其它槽位与 fallbacks）；完整能力绑定与 `allow_cloud_for_builtin_roles` 编辑；`highlightCapability` 跳转高亮聚焦 | Phase 2 E2E 50 项断言已实机验证 |
| 13 | `workers.ts` | 外部 CLI/ACP Worker 列表、编辑、auth_check、批量绑定与 L1/L2/L3 | `模型与设置` → `外部 Worker` | Worker 完整 CRUD 与后端预设预填、`inference_mode` 三态（含 legacy 兼容，强制 `network_policy`/`use_node_backend_proxy` 耦合及 `backend/model_id:null` 清除）、`env`/`auth_check` 完整往返（清空语义正确）、启停 PATCH、独立 L1/L2（`{}`）与 L3（`{live:true}`）测试及结果横幅、批量绑定/解绑（组/角色多选、`set_default`、当前绑定与默认徽标） | Phase 2 E2E 已实机验证 |
| 14 | `mcp.ts` | MCP Server 管理、预设、工具缓存与策略 | `模型与设置` → `MCP`（`McpServersManager`；`McpServerFormModal` 同时复用于 Agent 表单） | 后端 `presets` 预设预填新建、完整字段编辑（transport、command/args/cwd/url/headers/env、network_policy、并发/超时/idle_ttl 合法边界）、PATCH 启停、测试连接并刷新工具发现、`cached_tools` 展开查看工具名与描述、`config_path` 展示 | Phase 2 E2E 已实机验证 |
| 15 | `incidents.ts` | 告警筛选、分页加载与详情证据（只读） | `节点与运维` → `告警与事件` | 明确只读说明（与 v2 及后端一致，无 PATCH 路由）；筛选 `status`（默认 `open`）/`category`（12 项）/`severity`（5 项）/`resource_id` 与 `limit=100`、游标 `after_id` 加载更多、最近加载时间；表格 `titleCode/status/severity/category/resource/occurrenceCount/lastSeenAt`；详情弹窗含时间/run/trace/处理字段与 `evidence[]` 证据链；附 Hygiene 报告折叠卡；顶部修复后真实显示的活跃告警摘要 | Phase 4A E2E 验证：活跃告警摘要由错误的 0 恢复为真实 43（与实时 API 一致）、表格 43 行渲染、详情弹窗打开正常 |
| 16 | `metrics.ts` | 指标统计卡、指标下拉过滤、SVG 折线与样本表 | `节点与运维` → `指标与存储`（上半部 `MetricsSection`） | `LOCAL NODE` / `FEDERATED` 范围切换（默认 local `limit=500`，可切联邦聚合）、手动刷新与可选 10s 自动刷新；样本数/独立序列数/fresh-stale-unknown 统计卡、指标名过滤下拉；按 subject 分组的 SVG `<polyline>` 折线（≤40 点、min==max 防除零）；样本表格式化（bytes/percent/value、subject、时间、source、confidence·attribution、freshness badge）；附历史时序 `/api/metrics` 与扩缩容建议加载卡 | Phase 4A E2E 验证 500 样本统计渲染且 SVG polyline points 非空无 NaN；截图确认折线视觉正常 |
| 17 | `storage.ts` | 存储容量告警、节点容量、计划预览、增长与预测、快照、资产/重复审计 | `节点与运维` → `指标与存储`（下半部 `StorageSection` + 保留原 v3 存储水位卡） | 各子卡片独立并行加载互不阻塞；容量告警评估（`POST /api/storage/fleet/alerts` 状态与 activeAlerts 列表、手动/自动评估）；各节点存储/调度/健康摘要与详情 JSON；生命周期 Plan 预览（候选/保护/跳过与候选列表）；7 天/30 天本地增长 delta 与 %、自定义 days/horizonDays 查询、Fleet 预测；`记录今日存储快照`（`POST /api/storage/snapshot`）；资产 summary 卡、kind/runId/limit 资产查询与完整性校验、重复资产审计指标卡；本机 roots 存储明细折叠卡；底部 `kdk retention` CLI 只读说明 | Phase 4A E2E 验证告警评估徽章加载与独立刷新不阻塞（完整列表/校验/快照按钮已挂载就绪，可在人工验收时点按） |
| 补 | `ui.ts` 壳层功能 | 顶栏 Hub Node Switcher 与上下文横幅（`GET /api/fleet/context`） | `节点与运维` → `节点与网关`（`data-hub-context-switcher` 切换器）+ App 全局上下文横幅 | 切换 `all` 或具体节点（读取真实 `fleet_summary.total_nodes/online_nodes/offline_nodes` 计数），自动联动：`任务与工作 → 会话管理` 的 `node_id` 过滤与 `智能体与团队 → 运行与质量` 的 Agent Runs `node_id` 过滤（选具体节点时自动切到 `运行与质量`）；全局横幅可一键跳会话/Runs 或清除过滤 | Phase 4A E2E 验证切换器计数显示真实数字非横杠；跨页过滤由审查核实无陈旧闭包问题（人工验收建议亲手切换体验一次联动） |

## 3. 与 v2 的有意差异与顺带修复的 Bug（供验收时知悉）

1. **修复了 v2 自身的两处必 400 坏表单**：v2 路由演练（`role/maxPermissionTier/requiredTools`）与 v2 放置匹配（`requirements` 外层键、`unit:'none'` 硬编码、`'gte'/'in'` 运算符）在当前后端 Schema 下均必败，v3 按真实后端 Schema 发送并已实测 200 / `valid`（BUG-042、BUG-043）。
2. **修复了 v3 自身的三处数据错位**：活跃告警读 `{incidents}` 而接口给 `{items}` 导致恒显示 0；`checkLatestRelease` 未解包 `{release}` 导致 `latest_tag` 不显示；`createProject` 发 `name` 而后端读 `title`（BUG-043）。
3. **节点与密钥保护优于 v2**：节点编辑空 token 一律省略键保留旧 token（后端空串会清空）；列表未返回的 `allow_private_http` 用 `keep` 省略保护；后端密钥掩码绝不预填进密码框。
4. **会话删除更安全**：v2 两个危险按钮 + 多次 `window.confirm` 改为先拉服务端 `?mode=` 预览、显示 blockers、默认安全 `cleanup` 模式，`all` 需输入完整会话标题确认。
5. **原生表单替代 `window.prompt`**：会话改名、新建会话、升级项目标题、版本操作 reason/note、灰度配置等均改为原生内联输入或表单弹窗（风格统一、可预校验）。`window.confirm` 仍用于破坏性操作确认（沿用 v3 既有约定）。
6. **告警页保持只读**：后端没有 acknowledge/resolve REST 路由，v2 也是只读，因此 v3 不伪造确认/解决按钮。
7. **工作流动态 Agent DAG（`/api/agent-workflows`）**：核实 v2 `workflows.ts`/`ui.ts` 并未引用该组接口（属后端 Agent DAG 执行 API），不纳入 v2 页面强制对齐范围；任务/子 Agent 执行记录可在 `任务监控` 与 `运行与质量 → Agent Runs` 查看。
8. **旧版保留承诺**：所有 `/legacy` 链接、`/legacy` 路由、`dispatcher/web/ui.ts` 与 `dispatcher/web/ui/`、Settings `projects` tab 在本阶段原样保留，方便你随时对照。

## 4. 操作员亲手验收建议步骤（硬卡点）

服务已在本机重启并运行最新构建：**http://127.0.0.1:8787/**（本地回环免登录；新 bundle 已生效）。

1. **总览与导航**：左侧工作台列表应有 5 个工作台项（任务与工作、工作流、智能体与团队、算力集群、模型与设置）+ 顶部对话/新建对话；确认右上角 `旧版 v2` 仍可点开作对照（对照完直接关闭旧标签页，不点旧版内的新操作以免误改）。
2. **任务与工作 → 任务监控**：点几条不同状态任务，在详情弹窗里切 5 个标签；有 pending_approval 补丁时可查看 Diff（如不确认识别可先不点批准/拒绝）；展开队列公平性/扩缩容卡；试 `+ 快速派发任务` 打开弹窗查看字段后取消。
3. **任务与工作 → 会话管理**：切换左侧节点范围/分组/归档筛选；新建一个自己的临时测试会话，在详情里改名、置顶/取消、查看删除面板——**重点体验**：切换 `cleanup` / `all` 两个 radio 会重新拉预览，`all` 不输标题确认按钮灰着；最后在确认面板点“取消删除”（不必真删）。确认原有会话列表没被动到。
4. **任务与工作 → 项目**：查看现有 3 个项目卡（截图基线中 `hikyuu-strategy`、`kestreldock`、`hybridrobot-websit`），点一个项目打开详情查看标题/描述编辑框、Outputs、PROJECT.md 和底部移除/解绑按钮后关闭。
5. **智能体与团队 → 日常 Agent / 子 Agent → 配置**：找一个自定义 Agent（无自定义 Agent 可新建一个试完删除）在 `基本配置 / 版本治理` 间切换，确认 MCP 三态选择、保存覆盖提示、版本治理表与灰度/事件区；再到 `运行与质量` 四个子标签（Runs / Catalog / 质量报告 / 路由模拟器）各点一次（Catalog 点“查看 Runs”和“质量报告”测试联动）。
6. **模型与设置**：`模型池`、`外部 Worker`、`MCP` 三个 tab 各点开一次卡片编辑弹窗看预填和标签（只看不保存或用一次性测试项），确认旧 `项目与网关` tab 与 `高级编辑 (旧版) ↗` 链接仍在（等 P4B 统一清理）。
7. **算力集群（节点与运维）**：四个子标签逐一检查：
   - `节点与网关`：健康矩阵、远端节点区、Hub 节点上下文切换器（选 `'all'` 外的一个节点看是否出现顶部紫色上下文条，再到会话管理或 Agent Runs 看是否已自动过滤，然后点顶部“清除过滤”）、Gateway 卡片与配对码生成（**勿点最终确认轮换 Token**）。
   - `升级与同步`：点 `演练计划 (Dry-Run)`（安全只读）看节点计划表；点 `执行托管升级` 弹确认窗（**可验证未勾选确认时按钮禁用，随后点取消**）；可点 Placement Matcher 直接运行默认 `node.trust_zone` 条件查看结果。
   - `告警与事件`：顶部显示真实活跃告警数（本阶段验收时约 43 条，不再恒为 0），点几行标题看详情证据。
   - `指标与存储`：指标折线与样本表渲染；向下滚看存储告警、各节点容量、清理计划预览、7/30 天增长；可点一次“运行只读重复资产审计”和“查询资产列表”验证。

## 5. Phase 4B 待执行范围（必须收到操作员明确批准后才启动）

- 删除 `dispatcher/web/ui.ts`、`dispatcher/web/ui/`（全部 17 视图脚本与样式/shared-client）；清理 `dist` 旧编译产物（`npm run clean && npm run build`）。
- `server.ts`：`/legacy`（含 `/legacy/`）改为 `302 Location: /`；`/` 缺 Vite 产物时返回 503 提示 `npm run build`（保留 `/v3` → `/` 重定向与 `/v3/` 静态服务）；把 favicon 常量挪到 `dispatcher/web/static-assets.ts`，断开 `./ui.js` import。
- 删除全部前端旧版跳转链接（顶栏 `旧版 v2`、Settings `高级编辑 (旧版) ↗`、Settings `/legacy#nodes` 链接、Fleet `旧版运维页 ↗`），移除 Settings 旧 `projects` tab（保留 `模型池 | 外部 Worker | MCP` 三 tab，项目统一在 `任务与工作 → 项目`），清理未用 i18n key（`legacyLink`），确认 `web/src` grep 不到 `/legacy`。
- 迁移测试：约 17 个 import 旧版 render 函数的测试文件与约 10 个请求 `/legacy` 抠 HTML/script 断言的集成测试——保留非 UI 领域逻辑断言改写为 core/domain API 测试，删纯旧版 HTML 字符串断言；更新 `p41-dashboard-v3.test.ts` 断言 `/legacy` 302 与 `/` 无旧版链接；更新 `tests/unit/module-boundaries.test.ts` 与测试 allowlist。
- 文档清理：更新 `docs/user/dashboard-guide.md` 与中英版本、`README.md` / `README.zh-CN.md`、`docs/dev/roadmap.md`、`docs/dev/bug-tracker.md`（历史 changelog 保留历史记录，不篡改过去事件），去掉现行操作指南中的 `/legacy` 指引。
- 全量回归：`npm run clean && npm run build`、`npm run typecheck`、`npm test`、`npm run test:security` 全绿，重启本机 `kdk web` 做 6 工作台浏览器 E2E 后合并本地 `main`（仍不 push 除非操作员要求）。
