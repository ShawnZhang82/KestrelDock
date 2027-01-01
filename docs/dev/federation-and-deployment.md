# 多节点联邦、能力匹配与 Hub 托管发布设计

> **适用场景**：排查联邦节点失联/鉴权失败、跨节点能力匹配误判、批量派发超时、Hub 托管升级（`kdk_agent` + Watchdog）卡住、通用发布包校验失败、或内网节点下载 Hub 缓存包报错。

---

## 1. 模块边界与源码清单（26 个源码文件 + `scripts/deploy/`）

### 1.1 多节点联邦与身份信任（`dispatcher/core/` — 4 文件）

| 源码文件 | 核心职责 |
| :--- | :--- |
| `dispatcher/core/node-federation.ts` | 联邦控制面与数据面通信：节点注册（含 `allow_remote_shell` 与 `ops_ssh` 运维白名单）、心跳上报、状态同步、远端任务转发与结果回收 |
| `dispatcher/core/node-ops-shell.ts` | **P58**：统一零模型节点运维执行底座（`agent` 联邦通道 + Hub 专用 `ops_ssh` 密钥白名单通道），内置明文 `sudo -S` 密码拦截、只读探查校验与审计事件 |
| `dispatcher/core/node-bootstrap.ts` | **P58**：新裸机 VPS 全自动装机与纳管服务（`bootstrap_vps_node`），同时支持公钥免密与一次性密码引导、Tailscale 自动入网、KDK 托管服务安装、`ops_ssh` 锁定及可选禁用密码登录 |
| `dispatcher/core/mcp/instructions.ts` | **P58**：按启用 MCP 工具组、只读模式与 `trust_mode` 动态生成 `initialize.instructions`，指导云端 AI 调度 `run_node_shell`、`bootstrap_vps_node`、`ops-assistant`、`ops.host-change` 与无模型节点降级 |
| `dispatcher/core/federation-principal.ts` | 联邦节点主体身份校验、Token 鉴权与最小权限主体解析 |
| `dispatcher/core/federation-capability-envelope.ts` | 跨节点能力信封（Capability Envelope）：约束远端调用允许的角色、工具与作用域边界 |
| `dispatcher/core/device-identity.ts` | 本机稳定设备指纹与节点身份持久化 |

### 1.2 宿主机能力探测与候选匹配（`dispatcher/core/` — 7 文件）

| 源码文件 | 核心职责 |
| :--- | :--- |
| `dispatcher/core/node-capabilities.ts` | 节点能力快照模型（OS/Arch、CPU/RAM/GPU、二进制工具、字体、沙箱与运行环境） |
| `dispatcher/core/node-capability-probes.ts` | 宿主机探针集合（探测 `ffmpeg`、`soffice`、`pdftoppm`、`bwrap`、`docker`、`font.cjk`、内存等） |
| `dispatcher/core/node-capability-sources.ts` | 多来源能力合并（本地探测 + 静态声明覆盖 + 联邦心跳上报） |
| `dispatcher/core/node-capability-requirements.ts` | 能力需求 DSL（`NodeCapabilityRequirementSetV1`：必需工具、OS、最小资源、标签约束） |
| `dispatcher/core/node-capability-matching.ts` | 确定性候选节点匹配器（`matchNodeCapabilityCandidates`，单次最多评估 100 节点，返回结构化淘汰原因） |
| `dispatcher/core/node-capability-query.ts` | 面向 CLI / MCP / Dashboard 的集群能力查询接口 |
| `dispatcher/core/resource-profile.ts` | 宿主机硬件资源档位画像（低配 VPS / 标准开发机 / 高算力 GPU 节点）与并发槽位建议 |

### 1.3 Hub 托管部署、发布更新与集群滚动升级（`dispatcher/core/` — 15 文件）

| 源码文件 | 核心职责 |
| :--- | :--- |
| `dispatcher/core/dispatcher/fleet-deployment-service.ts` | Dispatcher 拆分的集群部署与升级编排门面服务（聚合预检、滚动升级与发布状态查询） |
| `dispatcher/core/fleet-ops.ts` | 集群运维视图与在线节点发现（消除早期脚本硬编码固定 VPS 列表的问题） |
| `dispatcher/core/deployment-core.ts` | `DeploymentCore`（P26 核心）：统一部署状态机、部署锁租约（`DeploymentLockLease`）与逐阶段审计记录（`DeploymentAuditRecord`） |
| `dispatcher/core/deployment-profile.ts` | 节点托管运行态画像（`deployment_runtime.managed`、目录布局、Watchdog 状态、当前激活版本） |
| `dispatcher/core/deployment-transport.ts` | Hub ↔ Agent 部署控制信道传输封装 |
| `dispatcher/core/deployment-adapters.ts` | 部署执行适配器（托管 Agent / 本地自升级 / 远端受控通道） |
| `dispatcher/core/deployment-drivers.ts` | 平台进程与服务驱动（Linux systemd / macOS launchd / Windows Service & Scheduled Task） |
| `dispatcher/core/deployment-migration.ts` | 非托管节点（手工 `git clone`）向 Hub 托管 `kdk_agent` + Watchdog 布局的平滑迁移逻辑 |
| `dispatcher/core/deployment-rollout.ts` | 集群分批滚动发布编排（金丝雀 / 分批 / 失败熔断回滚） |
| `dispatcher/core/deployment-strategy.ts` | 滚动策略计算（批次大小、失败阈值、等待窗口与平台优先级） |
| `dispatcher/core/agent-deployment-handler.ts` | 节点端 `kdk_agent` 升级指令处理器：拉取校验产物、原子切换符号链接/目录、重启验证与失败回滚 |
| `dispatcher/core/release-pointer.ts` | 本地当前版本 / 上一版本回滚指针（atomic pointer 管理） |
| `dispatcher/core/release-updater.ts` | GitHub Release 最新版本探测、通用产物包 `kestreldock-vX.Y.Z-universal.tar.gz` 拉取与 SHA-256 校验 |
| `dispatcher/core/release-download-grant.ts` | **v0.9.6**：Hub 签名发布包缓存下载授权（HMAC 短期签名 Token + `isLoopbackOrTailscaleHostname` 校验，供无公网 GitHub 访问的内网节点直连 Hub 拉包） |
| `dispatcher/core/fleet-rollout-scheduler.ts` | 后台滚动升级调度器与集群升级进度追踪 |

> **配套部署脚本（`scripts/deploy/`）**：`build-artifact.mjs`（构建 `target.platform: "any"` / `target.arch: "any"` 跨平台通用包）、`verify-artifact.mjs`、`install-release.mjs`、`push-release.mjs`（支持 `--online` 动态发现全网在线节点并兼容 universal 包）。

---

## 2. 核心设计原理

### 2.1 动态节点发现 + 能力匹配

1. **零硬编码节点列表**：所有调度与升级默认通过 `fleet-ops.ts` 与 `node-federation.ts` 实时查询在线节点，再结合 `node-capability-matching.ts` 筛选目标。
2. **三层健康融合**：联邦心跳同时携带 `Node Ready`、`Tool Ready`、`Worker Ready` 与宿主机能力快照，Hub 在本地即可毫秒级完成选点，并给出可解释的淘汰原因。
3. **跨节点并发扇出**：批量任务（`dispatch_batch`）在 `dispatcher.ts` 中按目标节点分组后并发经 `node-federation.ts` 派发，消除节点间的串行等待叠加。

### 2.2 Hub 托管升级架构（P26 + v0.9.6 签名发布缓存）

```mermaid
sequenceDiagram
    participant Hub as Hub (DeploymentCore + RolloutScheduler)
    participant Cache as Hub Release Cache (release-download-grant.ts)
    participant Agent as 远端节点 kdk_agent (agent-deployment-handler.ts)
    participant WD as Watchdog + release-pointer.ts

    Hub->>Hub: 获取版本信息 (release-updater.ts) & 获取部署锁
    opt 内网/受限节点走 Hub 缓存
        Hub->>Cache: 签发短期 HMAC ReleaseDownloadGrantV1
    end
    Hub->>Agent: 下发升级计划与 artifact URL / SHA-256
    Agent->>Cache: 下载 kestreldock-vX.Y.Z-universal.tar.gz 并验签/验哈希
    Agent->>WD: 解压至新版本目录并原子切换 release-pointer
    WD->>Agent: 重启服务并执行健康自检
    alt 健康检查失败
        WD->>WD: 自动回滚至上一可用 release-pointer
    end
    Agent-->>Hub: 上报 DeploymentAuditRecord 最终状态
```

关键安全与可靠性保证：
- **单版本通用产物包**：自 v0.8.0 起统一发布 `kestreldock-vX.Y.Z-universal.tar.gz`（manifest 标记 `platform: "any"`, `arch: "any"`），Linux / macOS / Windows 共享同一构建产物，避免多架构包爆炸与校验失配。
- **部署互斥锁（`DeploymentLockLease`）**：同一节点同一时间仅允许一个升级流程持有锁，防止 Dashboard 手动点升级与滚动调度并发踩踏。
- **签名缓存下载授权（`release-download-grant.ts`）**：仅对带有效 HMAC 签名且未过期的请求开放 Hub 缓存下载，且内置回环与 Tailscale 地址识别逻辑。

---

## 3. 高频 Bug 定位速查表

| 现象 / 报错 | 首查源码文件 | 排查方向 |
| :--- | :--- | :--- |
| 联邦节点显示 `offline` / `stale` | `dispatcher/core/node-federation.ts`, `worker-health.ts` | 检查心跳间隔、时钟偏移、Tailscale 连通性及节点进程存活 |
| 跨节点调用报 `401` / `403` / capability 越权 | `dispatcher/core/federation-principal.ts`, `federation-capability-envelope.ts` | 核对联邦共享 Token、主体角色授权与信封允许范围 |
| 节点已装 `ffmpeg` 等工具但匹配仍报缺失 | `dispatcher/core/node-capability-probes.ts`, `node-capability-sources.ts` | 检查服务进程 `PATH` 是否包含该二进制目录（systemd/launchd 常见精简 PATH），刷新能力探测 |
| Dashboard 提示节点不可托管升级 | `dispatcher/core/deployment-profile.ts`, `deployment-migration.ts` | 检查 `deployment_runtime.managed` 是否为 `false`（手工源码安装需先迁移到托管布局） |
| 升级失败后服务未自动恢复 | `dispatcher/core/agent-deployment-handler.ts`, `release-pointer.ts`, `deployment-drivers.ts` | 检查 Watchdog 是否运行、新版本目录权限以及上一版本指针是否完整 |
| 内网节点拉取 Hub 缓存包报 `403` / 链接过期 | `dispatcher/core/release-download-grant.ts`, `release-updater.ts` | 检查 `KDK_RELEASE_HUB_URL`、Hub 与节点系统时钟同步及 Grant TTL |
| `push-release.mjs --online` 跳过全部节点 | `scripts/deploy/push-release.mjs`, `verify-artifact.mjs` | 检查产物文件名与 manifest 是否符合 `universal` (`platform: "any"`) 校验规则 |
| 远程节点修改系统配置报 `Permission denied` 或 `ops_ssh_not_configured` | `dispatcher/core/node-ops-shell.ts`, `scripts/linux/setup-ops-ssh.sh` | 确认节点在 `nodes.yaml` 启用了 `ops_ssh`（或使用 `setup-ops-ssh.sh enroll-hub` 自动纳管并锁定 `known_hosts`），严禁通过 `sudo -S` 传明文密码 |
| 无模型节点（`backends_ok=false`）执行运维任务报模型不可用 | `dispatcher/core/mcp/instructions.ts`, `dispatcher/config/ops-workflows-definitions.ts` | 勿将 LLM 角色路由到无模型节点；改用零模型 `run_node_shell`、`general/tool_runner` 或内置零模型工作流 `ops.host-change` |
