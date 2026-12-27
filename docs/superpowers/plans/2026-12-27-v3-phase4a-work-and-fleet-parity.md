# V3 Phase 4A 任务与工作、节点与运维全量对齐 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 v3 中原生实现 `任务与工作`（任务监控、会话管理、项目）和扩展后的 `节点与运维`（节点与网关、升级与同步、告警与事件、指标与存储），完成工作流/壳层残留端点检查（含 Hub 节点上下文切换器），使 v3 在人工验收前覆盖全部 17 个 v2 视图模块的功能/字段/筛选/时间窗语义。

**Architecture:** Preact 原生组件分置 `web/src/features/work/` 与 `web/src/features/fleet/`；所有筛选/查询串、保存体、删除与派发载荷、指标/事件归一化逻辑放进零运行时 import 的纯 TS 模型文件并配 `ts.transpileModule` + `vm` 单测（并在单测里直接调用后端真实 `validateNodeCapabilityRequirementSetV1` 校验产物）。`App.tsx` 扩展 `WorkbenchId` 增加 `'work'`，并把跨工作台共享的 Hub 节点上下文选择状态提升在 App 中传递给会话/Agent Runs 面板。旧版代码、`/legacy` 链接与 Settings `projects` tab 在本阶段**完全保留不动**。

**Tech Stack:** TypeScript, Preact 10 hooks, Vite, Node `node:test` + `ts.transpileModule` + `vm`。禁止新增 npm 依赖、禁止图表库。

**Spec:** `docs/superpowers/specs/2026-12-27-v3-full-parity-replace-v2-design.md`（§2.5、§3 决策 2/4/5、§4 Phase 4 的 P4-A、P4-B、P4-C、P4-Checkpoint，§6 决策 8–11）。

## Global Constraints

- **纯模型零运行时 import**：`work-models.ts`、`fleet-models.ts` 与 `domain-normalizers.ts` 只允许 `import type`；不依赖 `URLSearchParams` 等宿主全局对象（用 `encodeURIComponent` 拼 query，参考 Phase 3 Ruling），只用 `RegExp/Date/Math/JSON/Number/Array/String` 等 ECMAScript 内建。单测 `loadPureTsModule` 使用抛错 `require` 的 `vm` 沙箱。
- 新单测放 `tests/unit/dashboard-v3-phase4a-work-fleet.test.ts`，在 Task 1 将 `'unit/dashboard-v3-phase4a-work-fleet.test.js'` 加入 `scripts/run-tests.mjs` 的 `SECURITY_TEST_FILES`（紧跟 `'unit/dashboard-v3-phase3-governance.test.js'` 后）。
- **Phase 4A 边界（严禁越界删除旧版）**：
  - 保留 `dispatcher/web/ui.ts`、`dispatcher/web/ui/`、`/legacy` 路由与 fallback 不动。
  - 保留 `web/src/App.tsx` 顶栏 `旧版 v2` 链接、Settings 的 `高级编辑 (旧版) ↗` 链接、Fleet 的 `旧版运维页 ↗` 链接以及 Settings 的 `projects` tab（spec 行 261 与 314 明确在 P4B 才删 Settings `projects` tab——本阶段 roadmap 中“Phase 4A 移除 Settings projects”的旧措辞在 Task 11 更正为 P4B 移除）。
  - 本阶段合并到本地 `main` 后，完成 `docs/dev/V3_V2_PARITY_CHECKLIST.md` 并**停下等待操作员亲手浏览器验收**；未经明确批准绝不开始 Phase 4B。
- **已核实后端契约（务必按此编码，不要凭猜测）**：
  - **Tasks**：`GET /api/tasks` 仅读 `role, status, batch_id, limit`（limit 解析整数默认 50；v2 用 `limit=100` 后客户端过滤）。`GET /api/tasks/:runId` → `{ task, events }`（`events` 最多 200 条）。取消 `POST .../cancel`（body `{}`）。Diff `GET .../diff` 返回含 `patch_diff`（及 `approval_status, changed_files, review_run_id`）——不要只读 `diff`/`patch` 字段。`POST .../review` body `{}` → `{ review_task }`；approve/reject body 均为 `{ note: string }`（既有 `api.approveTask/rejectTask` 已正确发 `note`）。产物下载 `/api/tasks/:runId/artifacts/:name/download`（`artifactDownloadUrl(runId, name, inline)` 已导出）；读文本/日志 `GET /api/tasks/:runId/artifacts/:name?max_bytes=65536` 返回 `{ content, ... }`（`worker.log` 文件名固定为 `worker.log`）。任务内 SSE：`EventSource('/api/tasks/' + encodeURIComponent(runId) + '/stream')` 监听 `message`/事件类型 `task_event`（`{ts, event, ...}`）与 `worker_log`（原始行/JSON），关闭时 `es.close()` 且 useEffect cleanup 清理。快速派单 `POST /api/dispatch` → 201 `{ task }`，body `{ role, task, target_node, ...(project?{project}:{}), wait_seconds: 2, ...(inputs 非空 ? { inputs: { ...(workspace?{workspace}:{}), ...(paths.length?{paths}:{}) } } : {}) }`（v2 原键名，后端直接传 `dispatchTask`）。终态任务集合 `['succeeded','failed','cancelled','timed_out']`，非终态可显示取消按钮。
  - **Sessions**：`GET /api/sessions` query 规则严格对齐 v2——**永远发送 `node_id`**（`nodeScope || 'local'`：后端缺省会当 `'local'` 处理，省略不等于全部！），`archived` 非 `archived` 模式发 `'false'`、`archived` 模式发 `'true'`，`pinned=true` 仅 `pinned` 模式，`work_mode=session|project` 仅对应模式，`q` 仅非空；`node_id` 支持 `'local'`、`'all'`、具体节点 ID。返回 `{ sessions, current_node_id, node_filter }`，`SessionRecord` 为 camelCase：`sessionId, title, workMode('session'|'project'), projectId, clientId, defaultNodeId, tags, summary, pinned, archived, taskCount, lastTaskAt, lastTaskStatus, createdAt, updatedAt`（**没有 `s.id`，主键是 `s.sessionId`**）。`POST /api/sessions` body `{ title, work_mode: 'session'|'project', client_id: 'web', ...(default_node_id ? {default_node_id}:{}), ...(project_id?{project_id}:{}), ...(tags?.length?{tags}:{}) }` → 201。`PATCH /api/sessions/:id` 支持 `title, work_mode, project_id, default_node_id, tags, summary, pinned, archived`。时间线 `GET /api/sessions/:id/timeline` → `{ session, turns }`，`turns[]` 为 `{ runId, role, task, status, createdAt, finishedAt, artifacts, transcript }`（`artifacts` 项为含 `name` 的对象或字符串，提取名称用 `typeof a === 'string' ? a : String(a.name || '')`）。`promote` 是**升级为项目**：`POST /api/sessions/:id/promote` body `{ title }`（可带 `description, path`）→ `{ session, project }`。会话内派单 `POST /api/sessions/:id/dispatch` body `{ role, task, target_node }` → **202** `{ session, task }`（`role` 与 `task` 必填非空；`target_node` 支持 `'local'`、`'auto'`、节点 ID）。
  - **会话删除预览必须带 mode**：`GET /api/sessions/:id/deletion-preview?mode=cleanup` 或 `?mode=all`（不带 `mode` 返回 400！）。返回 `{ sessionId, mode, taskCount, fileCount, totalBytes, deletable, blockers: Array<{code: 'active_task'|'pending_approval'|'remote_node', runId?: string}>, skippedSharedAssets }`。`!preview.deletable || blockers.length > 0` 时禁止确认并展示 `code(: runId)` 列表。`DELETE /api/sessions/:id?mode=cleanup|all` → `{ deleted, sessionId, mode, taskCount, quarantineJobId, quarantinedFileCount, quarantinedBytes }`（409 可能是 `session_has_blockers` 或 `session_changed`）。两种模式文案：**`cleanup`（默认更安全）**：文件移入隔离区（保留可恢复），任务审计行保留，仅删除会话归属；**`all`**：文件隔离的同时彻底删除关联任务记录、指标与上下文，不可恢复。默认选 `cleanup`；`all` 需额外输入会话标题确认（typed-name）才可点确认按钮。
  - **Projects**：`GET /api/projects?all=1` → `{ projects, projects_dir?, local_node_id, allowed_workspaces?, config_path? }`，`ProjectRecord` 字段为 snake_case：`id, title, description, mode('managed'|'attached' 等字符串), root_path, node_id, archived, created_at, last_active_at`（详情 `GET /api/projects/:id` 的 `project` 额外可能有 `exists_locally, output_files[{name,size,mtime}], context_markdown`——以可选字段访问）。`POST /api/projects` body `{ action: 'create'|'attach', ...(id?{id}:{}), ...(title?{title}:{}), ...(path?{path}:{}), description: string, ...(node_id?{node_id}:{}), ...(action==='create'?{ git_init: boolean }:{}), }` → 201。**后端读 `title` 不读 `name`**（现有 `api.createProject` 发 `name` 的 bug 在 Task 1 一并修掉：`body.title ?? body.name`）。`PATCH /api/projects/:id` 仅支持 `{ title?, description?, archived? }`。`DELETE /api/projects/:id`（解绑/移除项目记录）与 `DELETE /api/projects/:id?delete_files=1`（仅 `project.mode === 'managed'` 且为本地项目时显示/可用，确认文案带路径）。**不存在** scan/sync/files-browse 路由，不要发明。
  - **Nodes**：`GET /api/nodes`（`?refresh=1` 强制刷新）→ `{ config_path, local: { node_id, profile, device, pressure_level, active_model_workers, effective_model_limit, ... }, nodes: [{ id, title, url, enabled, readonly_only, trust_zone, priority, tags, online, latency_ms, error?, info? }] }`（**`nodes[]` 不含本地节点，且不含 `token`/`allow_private_http`/`default_workspace`/`description`/`timeout_seconds`**）。`PUT /api/nodes/:id`：`saveNode` 对 `token` 的规则是 **省略（undefined）→ 保留原 token；`''` → 清空 token**！因此 `buildNodeSaveBody` 当 token 输入框为空时**绝不放 `token` 键**。同理对列表未返回的可选字段：`allow_private_http`（编辑态三态 `'keep'|'yes'|'no'`，`'keep'` 时省略该键）、`default_workspace`（空白省略）、`timeout_seconds`（空 `''` 省略）、`description`（空白省略——若想显式清空用 placeholder 提示）只在有明确值时发送。`id` 正则 `/^[a-z][a-z0-9_-]{0,47}$/` 且不能是 `'local'`/`'auto'`；`url` 必填合法 URL（`http(s)://`）；`trust_zone` 仅 `'private_lan'|'public_cloud'`；`priority` 整数 `-100..100`；`timeout_seconds` 非空时整数 `5..3600`；`title` 空白默认 id。测试节点 `POST /api/nodes/:id/test` → `{ online: boolean, latencyMs: number, error?: string, info?: { profile?, pressure_level?, active_model_workers?, effective_model_limit? } }`（camelCase `latencyMs`）。`PATCH` `{enabled: boolean}`；熔断 `POST .../circuit-reset`；删除 `DELETE`（只对 `nodes[]` 远端节点显示，本地卡片不显示删除）。
  - **Gateway**：`GET /api/gateway` → `{ node_id, device, config_path, public_url, allowed_workspaces[], active_pairing_codes, active_sessions, oauth_clients, has_master_token }`（不返回 master token）。`kdk serve` 启动命令纯字符串拼接（无 token）：`'kdk serve --port 8790 --node-id ' + gw.node_id + ' --allow-workspace "' + (gw.allowed_workspaces || []).join(',') + '"' + (gw.public_url ? ' --public-url ' + gw.public_url : '')`。配对 `POST /api/gateway/pair` body `{ read_only: boolean, ttl_seconds?: number }` → `{ code, read_only, platform_operator, expires_at, ttl_seconds }`（展示 `code`、`expires_at`、复制按钮，绝不展示 master token）。轮换 `POST /api/gateway/rotate-token` body `{}` → `{ master_token, node_id }`（使所有已签发 token 与配对码失效；强确认弹窗警告，返回的 `master_token` 一次性显示在可复制框中并提醒立即更新客户端）。OAuth 客户端：列表 `GET /api/gateway/clients` → `{ clients }` 或 `GET /api/gateway` 的 `oauth_clients`（列表项无 secret）；创建 `POST /api/gateway/clients` body `{ name, read_only }` → 201 `{ client_id, client_secret, name, read_only, created_at, ... }`（**`client_secret` 仅创建时返回一次**，一次性展示可复制）；撤销 `DELETE /api/gateway/clients/:clientId`（confirm）。复制文本用 `navigator.clipboard.writeText` 包 try/catch（HTTP 非安全上下文失败时降级选中文本提示）。
  - **Upgrade & Fleet/Capabilities**：`POST /api/system/upgrade` `scope` 仅 `'nodes' | 'hub' | 'all'`（route 非法值回落 `'all'`）。dry_run 为 true 时 body `{ scope, ...(target_tag?{target_tag}:{}) , ...(target_nodes?.length?{target_nodes}:{}) , force, dry_run: true }` → 200 `{ dry_run: true, plan }`，`plan` 为 `UpgradePlanPreview`（`nodes[{ node_id, title, online, current_version, action: 'upgrade'|'skip', reason_code, reason, deploy_method? }]`, `eligible_node_count, skipped_node_count, target_tag, hub_update_needed, artifact_source`）。真实升级必须 `confirm: true`（纯 builder 在未勾确认时返回 `ok:false` 阻止提交，UI 先弹确认对话框确认后才发送），body 额外可带 `confirm: true, restart_hub_services?: boolean, continue_on_node_failure?: boolean` → **202** `{ dry_run: false, job }`；job 轮询 `GET /api/system/upgrade/status`（3 秒间隔仅 `job.state==='running'` 时开启，结束后 `onRefresh()`；job 状态放 `FleetWorkbench` 父组件避免切 tab 丢轮询）。`GET /api/system/release/check?refresh=1` → **`{ release }`**（现有 `api.checkLatestRelease` 未解包导致 `latest_tag` 取不到——Task 1 修复解包）。`GET /api/fleet/verify`（默认强制刷新，`?refresh=0` 才不刷）返回直接 report（`ok, healthy_count, unhealthy_count, hub_version, version_mismatches[], nodes[]` 等）。`GET /api/fleet/sync/plan` query `ref`（默认 `'HEAD'`）与 `include_dev`（`'1'/'true'`）→ **`{ mode: 'dry_run', plan: { ref, targets[], skipped[] } }`**（读取 `res.plan`）。`GET /api/capabilities/snapshot`（可选 `node_id` query）直接返回 snapshot；`GET /api/capabilities/federated`（`limit` 1–25）直接返回结果。Placement Matcher `POST /api/capabilities/match` **只收 `{ requirement_set, limit? }`**（`limit` 整数 1–25 默认 25，多键拒收 400）。`requirement_set` 为 `{ schemaVersion: 1, hardRequirements: Condition[], softPreferences: SoftCondition[] }`（各 ≤32 条）：条件为 `{ key, operator, unit, minimumEvidenceState, value? }`（soft 额外必有 `weight` 整数 1–100），operator 合法值仅 `'exists'|'equals'|'not_equals'|'greater_than_or_equal'|'less_than_or_equal'|'contains'|'includes'`（v2 的 `'gte'`/`'in'` 和 `unit:'none'` 硬编码、`requirements` 键都会 400）。`unit` 与 `value` 类型必须与能力键注册定义一致（纯表镜像 `node-capabilities.ts` 全部键模式）。`validateNodeCapabilityRequirementSetV1` 在单测中直接验证通过。结果 `matchResult` 字段：`validationStatus('valid'|'invalid'), candidates[{ nodeId, status: 'eligible'|'rejected', selectionRank?, reasonCodes[], hardRequirementFailures[], unknownEvidence[], softPreferenceScorePercent }], eligibleNodeIds[], rejectedNodeIds[], selection({nodeId, scorePercent} | null), reasonCode?`。
  - **Hub 节点上下文（P4-C 唯一缺失端点）**：`GET /api/fleet/context` query `node_id`（默认 `'all'`）和 `refresh=1` → 200 `context`（404 若 `node_id` 不是已知节点也不是 `'all'`——传 `'all'` 或有效节点 ID），含 `selected_node_id, nodes[{id, label, kind, online, edition, version, pressure_level, latency_ms, trust_zone, readonly_only, circuit_state}], fleet_summary{total, online, offline, open_circuits}, selected_detail{...}`。在 `节点与网关` 提供 Hub 节点切换器（选项 `'all'` + 各节点），选择后 App 保存 `hubContextNode` 并在会话管理与 Agent Runs 中按所选节点过滤（选 `'all'` 时传 `node_id='all'` 给会话查询、清空 Agent Runs 的 `node_id`）。
  - **Incidents（只读）**：后端无 PATCH/POST 路由，v2 也标注只读。`GET /api/incidents` query：`limit`（1–500，默认 UI 100）、`status`（`open|acknowledged|resolved`，v2 默认 `'open'`）、`category`（12 个：`task, agent, workflow, worker, node, backend, artifact, policy, security, system, approval, review`）、`severity`（`debug, info, warning, error, critical`）、`resource_id`、`after_id`（非负整数游标）。返回 **`{ items: Array<{ id: number, incident: OperationsIncidentV1 }>, nextAfterId, hasMore }`**（`item.incident` 嵌套！）。`GET /api/incidents/:id` 直接返回 `OperationsIncidentV1`（平铺对象）。`OperationsIncidentV1` 字段：`id, titleCode, category, severity, status, resource: { kind, id }, nodeId, runId?, traceId?, correlationId?, firstSeenAt, lastSeenAt, occurrenceCount, acknowledgedAt?, acknowledgedBy?, resolvedAt?, resolutionCode?, evidence[]`（`evidence` 项含 `occurredAt, severity, summaryCode, eventType, details`）。既有 `api.getOpenIncidents` 错读 `res.incidents` 导致 App 活跃告警恒为 0——Task 1 用纯函数从 `res.items`（`item.incident` 嵌套兼容平铺）归一化出 `IncidentSummary` 数组修复，同时在新 `IncidentsSection` 中显示“只读审计告警”提示，不发明确认/解决按钮。`GET /api/hygiene` 只读折叠卡片展示。
  - **Metrics**：`GET /api/metrics/definitions` → `{ definitions: [{name, unit, ...}] }`；`GET /api/metrics/latest?limit=500` → `{ scope: 'local_node', node_id, samples: [{ id, sample: MetricSampleV1 }] }`（`StoredMetricSample` 是 `{id, sample}` 包装！`sample` 字段：`name, kind, value, unit, subject: {kind, id}, sampledAt, source, confidence, attribution, freshnessTtlMs`）。新鲜度规则：`sampledAt` 可解析且 `freshnessTtlMs > 0` 时 `now - ts <= freshnessTtlMs ? 'fresh' : 'stale'`，否则 `'unknown'`。值格式化：bytes → GiB/MiB/KiB，percent → 1 位小数 + `%`，其它 `toLocaleString() + ' ' + unit`。SVG 折线按 `name|subject.kind|subject.id` 分组（或按选定指标分 subject 分组），viewBox `720x190`，点按时间升序（≤40 点），`min === max` 时上下各加 1 防止除零。`/api/metrics/federated` query `name, subject_kind, subject_id, since, until, limit`（limit 正整数）；`/api/metrics` 额外支持 `after_id` 且返回 `{ samples, next_after_id, has_more }`（snake_case `next_after_id`）。`GET /api/scaling/recommendations` 会调用 `observeFleet` 并落 proposals——在 UI 用显式“加载/刷新扩缩容建议”按钮触发，不在被动打开 tab 时自动触发（返回 `{ recommendations[], proposals?, coverage?, policy? }`，`recommendations` 项含 `category, title/id, severity, summary, node_id, expected_impact, recommended_action, evidence`）。
  - **Storage**：v2 `storage.ts` 主加载 `GET /api/storage/fleet/status`、`GET /api/storage/fleet/plan`、`GET /api/assets?limit=1`（assets 返回含 `summary{assetCount, runCount, totalBytes, fileCount, mirroredBytes, missingCount, blockedCount}`）、`POST /api/storage/fleet/alerts`（**无 body/空 `{}`**，返回 `{ enabled, status: ok|warning|critical|unknown|disabled, activeAlerts[]{severity, type, title, message, nodeId}, pendingCount, recentEvents[] }`）、`GET /api/storage/growth?days=7`、`?days=30`（`days` 整数 1–365 默认 30；`horizonDays` 1–365 默认 30 注意本地 `/storage/growth` route 只校验 days 传给 `readGrowth(days)`）、`GET /api/storage/fleet/growth?days=365&horizonDays=30`（校验 days 与 horizonDays 都 1–365）。`POST /api/storage/snapshot`（body `{}`）→ `{ written, snapshot }`（`written:true` 提示已新建今日快照，false 提示复用今日已有快照）。`GET /api/assets/duplicates?limit=20`（limit 1–500 默认 100，支持 `runId`）返回 `duplicateGroupsTotal, duplicateFileCount, independentDuplicateBytes, crossRunDuplicateBytes, ...`。`GET /api/assets` 参数 `kind`（7 种：`request_file, result_file, event_log, worker_log, artifact, output_mirror, conversation`）、`runId`、`limit`（1–1000 默认 250）、`offset`（≥0 默认 0）。`GET /api/assets/verify` 参数 `limit`（1–1000）、`offset`、`kind`（7 种之一）——以按钮显式触发并渲染返回 JSON/摘要字段。本地补充卡片：`GET /api/storage/status`（本机磁盘/roots 状态）与 `GET /api/storage/plan`（`candidateCount, candidateBytes, protectedCount, skippedCount, candidates[{kind, relativePath, sizeBytes}]`, warnings）在折叠 `<details>` 中展示，与 v2 的 fleet 视图并列无遗漏。v2 底部保留 CLI 提示文案：`kdk retention run --apply` / `kdk retention purge --apply`（只读 UI 不执行清理）。
  - **CSS token**：暗色可读性已验证要求：边框用 `var(--border-default)` 或 `var(--border-subtle)`，弹窗/卡片背景显式 `var(--bg-surface)`/`var(--bg-surface-2)`（`kdk-modal-card` 已在 shell.css 修过背景，内联覆盖仍用正确 token），不要写未定义的 `var(--border)`。

## Review Focus

1. **会话删除模式搞反或预览请求漏 `mode` 导致误删数据/400**：默认选中 `cleanup`（保审计行），预览请求恒带 `?mode=` 且在切换 radio 后重新请求对应 mode 的预览；有 blockers 或 `deletable=false` 时禁用确认；`mode='all'` 必须额外输入与会话标题完全一致的文本才启用确认按钮；`buildSessionDeletePath` 纯函数对 mode 只允许 `'cleanup'|'all'`（Task 2 单测钉死）。E2E 绝不删除用户既有会话。
2. **编辑节点时空 token 把原 token 清空，或未在 `/api/nodes` 列表返回的 `allow_private_http` 被 false 覆盖**：`buildNodeSaveBody` 在 `token` 空白时**不包含 `token` 键**（绝不发 `''`），`allow_private_http` 在 `'keep'` 时省略、`default_workspace`/`timeout_seconds`/`description` 空白时省略；名称非法或为 `local`/`auto` 本地拦截（Task 6 单测钉死）。
3. **Placement Matcher 与升级演练重蹈 v2 坏请求**：`buildCapabilityMatchBody` 产出 `{ requirement_set, limit }`（无 `requirements` 键、无其它键），`unit` 由能力键注册表模式精确解析，operator 只用 7 个合法枚举，`value` 按 valueType 转布尔/数字/字符串数组并校验与 operator 兼容——单测用后端真实 `validateNodeCapabilityRequirementSetV1` 断言 `true`（Task 6 单测钉死）。`buildUpgradeBody` 真实升级未确认时 `ok:false`、dry_run body 不发 `confirm: true`、`scope` 非 `'nodes'|'hub'|'all'` 拒绝（Task 6 单测钉死）。
4. **Metrics 样本嵌套 `{id, sample}` 未解包或 sparkline 单点/平线除零产生 NaN SVG**：`unwrapMetricSample` 同时兼容 `{id, sample}` 与平铺样本，`metricFreshness` 处理缺失/0 TTL 为 `'unknown'`，`buildSparklinePoints` 对空数组、`min===max`、单点样本都不产生 `NaN` 且坐标在画布内（Task 6 单测钉死）。
5. **任务快速派单与 Diff 审批字段名错配（`task` vs `prompt`、`patch_diff` vs `diff`、`note`）**：`buildQuickDispatchBody` 发 `{ role, task, target_node, wait_seconds: 2, ... }`（缺 role/task 拒绝），`extractTaskDiffPreview` 优先读 `patch_diff` 再回退 `diff`/`patch` 并提取 `review_run_id`（Task 2 单测钉死）。

---

### Task 1: `domain-normalizers.ts` 告警/Release 归一化修复 + `api.ts` 全量类型与 REST 封装

**Files:**
- Modify: `web/src/lib/domain-normalizers.ts`（追加纯函数，不引入运行时 import）
- Modify: `web/src/lib/api.ts`
- Modify: `scripts/run-tests.mjs`（注册新测试文件）
- Test: `tests/unit/dashboard-v3-phase4a-work-fleet.test.ts`（新建，含 `loadPureTsModule` 辅助）

**Interfaces:**
- Consumes: 现有 `apiJson`、`artifactDownloadUrl`、`domain-normalizers.ts`（纯模块已确认）。
- Produces:
  - `domain-normalizers.ts` 导出（纯函数）：
    - `normalizeOpenIncidentSummaries(payload: unknown): Array<{ id: number; severity: string; category: string; status: string; title: string; summary: string; updatedAt?: string; titleCode?: string; nodeId?: string; occurrenceCount?: number; lastSeenAt?: string; resource?: { kind?: string; id?: string } }>` — 读取 `payload.items`（元素若为 `{id, incident}` 则取 `incident` 并合并外层 `id`，否则直接用元素本身；同时兼容 `payload.incidents` 数组）。`title` 取 `incident.titleCode || incident.title || incident.category`，`updatedAt` 取 `lastSeenAt || updatedAt`，`summary` 取 `summary || \`\${category} · \${resource?.id ?? nodeId ?? ''}\``。
    - `normalizeReleaseCheckPayload(payload: unknown): Record<string, unknown>` — 若 `payload` 为对象且 `payload.release` 为非数组对象，返回 `{ ...payload.release }`；否则返回对象本身（非对象返回 `{}`）。
  - `api.ts`：
    - 扩展 `IncidentSummary` 加可选字段 `titleCode?: string; nodeId?: string; occurrenceCount?: number; lastSeenAt?: string; resource?: { kind?: string; id?: string }`。
    - 扩展 `NodeSummary` 加可选 `title?: string; url?: string; enabled?: boolean; readonly_only?: boolean; trust_zone?: string; allow_private_http?: boolean; default_workspace?: string; timeout_seconds?: number; description?: string; latency_ms?: number; error?: string; info?: Record<string, unknown>`。
    - 扩展 `ProjectSummary` 加可选 `title?: string; description?: string; mode?: string; root_path?: string; node_id?: string; created_at?: string; last_active_at?: string; output_files?: Array<{ name: string; size?: number; mtime?: string }>; context_markdown?: string; exists_locally?: boolean`。
    - 扩展 `TaskSummary` 加可选 `agent_id?: string; metrics?: Record<string, unknown>; error?: { code?: string; message?: string } | null; result?: unknown; audit?: Record<string, unknown>; worker?: Record<string, unknown>; fulfillment?: string; execution_mode?: string; fallback_plan_id?: string; degradation_reason?: string; [key: string]: unknown`。
    - 扩展 `UpgradeJobStatus`：`node_results?: Array<{ node_id: string; status: string; message?: string }>`（已存在则确认有 `message`）、加 `hub_result?: { status: string; message: string } | null`、`current_step?: string`（已有则跳过）。
    - 修改 `api.getOpenIncidents` → 请求 `/api/incidents?status=open` 后 `then((res) => ({ incidents: normalizeOpenIncidentSummaries(res) }))`（import `normalizeOpenIncidentSummaries` 自 `./domain-normalizers`）。验证类型仍 `{ incidents: IncidentSummary[] }`。
    - 修改 `api.checkLatestRelease` → `apiJson<unknown>('/api/system/release/check?refresh=1').then((res) => normalizeReleaseCheckPayload(res) as unknown as ReleaseCheckResult)`（`ReleaseCheckResult` 已有 `latest_tag`/`latest_version` 等字段，先 grep 确认 `api.ts` `ReleaseCheckResult` 字段若缺 `latest_version`/`update_available`/`release_url` 补为可选）。
    - 修改 `api.createProject` → body 类型扩为 `{ id: string; name?: string; title?: string; path: string; action?: string; description?: string; node_id?: string; git_init?: boolean }` 且提交时 `JSON.stringify({ ...body, title: body.title ?? body.name })`。
    - 修改 `api.getNodes` → `(refresh?: boolean)` 可选参数（`refresh ? '/api/nodes?refresh=1' : '/api/nodes'`），返回类型 `{ local?: Record<string, unknown> & { node_id?: string; pressure_level?: string }; nodes?: NodeSummary[]; config_path?: string }`（App 现有 `api.getNodes()` 调用兼容）。
    - 修改 `api.runSystemUpgrade` body 类型加 `force?: boolean; restart_hub_services?: boolean`。
    - 新增导出视图接口（供 Phase 4A UI 使用，字段与 Global Constraints 一致）：
      - `SessionRecordView { sessionId: string; title: string; workMode: 'session'|'project'; projectId: string | null; clientId: string | null; defaultNodeId: string | null; tags: string[]; summary: string | null; pinned: boolean; archived: boolean; taskCount: number; lastTaskAt: string | null; lastTaskStatus: string | null; createdAt: string; updatedAt: string }`
      - `SessionTurnView { runId: string; role: string; task: string; status: string; createdAt: string; finishedAt: string | null; artifacts: unknown[]; transcript: string | null }`
      - `SessionDeletionPreviewView { sessionId: string; mode: 'cleanup'|'all'; taskCount: number; fileCount: number; totalBytes: number; deletable: boolean; blockers: Array<{ code: string; runId?: string }>; skippedSharedAssets: Array<{ runId: string; uri: string; artifactId: string }> }`
      - `SessionDeletionResultView { deleted?: boolean; sessionId?: string; mode?: string; taskCount?: number; quarantineJobId?: string | null; quarantinedFileCount?: number; quarantinedBytes?: number }`
      - `IncidentEvidenceView { occurredAt?: string; severity?: string; summaryCode?: string; eventType?: string; details?: Record<string, unknown> }` 与 `IncidentDetailView { id: number; titleCode: string; category: string; severity: string; status: string; resource?: { kind?: string; id?: string }; nodeId?: string; runId?: string; traceId?: string; correlationId?: string; firstSeenAt?: string; lastSeenAt?: string; occurrenceCount?: number; acknowledgedAt?: string; resolvedAt?: string; resolvedBy?: string; resolutionCode?: string; evidence?: IncidentEvidenceView[] }`
      - `MetricSampleView { name: string; kind?: string; value: number; unit: string; subject: { kind: string; id: string }; sampledAt: string; source?: string; confidence?: string | number; attribution?: string; freshnessTtlMs?: number }` 与 `StoredMetricSampleView { id?: number; sample?: MetricSampleView }`（支持平铺时 `{ sample: row }` 解包）以及 `MetricDefinitionView { name: string; unit?: string; [k: string]: unknown }`
    - 新增 `api` 方法（全部编码路径参数）：
      - Tasks：`listTasks(query = '?limit=100')` GET `/api/tasks${query}` 返回 `{ tasks?: TaskSummary[] }`；`getTaskDetail(runId)` GET `/api/tasks/:id` 返回 `{ task?: TaskSummary; events?: Array<Record<string, unknown>> }`；`cancelTask(runId)` POST `/cancel` body `{}`；`requestTaskReview(runId)` POST `/review` body `{}`；`getTaskArtifactText(runId, name, maxBytes = 65536)` GET `/api/tasks/:id/artifacts/:name?max_bytes=${maxBytes}` 返回 `{ content?: string; text?: string; truncated?: boolean }`；`dispatchTask(body)` POST `/api/dispatch` 返回 `{ task?: { run_id?: string; [k: string]: unknown } }`。
      - Sessions：`listSessions(query = '')` GET `/api/sessions${query}` 返回 `{ sessions?: SessionRecordView[]; current_node_id?: string; node_filter?: string }`；`createSession(body)` POST `/api/sessions` → `{ session?: SessionRecordView }`；`getSessionTimeline(id)` GET `/api/sessions/:id/timeline` → `{ session: SessionRecordView; turns: SessionTurnView[] }`；`updateSession(id, patch)` PATCH `/api/sessions/:id` → `{ session?: SessionRecordView }`；`promoteSession(id, body)` POST `/api/sessions/:id/promote` → `{ session?: SessionRecordView; project?: ProjectSummary }`；`dispatchInSession(id, body)` POST `/api/sessions/:id/dispatch` → `{ session?: SessionRecordView; task?: TaskSummary }`；`getSessionDeletionPreview(id, mode)` GET `/api/sessions/:id/deletion-preview?mode=${mode}` → `apiJson<SessionDeletionPreviewView>`；`deleteSessionData(id, mode)` DELETE `/api/sessions/:id?mode=${mode}` → `apiJson<SessionDeletionResultView>`。
      - Projects：`listProjects(includeArchived = true)` GET `/api/projects${includeArchived ? '?all=1' : ''}` 返回 `{ projects?: ProjectSummary[]; projects_dir?: string; local_node_id?: string; allowed_workspaces?: string[] }`；`getProject(id)` GET → `{ project: ProjectSummary }`；`saveProject(body)` POST `/api/projects` → `{ project: ProjectSummary }`；`updateProject(id, body)` PATCH `/api/projects/:id` → `{ project: ProjectSummary }`；`deleteProject(id, deleteFiles = false)` DELETE `/api/projects/:id${deleteFiles ? '?delete_files=1' : ''}` → `{ deleted?: boolean }`。
      - Nodes & Gateway：`saveNode(id, body)` PUT `/api/nodes/:id` → `{ node?: Record<string, unknown> }`；`patchNodeEnabled(id, enabled)` PATCH `/api/nodes/:id`；`deleteNode(id)` DELETE `/api/nodes/:id`；`getGatewayClients()` GET `/api/gateway/clients` → `{ clients?: Array<Record<string, unknown>> }`；`createGatewayClient(body)` POST `/api/gateway/clients` → `apiJson<Record<string, unknown>>`；`deleteGatewayClient(clientId)` DELETE `/api/gateway/clients/:id`；`createGatewayPair(body)` POST `/api/gateway/pair` → `{ code?: string; read_only?: boolean; platform_operator?: boolean; expires_at?: string; ttl_seconds?: number }`；`rotateGatewayToken()` POST `/api/gateway/rotate-token` body `{}` → `{ master_token?: string; node_id?: string }`。
      - Fleet & Capabilities：`getHygiene()` GET `/api/hygiene` → `Record<string, unknown>`；`getFleetContext(opts?: { nodeId?: string; refresh?: boolean })` GET `/api/fleet/context`（query 带 `node_id`（非空时）与 `refresh=1`（refresh 为 true 时））→ `Record<string, unknown>`；`getFleetVerify(refresh = true)` GET `/api/fleet/verify${refresh ? '' : '?refresh=0'}` → `Record<string, unknown>`；`getFleetSyncPlan(opts?: { ref?: string; includeDev?: boolean })` GET `/api/fleet/sync/plan?...` → `{ mode?: string; plan?: { ref?: string; targets?: Array<Record<string, unknown>>; skipped?: Array<Record<string, unknown>> } & Record<string, unknown> }`；`getCapabilitySnapshot(nodeId?: string)` GET `/api/capabilities/snapshot` → `Record<string, unknown>`；`getFederatedCapabilities(limit?: number)` GET `/api/capabilities/federated`（limit 非空带 `?limit=`）→ `Record<string, unknown>`；`previewCapabilityMatch(body)` POST `/api/capabilities/match` → `Record<string, unknown>`。
      - Incidents：`getIncidents(query = '')` GET `/api/incidents${query}` → `Record<string, unknown>`；`getIncidentDetail(id: number)` GET `/api/incidents/${id}` → `IncidentDetailView`。
      - Metrics：`getMetricDefinitions()` GET → `{ definitions?: MetricDefinitionView[] }`；`getLatestMetrics(query = '?limit=500')` GET `/api/metrics/latest${query}` → `{ samples?: StoredMetricSampleView[]; node_id?: string; [k: string]: unknown }`；`getFederatedMetrics(query = '?limit=500')` GET `/api/metrics/federated${query}` → 同上类型；`getMetricSamples(query = '?limit=500')` GET `/api/metrics${query}` → `{ samples?: StoredMetricSampleView[]; next_after_id?: number; has_more?: boolean }`；`getScalingRecommendations()` GET → `Record<string, unknown>`。
      - Storage：`getStoragePlan()` GET `/api/storage/plan` → `Record<string, unknown>`；`getStorageGrowth(query = '')` GET `/api/storage/growth${query}` → `Record<string, unknown>`；`createStorageSnapshot()` POST `/api/storage/snapshot` body `{}` → `{ written?: boolean }`；`getAssets(query = '')` GET `/api/assets${query}` → `Record<string, unknown>`；`getAssetDuplicates(query = '?limit=100')` GET `/api/assets/duplicates${query}` → `Record<string, unknown>`；`verifyAssets(query = '')` GET `/api/assets/verify${query}` → `Record<string, unknown>`；`getFleetStorageStatus()` GET `/api/storage/fleet/status` → `Record<string, unknown>`；`getFleetStoragePlan()` GET `/api/storage/fleet/plan` → `Record<string, unknown>`；`getFleetStorageGrowth(query = '?days=365&horizonDays=30')` GET → `Record<string, unknown>`；`evaluateFleetStorageAlerts()` POST `/api/storage/fleet/alerts` body `{}` → `Record<string, unknown>`。

- [ ] **Step 1: 写归一化失败单测并注册测试文件**

新建 `tests/unit/dashboard-v3-phase4a-work-fleet.test.ts`（复制 `loadPureTsModule` helper），写两个测试：
1. `normalizeOpenIncidentSummaries unwraps {items:[{id, incident}]} and flat legacy incidents`：传入 `{ items: [{ id: 7, incident: { id: 7, titleCode: 'disk_full', category: 'system', severity: 'critical', status: 'open', nodeId: 'n1', occurrenceCount: 3, lastSeenAt: '2026-12-27T00:00:00Z', resource: { kind: 'disk', id: '/' } } }] }` → 结果长度 1，`[0].title === 'disk_full'`、`[0].id === 7`、`[0].updatedAt === '2026-12-27T00:00:00Z'`、`[0].nodeId === 'n1'`；空对象 `{}` 返回 `[]`；平铺 `incidents` 兼容测试通过。
2. `normalizeReleaseCheckPayload unwraps {release} envelope and passes through flat object`：`{ release: { latest_tag: 'v0.12.0', update_available: true } }` 解出 `latest_tag === 'v0.12.0'`；平铺 `{ latest_tag: 'v1.0.0' }` 原样保留。

在 `scripts/run-tests.mjs` 加入 `'unit/dashboard-v3-phase4a-work-fleet.test.js'`。

- [ ] **Step 2: 跑测试确认 RED**

Run: `npx tsc -p tsconfig.json && node --test dist/tests/unit/dashboard-v3-phase4a-work-fleet.test.js`
Expected: FAIL（函数未导出，`... is not a function`）。

- [ ] **Step 3: 实现归一化函数、`api.ts` 类型与封装**

按 Interfaces 修改。检查 `api.ts` 中所有现有调用 `getOpenIncidents`、`checkLatestRelease`、`createProject`、`getNodes` 的位置（grep 确认 App/Fleet 兼容，App 读 `inc.value.incidents` 仍然拿到数组且这次有真实数据）。

- [ ] **Step 4: 验证 GREEN 与 typecheck**

Run: `npm run typecheck && npx tsc -p tsconfig.json && node --test dist/tests/unit/dashboard-v3-phase4a-work-fleet.test.js`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add web/src/lib/domain-normalizers.ts web/src/lib/api.ts scripts/run-tests.mjs tests/unit/dashboard-v3-phase4a-work-fleet.test.ts
git commit -m "feat(api): add phase 4a typed endpoints and fix incident/release unwrapping"
```

---

### Task 2: `work-models.ts` 纯模型（任务筛选/Diff/派单、会话查询/删除安全、项目载荷）

**Files:**
- Create: `web/src/features/work/work-models.ts`
- Test: `tests/unit/dashboard-v3-phase4a-work-fleet.test.ts`（追加测试）

**Interfaces:**
- Consumes: `import type { ProjectSummary, SessionRecordView, TaskSummary } from '../../lib/api';`（仅 type import）。
- Produces:
  - 常量：`TERMINAL_TASK_STATUSES = ['succeeded', 'failed', 'cancelled', 'timed_out']`、`TASK_STATUS_FILTER_OPTIONS = ['', 'running', 'queued', 'retry_wait', 'succeeded', 'failed', 'cancelled', 'timed_out']`（另附 `'preparing'`, `'validating'` 可选导出全集？**固定导出 `TASK_STATUS_FILTER_OPTIONS` 为 v2 七项加 `''` 并在末尾附 `'preparing', 'validating'` 也行——为精确对齐 v2 测试断言，固定为 `['', 'running', 'queued', 'retry_wait', 'succeeded', 'failed', 'cancelled', 'timed_out']`**）。
  - `isTaskCancellable(status: string): boolean`（非终态）。
  - `filterTasksClientSide(tasks: TaskSummary[], f: { role?: string; status?: string; query?: string }): TaskSummary[]` — `role` 非空时匹配 `t.role === role || t.role.split('/').pop() === role`（兼容 v2 选项 `value=r.name` 与规范 `group/name` 两种值）；`status` 非空精确匹配 `t.status`；`query` trim 非空时小写匹配 `run_id`/`role`/`summary`/`agent_id`。
  - `summarizeTaskLine(t: TaskSummary): string` — `t.summary` 非空用之，否则 `t.error` 有 `code/message` 时 `` `${code}: ${message}` ``，否则 `'进行中 / In progress'`。
  - `extractTaskDiffPreview(res: Record<string, unknown>): { approvalStatus: string; changedFiles: string[]; patchText: string; reviewRunId: string | null }` — `patchText` 按 `res['patch_diff'] ?? res['diff'] ?? res['patch'] ?? ''`（仅 string 时取值），`approvalStatus` 取 `res['approval_status']` string 或 `''`，`changedFiles` 取字符串数组，`reviewRunId` 取 `res['review_run_id']` 非空 string 否则 `null`。
  - `buildTaskApproveRejectBody(note: string, action: 'approve' | 'reject'): { note: string }` — `note.trim()` 非空用之，否则 `Approved via KestrelDock Web Dashboard` / `Rejected via KestrelDock Web Dashboard`。
  - `buildQuickDispatchBody(f: { role: string; task: string; targetNode?: string; projectId?: string; workspace?: string; pathsText?: string }): { ok: true; body: Record<string, unknown> } | { ok: false; error: string }` — `role.trim()` 与 `task.trim()` 非空必填；body 精确 `{ role: role.trim(), task: task.trim(), target_node: (f.targetNode || 'local').trim() || 'local', wait_seconds: 2 }`，`projectId` trim 非空加 `project`，`workspace` trim 或 `paths`（`pathsText` 逗号拆分去空）非空时加 `inputs: { ...(workspace?{workspace}:{}), ...(paths.length?{paths}:{}) }`。**绝不包含额外未允许键**。
  - 会话：
    - `type SessionFilterMode = 'active' | 'pinned' | 'session' | 'project' | 'archived'`
    - `buildSessionsQuery(f: { nodeScope?: string; filterMode: SessionFilterMode; query?: string; limit?: number }): { ok: true; query: string } | { ok: false; error: string }` — 参数对（按顺序拼接 `encodeURIComponent` 字符串）：`node_id = (f.nodeScope || 'local').trim() || 'local'` **始终带上**；`archived` = `filterMode === 'archived' ? 'true' : 'false'` **始终带上**；`filterMode === 'pinned'` 加 `pinned=true`；`session`/`project` 模式加 `work_mode=<mode>`；`query` trim 非空加 `q`；`limit` 提供时校验正整数 ≤200 加 `limit`。返回 `?node_id=...` 开头 query 串。
    - `buildSessionCreateBody(f: { title: string; workMode: 'session' | 'project'; clientId?: string; defaultNodeId?: string; projectId?: string }): { ok: true; body: Record<string, unknown> } | { ok: false; error: string }` — `title.trim()` 必填；body `{ title: title.trim(), work_mode: workMode === 'project' ? 'project' : 'session', client_id: clientId?.trim() || 'web' }` 加非空 `default_node_id`/`project_id`。
    - `buildSessionPatchBody(patch: { title?: string; pinned?: boolean; archived?: boolean; defaultNodeId?: string | null; summary?: string | null }): Record<string, unknown>` — 仅输出存在的白名单键（`title` 存在时校验非空 trim 或返回? 为纯 builder 若 `title !== undefined` 且 `title.trim()` 空则不输出 `title`；其余原样）。简单直接。
    - `buildSessionDispatchBody(f: { role: string; task: string; targetNode?: string }): { ok: true; body: { role: string; task: string; target_node: string } } | { ok: false; error: string }` — `role`/`task` 非空校验，`target_node` 默认 `'local'`。
    - `buildSessionPromoteBody(title: string): { title?: string }` — `title.trim()` 非空时 `{ title: title.trim() }`，空 `{}`（后端用会话标题）。
    - `sessionDeletionPreviewPath(sessionId: string, mode: 'cleanup' | 'all'): string` — `/api/sessions/${encodeURIComponent(sessionId)}/deletion-preview?mode=${mode}`（mode 运行时校验非 `'cleanup'|'all'` 抛错或回落 `'cleanup'` —— 纯函数遇非法 mode 回落 `'cleanup'` 保证永不发非法 mode）。
    - `sessionDeletePath(sessionId: string, mode: string): string` — mode 非 `'cleanup'|'all'` 时抛 `Error('Invalid deletion mode')`，否则 `/api/sessions/${encodeURIComponent(sessionId)}?mode=${mode}`。
    - `canConfirmSessionDeletion(preview: { deletable: boolean; blockers: unknown[] } | null, mode: 'cleanup' | 'all', typedTitle: string, sessionTitle: string): { ok: boolean; reason: string | null }` — 无 preview → `{ ok: false, reason: '预览加载中或不可用' }`；`!preview.deletable || preview.blockers.length > 0` → `{ ok: false, reason: '存在活跃任务/待审批/远端节点阻塞，暂不可删除' }`；`mode === 'all'` 且 `typedTitle !== sessionTitle`（精确相等，不 trim 前缀？用 `typedTitle.trim() === sessionTitle.trim() && sessionTitle.trim().length > 0`）→ `{ ok: false, reason: '永久删除需输入完整会话标题确认' }`；否则 `{ ok: true, reason: null }`。
  - 项目：
    - `buildProjectSaveBody(f: { action: 'create' | 'attach'; id?: string; title?: string; path?: string; description?: string; nodeId?: string; gitInit?: boolean }): { ok: true; body: Record<string, unknown> } | { ok: false; error: string }` — `action === 'attach'` 时 `path.trim()` 必填（关联目录必须有路径）；`action === 'create'` 时 `title` 或 `path` 至少一个非空（后端 create 需要路径或标题生成路径）。body 含 `action, description: (description ?? '').trim()`，空 `id/title/path/node_id` 省略，`action === 'create'` 时带 `git_init: Boolean(gitInit)`。
    - `buildProjectPatchBody(f: { title: string; description: string; archived?: boolean }): { ok: true; body: Record<string, unknown> } | { ok: false; error: string }` — `title.trim()` 必填非空；body `{ title: title.trim(), description: description.trim(), ...(archived !== undefined ? { archived } : {}) }`。
    - `canDeleteProjectFiles(p: { mode?: string; node_id?: string }, localNodeId?: string): boolean` — `p.mode === 'managed'` 且（`!p.node_id || p.node_id === 'local' || (localNodeId ? p.node_id === localNodeId : true)`）返回 `true`，否则 `false`。

- [ ] **Step 1: 追加失败单测（覆盖 Review Focus 1、5 与会话查询精确语义）**

至少 6 个测试：
1. `filterTasksClientSide` 同时兼容角色短名与 `group/name`，status 与 query 过滤正确；`summarizeTaskLine` 三种分支；`isTaskCancellable` 对 `running` true 对 `succeeded` false。
2. `extractTaskDiffPreview` 从 `{ patch_diff: '@@ diff', approval_status: 'pending_approval', review_run_id: 'rev_1', changed_files: ['a.ts'] }` 提取 `patchText='@@ diff'`、`reviewRunId='rev_1'`（防只读 `diff` 字段）；`buildTaskApproveRejectBody` 空 note 用默认文案。
3. `buildQuickDispatchBody` 输出精确 `{ role, task, target_node: 'auto', wait_seconds: 2, project: 'p1', inputs: { workspace: '/w', paths: ['src/a.ts', 'README.md'] } }`（JSON 深比较），缺 `role` 或 `task` 返回 `ok:false`。
4. `buildSessionsQuery`：默认 `{ filterMode: 'active' }` 生成的 query 包含 `node_id=local` 和 `archived=false`（**断言带 `archived=false` 而非省略**），不含 `pinned`/`work_mode`；`filterMode: 'pinned'` 带 `pinned=true`；`filterMode: 'project'` 带 `work_mode=project` 且 `archived=false`；`filterMode: 'archived'` 带 `archived=true`；`nodeScope: 'all'` 带 `node_id=all`；带 `query: 'foo bar'` 编码 `q=foo%20bar`。
5. 删除安全纯函数：`sessionDeletionPreviewPath('s1', 'cleanup')` 带 `?mode=cleanup`；`sessionDeletePath('s1', 'bogus')` 抛错；`canConfirmSessionDeletion` 对有 blockers / `deletable:false` 拒绝；`cleanup` 无阻塞时即使 `typedTitle=''` 也 `{ok:true}`；`all` 在 `typedTitle !== sessionTitle` 时拒绝，完全一致后 `{ok:true}`。
6. 会话 dispatch/create 与项目 builder：`buildSessionDispatchBody` 输出 `{ role: 'coding/scout', task: 'do x', target_node: 'local' }`（缺 task 报错）；`buildSessionCreateBody` 默认 `client_id:'web'` 与 `work_mode:'session'`；`buildProjectSaveBody` attach 缺 path 报错，create 含 `git_init` 布尔；`canDeleteProjectFiles` 只对 managed 且本地返回 true；`buildProjectPatchBody` 空 title 报错。

- [ ] **Step 2: 跑测试确认 RED**

Run: `npx tsc -p tsconfig.json && node --test dist/tests/unit/dashboard-v3-phase4a-work-fleet.test.js`
Expected: FAIL（找不到 `work-models.ts`）。

- [ ] **Step 3: 实现 `work-models.ts` 并验证 GREEN + typecheck**

Run: `npm run typecheck && npx tsc -p tsconfig.json && node --test dist/tests/unit/dashboard-v3-phase4a-work-fleet.test.js`
Expected: 全部 PASS（query 串用 `encodeURIComponent` 手工拼接，不用 `URLSearchParams`）。Commit：

```bash
git add web/src/features/work/work-models.ts tests/unit/dashboard-v3-phase4a-work-fleet.test.ts
git commit -m "feat(web): add tasks, sessions and projects pure form and safety models"
```

---

### Task 3: 任务监控 UI（`ColoredDiff` 复用导出、`QuickDispatchModal`、5 标签详情弹窗、`TasksPanel`）

**Files:**
- Modify: `web/src/components/InspectorDrawer.tsx`（仅给 `function ColoredDiff` 加 `export`，并把 `<pre class="diff-pre">` 的 span 样式确认可读；不改行为）
- Create: `web/src/features/work/QuickDispatchModal.tsx`
- Create: `web/src/features/work/TaskDetailModal.tsx`
- Create: `web/src/features/work/TasksPanel.tsx`

**Interfaces:**
- Consumes: Task 1 `api`/`artifactDownloadUrl`/`TaskSummary`、Task 2 `work-models` 函数；`roleGroups` 与 `projects` 由父组件或自身通过 `api.getRoleGroups()`/`api.listProjects(true)` 加载（`TasksPanel` 自加载 `roleGroups`、`projects`、`nodes` 用 `Promise.allSettled`）。
- Produces:
  - `export function ColoredDiff({ text }: { text: string })`（从 `InspectorDrawer.tsx` 导出，现有 `<span>` 无换行问题的话补 `display: 'block'`？——**先检查 `.diff-line` CSS 是否已是 `display:block`**：若是则原样导出；若不是给 span 加 inline `display: 'block'` 保证 diff 行逐行显示）。
  - `export function QuickDispatchModal(props: { zh: boolean; initialProjectId?: string; initialRole?: string; onClose: () => void; onDispatched: (runId: string | null) => void }): JSX.Element`
    - 内部加载 `api.getRoleGroups()`、`api.getNodes()`、`api.listProjects(true)`。角色下拉只含 `r.effectiveEnabled` 的 `r.id`（label `${r.id} (${r.adapter || ''})`，fallback `['general/tool_runner', 'coding/scout']`）；目标节点选择 `'local'`、`'auto'` 加启用非本地节点 id（label 带 online/offline）；项目下拉 `''`（不绑定）加未归档项目（label `${p.id} — ${p.title || p.id}`，默认 `initialProjectId ?? ''`）。
    - 字段：Role select（`data-field="qd-role"`）、Target node select（`data-field="qd-node"`）、Project select（`data-field="qd-project"`）、Task textarea（`data-field="qd-task"`）、Workspace input（`data-field="qd-workspace"`）、Paths input（`data-field="qd-paths"`，逗号分隔提示）。
    - 提交 `buildQuickDispatchBody`（缺 role/task 显示本地错误）→ `api.dispatchTask(body)` → 成功后 `onDispatched(res.task?.run_id ?? null)` 并 `onClose()`；失败 banner 原样 `err.message`。根卡片 `data-quick-dispatch-modal`。
  - `export function TaskDetailModal(props: { zh: boolean; runId: string; onClose: () => void; onSelectRun: (runId: string) => void; onRefreshList: () => void }): JSX.Element`
    - 根 `kdk-modal-backdrop` > `kdk-modal-card[data-task-detail-modal]`（`maxWidth: '1000px', width: '95vw', maxHeight: '90vh', overflowY: 'auto', background: 'var(--bg-surface)'`）。关闭按钮 `data-close-task-detail`。
    - 数据加载 `loadDetail()`：`api.getTaskDetail(runId)` 与 `api.getTaskDiff(runId)`（`Promise.allSettled`），挂载及 `runId` 变化时执行。
    - 实时流：`useEffect([runId])` 内新建 `EventSource('/api/tasks/' + encodeURIComponent(runId) + '/stream')`，`es.addEventListener('task_event', ...)` 把解析到的 `{ts, event, ...}` push 进 `liveEvents` state（`eventType = parsed.event`），`es.addEventListener('worker_log', ...)` 把文本（`typeof data === 'string'` 解析 JSON 失败直接用原字符串，取 `parsed.line || parsed.text || raw`）追加到 `liveLog` state；若 `addEventListener` 不触发默认 message 也挂 `onmessage` 兜底忽略或解析。返回 cleanup `es.close()`（防切换 run 泄漏连接）。
    - Header：`{role} — {runId}`、status chip、`created_at`；非终态显示 `取消任务` 按钮（`window.confirm` 后 `api.cancelTask(runId)`，`loadDetail()` + `onRefreshList()`）。
    - 5 个内部 tab（`role="tab"` 按钮文本精确）：`Overview & Result`、`Diff & Approval`、`Events`、`Worker Log`、`Artifacts`（state `detailTab`，默认 `'overview'`，切换 `runId` 时重置回 `'overview'`）。
    - **Overview**：KV 网格读取（用安全 `(obj ?? {})` 取值函数 `asRecord(v)` 与 `pickStr`）：`status`、`role`、`fulfillment`（`task.fulfillment ?? '-'`）、`execution_mode`（`?? 'primary'`）、selected worker（先从合并事件数组 `allEvents` 倒序找 `eventType === 'route_worker_selected'` 的 `payload.workerRef` 与 `payload.selectionReason`，回退 `task.worker?.workerRef`/`task.audit?.resolvedWorkerRef`）、`fallback_plan_id ?? '-'`、`metrics.totalMs`、`metrics.modelCalls`、`metrics.cacheHitRatio`（乘 100 保留 1 位 `%`，非数值显示 `-`）、`audit.sandboxType`、`audit.baseModelId`（无则 `'none/deterministic'`）、`audit.l1PrefixHash` 前 16 字符、`degradation_reason`（有值才显示）。若找到 `route_worker_selected` 的 `payload.candidates` 数组渲染前 5 个候选行（`nodeId`、`eligible` badge、`reasonCodes` join、`evidenceState`）。底部三块 JSON `<pre>`：`task.error`、`task.result`、`task.audit`（格式化截断 5000 字符）。
    - **Diff & Approval**：用 `extractTaskDiffPreview(diffRes)`，展示 `approval_status` badge 与 `changed_files` chips；若有 `reviewRunId` 显示 `打开审查任务` 按钮（`onSelectRun(reviewRunId)` 直接切换本弹窗查看任务）；`<ColoredDiff text={patchText || '(Empty diff)'} />`。当 `approvalStatus === 'pending_approval'`（或 `task.approval_status === 'pending_approval'`）显示三个按钮：`运行 Reviewer 检查`（`api.requestTaskReview(runId)` → 提示已创建审查任务并 reload）、`批准合并 (Approve)`（confirm 后 `api.approveTask(runId, ...)` 带可填 note textarea——加一个 `审批备注 note` textarea 让用户可填自定义 note，留空用默认）、`拒绝补丁 (Reject)`（confirm 后 `api.rejectTask(runId, note)`）——成功后 `loadDetail(); onRefreshList();`，错误原文 banner。
    - **Events**：合并初始 `events` 与 `liveEvents` 渲染行（`ts [eventType] JSON.stringify(payload)` `<pre>` 列表，最新在底部或顶部按 v2 追加顺序显示），空时提示。
    - **Worker Log**：进入该 tab 时（`useEffect` 依赖 `[runId, detailTab]`，`detailTab === 'log'` 时触发）调 `api.getTaskArtifactText(runId, 'worker.log', 65536)` 取 `content ?? text` 显示 `<pre>`，尾部拼接 `liveLog`；失败显示 `暂无该任务的 Worker 日志`。
    - **Artifacts**：`task.artifacts ?? []` 每个显示名称与大小按钮（点击非图片加载文本 `api.getTaskArtifactText` 在下方 `<pre>` 展示，图片名匹配 `/\.(png|jpe?g|webp|gif)$/i` 直接展示 `<img src={artifactDownloadUrl(runId, name, true)} style={{maxWidth:'100%'}}>`），每个都带 `<a href={artifactDownloadUrl(runId, a.name)} download={a.name} class="pill-btn">下载</a>`。
  - `export function TasksPanel(props: { zh: boolean; initialNodeFilter?: string }): JSX.Element`（`initialNodeFilter` 可选，接 App 节点上下文时预填节点搜索/过滤）
    - 数据加载 `loadList()`：`api.listTasks('?limit=100')` 与 `api.getStatus()`、`api.getScalingRecommendations`?（scaling 显式按钮加载避免被动写 proposal —— 在折叠卡内放“加载扩缩容建议”按钮点击时再调 `api.getScalingRecommendations()`）；`api.getRoleGroups()` 与 `api.getNodes()` 挂载加载一次。手动 `刷新` 按钮 + `自动刷新 (5s)` checkbox（默认 **false** —— v2 无自动刷新，opt-in 间隔用 `window.setInterval` 且 `useEffect` cleanup `clearInterval`）。`GET /api/tasks?limit=100` 记录请求 query 以便验证。
    - 筛选栏：Role `<select value={roleFilter}>`（选项 `value=""` 全部角色 + 按 group 分组 `<optgroup>` 的 `value={r.name}` label `r.id`）、Status `<select value={statusFilter}>`（`TASK_STATUS_FILTER_OPTIONS`）、搜索框（本地过滤摘要/run_id，额外提供客户端节点过滤输入/下拉 `nodeFilter` 匹配 `t.node_id`）。列表显示计数 `filtered.length / tasks.length`。
    - 顶部两个折叠 `<details>` 卡：`队列公平性 (Queue fairness)`（从 `status.scheduler` 中若存在 `roleQueues` 数组则渲染各行 `roleKey / priority / active / concurrencyLimit / queued`，否则显示调度器概要 JSON 或提示当前 Profile 无自定义队列）与 `Worker 扩缩容建议`（按钮“加载建议”调 `api.getScalingRecommendations()` 后渲染 `recommendations[]` 标题/严重度/摘要/建议动作 `<details>` evidence JSON）。
    - 列表卡片 `data-task-card={t.run_id}`：`role` chip、`status` chip、`fulfillment` 非 `complete` 时 warn chip、`approval_status` chip、`metrics.totalMs` 耗时、`run_id` mono、`summarizeTaskLine(t)`。点击卡片 `setSelectedRunId(t.run_id)` 打开 `<TaskDetailModal>`。
    - 顶部 `+ 快速派发任务` 按钮打开 `<QuickDispatchModal>`，成功后 `onDispatched(runId)`：若 `runId` 非空且不以 `node:` 开头则 `setSelectedRunId(runId)` 并刷新列表。

- [ ] **Step 1: 基线 typecheck**

Run: `npm run typecheck`
Expected: PASS。

- [ ] **Step 2: 实现三个新组件并导出 `ColoredDiff`**

按 Interfaces 实现。注意 Preact `<span key={i}>` 在 diff 渲染时样式 `.diff-line` 若 CSS 为 inline 需补 `display: block`（grep `.diff-line` 在 `shell.css` 确认）。`TaskDetailModal` 内所有嵌套对象读取封装局部小函数避免 `noUncheckedIndexedAccess` 报错。

- [ ] **Step 3: 验证 typecheck、build 与单测**

Run: `npm run typecheck && npm run build >/dev/null && node --test dist/tests/unit/dashboard-v3-phase4a-work-fleet.test.js`
Expected: PASS。

- [ ] **Step 4: Commit**

```bash
git add web/src/components/InspectorDrawer.tsx web/src/features/work/QuickDispatchModal.tsx web/src/features/work/TaskDetailModal.tsx web/src/features/work/TasksPanel.tsx
git commit -m "feat(web): implement native v3 task monitor with detail, diff and quick dispatch"
```

---

### Task 4: 会话管理 UI（列表/筛选、创建弹窗、详情时间线、操作与两档安全删除）

**Files:**
- Create: `web/src/features/work/SessionDetailPanel.tsx`
- Create: `web/src/features/work/SessionsPanel.tsx`

**Interfaces:**
- Consumes: Task 1 `api` session 方法与 `SessionRecordView`/`SessionTurnView`/`artifactDownloadUrl`/`ProjectSummary` 类型；Task 2 `work-models` 会话纯函数。
- Produces:
  - `export function SessionsPanel(props: { lang: Lang; externalNodeId?: string | null; nodeContextNonce?: number }): JSX.Element`（`lang` 判断 zh；`externalNodeId` 为 App Hub 节点上下文，`nodeContextNonce` 变化时若 `externalNodeId` 非空把 `nodeScope` 设为该 id（`'all'` 也支持）并刷新列表，若 `externalNodeId` 为 null 则设回 `'local'` 并刷新）。
    - 状态：`nodeScope`（初始 `'local'`）、`filterMode`（`'active' | 'pinned' | 'session' | 'project' | 'archived'`，默认 `'active'`）、`search`（input 值）与 `appliedQuery`（点 `搜索` 或 Enter 时把 `search` 写入 `appliedQuery` 触发查询 —— 避免每次按键直接发请求，与 v2 `input` 触发等价体验可用防抖 350ms：用 `useEffect` 350ms timer 设 `appliedQuery` 并 cleanup clearTimeout）、`sessions`、`currentNodeId`、`busy`、`notice`、弹窗状态 `createOpen`（boolean）、`selectedId`（当前查看详情的 `sessionId`）。
    - `loadList()`：`buildSessionsQuery({ nodeScope, filterMode, query: appliedQuery })` → `api.listSessions(query)`；`useEffect` 依赖 `[nodeScope, filterMode, appliedQuery]` 执行加载。`node_id` 选择 `<select value={nodeScope}>`：选项 `'local'`（`当前节点 (${currentNodeId || 'local'})`）、`'all'`（`全部节点`）、以及从 `api.getNodes()` 拉到的各节点 id（若当前 `nodeScope` 是其他具体 id 也保留 option）。
    - 列表卡 `data-session-card={s.sessionId}`：`★ `（当 `s.pinned`）、`s.title`、`workMode` chip、`lastTaskStatus` 状态 chip（succeeded ok / failed|timed_out err / 其它 warn）、meta `clientId · node: defaultNodeId || currentNodeId · turns: taskCount · project: projectId`（有才显示）。点击选中打开详情区（右侧/下方内联详情面板或根级 modal —— 选择内联并排布局或下方详情卡，简单可靠用**详情弹窗 `kdk-modal-card`** 打开 `<SessionDetailModal>`，列表点卡片 `setSelectedId(s.sessionId)`）。
    - 顶栏按钮：`+ 手动新建会话`（打开创建 modal）、`刷新`。
    - **创建会话 modal**（`data-session-create-modal`，根级 `kdk-modal-backdrop`）：字段 `title`（默认 `Daily Session YYYY-MM-DD`）、`work_mode` select（`session` 日常会话 / `project` 项目会话）、`client_id`（默认 `'web'`）、`default_node_id` select（`''` 默认本机 + `'local'` + 节点列表 id）、`project_id` 输入（可选，关联项目 ID）。`buildSessionCreateBody` 校验 → `api.createSession`（201）→ 关闭 modal、`loadList()` 并 `setSelectedId(res.session.sessionId)`。
  - `export function SessionDetailModal(props: { zh: boolean; sessionId: string; nodes: Array<{ id: string; title?: string }>; onClose: () => void; onChanged: () => void; onDeleted: (resultText: string) => void }): JSX.Element`
    - 挂载 `loadTimeline()` 调 `api.getSessionTimeline(sessionId)`（`{ session, turns }`）；session 变化或操作后重载，并 `onChanged()` 刷新父列表。
    - 根卡片 `data-session-detail-modal`（内带 `data-session-id={session.sessionId}`），顶部关闭按钮 `data-close-session-modal`。
    - Header：`★ title`、`sessionId · mode=${workMode}` + projectId/node。操作区：
      - 重命名：内联 `<input value={renameDraft}>`（初始 `s.title`，随 `s.title` 更新或独立 state 初始一次）+ `改名` 按钮 → `api.updateSession(s.sessionId, { title: renameDraft })`（`buildSessionPatchBody`）→ reload（不用 `window.prompt`）。
      - `置顶/取消置顶`（PATCH `{ pinned: !s.pinned }`）、`归档/取消归档`（PATCH `{ archived: !s.archived }`）。
      - `升级为项目 (Promote)`（仅 `s.workMode !== 'project'` 显示）：打开内联输入行（title 默认 `s.title`、可选 `description`/`path` 可省略只填 title 先）+ 确认 → `api.promoteSession(s.sessionId, buildSessionPromoteBody(title))` → 显示 `已升级为项目 ${project?.id}` 并 `loadTimeline()`。
    - **会话内派单区**（卡片 `data-session-dispatch`）：Role `<select>`（从 `api.getRoleGroups()` 展开 `r.id`，fallback `['general/tool_runner', 'coding/scout']`）、Target Node `<input>`（默认 `s.defaultNodeId || 'local'`，placeholder `local / auto / node_id`，附 datalist 节点选项）、Follow-up Task `<textarea>`（必填非空）→ `api.dispatchInSession(s.sessionId, buildSessionDispatchBody(...).body)`（202 正常返回）→ 提示 `已派发任务 ${task.run_id}` 并刷新 `timeline`（v2 派发后立即重新拉 timeline；若新任务刚启动稍后刷新用户可点手动刷新）。
    - **删除区**（卡片 `data-session-delete-panel`）：两个按钮打开同一个删除确认 modal（或直接在当前卡片内展开删除确认区 `data-session-delete-confirm`，推荐**内联确认面板**避免 modal 套 modal）：
      - 按钮 `删除并清理文件 (cleanup)`（设置 `deleteMode='cleanup'` 并打开确认面板）与 `永久删除全部数据 (all)`（设置 `deleteMode='all'` 并打开确认面板）。
      - 确认面板内：radio 切换 `cleanup`（label 明确“默认安全：文件移入隔离区，保留任务审计记录”）与 `all`（label“彻底删除：文件移入隔离区，并删除任务记录/指标/上下文，不可恢复”）；radio 切换时 `useEffect([deleteMode, s.sessionId, deleteOpen])` 调 `api.getSessionDeletionPreview(s.sessionId, deleteMode)` 重新获取对应 mode 的预览并显示 `任务数 taskCount · 文件数 fileCount · 总大小 MB`、`skippedSharedAssets` 数量；有 `blockers` 时红色列出 `code(: runId)` 并禁用确认。
      - 输入 `typedDeleteTitle`：仅当 `mode === 'all'` 时显示“请输入完整会话标题确认永久删除”输入框。
      - `canConfirmSessionDeletion(preview, mode, typedDeleteTitle, s.title)` 决定确认按钮 disabled；点确认调 `api.deleteSessionData(s.sessionId, deleteMode)`（内部 URL 用 `sessionDeletePath` 或直接 `encodeURIComponent` + `?mode=${mode}`），成功把 `已删除会话（隔离文件 ${out.quarantinedFileCount ?? 0} 个，${out.quarantinedBytes ?? 0} B，隔离任务 ${out.quarantineJobId ?? '无'}）` 传给 `onDeleted(text)`（父级显示结果 banner）、关闭详情弹窗并 `onChanged()`；失败错误原文显示在确认面板（含 409 blockers 信息）。
    - Timeline 列表 `data-session-turn={turn.runId}`：header `{turn.role} · {turn.runId}` + status chip、`turn.createdAt`；`turn.task` 文本；`turn.artifacts` 中的名字（提取 `name`）渲染 `<a class="pill-btn" href={artifactDownloadUrl(turn.runId, name)} target="_blank" rel="noreferrer">📎 {name}</a>`；`<details><summary>查看脱敏对话记录 (Markdown)</summary><pre class="mono" style={{whiteSpace:'pre-wrap'}}>{turn.transcript || '(无记录)'}</pre></details>`。

- [ ] **Step 1: 基线 typecheck**

Run: `npm run typecheck`
Expected: PASS。

- [ ] **Step 2: 实现 `SessionsPanel.tsx` 与 `SessionDetailPanel.tsx`**

按 Interfaces 实现（导出名 `SessionDetailModal` 从 `SessionDetailPanel.tsx` 导出）。注意 `deleteMode` state 切换后 `preview` 先置 `null` 再 fetch 防旧预览残留误确认；`useEffect` 加 `alive` 标志防竞态覆盖。`s.sessionId` 作为 React key 与数据属性（不要用 `s.id`）。

- [ ] **Step 3: 验证 typecheck、build 与单测**

Run: `npm run typecheck && npm run build >/dev/null && node --test dist/tests/unit/dashboard-v3-phase4a-work-fleet.test.js`
Expected: PASS。

- [ ] **Step 4: Commit**

```bash
git add web/src/features/work/SessionsPanel.tsx web/src/features/work/SessionDetailPanel.tsx
git commit -m "feat(web): implement native v3 session manager with safe deletion preview flow"
```

---

### Task 5: 项目面板、`WorkWorkbench` 与 App/i18n 导航接入

**Files:**
- Create: `web/src/features/work/ProjectsPanel.tsx`
- Create: `web/src/features/work/WorkWorkbench.tsx`
- Modify: `web/src/lib/i18n.ts`（zh 与 en 字典各加 `wbWork`）
- Modify: `web/src/App.tsx`（`WorkbenchId` union、command palette `actions`、rail 按钮、顶栏标题映射、workbench 渲染，以及 Hub 上下文状态可选预置 —— 本任务先把 `hubContextNode` state 与 prop 接口预留好或 Task 10 统一加，**本任务只加 `work` 工作台与 `WorkWorkbench` 渲染**，Hub 上下文在 Task 10 接）

**Interfaces:**
- Consumes: Task 1 `api` projects 方法与 `ProjectSummary`；Task 2 项目 builder；Task 3 `QuickDispatchModal`；`Lang`。
- Produces:
  - `export function ProjectsPanel(props: { zh: boolean }): JSX.Element`
    - `load()` 调 `api.listProjects(true)`（始终 `?all=1` 拉全量含归档，与 v2 一致）→ `projects, projectsDir, localNodeId, allowedWorkspaces`。本地过滤 `showArchived`（默认 false，按钮切换显示/隐藏已归档）与 `search`（按 title/id/path 本地过滤）。
    - 顶栏按钮：`+ 新建项目`（打开 `mode: 'create'` 表单 modal）、`+ 关联目录 (Attach)`（打开 `mode: 'attach'` modal）、`显示/隐藏已归档` toggle、`刷新`；展示 `默认目录: {projectsDir}`（若有）与 `允许的工作区根: {allowedWorkspaces.join(', ')}`（若有）。
    - 卡片 `data-project-card={p.id}`：`p.title || p.id`、`p.mode` badge（managed accent / attached warn 或普通）、`archived` 时 warn `已归档`、meta `{p.id} · node: {p.node_id || localNodeId}`、`p.root_path` mono。点击卡片 `openDetail(p.id)` 拉 `api.getProject(p.id)` 打开详情弹窗（或内联详情卡 —— 用详情弹窗 `data-project-detail-modal`）。
    - **创建/关联 modal**（`data-project-form-modal`）：字段 Path（`data-field="proj-path"`，placeholder `/path/to/project`）、Title（`data-field="proj-title"`）、ID（`data-field="proj-id"`，可选 slug）、Node `<select>`（本地 `localNodeId` 值 + 从 `api.getNodes()` 加载的其它启用节点 id）、`git_init` 勾选（仅 `mode === 'create'` 显示）、Description textarea。`buildProjectSaveBody({ action: mode, ... })` → `api.saveProject(body)`（201）→ 关闭、刷新列表并打开新项目详情或提示成功。
    - **详情弹窗**：调 `api.getProject(p.id)` 获取最新 `project`（含 `output_files`/`context_markdown`/`exists_locally`）；KV 显示 `mode`、`node_id`、目录状态（`exists_locally === false ? '目录缺失' : '目录存在/远端'`）、`created_at`、`last_active_at`、`root_path`；可编辑 `title` 与 `description` 输入框 + `保存信息` 按钮（`buildProjectPatchBody` → `api.updateProject(id, body)` → reload detail + 列表）；操作按钮：`在项目内派发任务`（`archived` 时 disabled，打开 `<QuickDispatchModal initialProjectId={p.id} ...>`，成功后关闭/提示 runId）、`归档/取消归档`（`api.updateProject(id, { archived: !p.archived })`）、`移除/解绑项目`（`window.confirm` 后 `api.deleteProject(id, false)` —— 只移除注册记录不删文件）、`删除项目及文件`（仅 `canDeleteProjectFiles(p, localNodeId)` 时渲染，`window.confirm` 文案含 `p.root_path` 后 `api.deleteProject(id, true)`）。删除成功后关闭详情弹窗并刷新列表。Outputs 区块列 `project.output_files ?? []`（`f.name` 与 `f.size` B），`PROJECT.md 上下文` `<pre>` 显示 `project.context_markdown || '（无上下文文件）'`。
  - `export function WorkWorkbench(props: { lang: Lang; externalNodeId?: string | null; nodeContextNonce?: number }): JSX.Element`
    - 顶部标题 `任务与工作` 与副标题；子标签 `tasks | sessions | projects` 文本精确为 `任务监控` | `会话管理` | `项目`（`role="tab"`），分别渲染 `<TasksPanel zh={zh} />`、`<SessionsPanel lang={lang} externalNodeId={externalNodeId} nodeContextNonce={nodeContextNonce} />`、`<ProjectsPanel zh={zh} />`。
  - `web/src/lib/i18n.ts`：`zh` 加 `wbWork: '任务与工作',`，`en` 加 `wbWork: 'Work & Tasks',`。
  - `App.tsx` 改动（最小精确）：
    - `type WorkbenchId = 'chat' | 'work' | 'workflows' | 'agents' | 'fleet' | 'settings';`
    - command palette actions 在 `nav-wf` 前插入 `{ id: 'nav-work', label: t(lang, 'wbWork'), group: 'Workbench', onSelect: () => setWorkbench('work') },`。
    - 左侧 rail 在 `workflows` 按钮之前插入 `<button type="button" class={\`rail-nav-item ${workbench === 'work' ? 'active' : ''}\`} onClick={() => setWorkbench('work')}><span>🗂</span><span class="rail-label">{t(lang, 'wbWork')}</span></button>`（图标风格与现有 emoji 按钮一致）。
    - 顶栏标题 switch/三元链（约 560–570 行读取 `workbench` 处）补 `workbench === 'work' ? t(lang, 'wbWork') : ...`（先 Read 该段代码再按现有表达式结构改）。
    - 主区域加 `{workbench === 'work' && (<WorkWorkbench lang={lang} />)}` 并 import `WorkWorkbench`。**不要动 `/legacy` 顶栏链接。**

- [ ] **Step 1: 基线 typecheck**

Run: `npm run typecheck`
Expected: PASS。

- [ ] **Step 2: 实现 `ProjectsPanel`、`WorkWorkbench` 并接线 `i18n.ts` 与 `App.tsx`**

按 Produces 实现（先 Read `App.tsx` 相关行确保 `onSelect`/`actions` 闭包依赖数组 `useMemo` 的依赖项若含 `t` 或 `lang` 已包含，不破坏 `useMemo`）。

- [ ] **Step 3: 验证 typecheck、build 与单测**

Run: `npm run typecheck && npm run build >/dev/null && node --test dist/tests/unit/dashboard-v3-phase4a-work-fleet.test.js`
Expected: PASS。

- [ ] **Step 4: Commit**

```bash
git add web/src/features/work/ProjectsPanel.tsx web/src/features/work/WorkWorkbench.tsx web/src/lib/i18n.ts web/src/App.tsx
git commit -m "feat(web): add tasks and work workbench with full project management"
```

---

### Task 6: `fleet-models.ts` 纯模型（节点保存保护、Gateway/升级、能力匹配真实校验、指标/事件/存储）

**Files:**
- Create: `web/src/features/fleet/fleet-models.ts`
- Test: `tests/unit/dashboard-v3-phase4a-work-fleet.test.ts`（追加测试；导入后端真实 `validateNodeCapabilityRequirementSetV1`）

**Interfaces:**
- Consumes: `import type { IncidentDetailView, IncidentEvidenceView, IncidentSummary, MetricSampleView, NodeSummary, StoredMetricSampleView } from '../../lib/api';`（仅 type import）。
- Produces:
  - 常量：`NODE_TRUST_ZONES = ['private_lan', 'public_cloud']`、`UPGRADE_SCOPES = ['nodes', 'hub', 'all']`、`CAPABILITY_OPERATORS = ['exists', 'equals', 'not_equals', 'greater_than_or_equal', 'less_than_or_equal', 'contains', 'includes']`、`EVIDENCE_STATES = ['declared', 'probed', 'verified']`、`INCIDENT_STATUSES = ['open', 'acknowledged', 'resolved']`、`INCIDENT_CATEGORIES = ['task','agent','workflow','worker','node','backend','artifact','policy','security','system','approval','review']`、`INCIDENT_SEVERITIES = ['debug','info','warning','error','critical']`、`ASSET_KINDS = ['request_file','result_file','event_log','worker_log','artifact','output_mirror','conversation']`。
  - 节点：
    - `export interface NodeFormState { id: string; title: string; url: string; enabled: boolean; trustZone: string; priority: number | ''; readonlyOnly: boolean; allowPrivateHttp: 'keep' | 'yes' | 'no'; defaultWorkspace: string; timeoutSeconds: number | ''; description: string; tagsText: string; token: string }`
    - `nodeToFormState(n?: Partial<NodeSummary> | null): NodeFormState` — 无 `n`（新建）：`trustZone: 'private_lan', enabled: true, allowPrivateHttp: 'no', priority: 0`；有 `n`（编辑）：`id: n.id ?? ''`, `title: n.title ?? ''`, `url: n.url ?? ''`, `enabled: n.enabled !== false`, `trustZone` 二选一否则 `'private_lan'`, `priority: typeof n.priority === 'number' ? n.priority : 0`, `readonlyOnly: n.readonly_only === true`, `allowPrivateHttp` 若 `typeof n.allow_private_http === 'boolean'` 则为对应 `'yes'|'no'` 否则 `'keep'`（`/api/nodes` 列表无此字段时默认 `'keep'`），`token: ''`（永不预填），其余字符串空白默认 `''`。
    - `buildNodeSaveBody(s: NodeFormState, isEdit: boolean): { ok: true; body: Record<string, unknown> } | { ok: false; error: string }` — id 正则 `/^[a-z][a-z0-9_-]{0,47}$/` 且非 `'local'`/`'auto'`；`url.trim()` 非空且匹配 `/^https?:\/\/\S+$/i`；`trust_zone` 在 `NODE_TRUST_ZONES`；`priority` 为整数 -100..100；`timeout_seconds` 非 `''` 时整数 5..3600。
      - body 基础键：`title: s.title.trim() || s.id.trim(), enabled: Boolean(s.enabled), url: s.url.trim(), trust_zone: s.trustZone, readonly_only: Boolean(s.readonlyOnly), priority: Number(s.priority), tags: s.tagsText.split(',').map(x=>x.trim()).filter(Boolean)`。
      - **`s.token.trim()` 非空才加 `token: s.token.trim()`**（空白绝不加 `token` 键！）。
      - `allowPrivateHttp === 'yes'` 加 `allow_private_http: true`，`'no'` 加 `allow_private_http: false`，`'keep'` **不加该键**。
      - `defaultWorkspace.trim()` 非空才加 `default_workspace`；`timeoutSeconds !== ''` 加 `timeout_seconds: Number(...)`；`description.trim()` 非空才加 `description`。
  - Gateway：
    - `buildGatewayServeCommand(gw: { node_id?: string | null; allowed_workspaces?: string[] | null; public_url?: string | null }): string` — 按 Global Constraints v2 原公式拼接（`node_id` 缺省 `'local'`，`--allow-workspace "..."` 始终带）。
    - `buildPairBody(readOnly: boolean, ttlSeconds?: number | ''): { ok: true; body: Record<string, unknown> } | { ok: false; error: string }` — `{ read_only: Boolean(readOnly), ...(ttlSeconds !== '' && ttlSeconds !== undefined ? { ttl_seconds: int 5..86400 } : {}) }`。
    - `buildClientCreateBody(name: string, readOnly: boolean): { name: string; read_only: boolean }` — `name.trim() || 'gemini-web'`。
  - Upgrade：
    - `buildUpgradeBody(f: { scope: string; targetTag?: string; targetNodes?: string[]; force?: boolean; dryRun: boolean; confirm?: boolean; restartHubServices?: boolean; continueOnNodeFailure?: boolean }): { ok: true; body: Record<string, unknown> } | { ok: false; error: string }` — `scope` 必须在 `['nodes','hub','all']`；`dryRun === true` 时 body `{ scope, dry_run: true, force: Boolean(force), ...(target_tag trim 非空 ? {target_tag}:{}), ...(target_nodes?.length ? {target_nodes: clean non-empty} : {}) }`（**不含 `confirm`**）；`dryRun === false` 时要求 `confirm === true` 否则返回 `ok:false`（`'真实升级需先确认'`), body 为上述字段（去掉 `dry_run` 或 `dry_run: false` —— 传 `dry_run: false` 明确）加 `confirm: true, restart_hub_services: f.restartHubServices !== false, continue_on_node_failure: f.continueOnNodeFailure === true`。
  - Capability Match（核心防 v2 坏表单）：
    - 内部常量 `KEY_META_PATTERNS`：把 `node-capabilities.ts` `CAPABILITY_KEY_REGISTRY` 的**全部 40 个 pattern 与 `{ valueType, unit }`** 抄成纯 RegExp 数组（`ID_SEGMENT = '[a-z0-9][a-z0-9_-]{0,63}'`，按原顺序匹配首个命中）。
    - `resolveCapabilityKeyMeta(key: string): { valueType: 'string' | 'number' | 'boolean' | 'string_list'; unit: string } | null` — 首个 `pattern.test(key)` 命中的 definition。
    - `buildCapabilityMatchBody(f: { key: string; operator: string; valueText?: string; minimumEvidenceState?: string; limit?: number | ''; weight?: number | '' }): { ok: true; body: { requirement_set: Record<string, unknown>; limit: number } } | { ok: false; error: string }`：
      - `meta = resolveCapabilityKeyMeta(key.trim())`，无则报错列出可用示例键；`operator` 必须在 `CAPABILITY_OPERATORS`；`minimumEvidenceState` 默认 `'declared'` 且必须在 `EVIDENCE_STATES`；`limit` 空默认 `25` 否则整数 1–25。
      - 条件基础对象 `{ key: key.trim(), operator, unit: meta.unit, minimumEvidenceState }`（键顺序无所谓，**绝不带额外键**）。
      - operator `'exists'`：若 `valueText?.trim()` 非空可忽略不加 `value`（直接省略 `value`）。
      - 非 `exists`：`valueText` 必填非空（报错提示）；按 `meta.valueType` 与 `operator` 转换：
        - `operator === 'includes'`：要求 `meta.valueType === 'string_list'`，`value` = 原始字符串 trim（字符串单元素，后端 `includes` 要求 `typeof value === 'string'`）。
        - `operator === 'contains'`：要求 `meta.valueType === 'string'`，`value` = 字符串。
        - `operator` 为 `greater_than_or_equal`/`less_than_or_equal`：要求 `meta.valueType === 'number'` 且 `Number(valueText)` 有限，`value` = `Number(valueText)`。
        - 相等类（`equals`/`not_equals`）：按 `valueType` 转——`'string'` → string；`'number'` → 有限 Number（否则报错 `'期望值需为数字'`）；`'boolean'` → 仅接受 `'true'|'false'`（其它值报错，避免误把字符串 truthy 当 true）；`'string_list'` → 逗号拆分数组 `.map(trim).filter(Boolean)`（非空）。
      - `weight` 非 `''`/undefined 时作为 **softPreference**（校验整数 1–100，condition 加 `weight` 放入 `softPreferences`，`hardRequirements` 为 `[]`）；`weight` 为空时放 `hardRequirements`（1 条），`softPreferences` 为 `[]`。
      - 最终 `body` **精确两个键** `{ requirement_set: { schemaVersion: 1, hardRequirements, softPreferences }, limit }`。
  - Incidents：
    - `buildIncidentsQuery(f: { status?: string; category?: string; severity?: string; resourceId?: string; afterId?: number | string; limit?: number | '' }): { ok: true; query: string } | { ok: false; error: string }` — `status` 非空非 `'all'` 时必须在 `INCIDENT_STATUSES`；`category` 非空非 `'all'` 时在 `INCIDENT_CATEGORIES`；`severity` 非空非 `'all'` 时在 `INCIDENT_SEVERITIES`；`resourceId` trim 非空加 `resource_id`；`afterId` 非空非 0 时校验非负整数加 `after_id`；`limit` 空默认 100，否则整数 1–500。`limit` 始终带上。
    - `unwrapIncidentPayload(raw: unknown): { id: number; incident: Record<string, unknown> }` — `raw` 对象里若有非空 `raw['incident']` 对象则返回 `{ id: Number(raw['id'] ?? inc['id'] ?? 0), incident: inc }`，否则 `{ id: Number(raw?.['id'] ?? 0), incident: rawObj }`。
    - `normalizeIncidentsPage(payload: unknown): { items: IncidentDetailView[]; nextAfterId: number; hasMore: boolean }` — `payload['items']` 数组逐项 `unwrapIncidentPayload` 映射为 `IncidentDetailView`（字段从 `inc` 读取 camelCase，`evidence` 非数组默认 `[]`），`nextAfterId` 取 `payload['nextAfterId']` number 否则最后一项 id，`hasMore` 取 `payload['hasMore'] === true`。
  - Metrics：
    - `unwrapMetricSample(row: StoredMetricSampleView | MetricSampleView): MetricSampleView | null` — `row` 对象里 `row.sample` 为非数组对象时返回 `row.sample`，否则若 `row` 有 `name` string 与 `value` 返回 `row as MetricSampleView`，否则 `null`。
    - `metricFreshness(sample: MetricSampleView, nowMs: number): 'fresh' | 'stale' | 'unknown'` — `Date.parse(sample.sampledAt)` 非有限数或 `!(sample.freshnessTtlMs > 0)` → `'unknown'`，否则 `nowMs - ts <= sample.freshnessTtlMs ? 'fresh' : 'stale'`。
    - `formatMetricValue(sample: Pick<MetricSampleView, 'value' | 'unit'>): string` — 非有限 value 返回 `'—'`；`unit === 'bytes'` 时 ≥GiB/MiB/KiB 换算；`unit === 'percent'` 时 `value.toFixed(1) + '%'`；其它 `${value.toLocaleString()} ${unit}`（`value.toLocaleString()` 在 Node/浏览器均可用，测试用整数避免区域差异或用固定数 5 断言）。
    - `buildSparklinePoints(values: number[], width = 720, height = 190, pad = 24): string` — 空数组返回 `''`；先 filter 有限数值；`n === 0` 返回 `''`；`min === max` 时 `min -= 1, max += 1`；单点放在水平中点；坐标保留 1 位小数并夹在 `[pad, width - pad]` / `[pad, height - pad]` 内，输出 `x1,y1 x2,y2 ...` 空格分隔字符串，绝不出现 `NaN`/`Infinity`。测试用正则断言不含 `'NaN'`/`'Infinity'`。
    - `groupMetricSeries(rows: unknown[], selectedName?: string): Array<{ subjectKey: string; samples: MetricSampleView[] }>` — 先 `unwrapMetricSample` 过滤 null，再按 `selectedName` 非空且非 `'all'` 过滤 `s.name === selectedName`，按 `s.subject.kind + ':' + s.subject.id` 分组，每组内按 `Date.parse(sampledAt)` 升序（非法日期排尾），最多前 40 个时间点（取最近 40 个？v2 截取最多 40 —— 升序后 `.slice(-40)` 保留最新 40 点合理，单测断言排序与 ≤40）。
    - `buildMetricsQuery(f: { name?: string; subjectKind?: string; subjectId?: string; since?: string; until?: string; limit?: number | ''; afterId?: number | '' }): { ok: true; query: string } | { ok: false; error: string }` — `limit` 非空校验正整数（1–5000）否则省略；`since`/`until` 非空 `Date.parse` 有效并转 `toISOString()`；`afterId` 非空非负整数；拼 `?` query 字符串（无参数返回 `'?limit=500'` 或 `''` —— 指定返回 `''` 当全空）。
  - Storage：
    - `buildStorageGrowthQuery(days?: number | '', horizonDays?: number | ''): { ok: true; query: string } | { ok: false; error: string }` — `days` 非空校验整数 1–365；`horizonDays` 非空校验整数 1–365（都有效才拼 `?days=...&horizonDays=...`，只传 days 就只拼 `?days=...`）。
    - `buildAssetsQuery(f: { kind?: string; runId?: string; limit?: number | ''; offset?: number | '' }): { ok: true; query: string } | { ok: false; error: string }` — `kind` 非空必须在 `ASSET_KINDS`；`limit` 空默认 250 否则整数 1–1000；`offset` 空默认 0 否则整数 ≥0；`runId` trim 非空加 `runId`。始终带 `limit` 与 `offset`。
    - `buildDuplicatesQuery(f: { limit?: number | ''; runId?: string }): { ok: true; query: string } | { ok: false; error: string }` — `limit` 空默认 100（UI 可调 20）整数 1–500，`runId` 非空可选。

- [ ] **Step 1: 追加失败单测（覆盖 Review Focus 2、3、4 并用真实后端能力需求校验器）**

在测试文件顶部加 `import { validateNodeCapabilityRequirementSetV1 } from '../../dispatcher/core/node-capability-requirements.js';`，追加至少 7 个测试：
1. `buildNodeSaveBody` 编辑时 `token: ''` → `!('token' in body)`（JSON 不含 token 键）；输入新 token `' secret '` → `body.token === 'secret'`；`allowPrivateHttp: 'keep'` 时 `!('allow_private_http' in body)`；`defaultWorkspace: ''`、`timeoutSeconds: ''`、`description: ''` 均不在 body 中（后端 `?? existing` 保留）；非法 id（`'local'`、`'auto'`、`'Bad'`）拒绝；`priority` 超 ±100 或 `timeout_seconds: 2` 拒绝；`trust_zone` 非枚举拒绝；新建默认 `allowPrivateHttp: 'no'` 会发 `allow_private_http: false`。
2. Gateway 与 Upgrade：`buildGatewayServeCommand` 精确等于 v2 字符串公式（无 token 泄露）；`buildPairBody` TTL 合法/非法；`buildUpgradeBody` `dryRun:true` 时 body `dry_run===true` 且无 `confirm` 键；`dryRun:false, confirm:false` 返回 `ok:false`；`dryRun:false, confirm:true` 带 `confirm:true` 与 `restart_hub_services` 默认 true；坏 scope 拒绝。
3. Capability Match **用真实 `validateNodeCapabilityRequirementSetV1` 验证**（注意对 body 用 JSON 往返变成当前 realm 普通对象后再传给后端校验器，避免跨 realm 原型影响后端 `isRecord`/`Array.isArray`）：
   - 案例 A：`{ key: 'worker.slots.model.limit', operator: 'greater_than_or_equal', valueText: '4' }` → `res.body` JSON 往返后顶层键只有 `['requirement_set', 'limit']`（无 `requirements`），`validateNodeCapabilityRequirementSetV1(rs) === true`（确认 `unit` 自动为 `'count'` 而非 `'none'`）。
   - 案例 B：`key: 'tool.git.available', operator: 'equals', valueText: 'true'` → `value` 为 boolean `true` 且 schema 校验 `true`（若 `tool.git.available` 匹配 pattern 用 `binary.git.available` 或 `'tool.fs_read.available'` 这类明确在 registry 中的键——测试断言 `resolveCapabilityKeyMeta` 非空后再断言 schema 校验 true，选稳定键 `'gpu.present'`（boolean）和 `'node.trust_zone'`（string））。用 `'gpu.present'` boolean true/false、`'node.trust_zone'` string `'private_lan'`、`'tool.fs_read.capabilities'` string_list `'includes'` value `'read'`、`'exists'` 无 value、soft `weight: 5` 各测一遍，全部 `validateNodeCapabilityRequirementSetV1(rs) === true`！
   - 负例：boolean 键填 `'yes'` 拒绝；`exists` 以外缺 value 拒绝；`includes` 用在 string 键拒绝；`weight: 0` 或 `101` 拒绝；`limit: 50` 拒绝。
4. Incidents：`buildIncidentsQuery` 默认 `limit=100`，`status='bogus'` 拒绝，`limit=1000` 拒绝；`normalizeIncidentsPage` 对 `{ items: [{ id: 3, incident: { id: 3, titleCode: 't', category: 'node', severity: 'warning', status: 'open', nodeId: 'n', lastSeenAt: 'x', resource: { kind: 'node', id: 'n' } } }], nextAfterId: 3, hasMore: true }` 解析出 `items[0].titleCode === 't'`、`nextAfterId === 3`、`hasMore === true`。
5. Metrics：`unwrapMetricSample({ id: 1, sample: { name: 'm', value: 2, unit: 'count', sampledAt: ..., subject: { kind: 'node', id: 'n' } } })` 返回内层 sample；`metricFreshness` 三种分支（fresh/stale/无 TTL unknown）；`formatMetricValue` bytes（1073741824 → `1.00 GiB`）与 percent；`buildSparklinePoints([], ...)` 返回 `''`、`buildSparklinePoints([5, 5, 5])` 与 `buildSparklinePoints([7])` 输出不含 `NaN`/`Infinity`；`groupMetricSeries` 过滤 selectedName 并升序且 ≤40。
6. Storage query：`buildStorageGrowthQuery(7, 30)` query 含 `days=7` 与 `horizonDays=30`，`days: 400` 拒绝；`buildAssetsQuery` 非法 kind 拒绝、默认带 `limit=250&offset=0`；`buildDuplicatesQuery` limit 上限 500。

- [ ] **Step 2: 跑测试确认 RED**

Run: `npx tsc -p tsconfig.json && node --test dist/tests/unit/dashboard-v3-phase4a-work-fleet.test.js`
Expected: FAIL（找不到 `fleet-models.ts`）。

- [ ] **Step 3: 实现 `fleet-models.ts` 并验证 GREEN + typecheck**

Run: `npm run typecheck && npx tsc -p tsconfig.json && node --test dist/tests/unit/dashboard-v3-phase4a-work-fleet.test.js`
Expected: 全部 PASS（特别是真实 `validateNodeCapabilityRequirementSetV1` 全案例 true）。Commit：

```bash
git add web/src/features/fleet/fleet-models.ts tests/unit/dashboard-v3-phase4a-work-fleet.test.ts
git commit -m "feat(web): add fleet, capability match, incidents, metrics and storage pure models"
```

---

### Task 7: `节点与网关` 面板（提取 HealthMatrixCard、节点 CRUD 与保护表单、Gateway 结构化面板与 Hub 上下文切换）

**Files:**
- Create: `web/src/features/fleet/HealthMatrixCard.tsx`（把 `FleetWorkbench.tsx` 现有第 169–236 行三层健康矩阵 JSX 原样抽成组件，props `{ zh, nodes, busyKey, onProbe(node), onResetCircuit(node) }` —— 在 Task 10 `FleetWorkbench` 接入前本任务可让 `NodesGatewaySection` 直接使用）
- Create: `web/src/features/fleet/nodes/NodeFormModal.tsx`
- Create: `web/src/features/fleet/nodes/NodesGatewaySection.tsx`

**Interfaces:**
- Consumes: `HealthMatrixCard`；Task 1 `api` 节点/Gateway 方法与 `NodeSummary`；Task 6 `fleet-models` 纯函数。
- Produces:
  - `export function HealthMatrixCard(props: { zh: boolean; nodes: NodeSummary[]; busyKey: string | null; onProbe: (node: NodeSummary) => void; onResetCircuit: (node: NodeSummary) => void }): JSX.Element` — 保持现有 FleetWorkbench 表格结构与类名不变（探活按钮显示 busy）。
  - `export function NodeFormModal(props: { zh: boolean; node?: NodeSummary | null; onClose: () => void; onSaved: () => void | Promise<void> }): JSX.Element`
    - `isEdit = Boolean(node?.id)`，根卡片 `data-node-form-modal`。`form` 初始 `nodeToFormState(node)`。
    - 字段：`id`（编辑 disabled，提示 `^[a-z][a-z0-9_-]{0,47}$` 且不可为 local/auto）、`title`、`url`（`data-field="node-url"`）、`trust_zone` select（`private_lan`/`public_cloud`）、`priority` number（-100..100）、`readonly_only` checkbox、`allow_private_http` select 三态（编辑时显示 `保持现状 (keep)`、`允许 (yes)`、`禁止 (no)`；新建也可选 `no`/`yes`，默认 `no`）、`default_workspace`（label 注明留空保持原值）、`timeout_seconds` number（label 注明留空保持原值，5–3600）、`description`（label 注明留空保持原值）、`tags` 逗号分隔、`token` password（`data-field="node-token"`，placeholder `留空保留现有 token（绝不显示明文）`，提示清空输入框不会清除 token）。
    - 保存 `buildNodeSaveBody(form, isEdit)` → `api.saveNode(form.id.trim(), res.body)`（PUT）→ 成功 `await onSaved(); onClose()`；错误 banner 原样 `err.message`。
  - `export function NodesGatewaySection(props: { zh: boolean; statusNodes: NodeSummary[]; status?: StatusSnapshot | null; onNotify?: (tone: 'ok'|'err'|'accent', text: string) => void; activeHubContextNodeId?: string | null; onSelectHubContextNode?: (nodeId: string | null) => void }): JSX.Element`（`StatusSnapshot` type import 自 `../../../lib/api`）。
    - 顶部渲染 `<HealthMatrixCard zh nodes={statusNodes} busyKey={busyKey} onProbe={...} onResetCircuit={...} />`（探活走 `api.testNode(id)` 后刷新本面板与 `onSelectHubContextNode` 不触发；复位熔断 `api.resetNodeCircuit(id)` 后 `api.getNodes(true)` 或 `onRefresh` —— props 加 `onRefreshStatus?: () => void` 回调让 App 刷新状态矩阵）。
    - 远端节点管理列表：`api.getNodes(refreshFlag)` 取 `nodes`（`nodes[]` 不含本地节点）与 `local`（本机卡显示 `local.node_id`、profile、`pressure_level`）以及 `config_path`；顶栏 `+ 新增节点`、`强制刷新 (?refresh=1)` 按钮。行 `data-remote-node={n.id}`：id/title、online chip + `latency_ms`、url、`trust_zone`、`priority`、RO badge、tags、error（若有）；`enabled` checkbox（PATCH 启停）、`测试连接`（`api.testNode(n.id)` 结果显示 `online/latencyMs/error` 在 `data-node-test-result={n.id}`）、`编辑`（打开 `<NodeFormModal node={n}>`，n 来自 list 缺 `allow_private_http` 等字段由 `'keep'`/空白省略保护）、`复位熔断`、`删除`（`window.confirm` 后 `api.deleteNode(n.id)`）。底部 `配置文件: {configPath}`。`新建` modal 用 `key` 隔离编辑不同节点状态。
    - **Hub 节点上下文切换器卡片**（`data-hub-context-switcher`）：拉 `api.getFleetContext({ nodeId: props.activeHubContextNodeId || 'all' })`，下拉 select 选项 `'all'`（全部节点上下文）与 `context.nodes` 各节点（label `${n.label || n.id} (${online ? 'online' : 'offline'})`），选择时调 `onSelectHubContextNode(value === 'all' ? 'all' : value)`（父 App 存字符串，用 `'all'` 或具体节点 id，null 表示未启用切换器）；显示 `fleet_summary`（total/online/offline/open_circuits）与当前 `selected_detail` 的概要 JSON 小卡；配提示文案“选择具体节点后，会话管理与 Agent Runs 会自动按该节点过滤（顶栏/面包屑显示当前节点上下文）”。
    - **Gateway 结构化面板**（`data-gateway-panel`）：加载 `api.getGateway()` 与 `api.getGatewayClients()`：
      - 概要卡：`node_id`、`public_url`（null 显示本地代理提示）、`allowed_workspaces` 列表、`active_pairing_codes` 活跃配对码数、`active_sessions` 活跃会话数、`has_master_token`（只显示布尔状态）、`device` 摘要（`hostname`、`platform`/`arch`、`cpu_cores`、`memory_total_gb`、`gpu_hint` 有值才显示）。
      - `kdk serve` 命令块：`<pre class="mono">{buildGatewayServeCommand(gw)}</pre>` + `复制命令` 按钮（复制成功显示 2 秒“已复制”提示，**命令不含 token**）。
      - 配对码区：按钮 `生成完整权限配对码`（`read_only:false`）与 `生成只读配对码`（`read_only:true`）→ `api.createGatewayPair({ read_only })` → 展示返回 `code` 大字 mono、`read_only ? '只读' : '完整权限'`、`expires_at` 到期时间、`复制配对码` 按钮。结果卡 `data-pair-result`。
      - 轮换 Token 区：按钮 `轮换 API Token` → 打开**强确认 modal**（说明“轮换会立即使所有已签发的客户端 token 与未用配对码失效，所有远端客户端需更新新 token”+ 勾选“我已知晓并备份现有客户端配置”checkbox 或输入节点 ID 确认 —— 用 checkbox 确认启用按钮）→ 确认后 `api.rotateGatewayToken()` → 显示返回的 `master_token` 一次性复制框（`data-new-master-token` + `复制新 Token` 按钮）和醒目警告“请立即更新所有客户端配置，本窗口关闭后不再从接口回显”。测试结果写好后 E2E **绝不真实点轮换 token**（会断掉本机其它真实节点连接！E2E 只对 UI 打开确认 modal 后点取消，或用 fetch 拦截验证请求）。配对码 `createGatewayPair` 只新增一次性配对码不踢现有连接，可安全真实生成（不对外使用即过期）。
      - OAuth 客户端区：列表 `clients`（`client_id`、`read_only` 标记、`name`、`created_at`），行按钮 `撤销`（confirm 后 `api.deleteGatewayClient(client_id)` 刷新）；新建行内表单 `name` input + `read_only` checkbox + `创建客户端` 按钮 → `api.createGatewayClient({ name, read_only })` → 一次性显示返回的 `client_secret` 与 `client_id` 复制框（`data-new-client-secret`）并刷新列表。

- [ ] **Step 1: 基线 typecheck**

Run: `npm run typecheck`
Expected: PASS。

- [ ] **Step 2: 实现 `HealthMatrixCard`、`NodeFormModal`、`NodesGatewaySection`**

按 Interfaces 实现。Token/Secret 复制内容不写入 `console.log` 或错误信息；不持久化到 localStorage。`NodesGatewaySection` 的 `props.status` 可选——若 `FleetWorkbench` 已有 `status` prop 传入用于矩阵，类型标为 `StatusSnapshot | null`（Task 1 已有 `StatusSnapshot` 类型）。

- [ ] **Step 3: 验证 typecheck、build 与单测**

Run: `npm run typecheck && npm run build >/dev/null && node --test dist/tests/unit/dashboard-v3-phase4a-work-fleet.test.js`
Expected: PASS。

- [ ] **Step 4: Commit**

```bash
git add web/src/features/fleet/HealthMatrixCard.tsx web/src/features/fleet/nodes/NodeFormModal.tsx web/src/features/fleet/nodes/NodesGatewaySection.tsx
git commit -m "feat(web): implement nodes and gateway section with safe node editor and pairing"
```

---

### Task 8: `升级与同步` 面板（升级向导扩展、计划/节点结果表、Fleet 健康/同步/能力与放置匹配）

**Files:**
- Create: `web/src/features/fleet/ops/CapabilityMatchCard.tsx`
- Create: `web/src/features/fleet/ops/UpgradeSyncSection.tsx`

**Interfaces:**
- Consumes: Task 1 `api` 方法与 `UpgradeJobStatus`/`ReleaseCheckResult`/`StatusSnapshot`/`NodeSummary`；Task 6 `buildUpgradeBody`/`buildCapabilityMatchBody` 等纯函数。
- Produces:
  - `export function CapabilityMatchCard(props: { zh: boolean }): JSX.Element`
    - 表单 `data-capability-match-form`：`key` input + `<datalist>`（常用键建议：`'tool.fs_read.available'`, `'binary.git.available'`, `'node.trust_zone'`, `'cpu.logical_cores'`, `'gpu.present'`, `'worker.slots.model.limit'`, `'memory.available_bytes'`, `'backend.local_primary.ready_count'` —— 把不存在的示例从建议列表去掉，只用真实 pattern 匹配的如 `'node.trust_zone'`, `'cpu.logical_cores'`, `'gpu.present'`, `'memory.available_bytes'`, `'worker.slots.model.limit'`, `'platform.os'`）；下方显示当前选中 key 解析出的 `单位 unit` 与 `值类型 valueType`（调用 `resolveCapabilityKeyMeta(key)` 实时展示）；`operator` `<select>` 7 个合法枚举；`valueText` input（`operator === 'exists'` 时 disabled 并清空占位）；`minimumEvidenceState` select（`declared`/`probed`/`verified` 默认 `declared`）；`weight` 可选 input（填了作为软偏好 softPreference，留空作为硬要求，label 说明“软偏好权重 1–100（留空为硬性要求）”）；`limit` number（1–25 默认 25）；`执行节点匹配诊断` 按钮 `data-run-capability-match`。
    - 提交 `buildCapabilityMatchBody`（本地错误 banner）→ `api.previewCapabilityMatch(body)` → 渲染结果卡 `data-capability-match-result`：状态 chip（`validationStatus` / `selection.nodeId`）、`selected` 卡（若 `selection` 存在显示选中 `nodeId` 与 `scorePercent`%）、`eligibleNodeIds` chips 与 `rejectedNodeIds` chips；`candidates` 每行 `data-match-candidate`（`nodeId`、`status` badge、`selectionRank`、`softPreferenceScorePercent`%、`reasonCodes.join(', ')`、`hardRequirementFailures` 数量与 JSON `<details>`）；`<details><summary>原始 JSON</summary><pre>...</pre></details>`。
  - `export function UpgradeSyncSection(props: { zh: boolean; status: StatusSnapshot | null; nodes: NodeSummary[]; upgradeJob: UpgradeJobStatus | null; onUpgradeJobChange: (job: UpgradeJobStatus | null) => void; onRefresh: () => void; onNotify?: (tone: 'ok'|'err'|'accent', text: string) => void }): JSX.Element`
    - 升级向导卡 `data-upgrade-wizard`：显示当前 Hub 版本 `status?.version`、`releaseInfo`（本组件内或父组件存 `releaseInfo` state——本组件自管 `releaseInfo` state 更简单，挂载不自动查 GitHub，点 `检查最新版本` 时调 `api.checkLatestRelease()`（Task 1 已解包 `{release}` 直接得到 `latest_tag`/`release_notes`/`update_available`）并预填空 `targetTag`；显示 `latest_tag`、`update_available`、`release_url` 链接与 `release_notes` 折叠 `<details>`）。
    - 表单：`scope` select（选项 `'nodes'` 仅在线节点 / `'hub'` 仅 Hub / `'all'` Hub + 在线节点，默认 `'nodes'` 保持原 v3 行为）、`target_tag` input（`data-field="up-target-tag"`）、`force` checkbox（强制重装）、`target_nodes` 可选多选 checkbox（显示可选远端节点列表，空表示全部 scope 目标）、`restart_hub_services` checkbox（默认 true）、`continue_on_node_failure` checkbox（默认 true）。
    - 按钮：`演练计划 (Dry-Run)` 与 `执行托管升级`（后者**不直接发请求**，先打开确认 modal `data-upgrade-confirm-modal` 显示 scope、target_tag、force、目标节点数摘要 + `确认执行` 按钮才真正调用）。
    - 统一 `submitUpgrade(dryRun: boolean)`：先 `buildUpgradeBody({ ..., dryRun, confirm: dryRun ? undefined : true })`（dryRun 走 `{dry_run: true}`；真实走 `{dry_run: false, confirm: true}` 由确认 modal 触发）→ `api.runSystemUpgrade(body)`；dry_run 把 `res.plan` 存 `dryPlan`（对象 state，不转 string 直接渲染结构化表格！）：顶部显示 `target_tag`、`artifact_source`（Hub 缓存加速标识）、`eligible_node_count`/`skipped_node_count` 与 `nodes[]` 表格（`data-plan-node={n.node_id}`：`node_id`、`current_version`、`action` badge（upgrade ok / skip warn）、`reason_code` + `reason`），底部可展开原始 plan JSON `<details>`；真实升级把 `res.job` 传给 `onUpgradeJobChange(res.job ?? null)` 并提示已启动，父 `FleetWorkbench` 的 3 秒轮询 `useEffect` 自动更新 `upgradeJob`。
    - 当前 Job 面板：`upgradeJob` 非空时显示 `job_id`、`state` badge、`scope`、`target_tag`、`current_step`、若有 `hub_result` 显示其 status/message、`node_results` 表格（`node_id`、`status` chip、`message`）与 `logs` 折叠 `<pre>`（最后 50 行）。
    - Fleet 观测与同步卡（各自独立加载按钮 + 结果渲染，不自动并发轰击远端探测——首次切到 tab 或点击加载加载，给 `加载 / 刷新` 按钮）：
      - **Fleet 健康校验**：按钮 `运行 Fleet Verify` → `api.getFleetVerify(true)` → 显示 `ok` badge、`healthy_count`/`unhealthy_count`、`hub_version`、`version_mismatches` 列表，以及 `nodes`（若返回含节点数组 `nodes` 或 `results` 则动态判断 `const arr = Array.isArray(data.nodes) ? data.nodes : Array.isArray(data.results) ? data.results : []`）的精简表（id/online/version/latency/circuit_state/三层 readiness 摘要）与原始 JSON `<details>`。若 `data` 字段名不同，始终附 `<details>` 原始 JSON 保底完整可见。
      - **Fleet 同步计划（Dry-Run）**：`ref` input（默认 `'HEAD'`）+ `include_dev` checkbox（提示默认保护开发节点）→ 按钮加载 `api.getFleetSyncPlan({ ref, includeDev })` → 从 `res.plan ?? res` 取 plan，显示 `ref`、`targets.length`（渲染每个 target 的 `node_id` 或 JSON 摘要）与 `skipped.length`（`node_id` + `reason_code`）及原始 JSON `<details>`。
      - **能力快照**：输入可选 `node_id` 拉 `api.getCapabilitySnapshot(nodeId)` 按钮 + 拉 `api.getFederatedCapabilities(25)` 按钮，结果以格式化 JSON `<pre>`（截断 12000 字符）与顶层键摘要 chips 展示。

- [ ] **Step 1: 基线 typecheck**

Run: `npm run typecheck`
Expected: PASS。

- [ ] **Step 2: 实现 `CapabilityMatchCard.tsx` 与 `UpgradeSyncSection.tsx`**

按 Produces 实现。确保升级确认 modal 只在用户点“确认执行”后发真实请求；dry-run 不发 `confirm`。

- [ ] **Step 3: 验证 typecheck、build 与单测**

Run: `npm run typecheck && npm run build >/dev/null && node --test dist/tests/unit/dashboard-v3-phase4a-work-fleet.test.js`
Expected: PASS。

- [ ] **Step 4: Commit**

```bash
git add web/src/features/fleet/ops/CapabilityMatchCard.tsx web/src/features/fleet/ops/UpgradeSyncSection.tsx
git commit -m "feat(web): expand fleet upgrade wizard, sync verify and capability matcher"
```

---

### Task 9: `告警与事件` 与 `指标与存储` 面板（只读事件与详情、指标 SVG 折线、完整存储区块）

**Files:**
- Create: `web/src/features/fleet/ops/IncidentsSection.tsx`
- Create: `web/src/features/fleet/ops/MetricsSection.tsx`
- Create: `web/src/features/fleet/ops/StorageSection.tsx`

**Interfaces:**
- Consumes: Task 1 `api` 方法与 `IncidentDetailView`/`MetricSampleView`/`MetricDefinitionView` 类型、`artifactDownloadUrl`（无关可不 import）；Task 6 `fleet-models` 纯函数。
- Produces:
  - `export function IncidentsSection(props: { zh: boolean; initialOpenIncidents?: IncidentSummary[] }): JSX.Element`
    - 顶部说明条：明确“告警事件为只读审计视图（状态确认/解决由 Ops 策略与审批流执行）”。`初始 filters`：`status: 'open'`（与 v2 `incidentsFilters` 默认 `'open'` 一致）、`category: ''`、`severity: ''`、`resourceId: ''`、`limit: 100`。提供 `status` select（`全部` value `''` + `open/acknowledged/resolved`；用户选 `全部` 对应不传 `status` 参数或 `'all'` —— `buildIncidentsQuery` 对 `'all'` 忽略）、`category` select（`''` 全部 + 12 项）、`severity` select（`''` 全部 + 5 项）、`resource_id` input + `应用筛选` 按钮（点击重新加载，把 `items` 重置不追加）+ `刷新` 按钮 + 显示最近加载时间。
    - `load(reset: boolean)`：`buildIncidentsQuery({ ...filters, afterId: reset ? '' : pageInfo.nextAfterId })` → `api.getIncidents(query)` → `normalizeIncidentsPage(res)`：`reset` 时 `setItems(resItems)`，否则追加去重；更新 `{ nextAfterId, hasMore }`。挂载自动 `load(true)`。
    - 列表行 `data-incident-row={item.id}`：`titleCode` 按钮（点击 `openDetail(item.id)`）、`status` pill、`severity` pill（critical/error → err，warning → warn）、`category`、`nodeId` 或 `resource.id`、`occurrenceCount` 次数、`lastSeenAt` 时间。`hasMore` 时底部 `加载更多` 按钮。空列表显示“当前筛选下无告警事件”。
    - 详情弹窗（或右侧详情卡）：点标题调 `api.getIncidentDetail(item.id)` → 弹窗 `data-incident-detail={id}` 展示 `titleCode`、`status`/`severity` badge、`resource.kind/resource.id`、`occurrenceCount`、`firstSeenAt`/`lastSeenAt`、`nodeId`、`runId`（有值显示）、`traceId`（有值显示）、`acknowledgedAt`/`resolvedAt`/`resolvedBy`/`resolutionCode`（有值才显示），以及 `evidence` 列表（每条 `occurredAt · severity`、`summaryCode`/`eventType`、`details` JSON `<pre>`）。关闭按钮 `data-close-incident-detail`。
    - 底部折叠 `<details>` `Hygiene 运行时卫生报告 (GET /api/hygiene)`：首次展开时（或卡内按钮点击时）调 `api.getHygiene()` 渲染格式化 JSON `<pre>`。
  - `export function MetricsSection(props: { zh: boolean }): JSX.Element`
    - 来源选择 checkbox/toggle：`使用联邦聚合 (/api/metrics/federated)`（默认 false 用 `/api/metrics/latest?limit=500` 与 v2 对齐，同时显示 `LOCAL NODE ONLY` 或 `FEDERATED` 范围 badge）+ `刷新指标` 按钮 + `自动刷新 (10s)` checkbox（默认 false，setInterval cleanup）。挂载拉 `api.getMetricDefinitions()` 与当前 metrics 样本列表。若用户开启联邦模式，注意 `getFederatedMetrics` 返回的 `samples` 项也可能是 `{id, sample}` 或带 `node_id` 包装（`unwrapMetricSample` 已兼容 `row.sample`；若联邦包装再深一层如 `row.sample` 不存在但有 `metric` 则忽略并在 `<details>` 看原始数据，本机默认本地视图完全准确）。
    - 4 个统计卡：样本数（含 node_id）、独立序列数（`new Set(unwrapped.map(s => \`\${s.name}|\${s.subject.kind}|\${s.subject.id}\`)).size`）、`fresh / stale / unknown` 计数（用 `metricFreshness(s, nowMs)`）、最近采样时间。计算结果可用 `useMemo`。
    - 指标筛选 `<select>`：`''`（全部）+ definitions `value={d.name}` label `${d.name} · ${d.unit || ''}`。
    - 折线卡：对 `groupMetricSeries(rows, selectedName)` 每组（最多画前 8 个分组避免满屏 SVG）画 `<svg viewBox="0 0 720 190">`：`<polyline fill="none" stroke="var(--accent)" strokeWidth="2" points={buildSparklinePoints(values)} />`（`data-metric-polyline` 属性或 class 便于 E2E 验证 points 不含 NaN）+ 标题 `subjectKey (points.length 点)` 与起止时间文本；无数据提示空态。
    - 最近样本表（显示前 100 条）：列 `sample.name`、`subject.kind:subject.id`、`formatMetricValue(sample)`、`sampledAt`（格式化时间）、`source`、`confidence · attribution`、`fresh/stale/unknown` badge。
    - 历史时序查询 `<details>`（`POST`? 是 GET `/api/metrics`）：小表单 `name`（用当前选中指标或输入）、`since` datetime-local、可选 `limit`（默认 500）→ `api.getMetricSamples(query)`（`buildMetricsQuery`）渲染历史表格与原始 `next_after_id/has_more` 文本。
    - 扩缩容建议卡 `<details>`：内放 `加载扩缩容建议` 按钮调 `api.getScalingRecommendations()` → 渲染 `recommendations` 数组每项卡（`severity` chip、`category`/`id`/`title`、`summary`、`recommended_action`、`expected_impact` 有值显示，`evidence` JSON `<details>`）及 `proposals` 数量说明。
  - `export function StorageSection(props: { zh: boolean }): JSX.Element`
    - 顶栏：`刷新全部` 按钮、`记录今日存储快照` 按钮（confirm 后 `api.createStorageSnapshot()`，显示 `已新建今日快照` 或 `今日已有快照已复用` 并 `loadAll()`）。
    - 主区块严格对齐 v2 `storage.ts`：
      - **容量告警评估**：按钮 `重新评估告警` 调 `api.evaluateFleetStorageAlerts()`（POST `{}`）→ 展示 `status` badge（ok/warning/critical）、`pendingCount`、`activeAlerts` 列表（每条 severity chip、`type`、`title`、`message`、`nodeId`）与 `recentEvents` 折叠列表。挂载时可随 `loadAll` 自动拉一次或手动点按钮（v2 打开页自动拉，本组件 `loadAll` 里也调一次 `POST` 评估——只读评估返回告警状态安全，无删除副作用）。
      - **各节点存储与调度状态**（`/api/storage/fleet/status`）：从 `data` 组装行——本机行（`data.localNodeId` / `data.localStorageCapacity` / `data.localScheduling` / `data.localHealth`）加 `data.nodes[]`（每项 `nodeId/title/online/enabled/error/storageCapacity` 或 `status.filesystem`：兼容从 `n.storageCapacity` 或 `n.status?.filesystem` 取磁盘百分比/可用字节，并显示 `scheduling?.state`、`health?.state`、`workerHealth` 槽位摘要或回退显示该项的原始 JSON 小按钮/`<details>`），确保每个字段都能在表格或 `<details>` 中看到不丢信息。
      - **生命周期清理计划预览**（`/api/storage/fleet/plan`）：显示 `local.candidateCount/candidateBytes/protectedCount/skippedCount`、`candidates` 前 30 行（`kind, relativePath, sizeBytes`）以及 `nodes[]` 每节点计划计数或错误，底部 `<pre>` 原始 JSON 折叠。
      - **本地存储状态补充** `<details>`：按钮拉 `api.getStorageStatus()`（磁盘占用/可用字节/roots 各目录 files/bytes）展示。
      - **增长趋势 (7天 / 30天 / 自定义)**：显示 `/api/storage/growth?days=7` 与 `?days=30` 两组 `points` 末点减首点的字节差与变化百分比（`delta = last.totalBytes - first.totalBytes`，points 少于 2 显示“样本不足”提示，`status` 字段），以及自定义 `days`（默认 30）+ `horizonDays`（默认 30）查询输入框按钮调 `api.getStorageGrowth(query)`（`buildStorageGrowthQuery`）。Fleet 预测 `/api/storage/fleet/growth?days=365&horizonDays=30` 卡显示 `reportedNodeCount`/`expectedNodeCount`（若有）与 `forecast` 字段（trend、estimatedDailyGrowthBytes 格式化、projectedManagedBytes、dataQuality、note 等，无字段时显示原始 JSON 折叠）。
      - **资产总览与审计**：从 `/api/assets?limit=1` 的 `summary` 显示 `assetCount, runCount, totalBytes, missingCount, blockedCount`。资产浏览器：筛选 `kind` select（7 种 + 全部）、`runId` input、`limit`（默认 100）+ `查询资产` 按钮调 `api.getAssets(query)`（`buildAssetsQuery`），把返回对象中的数组字段（`items`/`assets` 或直接摘要）以表格或结构化 JSON 展示（附带完整 `<pre>` JSON `<details>` 保底）+ `资产完整性校验` 按钮（调 `api.verifyAssets(query)` 显示返回的验证摘要与 JSON `<details>`）。**重复资产审计**：按钮 `运行只读重复资产审计` 调 `api.getAssetDuplicates('?limit=20')` 渲染 `duplicateGroupsTotal`、`duplicateFileCount`、`independentDuplicateBytes` 等标量指标卡与 JSON `<details>`。
    - 底部 muted 提示文案：只读控制面不执行清理；如需落地清理按运维流程执行 `kdk retention run --apply` 与 `kdk retention purge --apply`。

- [ ] **Step 1: 基线 typecheck**

Run: `npm run typecheck`
Expected: PASS。

- [ ] **Step 2: 实现三个 section 组件**

按 Produces 实现。所有嵌套 JSON 访问用局部 `asRec(v)` 辅助函数安全降级；格式化 bytes 用统一 `fmtBytes` 小函数；不要写 `any` 裸数组下标（`noUncheckedIndexedAccess` 开启，用 `.map` 或判空取值）。

- [ ] **Step 3: 验证 typecheck、build 与单测**

Run: `npm run typecheck && npm run build >/dev/null && node --test dist/tests/unit/dashboard-v3-phase4a-work-fleet.test.js`
Expected: PASS。

- [ ] **Step 4: Commit**

```bash
git add web/src/features/fleet/ops/IncidentsSection.tsx web/src/features/fleet/ops/MetricsSection.tsx web/src/features/fleet/ops/StorageSection.tsx
git commit -m "feat(web): implement incidents, metrics charts and full storage sections"
```

---

### Task 10: `FleetWorkbench` 四子标签整合 + App 的 Hub 节点上下文跨视图联动 + P4-C 残留校验测试

**Files:**
- Modify: `web/src/features/fleet/FleetWorkbench.tsx`（重组为 4 子标签壳，保留升级 job 轮询 state 与全部现有 props；移除旧的 Storage/Incidents 底部双栏改为放入对应 tab 或通过保留链接？）
- Modify: `web/src/features/agents/ops/AgentOpsPanel.tsx`（可选 props 接外部节点上下文）
- Modify: `web/src/features/agents/AgentsWorkbench.tsx`（可选 props 透传给 `AgentOpsPanel`）
- Modify: `web/src/features/work/WorkWorkbench.tsx`（确保 `externalNodeId`/`nodeContextNonce` 已传给 `SessionsPanel` —— Task 5 已写好 props 接口则直接由 App 传）
- Modify: `web/src/App.tsx`（Hub 上下文 state、横幅与跨工作台 props 传递；**保留顶栏 `旧版 v2` 链接**）

**Interfaces:**
- Consumes: Tasks 7–9 所有 section 组件（`HealthMatrixCard` 已在 `NodesGatewaySection` 内使用）；Task 1 `api`。
- Produces:
  - `FleetWorkbenchProps` 保留 `{ lang, status, nodes, openIncidents, onRefresh }` 并新增可选 `{ onSetHubContextNode?: (nodeId: string | null) => void; activeHubContextNodeId?: string | null }`。
  - `FleetWorkbench` 内部 `subTab` state：`'nodes' | 'upgrade' | 'incidents' | 'storage'`（默认 `'nodes'`）。顶部标题保留，按钮区保留 `刷新状态` 与 **`旧版运维页 ↗`（`href="/legacy#nodes"` 不删，Task 12 验收前不动）**。
  - 子标签 `mode-tabs` 四个 `role="tab"` 按钮文本精确：`节点与网关`、`升级与同步`、`告警与事件`、`指标与存储`（指标与存储可带 badge 不必须）。渲染：
    - `nodes` → `<NodesGatewaySection zh={zh} statusNodes={nodes} status={status} activeHubContextNodeId={activeHubContextNodeId} onSelectHubContextNode={onSetHubContextNode} onRefreshStatus={onRefresh} />`
    - `upgrade` → `<UpgradeSyncSection zh={zh} status={status} nodes={nodes} upgradeJob={upgradeJob} onUpgradeJobChange={setUpgradeJob} onRefresh={onRefresh} />`
    - `incidents` → 顶部保留紧凑“当前未处理告警摘要”条（用已修复的 `openIncidents` 显示数量与前 3 条标题——验证 `openIncidents` 现在非空时能显示真实告警）+ `<IncidentsSection zh={zh} initialOpenIncidents={openIncidents} />`
    - `storage` → 顶部放原 v3 `存储水位概览` 小卡（复用现有 `storage` state 与 `fmtBytes` 代码，给用户保留原有 v3 卡片不丢功能）+ `<StorageSection zh={zh} />`（外层可再放内部小切换或上下堆叠——上下堆叠简单直接）
  - 升级 job 轮询 `useEffect`（原 `upgradeJob?.state === 'running'` 每 3 秒 `api.getUpgradeStatus()` 结束 `onRefresh()`）**原样保留在 `FleetWorkbench` 顶层**，切换子标签不影响轮询。挂载 `api.getUpgradeStatus()` 初始加载保留。
  - **Hub 节点上下文跨视图接线**：
    - `App.tsx` 新增 `const [hubContextNode, setHubContextNode] = useState<{ nodeId: string | null; nonce: number }>({ nodeId: null, nonce: 0 });`。
    - 传给 `<FleetWorkbench ... activeHubContextNodeId={hubContextNode.nodeId} onSetHubContextNode={(nodeId) => setHubContextNode({ nodeId, nonce: Date.now() })} />`。
    - 当 `hubContextNode.nodeId` 非空时，在 workbench 内容顶部（`{workbench === ...}` 之前）显示一条可关闭的 accent 信息条 `节点上下文过滤已激活：{hubContextNode.nodeId === 'all' ? '全部节点' : hubContextNode.nodeId}` + 说明 `会话管理与 Agent Runs 已按此过滤` + `清除过滤` 按钮（点击 `setHubContextNode({ nodeId: null, nonce: Date.now() })`）+ 两个快捷跳转小按钮 `去会话管理`（`setWorkbench('work')`）和 `去 Agent Runs`（`setWorkbench('agents')`）。
    - 传给 `<WorkWorkbench lang={lang} externalNodeId={hubContextNode.nodeId} nodeContextNonce={hubContextNode.nonce} />`（App 渲染 `workbench === 'work'` 时传这两个 prop）。
    - 传给 `<AgentsWorkbench ... externalNodeId={hubContextNode.nodeId} nodeContextNonce={hubContextNode.nonce} />`：在 `AgentsWorkbenchProps` 加这两个可选字段，传给 `<AgentOpsPanel ... externalNodeId={externalNodeId} nodeContextNonce={nodeContextNonce} />`；`AgentsWorkbench` 加可选 `requestedSubTab?: string`? **简化**：为了让“去 Agent Runs”按钮真正直达 Runs，在 `AgentsWorkbench` 增加可选 prop `requestedSubTab?: { tab: 'ops' | 'assistants'; nonce: number }` —— 不，**更简单**：`AgentOpsPanel` 不挂在默认 tab 下用户看不到自动过滤。改为在 `AgentsWorkbench` 增加可选 prop `opsFocusNonce?: number`（当 `externalNodeId` 非空且 `nodeContextNonce` 变化时 `useEffect` 把 `subTab` 设为 `'ops'`）——即用户在 Fleet 点了具体节点上下文后，切到智能体工作台时自动打开 `运行与质量` 子标签且 Runs 筛选已带上该 `node_id`。实现：在 `AgentsWorkbench` 用 `useEffect(() => { if (externalNodeId && nodeContextNonce) setSubTab('ops'); }, [nodeContextNonce])`，并把 `externalNodeId`/`nodeContextNonce` 传给 `AgentOpsPanel`。
    - `AgentOpsPanel` 修改：props 加 `externalNodeId?: string | null; nodeContextNonce?: number`；`runsFilter` 初始 state 改 `{ ...DEFAULT_RUNS_FILTER, ...(externalNodeId && externalNodeId !== 'all' ? { node_id: externalNodeId } : {}) }`；加 `useEffect(() => { if (externalNodeId === undefined) return; setRunsFilter((prev) => ({ ...prev, node_id: externalNodeId && externalNodeId !== 'all' ? externalNodeId : '' })); setSubTab('runs'); setRunsQueryNonce((n) => n + 1); }, [nodeContextNonce])`（注意首次 mount 时 `nodeContextNonce=0` 默认挂载不应强制切 sub-tab——`AgentOpsPanel` 本身只在 `ops` 子标签激活时才挂载，所以 mount 时在 runs 子标签是合理默认；为避免 mount 多跑一次查询，初始化 `useRef(0)` 跳过首次 nonce 或仅在 `nodeContextNonce > 0` 时触发 effect —— 用 `if (!nodeContextNonce) return;` 跳过 0 初始值，而 App `Date.now()` nonce 总 >0 只在真实切换时触发）。当 `externalNodeId` 非空且非 `'all'` 时，也在 `AgentOpsPanel` 顶部显示一行小提示 `已应用节点上下文过滤: {externalNodeId}`。
    - `SessionsPanel` 中 `useEffect` 处理 `nodeContextNonce`：同样 `if (!nodeContextNonce) return;`（初始 0 不覆盖用户默认 `'local'`），当 `externalNodeId` 非空设为 `externalNodeId`（`'all'` 也是合法 `node_id`），null 时设 `'local'`，并在依赖中触发列表重载（注意避免与 `[nodeScope, filterMode, appliedQuery]` effect 双跑两次 —— 在 nonce effect 里只 `setNodeScope(nextScope)`，让列表加载 effect 响应 `nodeScope` 变化即可！简洁无重复请求）。
  - **P4-C 残留检查单测**：在 `tests/unit/dashboard-v3-phase4a-work-fleet.test.ts` 追加一个 Node 测试 `v2 workflows.ts API prefixes are all represented in web/src after fleet context addition`：用 Node `fs` 读取 `dispatcher/web/ui/views/workflows.ts`，正则匹配 `/api/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)?` 收集集合，读取所有 `web/src` `.ts/.tsx` 拼接文本，断言每个前缀都包含于拼接文本中（先验证当前 `workflows.ts` 前缀都有——Explorer 2 已确认 26 个 workflow 端点全部覆盖，该测试验证无残留遗漏，同时避免对动态拼接子路径误报——若测试发现有动态拼接前缀未直接命中字符串，检查对应 `api.ts` 模板串包含静态部分后修正断言或记录 Ruling）。同时单独断言 `web/src` 源码中包含 `/api/fleet/context`（`api.getFleetContext` 已加）。

- [ ] **Step 1: 写 P4-C 前缀覆盖测试并先跑（验证基线是否通过或暴露遗漏）**

把测试加入 `tests/unit/dashboard-v3-phase4a-work-fleet.test.ts`，运行 `npx tsc -p tsconfig.json && node --test dist/tests/unit/dashboard-v3-phase4a-work-fleet.test.js`（若前缀全命中则直接 GREEN 作为防回归保护；若有未命中前缀，查明并在本任务补齐对应 `api` 调用或说明）。

- [ ] **Step 2: 实现 `FleetWorkbench` 四标签与 App/Agents/Ops/Session 节点上下文联动**

按 Produces 修改。注意保持 `FleetWorkbench` 原有的存储压力卡、三层矩阵与升级轮询行为不丢；`App.tsx` 的 `setWorkbench` 类型与 `t()` 标题映射已支持 `'work'`（Task 5 完成）。

- [ ] **Step 3: 验证 typecheck、build 与单测**

Run: `npm run typecheck && npm run build >/dev/null && node --test dist/tests/unit/dashboard-v3-phase4a-work-fleet.test.js`
Expected: 全部 PASS。

- [ ] **Step 4: Commit**

```bash
git add web/src/features/fleet/FleetWorkbench.tsx web/src/features/agents/ops/AgentOpsPanel.tsx web/src/features/agents/AgentsWorkbench.tsx web/src/App.tsx tests/unit/dashboard-v3-phase4a-work-fleet.test.ts
git commit -m "feat(web): organize fleet into four parity tabs and wire hub node context filter"
```

---

### Task 11: Bug 记录、roadmap 阶段边界修正与全量回归

**Files:**
- Modify: `docs/dev/bug-tracker.md`（下一个编号 **BUG-043**）
- Modify: `docs/dev/roadmap.md`（§11w v3 替代 v2 路线更新 Phase 4A 描述与完成状态，Phase 4B 状态保持 `[ ]` 且注明等待人工硬卡点；修正 Phase 4A 措辞中提前移除 Settings `projects` tab 的说法）

**Bug 记录要点（BUG-043，P1 · Fixed）：**
- **根因**：
  1. v3 `api.getOpenIncidents` 请求 `/api/incidents?status=open` 却按 `{ incidents }` 读取，而后端 `listOperationsIncidents` 实际返回 `{ items: [{ id, incident }], nextAfterId, hasMore }`，导致 `App.tsx` `setOpenIncidents(inc.value.incidents ?? [])` **永远为空**，Fleet 页“活跃告警”卡片与顶栏 badge 恒显示 0 个未处理告警（误报“全网无未处理告警”）。
  2. `/api/system/release/check` 返回 `{ release }` 而 `api.checkLatestRelease` 未解包，导致 `releaseInfo.latest_tag` 恒为 undefined，点“检查最新版本”不显示最新 tag 也不预填 targetTag。
  3. 现有 Settings `handleAddProject` 经 `api.createProject` 发送 `name` 字段，而后端 `POST /api/projects` 读取 `body['title']`，注册项目时标题字段错位（改为发送 `title: body.title ?? body.name`）。
  4. v2 Placement Matcher（`node-ops.ts:443-456`）发送外层键 `requirements`（后端只收 `requirement_set` 且拒绝额外键）、硬编码 `unit: 'none'`（数值/字节等键 canonical unit 非 none）、下拉 operator 用 `'gte'/'in'`（后端枚举要求 `'greater_than_or_equal'` 等英文词），三重原因导致 v2 节点匹配诊断每次必 400。
  5. 节点编辑若把空 `token` 作为 `''` 提交，`saveNode` 会清空节点 token（省略才保留）；Hub 顶栏节点上下文切换器（`/api/fleet/context` 作用域联动）在 v3 缺失。
- **修复**：纯增量与纯函数修复上述解包/字段错位；在 v3 原生实现 `任务与工作` 三页与 `节点与运维` 四标签全量对齐（含会话两档删除预览与标题确认、节点 token/未知可选字段省略保护、真实 `validateNodeCapabilityRequirementSetV1` 校验的能力匹配器、只读事件详情、SVG 指标折线与存储全区块、Hub 节点上下文跨会话/Agent Runs 过滤联动）。旧版与所有 `/legacy` 链接及 Settings `projects` tab 保留到 Phase 4B（人工验收后）统一清理。

- [ ] **Step 1: 先跑完整 `npm test` 与 `test:security` 获取真实通过数**

Run（worktree 根目录）:
`npm run typecheck && npm test && npm run test:security`
用 awk 汇总 `^ℹ pass`/`^ℹ fail`/`^ℹ skipped` 确认 fail=0 且 pass 数符合预期增量（Phase 3 基线 `npm test` 1188 pass / 6 skip、`test:security` 927 pass / 5 skip，本阶段新增测试数加上去）。若有既有测试失败，停下分析修复（先写复现测试再改代码，绝不改坏既有正确断言去迎合新代码）。

- [ ] **Step 2: 写 BUG-043 与验证数据进 bug-tracker、更新 roadmap 后提交**

Roadmap 修改：
- 把 Phase 4A 条目改为 `[x] **Phase 4A — 剩余 v2 页面全量并入 v3（已完成开发验证，等待人工浏览器验收硬卡点）**`（列明 `任务与工作` 三页、`节点与运维` 四组面板、P4-C Hub 节点上下文联动、Settings `projects` tab 与所有 `/legacy` 链接按 spec 保留至 Phase 4B 删除、待完成浏览器 E2E 与逐项对照清单），若本 Task 11 提交时 E2E 尚未跑，可写“开发合并与单测完成，E2E 与清单见验收记录”——或更稳妥：**Task 11 只更新 BUG-043 与 roadmap 的措辞修正（保留 Phase 4A checkbox `[ ]` 到 Task 12 E2E 通过后勾选）**，Task 12 E2E 通过后把 Phase 4A 勾成 `[x]` 并在最终交付里交清单。采用后者（最诚实，不把未跑 E2E 的项标完成）。
- 修正 Phase 4A 条目文字删除“移除 Settings 旧 `projects` 子标签的迁移收尾”改为“保留 Settings 旧 `projects` tab 与全部 `/legacy` 链接至 Phase 4B 统一移除（按 spec 行 261/314）”，并在 Phase 4A 范围中明确包含 `P4-C`（Hub 节点上下文与 Workflow 残留检查）。
- Open Work Inventory 表中对应行更新为“Phase 4A 完成后进入人工验收硬卡点（待操作员批准后才可执行 Phase 4B 删除旧版）”。

Commit：
```bash
git add docs/dev/bug-tracker.md docs/dev/roadmap.md
git commit -m "docs: record phase 4a parity bugs fixed and hard acceptance gate boundary"
```

---

### Task 12: 独立整分支审查、修复、合并本地 main、实机 E2E、17 视图对照清单与人工验收交付（硬卡点）

- [ ] **Step 1: 生成审查包并派发独立只读审查子代理**

用 `review-package` 脚本（worktree 内跑）生成 `base..HEAD` diff 包；`Agent(subagent_type="coder", model="kimi-code/kimi-for-coding")` 套 `requesting-code-review/code-reviewer.md` 只读审查（只准读 `/tmp/kdk-p4a`，禁止改文件与跑写 `dist` 的构建命令）。重点检查：
- 会话删除流程（预览 mode 切换重拉、blockers 禁用、`all` 标题匹配、绝不删错会话、URL `encodeURIComponent`）。
- 节点保存 `token` 空省略与 `allow_private_http` keep 省略是否真的避免了后端清空；`default_workspace`/`description` 留空省略语义是否符合 UI 文案。
- 任务 SSE EventSource 与自动刷新 interval 是否有 cleanup 泄漏；派单 body 是否可能带 forbidden policy override 键（`assertNoForbiddenOverrides` 拒绝 `inputs` 里带保留字——`workspace` 与 `paths` 是 v2 原键，验证安全）。
- 能力匹配 payload 与后端 `validateNodeCapabilityRequirementSetV1` 全部路径一致性、upgrade confirm 门控。
- `FleetWorkbench` 轮询是否保留、旧版链接与 Settings `projects` tab 是否完整保留（发现误删旧版链接直接判 Important/Critical）。
- 所有暗色主题背景/边框 token 是否有效（无 `--bg-panel`/`var(--border)` 未定义写法）、`noUncheckedIndexedAccess` 下无运行时越界崩溃。

- [ ] **Step 2: 一轮修复 Critical / Important（每条 RED→GREEN）并复跑全量**

纯逻辑问题写失败单测 RED→GREEN；UI 问题修复后跑 `npm run typecheck` + 全量 `npm test` 与 `test:security`（必须 0 fail）。Minor 记 `Final: minor (deferred): ...` 台账，`Declined to judge` 全部记 `Final: Ruling: ...`。同步更新文档中的测试计数与实际一致。提交修复 commit。

- [ ] **Step 3: 合并到本地 `main`、构建、重启本机 `kdk web`(8787)**

主仓库确认 `git status --short` 仅 `?? outputs/` 后 `git merge --ff-only feat/v3-phase4a-work-and-fleet-parity`，在主仓库 `npm run build`，用 `lsof -nP -iTCP:8787 -sTCP:LISTEN` 找精确监听 PID `kill` 后带完整 PATH（含 `/opt/homebrew/bin` 与 `$HOME/.omlx/bin`）后台启动 `nohup node /opt/homebrew/bin/kdk web > /tmp/kdk-web-p4a.log 2>&1 &`。确认 `/api/status` HTTP 200 且首页加载新 bundle hash。

- [ ] **Step 4: 实机浏览器 E2E（零依赖 CDP 驱动隔离临时 Chrome profile；严格保护真实数据）**

**安全红线（测试脚本必须遵守）**：
- 绝不删除或修改用户现有会话（先记录现有 session `sessionId` 列表；测试只创建 `e2e_v3_p4a_s1`/`e2e_v3_p4a_s2` 前缀会话并在 finally 兜底删除它们；删除测试会话先走真实预览，验证 `cleanup`/`all` 在一次性会话上的语义）。
- 绝不点真实的“轮换 API Token”确认按钮（会踢掉全网节点 token！只打开确认 modal 截图验证文案后点取消）。配对码可以真实生成（不使用的临时配对码到期自动失效，或只测只读生成显示 code 字段即可）。
- 绝不点击真实“执行托管升级”的最终确认（会升级集群！只测 Dry-Run 按钮和打开真实升级确认 modal 后取消；对 `POST /api/system/upgrade` 用页面 `window.fetch` 拦截验证真实升级 body 含 `confirm:true` 并 mock 202 响应，不触达真实升级！）。
- 节点 CRUD：用一次性节点名 `e2e_v3_p4a_node`，`url` 填 `http://127.0.0.1:8799`（不存在的本地回环端口，仅保存配置，测试连接不点或点了只是失败探测不影响现有集群），`token` 填一次性假字符串（不含真实密钥）验证保存与 token 留空再保存不被清空，改 `title` 保存，`enabled` PATCH 开关切换，然后 `DELETE` 删除，核对测试后 `GET /api/nodes` 列表恢复到测试前基线（原有节点 ID 集合、各节点 `online` 状态允许因网络波动变化，但节点数量与配置列表不变）。绝不修改任何真实远端节点（只读展示它们的卡片）。Placement Matcher 用 `POST /api/capabilities/match` **真实请求**（只读计算不写状态）验证返回 `validationStatus: 'valid'` 或合法 200 结果（带 `key: 'node.trust_zone', operator: 'equals', valueText: 'private_lan'`）。

验证项清单（全部在真实浏览器 DOM 中断言并截图）：
1. **导航与旧版保留**：左侧 rail 出现 `任务与工作` 按钮可点击进入；Settings 仍有 `项目与网关` tab 和 `高级编辑 (旧版) ↗` 链接；Fleet 仍有 `旧版运维页 ↗` 链接；顶栏仍有 `旧版 v2` 链接。
2. **任务与工作 → 任务监控**：表格渲染（`/api/tasks?limit=100` 请求被页面 fetch 包装捕获确认 query 正确）、状态/角色筛选生效、`刷新` 可用；点击第一条任务卡打开 `TaskDetailModal`，五个标签 `Overview & Result / Diff & Approval / Events / Worker Log / Artifacts` 均可切换渲染，切到 Diff 确认不报错、关闭按钮关闭弹窗。点 `+ 快速派发任务` 打开 modal，不填 task 点提交验证本地必填拦截（不发请求），随后用 `window.fetch` 拦截 `POST /api/dispatch` 检查 body 含 `task`/`role`/`wait_seconds:2` 且 mock 201 返回 `{task:{run_id:'e2e_mock_run'}}`（不真实派发任务避免改变任务列表基线）。取消按钮对终态任务不显示。
3. **任务与工作 → 会话管理**：
   - 列表按默认 `node_id=local&archived=false` 请求（包装 fetch 记录 URL 断言参数存在）。
   - `+ 手动新建会话` modal 填 `title` 为一次性 `e2e_v3_p4a_sess`（`work_mode: 'session'`）创建成功并打开详情弹窗。
   - 重命名输入新标题点改名 → 服务端 `GET /api/sessions` 确认 title 更新；置顶按钮 PATCH 后 `pinned===true` 再点取消置顶；归档/取消归档切换正常；`升级为项目` 点击前确认按钮只在 `workMode !== 'project'` 显示（**不要对测试会话执行 promote 到真实项目目录以免留下测试项目，除非拦截 POST `/promote` mock 返回**——用拦截 mock promote 验证 body `{title}` 即可）。
   - 会话内派单表单用 fetch 拦截 `POST .../dispatch` 验证 body 精确 `{role, task, target_node}` 并 mock 202 `{task:{run_id:'mock_s_task'}}`。
   - 删除流程：打开删除确认面板，断言默认选中 radio `cleanup`，捕获 `deletion-preview` 请求 URL 含 `mode=cleanup`；切 radio 到 `all` 后断言重新请求 `mode=all` 且确认按钮在标题输入不匹配时 disabled，填入匹配标题后变为 enabled；**对一次性会话执行一次真实 `cleanup` 删除**（只留 `cleanup` 这一条真实删除路径验证 `quarantinedFileCount` 结果提示，另一条真实会话 `e2e_v3_p4a_sess2` 测 `all` 删除验证任务行清理）→ 断言两个测试会话都已不在 `/api/sessions` 列表中。关闭删除面板取消按钮也验证不触发删除。
4. **任务与工作 → 项目**：
   - 只读加载 `/api/projects?all=1` 卡片正常。用 fetch 拦截 `POST /api/projects` 验证新建与关联请求体分别含 `action:'create'`/`git_init` 与 `action:'attach'`，mock 201 返回 `{project:{id:'mock_proj', title:'Mock', path:'/tmp/mock'}}` 不真实在项目目录创建文件（这样既不碰文件系统又能完整测 UI 表单提交与成功处理——或者可真实在 `/tmp` 建一次性目录 `mkdtemp` 关联 attach 然后 detach 删除记录，更真实！**选择 `/tmp/kdk-e2e-proj-XXXX` 真实临时目录**：通过 `+ 关联目录` attach 真实存在的 `/tmp` 空目录（后端 `attachProject` 只登记目录不覆盖文件），打开详情确认 `mode==='attached'`，修改 Title/Description 点 PATCH 保存验证服务端 `title` 更新，点 `移除/解绑项目`（`DELETE` 不带 `delete_files`）删除登记并断言磁盘上的临时目录**仍然存在**（验证不删文件安全性），最后 Node `fs.rmSync` 清理空临时目录。这比纯 mock 更有说服力且零副作用）。
5. **节点与运维 → 节点与网关**：
   - 三层健康矩阵仍在且节点行数正常；远端节点表格列出（若有远端节点）；新建 `e2e_v3_p4a_node`（填假 token `e2e_dummy_token_123`）保存成功；重新编辑时 token 框值为空，改 title 留空 token 保存后通过节点 test 返回的 config 或列表验证节点仍在且 `url` 未变（token 在磁盘 yaml 的哈希/密文可通过 Node 只读读取配置文件 `~/.kestreldock/nodes.yaml` 中该项 token 字符串前后一致来断言未被清空！只读该测试节点字段，不读/不打印其它节点 token）；启停 PATCH 切换；删除后从列表消失。
   - Hub 节点上下文切换器选择 `'all'` 或某节点后，App 顶部出现节点上下文提示条；切到会话管理验证 URL 查询带对应 `node_id`，然后点清除过滤恢复。
   - Gateway 结构化卡片显示 `node_id` 与 `allowed_workspaces`，`kdk serve` 命令不含 token 字样，生成只读配对码显示 `code` 与 `expires_at`；轮换 Token 点按钮弹出确认 modal 后**点取消**（断言 master token 未变化——可通过不调用接口只测 modal 取消保证）；OAuth 客户端列表显示。
6. **节点与运维 → 升级与同步**：Dry-Run 演练点击后显示 `plan` 节点表（若本机当前已是非托管/开发节点导致 dry-run 返回 400/全部 skip，断言错误信息原样显示或 `eligible_node_count` 渲染均可接受——记录真实行为，只要 UI 不白屏且文案正确；更稳妥用 `force` 或不填 scope 试一次，若真实 dry-run 因本机非托管被后端拒绝，用拦截 mock `plan` 验证表格渲染字段同时保留真实错误 banner 验证）。确认 modal 拦截验证：点“执行托管升级”打开确认 modal（未确认前用 fetch 计数断言**尚未发出** `POST /api/system/upgrade`），点取消确认请求数为 0。Fleet Verify 点击加载返回数据无错误；Sync Plan 按钮加载显示 `ref` 与 targets/skipped；能力快照与联邦能力按钮加载正常；Placement Matcher 填 `key='node.trust_zone'`, `operator='equals'`, `valueText='private_lan'` 真实提交返回 200 `validationStatus:'valid'` 并渲染 `data-match-candidate` 或候选统计卡。
7. **节点与运维 → 告警与事件**：默认或切换筛选请求 `/api/incidents` 后渲染真实返回（若本机当前有 `open` 告警验证 Fleet 摘要计数也 >0——检查 `/api/incidents?status=open` 的 `items.length` 与 App 显示一致）；点标题打开详情弹窗显示 `titleCode` 和 `evidence` 区。Hygiene 按钮展开显示 JSON。
8. **节点与运维 → 指标与存储**：指标统计卡渲染数字，有样本时至少一张 `<svg>` 内的 `<polyline>` points 不含 `NaN`；切换指标下拉过滤生效；点击加载扩缩容建议显示卡片或空态说明；存储页加载显示磁盘/容量状态、快照按钮（不点真实快照或点了也无害——`POST /api/storage/snapshot` 只是记录一条快照指标到本地 JSON，可以点一次真实测试验证 `written` 提示！）、增长趋势 7/30 天显示、重复审计按钮返回指标卡。
9. **收尾断言**：核对所有测试前记录的基线（会话列表 `sessionId` 集合与标题、节点注册 ID 集合、后端/Worker/MCP/Agent catalog ID、真实 `master_token` 通过 `/api/gateway` 的 `has_master_token` 及现有远端节点 `online` 仍正常——确认没有误触发 token 轮换或真实升级），删除所有临时文件。截图至少 5 张关键页面并用 `ReadMediaFile` 逐张目检排版与暗色对比度。

- [ ] **Step 5: 生成逐项 v2→v3 对照清单文档（P4-Checkpoint 指定交付物）**

创建 `docs/dev/V3_V2_PARITY_CHECKLIST.md`（中文为主，便于操作员核对），内容包括：
- 17 个 v2 视图模块逐个映射表（列出 `tasks.ts`, `command-center.ts`, `sessions.ts`, `projects.ts`, `agents.ts` + `agent-studio.ts`, `roles.ts`, `schedules.ts`, `workflows.ts`, `nodes.ts`（含 Gateway 子页）, `node-ops.ts`（含 5 个子 tab）, `backends.ts`, `workers.ts`, `mcp.ts`, `incidents.ts`, `metrics.ts`, `storage.ts`），每行写明：v2 子模式/区块 → v3 工作台 → 子标签/弹窗 → 已覆盖的具体字段/筛选/动作 → 本阶段/前几阶段实测验证方式（标出哪些为本阶段实机 E2E 已跑项，哪些为 Phase 1–3 已验项）。
- 明确写出与 v2 的**有意差异与修复项**：(a) 修复了 v2 路由模拟器与 Placement Matcher 的坏请求字段；(b) 只读事件无确认/解决按钮（后端本身无路由，与 v2 一致）；(c) 提示词弹窗 `window.prompt` 升级为内联输入/弹窗表单；(d) Settings `projects` tab 与全部 `/legacy` 链接按 spec 保留到 P4B 删除。
- 明确写出 **Phase 4B 待执行清单**（删除 `dispatcher/web/ui*`、`/legacy` 302 跳转 `/`、删 Settings `projects` tab、删全部旧版链接、迁移约 17 个 import 旧版模块的测试和 `/legacy` 集成测试、`module-boundaries.test.ts`、清理 README 与用户文档），以及**需要操作员亲手在浏览器确认的核对步骤列表**（建议从 6 个工作台入口逐一走一遍的路径）。

把验证记录行同步追加到 `docs/dev/bug-tracker.md` §3 表，把 `roadmap.md` 的 Phase 4A 条目勾为 `[x]` 并注明“已合并本地 main，**停在人工验收硬卡点，Phase 4B 未开始**”。提交文档 commit 到本地 `main`（不 push）。

- [ ] **Step 6: 清理 worktree 与临时目录，停下向操作员汇报**

删 `node_modules` 符号链接、`.superpowers` 临时台账（汇报要点已记入上下文与最终回复），`git worktree remove` 与 `git branch -d`，清理临时 Chrome profile 与脚本目录。确认主仓库 `git status --short` 仅 `?? outputs/`、本机 8787 `kdk web` 正在运行最新构建。最终消息向用户交付对照清单摘要、所有 Rulings 与 Deferred minors，并**明确停下等待用户亲手浏览器验收批准**，不开始 Phase 4B。
