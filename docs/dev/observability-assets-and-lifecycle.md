# 可观测性、数据资产、生命周期与 Web Dashboard 设计

> **适用场景**：排查日志/指标缺失、运维事件与事故聚合异常、受控运维提案（Runbook）拦截、运行产物下载鉴权失败、磁盘压力清理/隔离回收、备份恢复，以及 Web Dashboard v2 前后端接口与视图问题。
> 本文合并并升级了原 `LIFECYCLE.md` 与 `DATA_ASSETS.md` 的设计内容，完整覆盖至 `v0.11.0`（含模块化 Web REST 路由拆分、Command Center、全栈 Agent Studio 与 17 个双语业务视图）。

---

## 1. 模块边界与源码清单（58 个文件）

### 1.1 日志、指标、诊断、压测与运维事件/提案（`dispatcher/core/` — 10 文件）

| 源码文件 | 核心职责 |
| :--- | :--- |
| `dispatcher/core/dispatcher/observability-service.ts` | Dispatcher 拆分的观测聚合服务（节点/资源/健康快照组装、指标查询、日志与追踪入口） |
| `dispatcher/core/log-manager.ts` | 结构化日志轮转、级别过滤、按任务/模块检索与脱敏落盘 |
| `dispatcher/core/metrics.ts` | 调度吞吐、延迟分位、错误率、后端/节点健康指标采集与聚合 |
| `dispatcher/core/diagnostics.ts` | `kdk doctor` 综合自检编排（环境、沙箱、后端探活、ToolReady、角色与联邦检查） |
| `dispatcher/core/benchmark.ts` | 本机/集群基准测试（推理吞吐、并发派发、沙箱启动开销） |
| `dispatcher/core/operations-events.ts` | 统一运维事件流（节点上下线、三层健康迁移、升级事件、策略拒绝、磁盘告警） |
| `dispatcher/core/operations-incidents.ts` | 从离散运维事件聚合/去重/关联为可跟踪的事故单（Incident）并维护恢复状态 |
| `dispatcher/core/operation-proposals.ts` | 面向集群异常的受控运维修复提案模型（待审批 / 已执行 / 已驳回） |
| `dispatcher/core/operation-proposal-policy.ts` | 提案安全策略守卫（区分低风险自动建议与高风险需人工确认的操作） |
| `dispatcher/core/operation-runbooks.ts` | 标准化可执行运维剧本（Runbook）：例如重启异常 Worker、清理高危磁盘压力、触发受控升级 |

### 1.2 运行数据资产、安全下载、生命周期与存储容量治理（`dispatcher/core/` — 12 文件）

| 源码文件 | 核心职责 |
| :--- | :--- |
| `dispatcher/core/run-asset-registry.ts` | `RunAssetRegistry`：跨 `sqlite` / `runs` / `outputs` / `conversations` 统一索引、校验完整性与重复内容审计 |
| `dispatcher/core/artifact-download-token.ts` | 短期签名产物下载令牌（`createArtifactDownloadToken` / `verifyArtifactDownloadToken`），防止未鉴权枚举任意本地文件 |
| `dispatcher/core/lifecycle-policy.ts` | 保留策略配置（按数据类别设置 TTL、容量水位线、隔离宽限期与不可删除保护规则） |
| `dispatcher/core/lifecycle-manager.ts` | `LifecycleManager`：磁盘压力分级（`normal` / `warning` / `cleanup` / `emergency`）、清理计划（`LifecyclePlan`）与安全清空（`PurgePlan`） |
| `dispatcher/core/lifecycle-fleet-manager.ts` | 跨联邦节点的集群级生命周期巡检与统一治理协调 |
| `dispatcher/core/storage-snapshot.ts` | 节点存储目录分项占用快照采集 |
| `dispatcher/core/storage-forecast.ts` | 基于历史增长趋势的磁盘耗尽时间（Days-to-Full）预测 |
| `dispatcher/core/storage-fleet-growth.ts` | 全集群存储增长聚合与热点节点排序 |
| `dispatcher/core/storage-alert-manager.ts` | 存储告警阈值评估、防抖与事件触发 |
| `dispatcher/core/scaling-recommendations.ts` | 结合负载、队列深度、存储与硬件画像生成扩容/迁移建议 |
| `dispatcher/core/runtime-hygiene.ts` | 运行态卫生巡检（孤儿锁、陈旧临时文件、失效缓存自清理） |
| `dispatcher/core/backup-manager.ts` | 配置、状态库与角色资产的本地快照备份与一致性恢复 |

### 1.3 Web Dashboard 服务端与 v3 静态前端（`dispatcher/web/` — 15 文件 + `web/src/`）

- **HTTP 服务、鉴权、SSE 与静态资产托管（5 文件）**：
  - `dispatcher/web/server.ts`（`KestrelDockWebServer` 主入口：托管 `dist/web/` 静态产物、严格 CSP 与防穿越校验；缺 Vite 产物时 `/` 返回 503 提示构建；`/legacy` 仅 302 重定向到 `/`）
  - `dispatcher/web/static-assets.ts`（静态文件安全解析、MIME/CSP/缓存头与 `KESTRELDOCK_FAVICON_SVG`）
  - `dispatcher/web/auth.ts`（Bearer 鉴权、平台管理员 ACL 与多租户范围校验）、`dispatcher/web/http.ts`（JSON/流式响应与错误映射）、`dispatcher/web/sse.ts`（SSE 实时通道）
- **模块化 REST 路由（`dispatcher/web/routes/` — 10 文件）**：
  - `agents.ts`、`gateway-projects-sessions.ts`、`nodes.ts`、`observability.ts`、`roles-workers.ts`、`schedules.ts`、`system-fleet.ts`、`tasks-traces.ts`、`teams.ts`、`workflows.ts`
- **v3 前端源码（`web/src/`）**：
  - `App.tsx`（六大工作区壳层、路由导航、Hub 上下文横幅、SSE 状态流）；`features/{chat,work,workflows,agents,settings,fleet}/`（各工作台原生 Preact 组件）；`components/PaginationBar.tsx`（共享分页 Hook/组件）；`lib/api.ts`（REST 客户端）与 `lib/pagination.ts`（纯分页模型）。旧 `dispatcher/web/ui*` 已删除。

---

## 2. 核心设计原理

### 2.1 运行数据资产与安全下载链路（`run-asset-registry.ts` + `artifact-download-token.ts`）

KestrelDock 将运行产生的所有持久化产物归类为四类存储域（`sqlite` / `runs` / `outputs` / `conversations`）：
- `RunAssetRegistry` 提供统一索引、缺失/阻断状态标记（`available` / `missing` / `blocked`）以及跨运行重复文件审计（`DuplicateAuditResult`）。
- 外部或浏览器下载产物时，不得直接拼接任意磁盘路径；必须经 `createArtifactDownloadToken` 签发带过期时间与资产绑定的签名令牌，由 `server.ts` 校验后以受控流（`OpenRunArtifactStream`）输出。

### 2.2 四级磁盘压力与可逆生命周期治理（`lifecycle-manager.ts`）

`classifyDiskPressure` 将宿主机磁盘状态划分为四档：`normal` → `warning` → `cleanup` → `emergency`：
1. **先规划后执行**：任何清理必须先产出可审计的 `LifecyclePlan` / `PurgePlan`，标明候选对象、释放字节数与保留豁免原因。
2. **保护活跃数据**：正在运行中的任务工作区、待审批的 `coding/writer` 补丁、受保护的版本指针及最新备份永不进入自动回收清单。
3. **预测与前瞻告警**：通过 `storage-snapshot.ts` → `storage-forecast.ts` → `storage-alert-manager.ts` 在磁盘爆满前推送运维事件与修复提案。

### 2.3 事件 → 事故 → 受控提案 → Runbook 闭环

```mermaid
flowchart LR
    Ev["operations-events.ts<br/>健康/磁盘/升级原始事件"] --> Inc["operations-incidents.ts<br/>去重聚合为 Incident"]
    Inc --> Prop["operation-proposals.ts<br/>生成修复提案"]
    Prop --> Pol["operation-proposal-policy.ts<br/>风险分级与审批门禁"]
    Pol --> RB["operation-runbooks.ts<br/>执行确定性运维剧本"]
```

这一闭环保证系统既能主动发现集群异常（如某节点持续 `Tool Ready` 失效或磁盘进入 `cleanup` 水位），又不会在无授权的情况下私自执行破坏性运维动作。

### 2.4 模块化 Web Dashboard v2 架构

为避免单文件 HTML/JS 膨胀，Dashboard 前端拆分为壳层（`ui.ts` + `shared-client.ts` + `styles.ts`）与 4 个高内聚业务视图模块（`node-ops`、`sessions`、`agent-studio`、`workflows`），所有写操作（模型池切换、Worker 修改、补丁审批、`.kdkwf` 导出、触发节点升级）均通过 `dispatcher/web/server.ts` 路由到底层 Core/Pro 协调器，确保与 CLI / MCP 共享完全一致的安全校验与审计记录。

---

## 3. 高频 Bug 定位速查表

| 现象 / 报错 | 首查源码文件 | 排查方向 |
| :--- | :--- | :--- |
| Dashboard 产物下载报 `401` / `403` 或文件缺失 | `dispatcher/core/artifact-download-token.ts`, `run-asset-registry.ts`, `dispatcher/web/server.ts` | 检查下载令牌 TTL、资产状态是否为 `missing`/`blocked` 以及路径是否在允许产物目录内 |
| 磁盘占用持续升高未触发自动清理 | `dispatcher/core/lifecycle-manager.ts`, `lifecycle-policy.ts`, `storage-snapshot.ts` | 检查当前 `DiskPressureLevel` 阈值与保留豁免规则是否覆盖了全部目录 |
| `kdk doctor` 某项报告与 Dashboard 显示不一致 | `dispatcher/core/diagnostics.ts`, `worker-health.ts`, `dispatcher/web/server.ts` | 检查是否为探活缓存 TTL 尚未过期，或前端未拉取最新 `/api/...` 状态快照 |
| 导出 `.kdkwf` 在 Web 端被拒绝（`Bundle export blocked by security sanitizer`） | `dispatcher/web/server.ts`, `dispatcher/pro/workflow-bundle.ts`, `secret-hygiene.ts` | 工作流或自定义工具中包含疑似硬编码凭据或不安全路径，先按脱敏提示清理 |
| Dashboard 左侧/某视图按钮无响应或渲染异常 | `web/src/features/<workbench>/`, `web/src/lib/api.ts`, `dispatcher/web/routes/*.ts` | 核对 Preact 面板调用的 `api.ts` 方法与后端 REST 路由响应字段是否同步（先用浏览器 DevTools/Network 检查失败请求） |
