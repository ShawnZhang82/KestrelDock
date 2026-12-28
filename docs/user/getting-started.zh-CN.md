# KestrelDock — 快速开始（Getting Started）

[English](./getting-started.md) | [简体中文](./getting-started.zh-CN.md)

KestrelDock 是一个 Cloud-Steered、Local-Docked 的跨节点多 Agent 控制平面（MCP Dispatcher）。

- 包名：`kestreldock`
- 二进制：`kdk` 与 `kestreldock`（指向同一 CLI 入口）
- 当前版本：见 [`package.json`](../../package.json) 和 [GitHub Releases](https://github.com/ShawnZhang82/KestrelDock/releases)
- 运行时依赖：5 个
- Node.js 要求：**>= 22.5.0**（依赖内置 `node:sqlite`）

本文覆盖四个按需执行的步骤，请区分各自用途：

1. **安装 CLI** — 在 Linux、macOS 或 Windows 上安装 `kdk` / `kestreldock`。
2. **接入本地 MCP 客户端** — 通过 `kdk install mcp` 将本地 stdio MCP 客户端（如 Antigravity、Gemini CLI、Claude、Cursor、Kimi）接入 KestrelDock。
3. **启动 Web Dashboard** — 用 `kdk web` 打开本地控制平面 v2 看板（`http://127.0.0.1:8787`）。
4. **运行远程网关与多节点联邦（可选）** — 启动 `kdk serve`（`127.0.0.1:8790`）承接远程 MCP 客户端或加入多节点集群。

## 环境前置

- **一键自动安装（推荐）：** 无需预先手动安装 Node.js，脚本会自动检测并补齐 Node.js 22+（`>= 22.5.0` 且支持 `node:sqlite`）。
- **手动 / 源码安装：** Node.js **>= 22.5.0**（用 `node -v` 检查）、npm，以及 Git（仅源码构建时需要）。
- 一个本地 stdio MCP 客户端（如需执行步骤 2）。

## 步骤 1 — 安装 CLI

### 方式 A：一键自动安装（推荐）

官方安装脚本会自动识别操作系统与 CPU 架构、检查或补齐 Node.js 22+、动态解析 GitHub 最新 Release（`kestreldock-v<TAG>-universal.tar.gz`）、强制校验 SHA-256 并拒绝软链/重解析点，默认安装到托管发布目录（`releases/<TAG>` + 原子 `active-release.json` + Watchdog 启动器）并生成 `kdk` / `kestreldock` 垫片（无需 `sudo` 或管理员权限）。

**Linux / macOS**（默认 `~/.local/share/kestreldock`）：

```bash
curl -fsSL https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.sh | bash
```

**Windows（PowerShell 5.1 / 7+）**（默认 `%LOCALAPPDATA%\KestrelDock`）：

```powershell
irm https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.ps1 | iex
```

常用参数与环境变量：

- 同时注册并启动托管后台网关服务（默认不监听 `8790` 端口）：`--install-service`（bash）/ `-InstallService`（PowerShell）
- 仅演练检测不改动系统：`--dry-run`（bash）/ `-DryRun`（PowerShell）
- 锁定指定版本：`--version vX.Y.Z` / `-Version vX.Y.Z`
- 自定义托管根目录或离线目录：`--install-root <dir>` / `--from-dir <dir>`（bash）、`-InstallRoot <dir>` / `-FromDir <dir>`（PowerShell）
- 强制重装或回退旧版全局 npm：`--force` / `--legacy-global`（bash）、`-Force` / `-LegacyGlobal`（PowerShell）
- 安装后自动重启活跃服务：`--restart` / `-Restart`
- 国内网络镜像加速：设置 `KDK_GH_PROXY`（例如 `KDK_GH_PROXY=https://ghfast.top/`）

> **后台服务提示：** Linux / macOS 可使用 `scripts/linux/install-service.sh`（支持 `install | migrate-managed | start | stop | status | uninstall`，覆盖 `systemd --user`、`--system` 与 macOS `LaunchAgents`）；Windows 可使用 `scripts/windows/install-service.ps1`（现已默认使用 `%LOCALAPPDATA%\KestrelDock` 托管 Watchdog 布局）。如果需要运行包含 `.sh` 脚本的自定义工具或工作流（例如 `topic-to-narrated-video`），建议在 **WSL2（Ubuntu）** 中直接使用 `install.sh`，可获得完整的 Linux 能力对齐。

### 方式 B：通过 GitHub Release 直接 npm 安装

如果本机已安装 Node.js 22.5+，可直接从 [GitHub Releases](https://github.com/ShawnZhang82/KestrelDock/releases) 安装预编译包：

```bash
npm install -g https://github.com/ShawnZhang82/KestrelDock/releases/download/vX.Y.Z/kestreldock-X.Y.Z.tgz
```

将 `vX.Y.Z` 和 `X.Y.Z` 替换为所选 Release 的标签和版本号。

### 方式 C：源码安装

```bash
git clone https://github.com/ShawnZhang82/KestrelDock.git
cd KestrelDock
npm install
npm run build
npm install -g . --omit=dev
```

## 步骤 2 — 接入本地 MCP 客户端（stdio）

`kdk install mcp` 会把 KestrelDock 注册为本地 stdio MCP Server 并写入客户端配置。支持目标包括 `antigravity`、`gemini`、`claude`、`cursor`、`kimi`、`kimi-code` 和 `mcp`：

```bash
# 先预览目标配置文件，不写入磁盘
kdk install mcp --dry-run

# 写入本地 stdio MCP 接线
kdk install mcp
```

此步骤只修改客户端配置，不会监听任何网络端口。

## 步骤 3 — 启动 Web Dashboard 控制平面 v2

启动仅监听本机回环的 Web 看板，可视化管理角色、Worker、模型后端、工作流与集群节点：

```bash
kdk web
```

- 默认访问地址：`http://127.0.0.1:8787`
- 核心功能视图（6 个一级工作区）：
  - **对话** — 与通用助手 `general-assistant` 日常对话（涉及 KDK 运维问题时通用助手会在同一会话自动请运维管家 `ops-assistant` 接手回复，也可直接选择运维管家）。
  - **智能体与团队** — 分层管理日常助手层、子 Agent 层、Role 蓝图层（7 个领域分组、19 个内置角色）与团队、定时任务、版本治理。
  - **模型与设置** — 模型池与 Key 池、外部 CLI/ACP Worker（Claude Code、Codex、Kimi、Hermes、Gemini CLI 等；`pi_worker` 非默认必装组件，按需安装后再启用）及 MCP 服务配置。
  - **工作流** — 工作流选项卡与 Studio 编辑器管理版本化 DAG 工作流、审批运行，支持脱敏 `.kdkwf` Bundle 导入导出。
  - **任务与工作** — 分页任务/会话表格（默认每页 10 条）、任务 Diff 审批与会话安全删除，项目选项卡。
  - **节点与运维** — 星型 Hub 节点切换器、三层健康矩阵与熔断遥测、Hub 缓存/签名 URL 托管升级与同步。

## 步骤 4 — 运行远程 HTTP 网关与多节点联邦（可选）

启动原生 Streamable HTTP MCP 网关（`/mcp` 与 `/mcp/ro`）：

```bash
kdk serve
```

- 默认绑定地址：`127.0.0.1`
- 默认端口：`8790`
- 健康检查：`http://127.0.0.1:8790/health`

如需对外安全暴露或组建星型多节点联邦集群：

```bash
# 生成 2 分钟一次性配对码（用于 OAuth 2.1 / 远程客户端登录）
kdk pair

# 在 Hub 上注册一台远端算力节点
kdk node add mac-m5 --url http://100.x.y.z:8790 --token <remote-token> --allow-private-http

# 校验全网节点在线状态与版本一致性
kdk fleet verify
```

在将 `kdk serve` 暴露到非回环网络前，请先阅读 [MULTI_NODE_FEDERATION.zh-CN.md](./multi-node-federation.zh-CN.md) 与 [CLOUDFLARE_TAILSCALE_HUB.md](./cloudflare-tailscale-hub.md)。

## 最小验证

```bash
# 1. 确认 kdk 可用，并检查本地调度器、硬件画像与 Worker 状态
kdk status

# 2. 查看内置领域角色分组（7 组 19 角色）与外部 CLI Worker 预设
kdk roles
kdk worker presets

# 3. 验证网关健康接口（需先启动 kdk serve）
curl -fsS http://127.0.0.1:8790/health

# 4. 执行只读运维与工作流检查
kdk hygiene --dry-run
kdk workflow list
```

## 认证概览

- **Gateway master credential** — 持久化在 `~/.kestreldock/gateway.yaml` 的主 Bearer 凭据（`kdk token show | rotate`）。
- **OAuth 2.1 与配对码** — 通过 2 分钟一次性配对码完成交互式授权（`kdk pair [--read-only]`）。
- **Client ID / Secret** — 为云端/Web MCP 客户端签发持久化 OAuth 凭据（`kdk client create | list | revoke`）。
- **只读隔离端点** — `/mcp/ro` 将客户端限制为只读操作，阻止写角色与变更类任务。

完整凭据与网络策略见 [CONFIGURATION.zh-CN.md](./configuration.zh-CN.md) 与 [CLOUDFLARE_TAILSCALE_HUB.md](./cloudflare-tailscale-hub.md)。

## 常见问题（FAQ）

**`kdk: command not found`（Linux / macOS）**
托管 CLI shim 所在目录尚未加入 `PATH`。默认目录为 `$HOME/.local/bin`，请写入 Shell 配置文件后重开终端。对于旧版全局 npm 安装，则执行 `npm prefix -g` 并确保 `<prefix>/bin` 已加入 `PATH`。

**Windows PowerShell 阻止运行 `kdk`**
如果提示“无法加载文件 `kdk.ps1`，因为在此系统上禁止运行脚本”，在 PowerShell 中执行一次：

```powershell
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
```

**Node.js 版本过低或缺少 `node:sqlite`**
KestrelDock 需要 Node.js **>= 22.5.0**。用 `node -v` 检查，并通过一键安装脚本、`brew install node@22`、`nvm install 22` 或 `winget install OpenJS.NodeJS.LTS` 升级。

**端口 8790 或 8787 被占用**
默认网关（`8790`）或看板（`8787`）端口已被占用。可通过 `--port <num>` 指定端口，或排查占用进程（macOS/Linux：`lsof -i :8790`，Windows：`netstat -ano | findstr 8790`）。

**MCP 客户端看不到 KestrelDock 工具**
重新运行 `kdk install mcp`，然后完全重启 MCP 客户端以重新加载配置。

**其他机器访问不到 Gateway**
`kdk serve` 默认仅绑定 `127.0.0.1`。请配合 Tailscale、Cloudflare Tunnel 或 HTTPS 反向代理使用，详见 [CLOUDFLARE_TAILSCALE_HUB.md](./cloudflare-tailscale-hub.md)。

## 下一步

- 完整命令参考：[CLI_REFERENCE.zh-CN.md](./cli-reference.zh-CN.md)
- 配置与凭据说明：[CONFIGURATION.zh-CN.md](./configuration.zh-CN.md)
- 多节点联邦：[MULTI_NODE_FEDERATION.zh-CN.md](./multi-node-federation.zh-CN.md)
- 系统升级与恢复：[UPGRADE_MANAGEMENT.zh-CN.md](./upgrade-management.zh-CN.md)
- Agent 工作流与便携包：[AGENT_WORKFLOWS.md](../dev/workflow-platform-design.md)
- 数据资产与生命周期：[DATA_ASSETS.md](../dev/observability-assets-and-lifecycle.md) · [LIFECYCLE.md](../dev/observability-assets-and-lifecycle.md)
- 系统架构：[ARCHITECTURE.md](../dev/architecture.md)
- 开发与发布流程：[DEVELOPMENT.zh-CN.md](../dev/development.zh-CN.md)
- 文档总目录：[README.md](../README.md)
