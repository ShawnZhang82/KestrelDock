# KestrelDock

> **Cloud-Steered, Local-Docked Multi-Agent Control Plane**  
> 云端主控规划 · 本地受控执行 · 跨平台可插拔推理与多 Agent 调度框架

[![CI](https://github.com/ShawnZhang82/KestrelDock/actions/workflows/ci.yml/badge.svg)](https://github.com/ShawnZhang82/KestrelDock/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ShawnZhang82/KestrelDock?color=blue)](https://github.com/ShawnZhang82/KestrelDock/releases)
[![Protocol](https://img.shields.io/badge/protocol-MCP-purple)](./docs/ARCHITECTURE.md#7-mcp-协议与任务状态机)
[![Node](https://img.shields.io/badge/node-%3E%3D22.5-brightgreen)](./package.json)

**KestrelDock** 是一个面向工程落地的本地多 Agent 控制平面与 MCP 调度器：

- **Kestrel（红隼）**：受云端主 Agent（Antigravity / Claude Code / Gemini CLI / Cursor / Kimi CLI 等）指派、在明确权限与沙箱边界内执行具体子任务的本地轻量 Worker。
- **Dock（坞站）**：本地无头 MCP Dispatcher，提供分类有界并发、Prefix Cache 亲和调度、OS 内核级沙箱隔离、Git Worktree 写隔离、SQLite WAL 持久化状态机、版本化角色注册表及本地 Web 观测审批看板。

---

## 核心功能

### 1. 分组角色包体系（内置 6 大领域 + 用户自定义叠加）

所有角色的提示词（`SOUL.md`）、显式技能（`SKILL.md`）、工具白名单、沙箱策略与输出 JSON Schema 按领域分组管理于 `roles/<group>/<role>/`；同时支持在 **`~/.kestreldock/roles/`** 中自由新增自定义分组与角色、或覆盖内置角色（升级 KestrelDock 不冲突、不污染源码），**云端主 Agent 不可越权修改**：

| 分组 (`group`) | 内置角色 | 执行器与模型路由 | 典型用途 |
| :--- | :--- | :--- | :--- |
| **`coding`**（编程开发） | `scout`、`reviewer`、`tester`、`writer` | `pi_worker` / `hybrid_two_stage` + `coding_fast/deep`（`tester` 全绿 0 模型；`writer` 独立 worktree + 人工审批） | 代码定位、Diff 安全审查、两段式单测归因、受控修复 |
| **`general`**（通用与隐私） | `tool_runner`、`researcher`、`ui_inspector` | 0 模型确定性工具（含 `office_extract`）/ 纯净 Base / 本地 VLM (`local_only`) | 仓库快照、`rg` 搜索、Office 文档提取、本地 RAG 检索研究、敏感截图本地审查 |
| **`office`**（日常办公） | `doc_assistant`、`sheet_analyst`、`slide_designer`、`slide_reviewer`、`gworkspace_assistant` | `generic_agent` + 纯 Node 零依赖 OOXML 读写工具 (`office_extract`/`office_read`/`office_create_*`) + 本地 VLM + Google Workspace MCP | Word (`.docx`)、Excel (`.xlsx`/`.csv` 含公式)、PPT (`.pptx` 含演讲备注) 读写生成、幻灯片本地视觉审片、Google Docs / Slides / Sheets 协同 |
| **`copywriting`**（文案编写） | `drafter`、`copy_editor` | `generic_agent` + 纯净 Base (`general_research`) | 文章/产品文案/发布说明初稿撰写、润色校对与结构优化 |
| **`data-analysis`**（数据分析） | `analyst` | `generic_agent` + `local_rag_retrieve` + 纯净 Base | 本地 CSV/JSON/日志数据探查、指标对比与异常洞察 |
| **`video`**（视频制作） | `storyboarder`、`frame_reviewer` | 纯净 Base + 本地 VLM (`vision_inspect`, `local_only`) | 视频分镜与口播脚本策划、关键帧与封面视觉审片 |

- 派发时既支持完整 ID（如 `coding/scout`、`video/storyboarder`），也支持无重名短名（如 `scout`、`storyboarder`）；
- 用户自定义角色省略 `result_schema` 时自动套用通用 [generic-report.json](./schemas/generic-report.json)，只需写极简 `role.yaml` 与 `SOUL.md` 即可使用。

### 2. 标准 MCP 工具接口（8 个工具）

KestrelDock 通过标准 MCP stdio 协议（`kdk mcp` / `kestreldock mcp`）向任意支持 MCP 的客户端暴露以下工具：

- **`list_roles`**：按分组发现当前已启用的内置及用户自定义角色（避免工具说明膨胀）。

- **`dispatch_task`**：派发单个任务；支持 `wait_seconds`（0–25s 长轮询），短任务一次返回最终结果。
- **`dispatch_batch`**：批量派发多个子任务，统一做策略校验与有界并发调度。
- **`wait_for_tasks`**：事件驱动批量长轮询（`mode: "any" | "all"`，`timeout_seconds <= 25`），消除主 Agent 高频空转轮询。
- **`get_task`**：查询任务状态、队列位置、结构化 `result`、审计哈希、运行指标与产物清单。
- **`list_tasks`**：按 `batch_id`、`role` 或 `status` 筛选历史与运行中任务。
- **`cancel_task`**：取消排队任务或终止运行中的整个 Worker 进程组（PGID）。
- **`get_artifact`**：按字节偏移分页读取指定产物（`report.md`、`patch.diff`、`test-output.log`、`worker.log`、`events.jsonl` 等），防止大文件淹没主 Agent 上下文。

### 3. 调度、可靠性与安全治理

- **三明治流水线（Gather → Reason → Verify）**：先用确定性工具前置收集精准上下文，再由本地模型聚焦短轮次推理，最后经 Schema 校验（支持自由 Markdown → 本地模型严格 JSON 提取与自修复）及确定性范围/单测验签收尾。
- **缓存亲和与动态背压**：三段式冻结前缀（L1 角色冻结 / L2 仓库快照 / L3 动态任务）+ `(adapter, role, revision)` 亲和出队 + 老化防饥饿；实时采集内存/显存压力（`normal | warn | critical`）自动降档限流。
- **SQLite WAL 状态机与崩溃自愈**：所有状态流转同步落盘至 `runs/state.sqlite` 与 `runs/<run_id>/events.jsonl`；启动时自动扫描异常遗留任务，按记录的 `PGID` 清理孤儿进程组并回收残留临时 worktree；幂等角色支持 `retry_wait` 指数退避重试。
- **多层安全信任边界**：
  - 请求字段严格白名单，硬拦截任何试图覆盖 `systemPrompt` / `soul` / `skills` / `tools` / `model` / `sandbox` / `data_policy` 的字段（含嵌套对象与数组）；
  - `data_policy: local_only` 在协议层硬禁止路由至非本地后端；
  - Worker 子进程自动剥离宿主敏感环境变量（云端 API Key、Token 等）；
  - OS 内核级只读/断网隔离（macOS Seatbelt `sandbox-exec` / Linux `bubblewrap` / Docker 容器）；
  - `Writer` 写操作物理隔离于独立 `git worktree`（支持 macOS APFS `cp -cR` 与 Linux Reflink 秒级复用依赖），`patch_scope_check` 阻止修改越界或敏感文件（`.env` / `.git` / `*.key` 等）。

### 4. 四层跨平台可插拔架构

- **`InferenceBackend`**：统一 OpenAI-compatible HTTP 契约与推理方言翻译，支持 **oMLX**（Apple Silicon）、**vLLM / SGLang**（Linux GPU）、**llama.cpp / Ollama**。
- **`Logical Capability`**：角色只绑定逻辑能力档位（`coding_fast` / `coding_deep` / `general_research` / `vision_inspect`），切换引擎、模型或 LoRA 无需修改核心代码与角色注册表。
- **`PlatformProvider`**：按宿主 OS 自动装配 macOS（Seatbelt + APFS CoW + `memory_pressure`）、Linux（`bubblewrap` + Reflink + `nvidia-smi` NVML）与 Docker 通用兜底。
- **`WorkerAdapter`**：支持 `tool_worker`、`pi_worker`、`generic_agent`、`hybrid_two_stage`。

### 5. 本地轻量 Web 观测审批看板 & 角色管理 & 性能标定

- **Web 看板（`kdk web`，默认仅监听 `127.0.0.1:8787`）**：零外部前端依赖，支持顶部一键切换 **中文 / EN 双语界面**（自动跟随浏览器语言并持久化），包含两大视图：
  - **Tasks Monitor**：SSE 实时队列与硬件压力监控、任务详情与审计哈希、事件与 Worker 日志流、产物预览，以及 `Writer` 补丁的 **Diff 语法高亮预览、发起 `Reviewer` 交叉复核、人工审批合入 / 拒绝丢弃**；
  - **Roles & Groups**：按分组可视化浏览、一键启停分组或角色、在线新建自定义分组/角色、编辑 `SOUL.md` 与能力/沙箱参数，并支持一键删除自定义角色或还原内置覆盖（落盘至 `~/.kestreldock/roles/` 并即时热重载）。
- **跨平台基准标定（`kdk benchmark`）**：一键采集 Prefix Cache 冷/热命中率、`/v1/chat/completions` 与 `/v1/messages` 探测、多路并发吞吐曲线、Thinking Token 分位数及端到端对照，自动生成 Markdown 与 JSON 报告。

---

## 总体架构

```text
用户（Antigravity / Claude Code / Gemini CLI / Cursor / Kimi CLI + 本地 Web 观测审批看板）
                                    │
                                    ▼
                        云端主 Agent（规划 / 拆解 / 审查 / 汇总）
                                    │ MCP（stdio · 长轮询 wait_seconds / wait_for_tasks）
                                    ▼
            KestrelDock 本地 MCP Dispatcher（SQLite WAL · 亲和调度 · 沙箱治理）
               ┌────────────────────┼────────────────────┐
               ▼                    ▼                    ▼
        Tool Worker Pool    Kestrel Worker Pool   Generic / VLM Pool
        (零模型确定性)       (Pi + OS 沙箱/WT)    (纯净 Base / 多模态)
               └────────────────────┼────────────────────┘
                                    ▼
             可插拔本地推理引擎（oMLX / vLLM / SGLang / llama.cpp）
```

---

## 安装指南

### 前置依赖

- **Node.js `>= 22.5`**（使用内置 `node:sqlite`，零原生 C++ 编译依赖）
- **`git`** 与 **`rg`（ripgrep）**
- **本地推理引擎**：如 Apple Silicon 上的 `oMLX`（默认 `http://127.0.0.1:8800/v1`）、Linux GPU 上的 `vLLM / SGLang`，或通用 `llama.cpp / Ollama`
- **`pi` CLI**（编码角色 `scout` / `reviewer` / `writer` 及 `tester` 失败归因阶段使用；`tool_runner` / `researcher` / `ui_inspector` 不依赖 `pi`）

### 方式一：从 GitHub Release 直接安装（推荐）

无需 clone 仓库，一行命令即可全局安装短命令 **`kdk`**（同时保留完整命令 `kestreldock`）：

```bash
npm i -g https://github.com/ShawnZhang82/KestrelDock/releases/download/v0.2.0/kestreldock-0.2.0.tgz
```

### 方式二：从源码安装（适合二次开发或自定义角色）

```bash
git clone https://github.com/ShawnZhang82/KestrelDock.git
cd KestrelDock
npm install
npm run build
npm link
```

安装完成后，可在任意目录执行以下命令验证：

```bash
kdk status
kdk roles
```

---

## 配置推理引擎与硬件 Profile

内置三套开箱即用的跨平台 Profile，位于 [dispatcher/config/profiles/](./dispatcher/config/profiles/)：

| Profile 名称 | 适用平台与引擎 | 说明 |
| :--- | :--- | :--- |
| `mac-m5max-128g-omlx` *(默认)* | macOS Apple Silicon + oMLX (`127.0.0.1:8800`) | Seatbelt 沙箱 + APFS CoW + `memory_pressure` |
| `linux-nvidia-vllm` | Linux + NVIDIA GPU + vLLM (`127.0.0.1:8000`) | `bubblewrap` 沙箱 + Reflink + `nvidia-smi` NVML |
| `cross-platform-llamacpp` | 通用跨平台 + llama.cpp (`127.0.0.1:8080`) | 通用工作区与资源监控 |

### 自定义本机模型、端口或 LoRA

1. 在 `dispatcher/config/profiles/` 下创建对应的本地覆盖文件（例如 `mac-m5max-128g-omlx.local.yaml`，已被 `.gitignore` 忽略，不会被 git 覆盖），修改 `base_url`、`model_id`、`adapter` 或并发数；
2. 也可以通过环境变量 `KESTRELDOCK_PROFILE=<profile>` 或命令行参数 `--profile <profile>` 切换配置。

---

## 接入主 Agent 客户端（一行命令）

安装好全局 `kdk` 后，按你使用的客户端执行对应的一行安装命令（均为**安全合并**，不会覆盖或破坏你原有的其他 MCP 配置）：

| 目标客户端 | 一行接入命令 | 写入位置 / 方式 |
| :--- | :--- | :--- |
| **Antigravity** | `kdk install antigravity` | 生成原生插件 `~/.gemini/config/plugins/kestreldock/`（含 MCP + Skill + Rule，支持 UI 一键开关） |
| **Gemini CLI** | `kdk install gemini` | 安全合并至 `~/.gemini/settings.json` |
| **Claude Code** | `kdk install claude` | 安全合并至 `~/.claude.json` |
| **Cursor** | `kdk install cursor` | 安全合并至 `~/.cursor/mcp.json` |
| **Kimi CLI** | `kdk install kimi` | 安全合并至 `~/.kimi/mcp.json` |
| **通用全局 MCP** | `kdk install mcp` | 安全合并至 `~/.gemini/config/mcp_config.json` |

- 预演不落盘：`kdk install <target> --dry-run`
- 安全卸载：`kdk uninstall <target>`（仅移除 `kestreldock`，保留其他服务）
- 打印通用 JSON 配置片段：`kdk antigravity-config`

---

## 使用方式

### 1. 在主 Agent 中直接通过自然语言调用

接入完成后，直接在 Antigravity / Claude Code / Gemini CLI / Cursor / Kimi CLI 中对话即可，主 Agent 会自动通过 MCP 派发本地角色，例如：

- *"用 KestrelDock 的 `scout` 梳理这个仓库的核心入口和依赖关系"*
- *"用 KestrelDock 的 `reviewer` 审查我当前未提交的 git 改动，重点看边界和安全风险"*
- *"用 KestrelDock 的 `tester` 跑一下项目测试，有失败的话帮我定位根因"*
- *"用 KestrelDock 的 `writer` 在隔离 worktree 中修复 `src/foo.ts` 的 bug，完成后给我看 diff"*
- *"用 KestrelDock 的 `ui_inspector` 本地检查 `screenshots/error.png` 的页面异常（不出本机）"*

### 2. 通过 `kdk` CLI 直接调用与运维（亦支持完整名 `kestreldock`）

```bash
# 查看后端健康、内存/显存压力、并发槽位与任务统计
kdk status

# 查看角色分组与所有角色、解析后的实际模型与配置哈希
kdk group list
kdk roles                      # 可加 --group coding / video / copywriting / data-analysis

# 自定义维护角色与分组（所有修改保存在 ~/.kestreldock/roles/，不影响源码）
kdk group create marketing --title "市场营销" --description "活动策划与推广"
kdk group disable video        # 临时关闭整个分组（其下角色同步停用）
kdk group enable video
kdk role create marketing/campaign_planner --adapter generic_agent --capability general_research --description "规划推广活动"
kdk role disable coding/writer
kdk role delete marketing/campaign_planner   # 删除自定义角色（或还原内置角色的用户覆盖）
kdk role validate              # 校验所有内置及用户角色配置合法性（含 MCP 策略校验）

# 全局 MCP 服务池（一次配置，多角色按白名单复用；支持 Google Workspace / Word / Excel / PPT / Blender / Remotion / Google Flow 等）
kdk mcp-server presets                                  # 查看内置模板（google_workspace / google_drive / office_word / office_excel / office_ppt / context7 / blender / remotion / google_flow 等）
kdk mcp-server add google_workspace --preset google_workspace  # 接入 Google Docs / Slides / Sheets / Drive MCP
kdk mcp-server add blender --preset blender             # 从模板一键添加到 ~/.kestreldock/mcp_servers.yaml
kdk mcp-server add remotion --preset remotion
kdk mcp-server add google_flow --preset google_flow --url https://your-flow-mcp/mcp
kdk mcp-server test blender                             # 连接测试并自动探测、缓存工具列表
kdk mcp-server list
kdk role create video/blender_artist --mcp blender:get_scene_info,get_viewport_screenshot --description "Blender 3D 场景助手"
kdk role create video/flow_director --data-policy cloud_allowed --mcp google_flow:generate_video --description "Google Flow 视频生成导演"

# 日常办公角色（开箱即用，零外部依赖原生读写 .docx / .xlsx / .pptx，产物兼容 Word / Excel / PowerPoint / Google Docs & Slides）
kdk dispatch --role tool_runner --task "Extract office files" --tool office_extract --paths report.docx,budget.xlsx --sync
kdk dispatch --role office/doc_assistant --task "整理会议纪要并生成正式 Word 报告" --paths notes.md --sync
kdk dispatch --role office/sheet_analyst --task "分析季度销售表并输出带 SUM 公式的汇总 Excel" --paths sales.xlsx --sync
kdk dispatch --role office/slide_designer --task "基于产品方案制作 8 页汇报 PPT 并附演讲备注" --paths spec.docx --sync
kdk dispatch --role office/slide_reviewer --task "本地检查导出幻灯片截图的排版与可读性" --paths slide1.png --sync
kdk dispatch --role office/gworkspace_assistant --task "整理为 Google Docs / Google Slides 协作稿并导出可导入文件" --paths brief.md --sync

# 可插拔外部智能体 Worker（除内置 pi 外，支持自行添加 Claude Code / Codex / Kimi Code / Hermes 等；未安装时自动降级为内置 generic_agent）
kdk worker presets                                      # 查看内置预设（claude_code / codex / kimi_code / hermes / gemini_cli）
kdk worker add claude_code --preset claude_code         # 一键注册 Claude Code CLI
kdk worker add codex --preset codex                     # 一键注册 OpenAI Codex CLI
kdk worker add kimi_code --preset kimi_code             # 一键注册 Kimi Code CLI
kdk worker add hermes --preset hermes                   # 一键注册 Hermes Agent
kdk worker test claude_code                             # 探测命令路径、版本与环境变量
kdk role create coding/claude_architect --worker claude_code --data-policy cloud_allowed --description "Claude Code 架构专家"

# 零模型确定性工具（repo_snapshot / rg_search / git_diff_bundle / local_rag_retrieve）
kdk dispatch --role tool_runner --task "Snapshot repo" --tool repo_snapshot --sync
kdk dispatch --role tool_runner --task "Find PolicyViolationError" --tool rg_search --pattern PolicyViolationError --sync

# 本地只读 Scout / Reviewer
kdk dispatch --role scout --task "Locate policy validation entry points" --paths dispatcher/core --sync
kdk dispatch --role reviewer --task "Audit recent changes" --sync

# 两段式 Tester（全绿 0 模型；失败自动唤醒本地模型只读归因）
kdk dispatch --role tester --task "Run project unit tests" --sync

# 本地文档研究 Researcher（前置 local_rag_retrieve + 纯净 Base）
kdk dispatch --role researcher --task "Summarize four-layer abstraction" --paths docs/ARCHITECTURE.md --sync

# 本地多模态 UI Inspector（local_only，敏感截图不出本机）
kdk dispatch --role ui_inspector --task "Check layout issues" --paths path/to/screenshot.png --sync

# 受控 Writer 与人工审批合入流
kdk dispatch --role writer --task "Fix bug in src/foo.ts" --paths src/foo.ts --sync
kdk diff <run_id>                   # 预览 patch.diff 与改动文件
kdk review-patch <run_id>           # 可选：派发 Reviewer 对隔离 worktree 交叉复核
kdk approve <run_id> --note "LGTM"  # 预演无冲突后合入主工作区并清理 worktree
kdk reject <run_id> --note "Discard"# 拒绝并销毁隔离 worktree（主工作区零触碰）

# 任务追踪、实时日志与强制取消
kdk tasks --limit 20
kdk logs <run_id> -f                # 追踪 events.jsonl（加 --raw 查看 worker.log）
kdk cancel <run_id>                 # 取消任务并回收整个 Worker 进程组
```

### 3. 本地 Web 观测与审批看板

在任意终端启动轻量看板（默认仅绑定回环地址 `127.0.0.1:8787`）：

```bash
kdk web --port 8787
```

打开 `http://127.0.0.1:8787`（支持右上角 **中文 / EN** 双语切换）即可查看实时后端健康、内存压力、任务队列、结构化结果、SSE 日志流、产物内容；在 **Diff & Approval** 标签页中一键发起 `Reviewer` 复核或审批合入 / 拒绝 `Writer` 补丁；在 **MCP 服务** 标签页中一次配置外部 MCP（内置 Blender / Remotion / Google Flow 模板 + 一键探测工具），并在 **角色与分组** 编辑页中可视化维护 `SOUL.md` 与勾选每个角色的 MCP 工具白名单。

### 4. 运行硬件性能标定

更换硬件、推理引擎或挂载新模型/LoRA 后，可运行标定工具量化最优并发数与思考预算：

```bash
kdk benchmark --suite all --concurrency 1,2,4
```

标定结果会自动保存到 `runs/benchmarks/bench_<id>/report.md` 与 `report.json`。

---

## 开发、测试与自动发布

```bash
# 离线全量单元测试（覆盖策略防覆盖、SQLite WAL、崩溃自愈、并发背压、重试、沙箱、Tester、Writer 审批、跨平台与安装器）
npm test

# 真机端到端冒烟测试（需本地 oMLX 在线）
npm run test:live

# 启用本地 pre-commit 钩子（每次 commit 自动执行 typecheck + build）
npm run hooks:install

# 一键校验并提交推送（typecheck -> npm test -> npm pack --dry-run -> commit -> push）
npm run ship -- "feat: your change summary"

# 一键升版打 Tag 并触发 GitHub Release 自动编译打包发布（生成 .tgz 与 SHA256SUMS.txt）
npm run release -- patch   # 可选 patch | minor | major | 0.2.0；支持 --dry-run 预演
```

---

## 相关文档

- **[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)** — KestrelDock 完整架构设计方案 v3.0
- **[docs/PHASE0_BASELINE.md](./docs/PHASE0_BASELINE.md)** — Mac M5 Max 128GB + oMLX (`Qwen4-35B-A3B`) 实机基准标定数据
- **[docs/AGENT_SKILL.md](./docs/AGENT_SKILL.md)** — 主 Agent 协同调度 Skill（多客户端单一事实源）
