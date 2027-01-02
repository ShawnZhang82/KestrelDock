# KestrelDock — 5 分钟快速开始（Getting Started）

[English](./getting-started.md) | [简体中文](./getting-started.zh-CN.md) · [← 文档总索引](../README.md)

本手册按**使用目的**拆成 3 条独立路径——**你只需要看自己对应的那一条，5 分钟内即可跑通！**

- **路径 A（新手最推荐）**：用 Web Dashboard 当个人 AI 助手与本地项目工作台（支持流式对话、安全改文件与一键回滚）。
- **路径 B**：给 Claude / Cursor / Antigravity / Gemini / Kimi 等云端 AI 接入 KestrelDock 本地安全执行工具（MCP）。
- **路径 C（进阶）**：把多台电脑或 VPS 组成跨网联邦集群，统一巡检与远程运维。

---

## 第 0 步：安装 KestrelDock（所有路径通用）

### 方式 A：一键自动安装（推荐，无需预先装 Node.js）

脚本会自动检测操作系统与架构、补齐 Node.js 22+（需 `>= 22.5.0`）、校验 SHA-256 并生成 `kdk` / `kestreldock` 命令，无需 `sudo` 或管理员权限：

**Linux / macOS**（默认安装在 `~/.local/share/kestreldock`）：

```bash
curl -fsSL https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.sh | bash
```

**Windows（PowerShell 5.1 / 7+）**（默认安装在 `%LOCALAPPDATA%\KestrelDock`）：

```powershell
irm https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.ps1 | iex
```

> **常用安装参数**：
> - 国内网络加速：设置 `KDK_GH_PROXY=https://ghfast.top/`
> - 同时安装后台网关服务（仅路径 C 需要，默认不监听 `8790`）：`--install-service` / `-InstallService`
> - 指定版本 / 离线目录 / 仅演练：`--version vX.Y.Z`、`--from-dir <dir>`、`--dry-run`

### 方式 B：已有 Node.js 22.5+ 时直接 npm / 源码安装

```bash
# 从 GitHub Releases 安装预编译包
npm install -g https://github.com/ShawnZhang82/KestrelDock/releases/download/vX.Y.Z/kestreldock-X.Y.Z.tgz

# 或从源码构建安装
git clone https://github.com/ShawnZhang82/KestrelDock.git && cd KestrelDock
npm install && npm run build && npm install -g . --omit=dev
```

---

## 路径 A：个人 AI 工作台（Web Dashboard，60 秒开聊）

### 1. 启动并自动打开看板

```bash
kdk web --open
```

浏览器会自动打开 `http://127.0.0.1:8787`（默认仅监听本机回环地址，安全无外网暴露）。

### 2. 1 分钟接通你的第一个大模型（二选一）

首次进入时，如果本机尚未接通可用模型，页面会自动弹出 **「3 步快速配置向导」**：

- **最快方式 — 云端 API**：选 DeepSeek / OpenAI / Google Gemini / OpenRouter / NVIDIA NIM / Groq（或任意 OpenAI 兼容接口）→ 粘贴 **1 个 API Key** → 点击 **「⚡ 测试连接并一键启用」**。系统会自动测通、挑选推荐模型并绑定默认槽位。
- **免费隐私 — 本地模型**：如果你本机已经运行着 **Ollama (`11434`)**、**oMLX (`8800`)**、**LM Studio (`1234`)**、**llama.cpp (`8080`)** 或 **vLLM (`8000`)**，向导会自动扫描并在顶部给出绿色 **「一键接入」** 按钮！
- **更喜欢命令行？** 也可以在终端直接运行：
  ```bash
  kdk setup
  ```

### 3. 直接开始用（30 秒掌握核心玩法）

- **直接开聊**：默认选中「通用助手」，点击推荐开场卡或直接输入问题，享受逐字流式 Markdown 回复。
- **挂载本地项目（输入 `#`）**：关联本地代码库或文档文件夹后，助手可以直接阅读与编辑，每次修改都会自动生成统一 Diff（`changes.diff`），在右侧预览抽屉可**一键安全回滚**。
- **30 秒界面导览与概念速查**：随时点击右上角 **`? 引导`** 按钮，可重开配置向导、启动聚光灯页面导览或查看「助手 / 群聊 / 项目 / 工作流」速查卡。
- **按需展开专业模式**：默认界面为清爽的 **简洁模式**；随时可在右上角一键切换到 **专业模式** 查看多节点运维、任务审计、外部 CLI Worker 与角色蓝图。

---

## 路径 B：接入本地 MCP 客户端（Claude / Cursor / Antigravity / Gemini / Kimi）

只需一行命令，把 KestrelDock 注册为本地 stdio MCP Server（不开放任何网络端口）：

```bash
# 先预览将写入哪些配置文件
kdk install mcp --dry-run

# 正式写入接线
kdk install mcp
```

执行完成后**重启你的 AI 客户端**，即可直接调度 KestrelDock 的本地沙箱、文件检索、代码审阅、工作流与远程运维工具。

---

## 路径 C：远程 HTTP 网关与多节点联邦（可选）

如果需要远程连接 MCP 客户端，或把多台 macOS / Linux / Windows / VPS 机器连成一个集群：

```bash
# 启动 Streamable HTTP MCP 网关（默认 127.0.0.1:8790）
kdk serve

# 生成 2 分钟一次性配对码（供远程客户端或节点登录）
kdk pair

# 在 Hub 上注册一台远端节点
kdk node add mac-m5 --url http://100.x.y.z:8790 --token <remote-token> --allow-private-http

# 检查全网在线状态与版本一致性
kdk fleet verify
```

> 对外暴露或组建跨网集群前，请阅读 [多节点联邦部署](./multi-node-federation.zh-CN.md) 与 [Cloudflare + Tailscale 公网 Hub 实战](./cloudflare-tailscale-hub.md)。

---

## 一键体检与常见排障

装完或遇到问题时，第一时间跑一次体检命令：

```bash
kdk doctor
```

它会自动检查 Node.js 版本、数据目录权限、模型**真实连通性**（自动识别未启动的默认占位端口）、本机 `git`/`rg` 工具、常用端口状态与 MCP 客户端接线，并直接给出可复制的修复命令。

### 高频 FAQ

- **`kdk: command not found`（Linux / macOS）**：把 `$HOME/.local/bin` 加入 Shell 配置文件（如 `~/.bashrc` 或 `~/.zshrc`）并重开终端。
- **Windows PowerShell 禁止执行 `kdk.ps1`**：运行一次 `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`。
- **发消息提示连接 `127.0.0.1:8080` 失败**：说明当前还停留在未启动的默认本机占位配置；点击报错卡片上的 **「⚡ 打开 1 步配置向导」** 或终端运行 `kdk setup` 接入云端 Key / 本地 Ollama 即可。
- **端口 `8787` 或 `8790` 被占用**：通过 `kdk web --port 8788` 或 `kdk serve --port 8791` 换端口即可。

---

## 下一步阅读

- [Web Dashboard 使用指南](./dashboard-guide.zh-CN.md) — 简洁/专业双模式、实时流式对话、安全回滚与六大工作区详解
- [模型后端与外部 Worker 指南](./models-and-workers.zh-CN.md) — 多 Key 池、本地推理与 Claude Code / Codex / Kimi 外部 Worker
- [角色与工作流实战手册](./roles-and-workflows.zh-CN.md) — 内置角色、自定义助手、Agent 群聊与 DAG 工作流
- [多节点联邦部署](./multi-node-federation.zh-CN.md) · [系统升级与发布管理](./upgrade-management.zh-CN.md)
- [CLI 命令参考](./cli-reference.zh-CN.md) · [配置说明](./configuration.zh-CN.md) · [故障排查手册](./troubleshooting.zh-CN.md)
