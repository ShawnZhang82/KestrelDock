# KestrelDock — 快速开始（Getting Started）

KestrelDock 是一个 Cloud-Steered、Local-Docked 的多 Agent 控制平面（MCP Dispatcher）。

- 包名：`kestreldock`
- 二进制：`kdk` 与 `kestreldock`（指向同一 CLI 入口）
- 版本：`0.4.7`
- 运行时依赖：5 个
- Node.js 要求：**>= 22.5.0**

本文覆盖三个彼此独立的步骤，请勿混淆：

1. **安装 CLI** — 把 `kdk` / `kestreldock` 命令装到本机。
2. **接入 MCP 客户端** — 通过 `kdk install mcp` 把本地 stdio MCP 客户端（如编辑器或 Agent 宿主）接入 KestrelDock。
3. **运行 Hub** — 用 `kdk serve` 启动 remote HTTP gateway（默认 `127.0.0.1:8790`）。

## 环境前置

- Node.js **>= 22.5.0**（用 `node --version` 检查）。
- npm（随 Node.js 一起安装）。
- Git（仅源码安装方式需要）。
- 一个本地 stdio MCP 客户端（如需执行步骤 2）。

## 步骤 1 — 安装 CLI

### 方式 A：使用 v0.4.8 Release tarball 安装

从 v0.4.8 Release 下载发布产物 `kestreldock-0.4.8.tgz`，然后用本地 tarball 路径全局安装：

```bash
npm install -g ./kestreldock-0.4.8.tgz
```

> 说明：本包以 Release tarball 形式分发，**并未发布到 npm registry**，因此请从本地 tarball 路径（或源码，见方式 B）安装。

### 方式 B：源码安装

```bash
git clone <repository-url> kestreldock
cd kestreldock
npm install
npm run build
npm link
```

`npm link` 会把 `kdk` 和 `kestreldock` 两个命令加入 `PATH`。

## 步骤 2 — 接入 MCP 客户端（local stdio）

`kdk install mcp` 会把 KestrelDock 注册为本地 stdio MCP server，写入 MCP 客户端配置。每个客户端/机器执行一次即可：

```bash
kdk install mcp
```

此步骤只处理客户端侧的 MCP 接线，不会启动任何网络监听。

## 步骤 3 — 运行 Hub（remote HTTP gateway）

启动 remote HTTP gateway：

```bash
kdk serve
```

- 默认绑定地址：`127.0.0.1`
- 默认端口：`8790`
- 本机访问地址：`http://127.0.0.1:8790`

远程/边缘部署（Cloudflare Tunnel、Tailscale）参见 [CLOUDFLARE_TAILSCALE_HUB.md](CLOUDFLARE_TAILSCALE_HUB.md)。

## 最小验证

```bash
# 1. CLI 已安装并能输出版本
kdk --version

# 2. 本地 dispatcher 初始状态检查
kdk status

# 3. MCP 客户端接线已写入
kdk install mcp

# 4. Gateway 在默认地址上响应
kdk serve &
curl -fsS http://127.0.0.1:8790/health
```

安装后推荐先跑 `kdk status` 做初始检查：它会校验本地 dispatcher 配置并报告当前运行状态。

## 认证概览

认证机制在配置与 Hub 文档中详述，包括：

- **Gateway master credential** — 用于本地/远程 HTTP gateway。
- **OAuth 2.1** — 客户端授权流程。
- **Pairing code** — 用于配对新节点/客户端。
- **Client ID / Secret** — 用于已注册的 OAuth 客户端。

Hub 网络与凭据处理见 [CLOUDFLARE_TAILSCALE_HUB.md](CLOUDFLARE_TAILSCALE_HUB.md)，完整配置细节见计划中的 [CONFIGURATION.zh-CN.md](CONFIGURATION.zh-CN.md)。

## 常见问题（FAQ）

**`kdk: command not found`**
全局 bin 目录不在 `PATH` 中。重新执行 `npm install -g ./kestreldock-0.4.8.tgz`（或在源码目录 `npm link`），并用 `npm bin -g` / `npm prefix -g` 检查路径。

**Node 版本报错（`engines` 不匹配）**
KestrelDock 要求 Node.js >= 22.5.0。运行 `node --version` 检查，必要时升级（如 `nvm install 22`）。

**端口 8790 被占用**
默认 gateway 端口被其他进程占用。停掉占用进程，或先检查监听情况（macOS/Linux 上 `lsof -i :8790`）再重新 `kdk serve`。

**MCP 客户端看不到 KestrelDock 工具**
重新执行 `kdk install mcp`，然后重启 MCP 客户端以重新加载 server 配置。

**其他机器访问不到 Gateway**
默认绑定 `127.0.0.1`，仅回环可达。请使用隧道/组网（见 [CLOUDFLARE_TAILSCALE_HUB.md](CLOUDFLARE_TAILSCALE_HUB.md)），或按计划中的 [CONFIGURATION.zh-CN.md](CONFIGURATION.zh-CN.md) 调整 gateway 绑定。

## 下一步

- 完整命令参考：[CLI_REFERENCE.zh-CN.md](CLI_REFERENCE.zh-CN.md) *(计划中)*
- 配置详情：[CONFIGURATION.zh-CN.md](CONFIGURATION.zh-CN.md) *(计划中)*
- 多节点联邦：[MULTI_NODE_FEDERATION.zh-CN.md](MULTI_NODE_FEDERATION.zh-CN.md) *(计划中)*
- 开发流程：[DEVELOPMENT.zh-CN.md](DEVELOPMENT.zh-CN.md) *(计划中)*
- 架构：[ARCHITECTURE.md](ARCHITECTURE.md)
- 文档索引：[README.md](README.md)
