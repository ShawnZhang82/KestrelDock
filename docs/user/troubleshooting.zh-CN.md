# 故障排查与诊断指南

> 🌐 **Language / 语言**: [English](./troubleshooting.md) | **简体中文**

本指南按真实运维症状索引，帮助你快速定位和修复 KestrelDock 的本地运行、模型后端、外部 Worker、多节点联邦及托管升级问题。

---

## 1. 第一时间执行的诊断命令

在修改配置前，先收集当前节点的真实健康快照：

```bash
# 检查本地环境、沙箱、模型后端、ToolWorker 与角色就绪度
kdk doctor

# 输出完整 JSON 状态（包含 Node / Tool / Worker 三层就绪状态）
kdk status --json

# 查看调度器 / Worker / 远端服务最近日志
kdk logs --tail 100
```

在 Web Dashboard 中，进入 **Nodes & Ops → 节点详情** 即可直接查看 **三层健康状态**（`Node Ready`、`Tool Ready`、`Worker Ready`）以及最近的状态迁移记录。

---

## 2. 理解三层节点就绪模型（`Node` / `Tool` / `Worker`）

从 v0.9.5+ 起，KestrelDock 将节点健康拆分为三个相互独立的层级：

| 层级 | 含义 | 常见不可用原因 |
| :--- | :--- | :--- |
| **`Node Ready`** | 节点在线、心跳新鲜、协议版本兼容 | 服务进程退出、Tailscale/网络中断、联邦 Token 失效 |
| **`Tool Ready`** | `ToolWorker` 通过真实沙箱探活（`tool-readiness-prober`） | 缺少沙箱依赖（如 `bwrap`/Docker）、工作区路径异常、连续工具执行失败触发冷却 |
| **`Worker Ready`** | 模型后端实际完成一次端到端推理并通过结果校验 | API Key 无效、触发限流（`429`）、返回空内容、`<think>` 推理截断 |

> **关键认知**：当某台节点处于 `Node Ready = true`、`Tool Ready = true`、`Worker Ready = false` 时，它依然可以承接 `general/tool_runner` 和确定性工具阶段；而大模型推理阶段会自动跳过该节点，路由到 `Worker Ready = true` 的节点。

---

## 3. 常见症状与修复方案

### 3.1 `tool_sandbox_unavailable` 或 `Tool Ready = unavailable`

**现象**：派发 `general/tool_runner` 或工作流工具阶段时报 `tool_sandbox_unavailable`，或 `kdk doctor` 显示 `Tool Ready` 为降级/不可用。

**排查与修复**：
1. **Linux**：检查是否已安装 Bubblewrap（`bwrap`）且内核允许非特权 user namespace（执行 `bwrap --ro-bind / / true` 验证）。在禁用 user namespace 的容器环境中，可切换为 `docker` 沙箱或检查 `~/.kestreldock/config.yaml` 中的 `sandbox_mode`。
2. **macOS**：确认 `sandbox-exec` 可用，且工作目录未被 macOS TCC 隐私权限拦截。
3. **Windows**：KestrelDock 使用 `windows_restricted`（Job Objects + 受限环境）。确认工作目录路径中不存在失效的 NTFS junction 或越界符号链接。
4. **连续失败触发冷却**：连续 2 次真实工具执行失败会触发 `ToolReadinessProber` 60 秒冷却期。修复底层沙箱问题后重新运行 `kdk doctor` 或等待冷却恢复。

### 3.2 `bound_model_inference_failed` / 空响应 / `<think>` 截断 / HTTP 429

**现象**：角色推理失败，报错 `bound_model_inference_failed`、`provider_rate_limited`，或推理模型在 `<think>...</think>` 内耗尽 `max_tokens` 未产出正文。

**排查与修复**：
1. **查看实时探活结果**：在 Dashboard 的 **Nodes & Ops → Model Pool** 或执行 `kdk doctor`，检查各后端最近一次探活状态与延迟。
2. **配置多后端回退链**：在 `~/.kestreldock/config.yaml` 中配置至少一个备用后端/兜底模型（见 [模型、后端与 Worker 配置指南](./models-and-workers.zh-CN.md)），让 `ResilientBackendRouter` 在遇到 `429` / `5xx` / 超时时自动切换。
3. **推理模型 `<think>` 截断**：调高推理角色的 `max_tokens`，或确认上游返回格式完整；KestrelDock 会校验最终正文，避免将仅有思考过程的截断输出误判为成功。
4. **本地 Ollama / vLLM / oMLX**：确认本地推理服务正在监听配置的 `base_url`，且 `model_id` 与 `GET /v1/models` 返回一致。

### 3.3 注册或启动外部 Worker 时报 `invalid_worker_inference`

**现象**：外部 Worker（如 `pi_worker`、`cli_worker`）配置校验失败，提示 `invalid_worker_inference` 或 `unsupported_inference_mode`。

**原因**：自 v0.9.5 起，所有外部 Worker 必须显式声明一致的 `inference_mode`：

- **`kdk_backend`**：必须开启 `use_node_backend_proxy: true`，且**不得**在 Worker 级填写 `backend` / `model_id`（统一经节点本机回环代理复用 KestrelDock 弹性模型池）。
- **`local_backend`**：必须设置 `network_policy: "local_only"`，并同时填写 `backend` 与 `model_id`。
- **`self_managed_cloud`**：必须设置 `network_policy: "allow_egress"`，且**不得**填写 Worker 级 `backend` / `model_id`（由 Worker 自行管理云端凭据）。

请核对 `~/.kestreldock/config.yaml` 或 Dashboard **Agent Studio → Workers** 中的配置。

### 3.4 节点显示 `deployment_runtime.managed = false` 或升级被跳过

**现象**：Hub 控制台无法对该节点执行一键远程托管升级，或 `push-release` 提示未纳管节点。

**原因**：该节点是通过手工 `git clone && npm run build` 启动，而非 Hub 托管的 `kdk_agent` + Watchdog 目录结构。

**修复**：
1. 按照 [升级与发布管理指南](./upgrade-management.zh-CN.md) 中的一键安装或迁移命令，将节点切换至托管运行布局。
2. 升级完成后运行 `kdk status --json`，确认 `deployment_runtime.managed: true` 且 Watchdog 守护进程正常运行。

### 3.5 内网或受限节点无法从 GitHub 下载 Release 安装包

**现象**：海外/受限网络 VPS 在执行托管升级时拉取 `github.com` 超时或失败。

**修复**：
1. 在 Hub 上启用已签名的发布包缓存代理（通过 Tailscale/内网地址配置 `KDK_RELEASE_HUB_URL` 或 Hub `release_cache`）。
2. KestrelDock v0.9.6 会自动为回环/Tailscale/私网 Hub 地址签发短期 HMAC 下载授权（`release-download-grant`），工作节点可直接从 Hub 下载并校验 `.tar.gz` 通用产物包，无需直连 GitHub。

### 3.6 工作流阶段报 `no_eligible_candidate`

**现象**：启动工作流时调度失败，提示找不到合格候选节点。

**排查与修复**：
1. 在 `kdk workflow status <run_id>` 或 Dashboard **Workflows → 运行详情** 中查看逐节点淘汰原因。
2. 常见原因：
   - 目标节点缺少必需的宿主机二进制或字体（如 `ffmpeg`、`soffice`、`pdftoppm`、`font.cjk`）。
   - 所需角色在所有节点上均不可用（`Worker Ready = false`）。
   - 阶段定义了过窄的 `allowedNodes` 或过高的 `minMemoryGb`。
3. 在对应节点补齐工具并刷新能力快照，或放宽阶段的节点筛选条件。

### 3.7 远端 MCP / OAuth / Tailscale 连接失败

**现象**：ChatGPT / Claude / Gemini Web / Cursor 无法连接 Hub 远端 MCP 地址，或返回 `401 Unauthorized`。

**排查与修复**：
1. 确认远端 MCP 服务已启动且 HTTPS 入口可达（Cloudflare Tunnel 或 Tailscale Funnel，参见 [Cloudflare + Tailscale Hub 部署指南](./cloudflare-tailscale-hub.md)）。
2. 核对 OAuth `client_id` 与 `redirect_uri` 是否匹配；若授权码/Token 已过期请重新签发。
3. 查看 `~/.kestreldock/logs/` 中的审计日志，确认是 Token 过期、Scope 不足还是租户策略拦截。

---

## 4. 深入研发排查

如果需要根据具体错误码直接定位对应源码模块和设计不变量，请查阅 [研发设计总索引与排障定位表](../dev/README.md)。
