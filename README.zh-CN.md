<p align="center">
  <img src="./assets/kestreldock-icon.svg" alt="KestrelDock" width="88" height="88" />
</p>

<h1 align="center">KestrelDock</h1>

<p align="center">
  <a href="./README.md">English</a> | <strong>简体中文</strong>
</p>

> **Cloud-Steered, Local-Docked & Federated Multi-Agent Control Plane**  
> 云端主控规划 · 本地受控执行 · 跨网络远程网关 · 多算力节点联邦调度框架

[![CI](https://github.com/ShawnZhang82/KestrelDock/actions/workflows/ci.yml/badge.svg)](https://github.com/ShawnZhang82/KestrelDock/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ShawnZhang82/KestrelDock?color=blue)](https://github.com/ShawnZhang82/KestrelDock/releases)
[![Protocol](https://img.shields.io/badge/protocol-MCP%20stdio%20%2B%20Streamable%20HTTP-purple)](./docs/ARCHITECTURE.md#7-mcp-协议与任务状态机)
[![Node](https://img.shields.io/badge/node-%3E%3D22.5-brightgreen)](./package.json)

**KestrelDock (`kdk`)** 是一个面向工程落地的跨平台多 Agent 控制平面与 MCP 调度器，仅依赖 4 个轻量运行时包、零原生 C++ 编译依赖：

- **Kestrel（红隼）**：受云端主 Agent（Antigravity / Claude Code / Gemini CLI / Cursor / Kimi CLI / Claude Web / Gemini Web 等）指派、在明确权限与沙箱边界内执行具体子任务的本地或远端轻量 Worker。
- **Dock（坞站）**：统一控制平面与信任边界，同时提供本地 `stdio` MCP 与原生跨网络 **Streamable HTTP MCP 网关（`/mcp`、`/mcp/ro` + OAuth 2.1 + 多算力节点联邦）**，内置有界并发、Prefix Cache 亲和调度、OS 内核级沙箱隔离、Git Worktree 写隔离审批、SQLite WAL 持久化状态机、版本化分组角色体系、零依赖 Office OOXML 读写引擎、日常会话与项目双模式工作流及双语 Web 观测看板。

---

## 核心功能

### 1. 分组角色包体系（内置 6 大领域、17 个角色 + 用户自定义叠加）

所有角色的提示词（`SOUL.md`）、显式技能（`SKILL.md`）、工具白名单、沙箱策略与输出 JSON Schema 按领域分组管理于 `roles/<group>/<role>/`；用户可在 **`~/.kestreldock/roles/`** 中自由新增自定义分组与角色、或覆盖内置角色（升级不冲突、不污染源码），**云端主 Agent 不可越权修改**：

| 分组 (`group`) | 内置角色 | 执行器与能力路由 | 典型用途 |
| :--- | :--- | :--- | :--- |
| **`coding`**（编程开发） | `scout`、`reviewer`、`tester`、`writer` | `pi_worker`（未装 `pi` 自动降级 `generic_agent`）/ `hybrid_two_stage` + `coding_fast/deep` | 代码定位、Diff 安全审查、两段式单测归因（全绿 0 模型）、独立 Worktree 修复与人工审批合入 |
| **`office`**（日常办公） | `doc_assistant`、`sheet_analyst`、`slide_designer`、`slide_reviewer`、`gworkspace_assistant` | `generic_agent` + 纯 Node 零依赖 OOXML 引擎 + 本地 VLM + Google Workspace MCP | Word (`.docx`)、Excel (`.xlsx`/`.csv` 含真实公式)、PPT (`.pptx` 含演讲备注) 读写生成、幻灯片本地视觉审片、Google Docs / Slides / Sheets 协同 |
| **`general`**（通用与隐私） | `tool_runner`、`researcher`、`ui_inspector` | 0 模型确定性工具 / 纯净 Base / 本地 VLM (`local_only`) | 仓库快照、`rg` 搜索、`office_extract` 文档提取、本地 RAG 研究、敏感截图本地审查 |
| **`copywriting`**（文案编写） | `drafter`、`copy_editor` | `generic_agent` + 纯净 Base (`general_research`) | 文章、产品文案、发布说明初稿撰写、润色校对与结构优化 |
| **`data-analysis`**（数据分析） | `analyst` | `generic_agent` + `local_rag_retrieve` + 纯净 Base | 本地 CSV/TSV/JSON/日志数据探查、指标对比与异常洞察 |
| **`video`**（视频制作） | `storyboarder`、`frame_reviewer` | 纯净 Base + 本地 VLM (`vision_inspect`, `local_only`) | 视频分镜与口播脚本策划、关键帧与封面视觉审片 |

- 派发时既支持完整 ID（如 `coding/scout`、`office/slide_designer`），也支持无重名短名（如 `scout`、`slide_designer`）；
- 用户自定义角色省略 `result_schema` 时自动套用通用 [generic-report.json](./schemas/generic-report.json)，极简编写 `role.yaml` 与 `SOUL.md` 即可热加载生效。

### 2. 原生零依赖日常办公引擎（Word / Excel / PPT / Google Workspace）

无需额外安装 Python 或 Office 套件，基于 Node 内置 `node:zlib` 实现防 Zip-Bomb 限流的纯 TypeScript OOXML 引擎（[office-ooxml.ts](./dispatcher/adapters/office-ooxml.ts)）：

- **确定性提取（`office_extract` & `office_read`）**：自动解析 `.docx`（标题/段落/表格/批注）、`.xlsx`（多工作表/共享字符串/真实公式 `<f>`）、`.pptx`（按顺序解析标题/正文/表格/演讲者备注）及 `.csv`/`.tsv`，既可作为 `tool_runner` 零模型工具直接调用，也可作为 `office/*` 角色前置流水线；
- **标准 OOXML 二进制生成（`office_create_docx` / `office_create_xlsx` / `office_create_pptx`）**：严格受 `write_access` 策略管控，仅将产物写入 `runs/<run_id>/artifacts/` 并登记 SHA-256，产出文件兼容 Microsoft Office、WPS、LibreOffice、Apple iWork 以及 **Google Docs / Google Sheets / Google Slides** 直接导入；
- **云端协同与深度扩展**：内置 `google_workspace`、`google_drive`、`office_word`、`office_excel`、`office_ppt` 五大办公 MCP 预设，接入 OAuth 后即可直接在线读写 Google Docs / Slides / Sheets。

### 3. 原生跨网络远程 MCP 网关与多算力节点联邦

零第三方代理依赖，内置原生 **Streamable HTTP MCP 网关（`kdk serve`）** 与 **多算力节点联邦调度器**，让异地 IDE、网页端 AI（Gemini Web / Claude Web）与多台异构主机（Mac Apple Silicon + Linux NVIDIA GPU + 办公本）安全协同：

- **双端点 + 零管理后台泄漏**：暴露 `/mcp`（完整受控）、`/mcp/ro`（硬只读，隐藏并拦截 `isolated_worktree` 写角色）、`/health` 与 `/federation/info`；管理看板与 `/api/*` 严格返回 `404`，可直接置于 Cloudflare Tunnel、Tailscale Serve / Funnel、Caddy、Nginx 之后；
- **完整远程鉴权体系**（落盘 `~/.kestreldock/gateway.yaml`，`0600` 权限）：
  - 主 Bearer Token（`kdk token` 查看、`kdk token rotate` 原子轮换并吊销全部旧会话）；
  - **2 分钟一次性配对码 `XXXX-XXXX`**（`kdk pair [--read-only]`）；
  - **OAuth 2.1 PKCE (S256) + 动态客户端注册 + Refresh Token 轮换**（RFC 9728 / 8414 / 7591），同时支持持久化静态 Client ID / Secret（`kdk client create`）；
- **跨网络纵深安全防护**：
  - **强制目录白名单（`allowed_workspaces`）**：基于 `realpath` 防软链逃逸，硬拦截 `/etc`、`/proc`、`/sys`、`~/.ssh`、`~/.aws`、`~/.kestreldock` 等敏感路径；
  - **SSRF 与隐私域守卫**：硬阻断云元数据（`169.254.169.254` 等）、link-local 与公网明文 HTTP；`local_only` 角色仅允许路由至 `trust_zone: private_lan` 节点，严禁发往 `public_cloud` 节点；
  - **防环与跳数限制**：通过 `X-KestrelDock-Via` / `X-KestrelDock-Hop` 自动识别回环或超过 2 跳请求并返回 `HTTP 508 Loop Detected`；
- **透明多节点联邦调度**：
  - 注册多个远端 `kdk` 算力节点后，可通过 `target_node: "auto"` 按各节点实时 `pressure_level`（`normal/warn/critical`）、剩余并发槽位、队列长度与优先级自动负载均衡或 Thin-Hub 过载卸载，也可显式指定 `target_node: "<node_id>"`；
  - 远端任务自动封装为联邦 `run_id`（`node:<nodeId>::<remoteRunId>`），`get_task`、`wait_for_tasks`（支持混合同时等待本地+远端任务）、`get_artifact`、`cancel_task` 全部透明代理。

### 4. 标准 MCP 工具接口（10 个工具）

本地 `stdio`（`kdk mcp`）与跨网络 Streamable HTTP（`kdk serve` -> `/mcp`、`/mcp/ro`）提供完全一致的 10 个标准工具：

| MCP 工具 | 用途与关键特性 |
| :--- | :--- |
| **`list_roles`** | 按分组发现已启用的内置与用户自定义角色（只读端点自动过滤写角色） |
| **`list_nodes`** | 查看本机与全部联邦算力节点的实时健康、压力等级、并发槽位、能力与延迟 |
| **`manage_project`** | 管理托管项目与日常会话升级：支持 `list / get / create / attach / promote / archive / delete`（落盘 `~/.kestreldock/projects.yaml`） |
| **`dispatch_task`** | 派发单任务；支持 `project`（项目模式/日常会话）、`target_node`（`"local" \| "auto" \| "<node_id>"`）与 `wait_seconds`（0–25s 长轮询） |
| **`dispatch_batch`** | 批量派发多个子任务，统一做策略校验、有界并发或跨节点扇出调度 |
| **`wait_for_tasks`** | 事件驱动批量长轮询（`mode: "any" \| "all"`，`timeout_seconds <= 25`），原生支持本地 + 远端混合 `run_id` |
| **`get_task`** | 查询任务状态、队列位置、结构化 `result`、审计哈希、运行指标与产物清单（支持联邦 `run_id`） |
| **`list_tasks`** | 按 `batch_id`、`role` 或 `status` 筛选历史与运行中任务 |
| **`cancel_task`** | 取消排队任务或终止运行中的整个 Worker 进程组（PGID，支持联邦 `run_id`） |
| **`get_artifact`** | 按字节偏移分页读取产物（`report.md`、`patch.diff`、`office-extract.md`、`.docx/.xlsx/.pptx` 元信息、`worker.log` 等，支持联邦 `run_id`） |

### 5. 全局 MCP 服务池 & 可插拔外部 CLI Worker

- **全局 MCP 服务池（`~/.kestreldock/mcp_servers.yaml`）**：一次配置、多角色按最小权限白名单复用，支持 `stdio` 与 `streamable_http`、`${ENV_VAR}` 运行时密钥注入（不落盘明文）、每服务并发信号量与空闲连接回收。内置 **11 个开箱预设**：`google_workspace`、`google_drive`、`office_word`、`office_excel`、`office_ppt`、`context7`、`blender`、`remotion`、`google_flow`、`filesystem`、`fetch`。
- **可插拔外部 CLI Worker（`~/.kestreldock/workers.yaml`）**：除内置 `pi` 外，内置 **5 大外部智能体预设**（`claude_code`、`codex`、`kimi_code`、`hermes`、`gemini_cli`）并支持自定义 CLI；缺失 `pi` 或外部二进制时自动优雅降级至内置 `generic_agent`（带 workspace 安全工具集），并支持按需开启幂等角色的 `fallback_on_error`。

### 6. 调度、可靠性加固、四层抽象与双语 Web 看板

- **三明治流水线（Gather → Reason → Verify）与防幻觉加固**：确定性前置收集 → 本地模型聚焦短轮次推理 → 确定性范围检查/单测/Schema 校验（支持自由 Markdown → 严格 JSON 提取）。内置针对空报告、推理 Token 耗尽与虚构文件路径的加固校验（自动对照真实工作区与 Git Diff 锚定 `reviewer` / `tester` 路径与根因，并优化各角色 `max_turns`）。
- **缓存亲和与动态背压**：三段式冻结前缀（L1 角色冻结 / L2 仓库快照 / L3 动态任务）+ `(adapter, role, revision)` 亲和出队 + 老化防饥饿 + 内存/显存压力实时降档。
- **SQLite WAL 崩溃自愈 & OS 沙箱**：启动自动按 `PGID` 清理孤儿进程组并回收残留 worktree；macOS Seatbelt / Linux `bubblewrap` / Docker 隔离；`Writer` 独立 `git worktree`（APFS CoW / Reflink 秒级复用依赖）+ 人工审批合入。
- **四层跨平台抽象**：`InferenceBackend`（oMLX / vLLM / SGLang / llama.cpp / Ollama）、`Logical Capability`（`coding_fast` / `coding_deep` / `general_research` / `vision_inspect`）、`PlatformProvider`（macOS / Linux / Docker / Generic）、`WorkerAdapter`（`tool_worker` / `pi_worker` / `cli_worker` / `generic_agent` / `hybrid_two_stage`）。
- **动态版本感知**：`/health`、`/federation/info`、MCP 握手与 Web `/api/status` 统一动态读取 `package.json` 版本号。
- **本地双语 Web 观测审批看板（`kdk web`，默认 `127.0.0.1:8787`）**：零外部前端依赖，左侧导航栏布局，支持 **Auto / Light / Dark** 主题与 **中文 / EN** 切换，提供 **6 大视图**：
  - **Tasks Monitor（任务监控）**：SSE 实时流、Quick Dispatch 快速派发、Diff 审批与 Reviewer 复核、产物直下；
  - **Projects（项目目录）**：可视化新建托管项目、挂载已有工作区、编辑上下文与归档/删除；
  - **Nodes & Remote（算力节点与联邦）**：实时观测本机与远端节点健康状态、压力等级与联邦配置；
  - **Roles & Groups（角色与分组）**：可视化角色策略与 `SOUL.md` 管理；
  - **MCP Servers（MCP 服务池）**：全局 MCP 配置与一键连通性探测；
  - **Workers（外部智能体）**：外部 CLI Worker 预设与状态管理。

---

## 总体架构

```text
主交互入口：Antigravity / Claude Code / Gemini CLI / Cursor / Kimi CLI / Gemini Web / Claude Web
                     │                                           │
                     │ 本地 MCP (stdio: kdk mcp)                 │ 跨网络 HTTPS (Streamable HTTP: kdk serve)
                     │                                           │ OAuth 2.1 (2分钟配对码) / Bearer + /mcp & /mcp/ro
                     ▼                                           ▼
        ┌─────────────────────────────────────────────────────────────────────────┐
        │   KestrelDock 控制平面（SQLite WAL · 亲和调度 · 目录白名单 · 联邦路由）    │
        └──────────┬──────────────────┬──────────────────┬────────────────────────┘
                   │                  │                  │  跨节点联邦 (target_node=auto|<id>)
                   ▼                  ▼                  ▼  HTTPS / Tailscale + 508 防环
         Tool & Office Pool   Worker & VLM Pool   MCP Client Pool     ┌──────────────────────────┐
         (零模型确定性/OOXML)  (Pi/CLI/Generic)    (Google/Office/3D)  │ 远端 KestrelDock 算力节点 │
                   └──────────┬───────┘                               │ • Mac M5 Max (oMLX)      │
                              ▼                                       │ • Linux GPU (vLLM)       │
             可插拔本地推理引擎（oMLX / vLLM / SGLang / llama.cpp）     └──────────────────────────┘
```

---

## 安装指南

### 前置依赖

- **Node.js `>= 22.5`**（使用内置 `node:sqlite` 与 `node:zlib`，零原生编译依赖）
- **`git`** 与 **`rg`（ripgrep，可选）**
- **本地推理引擎**：Apple Silicon 上的 `oMLX`（默认 `http://127.0.0.1:8800/v1`）、Linux GPU 上的 `vLLM / SGLang`，或通用 `llama.cpp / Ollama`
- **`pi` CLI（可选）**：安装后编码角色优先运行于隔离 `pi` 进程；未安装时自动无缝降级为内置 `generic_agent`（带 workspace 安全工具集），开箱即用

### 方式一：从 GitHub Release 直接安装

```bash
npm i -g https://github.com/ShawnZhang82/KestrelDock/releases/download/v0.3.3/kestreldock-0.3.3.tgz
```

### 方式二：从源码安装（推荐，获取最新日常办公、项目管理与跨网联邦特性）

```bash
git clone https://github.com/ShawnZhang82/KestrelDock.git
cd KestrelDock
npm install
npm run build
npm link
```

验证安装：

```bash
kdk status
kdk group list
kdk roles
```

---

## 配置推理引擎与硬件 Profile

内置三套开箱即用的跨平台 Profile，位于 [dispatcher/config/profiles/](./dispatcher/config/profiles/)：

| Profile 名称 | 适用平台与引擎 | 说明 |
| :--- | :--- | :--- |
| `auto` *(默认)* | 自动识别当前设备硬件与操作系统 | Apple Silicon → `mac-m5max-128g-omlx`；Linux NVIDIA → `linux-nvidia-vllm`；其余 → `cross-platform-llamacpp` |
| `mac-m5max-128g-omlx` | macOS Apple Silicon + oMLX (`127.0.0.1:8800`) | Seatbelt 沙箱 + APFS CoW + `memory_pressure` |
| `linux-nvidia-vllm` | Linux + NVIDIA GPU + vLLM (`127.0.0.1:8000`) | `bubblewrap` 沙箱 + Reflink + `nvidia-smi` NVML |
| `cross-platform-llamacpp` | 通用跨平台 + llama.cpp (`127.0.0.1:8080`) | 通用工作区与资源监控 |

- **本机自定义覆盖**：在 `dispatcher/config/profiles/` 下创建 `<profile>.local.yaml`（已被 `.gitignore` 忽略）修改 `base_url`、`model_id`、`adapter` 或并发数；
- **环境变量/参数切换**：`KESTRELDOCK_PROFILE=<profile>` 或命令行 `--profile <profile>`。

---

## 接入主 Agent 客户端

### 本地一键接入（stdio，安全合并配置）

| 目标客户端 | 一行接入命令 | 写入位置 / 方式 |
| :--- | :--- | :--- |
| **Antigravity** | `kdk install antigravity` | 生成原生插件 `~/.gemini/config/plugins/kestreldock/`（含 MCP + Skill + Rule） |
| **Gemini CLI** | `kdk install gemini` | 安全合并至 `~/.gemini/settings.json` |
| **Claude Code** | `kdk install claude` | 安全合并至 `~/.claude.json` |
| **Cursor** | `kdk install cursor` | 安全合并至 `~/.cursor/mcp.json` |
| **Kimi CLI** | `kdk install kimi` | 安全合并至 `~/.kimi/mcp.json` |
| **通用全局 MCP** | `kdk install mcp` | 安全合并至 `~/.gemini/config/mcp_config.json` |

- 预演不落盘：`kdk install <target> --dry-run` · 安全卸载：`kdk uninstall <target>`

### 跨网络接入（Streamable HTTP + OAuth 2.1 / Bearer）

在算力机启动 `kdk serve` 并配合 Cloudflare Tunnel / Tailscale Serve / Funnel 或 Caddy / Nginx 暴露 HTTPS 后：
- **OAuth 2.1 动态注册 / 2 分钟配对码（Gemini Web / Claude Web / VS Code）**：填入 `https://<your-host>/mcp`（或只读 `https://<your-host>/mcp/ro`），在算力机执行 `kdk pair` 获取 2 分钟一次性配对码 `XXXX-XXXX` 完成浏览器授权；
- **OAuth Client ID + Client Secret（Gemini Web 静态客户端模式）**：执行 `kdk client create --name gemini-web` 生成持久化 `Client ID` 与 `Client Secret`（同时兼容 `authorization_code` 有/无 PKCE、`client_credentials`、`client_secret_basic`、`client_secret_post`）；
- **Bearer 客户端（Claude Code / Cursor / Gemini CLI / 另一台 `kdk`）**：添加请求头 `Authorization: Bearer <kdk token>` 即可直连。

> **多设备自动节点身份**：每台设备首次启动时自动根据本机硬件/OS 指纹生成唯一 `node_id`（`<hostname>-<6位指纹>`）并自动匹配硬件 Profile，即使将 `~/.kestreldock` 复制到另一台机器也会因设备指纹变化自动重生成，避免节点冲突。

---

## 跨网络网关与多算力节点联邦指南

> **推荐生产架构**：**Cloudflare Tunnel（唯一公网 HTTPS Hub 入口）+ Tailscale（私有 WireGuard 算力 Mesh 内网）**。完整网络架构图、DNS/Tunnel/Tailscale 步进部署、`systemd` 常驻配置与排障手册请参阅 **[docs/CLOUDFLARE_TAILSCALE_HUB.md](./docs/CLOUDFLARE_TAILSCALE_HUB.md)**。

```text
Gemini Web ──HTTPS──▶ Cloudflare Tunnel (kdkhub.example.com) ──▶ 云 VPS kdk-hub (唯一入口 · 零公网端口)
                                                                       │
                                                            Tailscale WireGuard 内网 (100.64.0.0/10)
                                                              ┌────────┴────────┐
                                                              ▼                 ▼
                                                     mac-m5 (Apple M5 Max)  gpu-vllm (Linux NVIDIA)
```

### 1. 启动 Hub 与算力节点远程网关

```bash
# 方式 A：唯一公网 Hub 节点（绑定 127.0.0.1:8790，由 Cloudflare Tunnel 暴露公网 HTTPS）
kdk serve \
  --host 127.0.0.1 \
  --port 8790 \
  --node-id kdk-hub \
  --allow-workspace /path/to/codeworks \
  --public-url https://kdkhub.example.com

# 方式 B：Tailscale 内网算力节点（仅绑定自身 Tailscale IP，零公网暴露，自动识别设备硬件与 Profile）
kdk serve \
  --host 100.97.160.99 \
  --port 8790 \
  --node-id mac-m5 \
  --allow-workspace /Users/yourname/workspace

# 凭据、OAuth Client 与配对管理
kdk client create --name gemini-web   # 生成持久化 OAuth Client ID + Client Secret（支持 --read-only）
kdk client list                       # 查看已创建的 OAuth 客户端
kdk client revoke <client_id>         # 吊销 OAuth 客户端及其全部会话
kdk pair                              # 生成 2 分钟一次性全权限配对码
kdk pair --read-only                  # 生成 2 分钟一次性只读配对码（硬禁止写角色）
kdk token                             # 查看主 Bearer Token
kdk token rotate                      # 原子轮换主 Token 并立即吊销全部已签发会话
```

### 2. 注册多台算力节点并联合调度

```bash
# 在 kdk-hub 上通过 Tailscale 内网注册异构算力节点（Token 支持 ${ENV_VAR} 占位符，不落盘明文）
kdk node add mac-m5   --url http://100.97.160.99:8790  --token '${MAC_M5_TOKEN}' --trust-zone private_lan --priority 10 --tags macos,omlx,vision
kdk node add gpu-vllm --url http://100.97.160.88:8790  --token '${GPU_TOKEN}'    --trust-zone private_lan --priority 20 --tags linux,nvidia,vllm
kdk node add nas-ro   --url http://100.97.160.77:8790  --token '${NAS_TOKEN}'    --trust-zone private_lan --readonly --workspace /volume1/docs

# 实时探测全部节点的在线状态、内存/显存压力、活跃槽位与延迟
kdk node list
kdk node test mac-m5

# 自动负载均衡与 Thin-Hub 自动卸载（Hub 无本地模型或高压满槽时自动透明路由至空闲算力节点）
kdk dispatch --role coding/scout --node auto --task "梳理核心模块依赖" --sync

# 显式指定算力节点（返回的 run_id 为 node:<id>::<run_id>，支持透明查询/拉取产物/取消）
kdk dispatch --role office/slide_designer --node mac-m5 --task "基于产品文档制作汇报 PPT" --sync
```

---

## CLI 常用命令速查

### 日常办公工作流（`office` 角色组）

```bash
# 零模型提取本地 Word / Excel / PPT / CSV 内容
kdk dispatch --role tool_runner --tool office_extract --paths report.docx,budget.xlsx,deck.pptx --task "提取办公文档" --sync

# Word / Excel / PPT 读写与产物生成（产物自动保存到 runs/<run_id>/artifacts/）
kdk dispatch --role office/doc_assistant        --task "整理会议纪要并生成正式 Word 报告" --paths notes.md --sync
kdk dispatch --role office/sheet_analyst        --task "分析季度销售表并输出带 SUM 公式的汇总 Excel" --paths sales.xlsx --sync
kdk dispatch --role office/slide_designer       --task "基于方案制作 8 页汇报 PPT 并附演讲备注" --paths spec.docx --sync
kdk dispatch --role office/slide_reviewer       --task "本地检查导出幻灯片截图的排版与可读性" --paths slide1.png --sync
kdk dispatch --role office/gworkspace_assistant --task "整理为 Google Docs / Slides 协作稿并导出可导入文件" --paths brief.md --sync
```

### 通用零模型工具箱 & 云端指导本地开发自定义工具（`tool_runner`）

即使节点未安装任何本地大模型（Thin-Hub 模式），云端主模型（如 Gemini Web）仍可通过 `tool_runner` 安全完成通用本地操作，甚至**现场编写、语法检查并注册新的可复用本地工具**（持久化在 `~/.kestreldock/tools/`）：

- **只读探索 & 环境感知**（`/mcp` 与 `/mcp/ro` 均可用）：`sys_info`（探测本机 OS/CPU/内存/磁盘及可用运行时）、`fs_list`、`fs_read`、`fs_find`、`repo_snapshot`、`rg_search`、`git_diff_bundle`、`local_rag_retrieve`、`office_extract`、`custom_tool_list`
- **零模型 OOXML 直出**：`office_create_pptx`、`office_create_docx`、`office_create_xlsx`
- **受控写入 & 终端执行**（仅全权限 `/mcp`，自动受 `allowed_workspaces` 与高危命令拦截保护，`/mcp/ro` 硬禁止）：`fs_write`、`fs_edit`、`fs_mkdir`、`shell_exec`
- **云端指导本地自扩展工具**：`custom_tool_create`（支持 `node`/`python`/`bash`，自动执行语法校验）、`custom_tool_run`（通过 `$KDK_TOOL_ARGS` / `stdin` 传参，脚本写入 `$KDK_ARTIFACTS_DIR` 的任意文件自动登记为可下载产物）、`custom_tool_delete`（CLI 可用 `kdk tool list|show|remove` 管理）

### 统一数据、日常会话与项目双模式目录（`~/.kestreldock/`）

KestrelDock 将工作流明确分为 **日常会话（Daily Session）** 与 **项目（Project）** 两类，所有配置与默认数据统一保存在 **`~/.kestreldock/`**：

- **日常会话模式**（默认，`dispatch_task` 不传 `project`）：
  - `~/.kestreldock/outputs/YYYY-MM-DD/<run_id>_<文件名>`：临时任务产出物（`.pptx` / `.docx` / `.xlsx` / `.svg` / `.md` / `.log` 等）按日期归档；
  - `~/.kestreldock/conversations/YYYY-MM-DD/<run_id>.md`：单次对话/任务摘要与产出物路径记录；
- **项目模式**（通过 MCP `manage_project` 或 CLI `kdk project` 创建/绑定，并在 `dispatch_task` 中传 `project: "<id>"`）：
  - **自动新建项目**：默认创建在 **`~/.kestreldock/projects/<project_id>/`**（也可指定自定义目录路径）；
  - **绑定已有目录**：将任意在白名单内的已有项目目录（本地或远端算力节点如 `mac-m5`）登记到 `~/.kestreldock/projects.yaml`；
  - **项目内沉淀**：交付物自动落入 `<project_dir>/outputs/`，项目会话记录存入 `<project_dir>/.kdk/conversations/`，并自动维护共享上下文 `<project_dir>/.kdk/PROJECT.md`（跨 Gemini / ChatGPT / Claude 无缝续接同一项目），还支持将日常会话一键升级为项目（`promote`）；
- **全局审计与配置**：`~/.kestreldock/runs/`、`tools/`、`roles/`、`gateway.yaml`、`nodes.yaml`、`projects.yaml`；
- 常用命令：`kdk outputs` · `kdk project list | add | create | attach | show | edit | promote | archive | unarchive | delete`（也可在 `kdk web` 的 **「项目目录 / Projects」** 页面可视化新增、挂载、编辑与删除）。

### 编程开发与受控审批流（`coding` & `general` 角色组）

```bash
# 确定性工具 & 只读探索/审查 & 两段式测试 & 本地多模态检查
kdk dispatch --role tool_runner  --tool repo_snapshot --task "Snapshot repo" --sync
kdk dispatch --role tool_runner  --tool rg_search --pattern PolicyViolationError --task "Search error class" --sync
kdk dispatch --role scout        --task "Locate policy validation entry points" --paths dispatcher/core --sync
kdk dispatch --role reviewer     --task "Audit recent changes" --sync
kdk dispatch --role tester       --task "Run project unit tests" --sync
kdk dispatch --role researcher   --task "Summarize four-layer abstraction" --paths docs/ARCHITECTURE.md --sync
kdk dispatch --role ui_inspector --task "Check layout issues" --paths screenshots/error.png --sync

# 受控 Writer 隔离修改与人工审批合入
kdk dispatch --role writer --task "Fix bug in src/foo.ts" --paths src/foo.ts --sync
kdk diff <run_id>                    # 预览 patch.diff 与改动文件
kdk review-patch <run_id>            # 派发 Reviewer 对隔离 worktree 交叉复核
kdk approve <run_id> --note "LGTM"   # 预演无冲突后合入主工作区并清理 worktree
kdk reject <run_id> --note "Discard" # 拒绝并销毁隔离 worktree（主工作区零触碰）
```

### 角色组、MCP 服务池、外部 Worker 与运维

```bash
# 角色与分组维护（保存于 ~/.kestreldock/roles/，不影响源码）
kdk group list
kdk roles --group office
kdk group create marketing --title "市场营销" --description "活动策划与推广"
kdk role create marketing/campaign_planner --adapter generic_agent --capability general_research --description "规划推广活动"
kdk role validate

# 全局 MCP 服务池（一次配置，多角色按白名单复用）
kdk mcp-server presets
kdk mcp-server add google_workspace --preset google_workspace
kdk mcp-server add office_excel --preset office_excel
kdk mcp-server add blender --preset blender
kdk mcp-server test google_workspace
kdk role create video/blender_artist --mcp blender:get_scene_info,get_viewport_screenshot --description "Blender 3D 助手"

# 外部 CLI Worker 管理（Claude Code / Codex / Kimi Code / Hermes / Gemini CLI）
kdk worker presets
kdk worker add claude_code --preset claude_code
kdk worker test claude_code
kdk role create coding/claude_architect --worker claude_code --data-policy cloud_allowed --description "Claude Code 架构专家"

# 任务追踪、Web 看板与硬件性能标定
kdk tasks --limit 20
kdk logs <run_id> -f
kdk cancel <run_id>
kdk web --port 8787
kdk benchmark --suite all --concurrency 1,2,4
```

---

## 开发、测试与自动发布

```bash
# 离线全量单元测试（覆盖策略防覆盖、SQLite WAL、崩溃自愈、并发背压、沙箱、Tester、Writer 审批、Office OOXML、远程 OAuth 2.1、多节点联邦与 Reviewer 防幻觉加固）
npm test

# 真机端到端冒烟测试（需本地 oMLX 在线）
npm run test:live

# 启用本地 pre-commit 钩子（每次 commit 自动执行 typecheck + build）
npm run hooks:install

# 一键校验并提交推送（typecheck -> npm test -> npm pack --dry-run -> commit -> push）
npm run ship -- "feat: your change summary"

# 一键升版打 Tag 并触发 GitHub Release 自动编译打包发布（生成 .tgz 与 SHA256SUMS.txt）
npm run release -- patch   # 可选 patch | minor | major | 0.3.4；支持 --dry-run 预演
```

---

## 相关文档

- **[docs/CLOUDFLARE_TAILSCALE_HUB.md](./docs/CLOUDFLARE_TAILSCALE_HUB.md)** — Cloudflare Tunnel（唯一公网 Hub 入口）+ Tailscale（私有算力 Mesh）网络架构与完整部署指南
- **[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)** — KestrelDock 完整架构设计方案 v3.0
- **[docs/PHASE0_BASELINE.md](./docs/PHASE0_BASELINE.md)** — Mac M5 Max 128GB + oMLX (`Qwen4-35B-A3B`) 实机基准标定数据
- **[docs/AGENT_SKILL.md](./docs/AGENT_SKILL.md)** — 主 Agent 协同调度 Skill（多客户端单一事实源）
