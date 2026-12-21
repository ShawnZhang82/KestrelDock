# KestrelDock：云端主控与本地可插拔子 Agent 混合架构方案

> **项目名称**：**KestrelDock**（*Cloud-Steered, Local-Docked Multi-Agent Control Plane*）  
> **文档版本**：v3.0  
> **日期**：2026-12-09  
> **定位**：以云端强模型（Kimi / Gemini CLI / Antigravity 等）为规划与审查层，以本地可插拔控制平面为调度与信任边界，以敏捷的本地模型 Worker（如 Pi Worker）和确定性 Tool Worker 为执行层，构建**跨平台、可限流、可固化角色、可追踪结果、可替换推理引擎与模型**的混合多 Agent 协作系统。

---

## 目录

- [1. 背景、定位与核心判断](#1-背景定位与核心判断)
- [2. 建设范围与非目标](#2-建设范围与非目标)
- [3. 总体架构与跨平台四层抽象](#3-总体架构与跨平台四层抽象)
- [4. 用户交互模式](#4-用户交互模式)
- [5. 角色固化与能力档位设计](#5-角色固化与能力档位设计)
- [6. 执行范式与角色规划](#6-执行范式与角色规划)
- [7. MCP 协议与任务状态机](#7-mcp-协议与任务状态机)
- [8. Dispatcher 调度、缓存亲和与背压策略](#8-dispatcher-调度缓存亲和与背压策略)
- [9. 工作区隔离、安全边界与跨平台沙箱](#9-工作区隔离安全边界与跨平台沙箱)
- [10. 首发参考平台配置：Mac M5 Max 128GB + oMLX + Qwen4-35B-A3B + Pi-LoRA](#10-首发参考平台配置mac-m5-max-128gb--omlx--qwen4-35b-a3b--pi-lora)
- [11. 可观测性、审计与性能标定](#11-可观测性审计与性能标定)
- [12. 分阶段实施路线](#12-分阶段实施路线)
- [13. 验收标准](#13-验收标准)
- [14. 主要风险与应对](#14-主要风险与应对)
- [15. 推荐首版决策与最终结论](#15-推荐首版决策与最终结论)

---

## 1. 背景、定位与核心判断

### 1.1 为什么叫 KestrelDock

- **Kestrel（红隼）**：擅长悬停观测、锁定目标并敏捷精准俯冲的猛禽——象征受云端强模型指派、在明确边界内快速出击并干净回传结果的轻量本地子 Agent（`Scout` / `Reviewer` / `Tester` / `Writer`）。
- **Dock（坞站）**：本地 MCP Dispatcher 作为统一控制平面与信任边界，为每一只出击的本地 Worker 提供受控泊位（有界并发）、隔离船坞（OS 沙箱与 worktree）、多引擎停靠（oMLX / vLLM / SGLang / llama.cpp）以及 Git 版本化的角色注册表。

### 1.2 建设目标

1. **云端强规划 + 本地稳执行**：云端主 Agent 专注拆解、审查与汇总；本地执行层承接边界清晰、上下文可控、或有数据本地化要求的子任务。
2. **确定性任务去模型化**：搜索、测试、日志解析、AST 提取、RAG 检索等确定性工作由 Tool Worker 直接执行，不浪费推理算力。
3. **角色固化与权限不漂移**：为不同子 Agent 固化独立的 Soul、Skill、逻辑能力档位、工具白名单、数据隐私策略和运行边界。
4. **工程级调度与可恢复性**：支持任务排队、分类有界并发、前缀缓存亲和、内存/显存压力背压、超时取消、进程组回收、有限重试与产物追踪。
5. **高可扩展性与低厂商锁定**：
   - 主 Agent 可在 **Kimi / Gemini CLI / Antigravity** 等支持 MCP 的客户端之间无缝切换；
   - 本地推理框架可在 **oMLX / vLLM / SGLang / llama.cpp / Ollama** 之间替换；
   - 本地模型及可选 LoRA 适配器可通过配置自由替换；
   - 宿主平台可从 **macOS（Apple Silicon）** 扩展至 **Linux（NVIDIA/AMD GPU 服务器）** 与 **Windows / 容器环境**。

### 1.3 核心判断

1. **轻量 Worker Runtime 不等于完整的 Swarm 控制平面**：Pi 等轻量运行时可以降低进程和会话管理开销，但无法消除推理本身消耗的内存、显存带宽、KV Cache 与磁盘 I/O。稳定性来自集中调度、有界并发、沙箱隔离和产物契约。
2. **逻辑排队数 ≠ 活跃模型并发数**：接受 20 个排队任务不代表同时运行 20 个模型 Worker；并发度必须由硬件标定与实时资源压力决定。
3. **“三明治流水线”优于让本地模型盲目多轮探索**：确定性工具前置打包上下文（Gather）→ 本地模型聚焦短轮次推理（Reason）→ 确定性工具校验与测试（Verify），可大幅降低本地模型的工具调用失败率与“返工税”。
4. **纯工具任务绝不强行套模型**：很多场景下“云端主 Agent + 纯本地确定性 Tool Worker”本身就能带来显著收益，必须作为独立基线与本地模型 Worker 对比量化。

---

## 2. 建设范围与非目标

### 2.1 范围内

- 单一云端主 Agent 的任务规划、批量调度与结果汇总（通过 MCP）。
- 本地无头 MCP Dispatcher（含 SQLite WAL 状态机、亲和队列、限流、背压、取消、超时与重启自愈）。
- 四层跨平台抽象：推理引擎驱动、逻辑能力档位、OS 沙箱与工作区提供者、Worker 执行适配器。
- 三级执行路由：确定性 Tool Worker、本地模型 Worker（支持 Pi + 可选 LoRA 与通用适配器）、可选云端轻量补充层。
- Git 版本化角色注册表（Soul、显式 Skill 白名单、Schema 与配置哈希审计）。
- 只读共享快照与独立 Git worktree 写入隔离。
- 面向研发的运维 CLI（`kestreldock`）与轻量本地只读 Web 监控/审批看板。

### 2.2 范围外（非目标）

- 不自建完整聊天 App 或重型对话前端（主对话复用现有 CLI / IDE）。
- 不依赖微调权重来实现“永久人格”或安全约束（可选使用针对执行效率优化的开源 LoRA，如 `Pi-LoRA`，但安全仍由系统层保证）。
- 不允许子 Agent 默认递归派生子 Agent（阶段 1–3 关闭嵌套委派）。
- 不默认允许多个 Writer 同时写入同一工作区。
- 不将系统提示词视为安全边界。
- 不追求“为并行而并行”或无人审查自动合入主分支。

---

## 3. 总体架构与跨平台四层抽象

### 3.1 总体架构图

```text
┌────────────────────────────────────────────────────────────────────┐
│ 用户主交互层（直接复用成熟客户端，不重造聊天框）                      │
│ • CLI：Gemini CLI / Kimi CLI / Claude Code                         │
│ • 桌面/IDE：Antigravity / Cursor                                    │
│ • 辅助屏：本地轻量 Web 看板（队列/日志/Diff/审批）+ kestreldock CLI  │
└─────────────────────────────────┬──────────────────────────────────┘
                                  │ 自然语言对话 / 确认决策
                                  ▼
┌────────────────────────────────────────────────────────────────────┐
│ 云端主 Agent（全局规划与审查层）                                     │
│ 任务理解 → 拆解 → 选择角色 → 批量派发 → 交叉审查 → 冲突裁决 → 汇总  │
└─────────────────────────────────┬──────────────────────────────────┘
                                  │ MCP（含长轮询 wait_seconds + wait_for_tasks）
                                  │ 仅提交 role、task、inputs、constraints
                                  ▼
┌────────────────────────────────────────────────────────────────────┐
│ KestrelDock 本地 MCP Dispatcher（控制与信任边界，100% 平台无关核心） │
│ • 角色注册表解析与字段白名单校验    • SQLite(WAL) 持久化状态机       │
│ • 三段式冻结前缀拼装（保护缓存）    • (adapter, role) 亲和调度队列   │
│ • 资源压力感知动态背压限流          • 结果 Schema 校验与产物索引     │
└───────┬─────────────────────────┬──────────────────────────┬───────┘
        │ Tier 0：确定性          │ Tier 1：本地推理主力      │ Tier 2：可选逃生舱
        │ （零模型）              │ （默认 / local_only）     │ （仅 cloud_allowed）
        ▼                         ▼                          ▼
┌───────────────────┐   ┌───────────────────────┐   ┌────────────────┐
│ Tool Worker Pool  │   │ Kestrel Worker Pool   │   │ 云端快模型 API  │
│ • 上下文打包器     │   │ • PiWorkerAdapter     │   │ Flash / Haiku  │
│ • rg / AST / diff │   │ • GenericAgentAdapter │   │ 等高性价比模型  │
│ • test / lint     │   │ • 固定 Soul + Skill   │   │ （默认关闭）    │
│ • 本地 RAG 检索    │   │ • OS 级沙箱 + Worktree│   └────────────────┘
└────────┬──────────┘   └──────────┬────────────┘
         │ (Embed/Rerank)          │ 统一 OpenAI / Anthropic HTTP 契约
         └────────────┬────────────┘
                      ▼
┌────────────────────────────────────────────────────────────────────┐
│ 可插拔本地推理引擎层（InferenceBackend）                            │
│ • macOS Apple Silicon：oMLX / mlx-lm（首发参考）                    │
│ • Linux GPU 服务器：vLLM / SGLang                                   │
│ • 跨平台通用/边缘机：llama.cpp (llama-server) / Ollama              │
│   └─ 托管可替换基座模型 + 可选动态/融合 LoRA + Embedding/Reranker   │
└────────────────────────────────────────────────────────────────────┘
```

### 3.2 四层可插拔抽象（保障跨平台与模型可替换）

Dispatcher 核心代码不包含任何硬编码的操作系统命令、特定推理框架私有 SDK 或具体模型名称，通过四个 Provider 接口解耦：

#### 1. 推理引擎抽象：`InferenceBackend`
通过统一 HTTP API 契约 + **能力声明（Capabilities）** 实现自动特性协商与优雅降级：

| 目标硬件平台 | 推荐引擎 | 典型能力声明 | Dispatcher 自动适配策略 |
| :--- | :--- | :--- | :--- |
| **Apple Silicon（macOS）** | **oMLX** / `mlx-lm` | `continuous_batching: true`, `prefix_cache: paged_ssd`, `dynamic_lora: true` | 启用 `(adapter, role)` 亲和调度 + 三段式冻结前缀 + 动态 LoRA |
| **Linux + NVIDIA/AMD GPU** | **vLLM** / **SGLang** | `continuous_batching: true`, `prefix_cache: apc_vram`, `dynamic_lora: true`, `native_grammar: true` | 复用相同冻结前缀与亲和调度，并发上限可扩展至 `8~16+` |
| **通用 x86 / Windows / 边缘机** | **llama.cpp** / **Ollama** | `continuous_batching: slot_based`, `prefix_cache: slot_ram`, `dynamic_lora: optional` | 自动降级为槽位调度，LoRA 改用离线融合权重（如 GGUF） |

> **推理方言翻译**：不同模型和引擎的思考模式参数（如 `enable_thinking`、`reasoning_effort`、`thinking.budget_tokens`）由驱动层根据统一语义 `reasoning_mode: off | low | medium | high` 自动映射，切换模型不改上层逻辑。

#### 2. 能力档位抽象：`Logical Capability`
角色注册表**不绑定具体模型名**，只绑定逻辑能力档位，由各环境的硬件 Profile 负责具体映射：
- `coding_fast`：低延迟代码定位、初筛、快速工具交互；
- `coding_deep`：代码审查、缺陷归因、局部实现与自修复；
- `general_research`：非编码文档研究、长报告归纳、结构化提取；
- `vision_inspect`：多模态截图/图表检查；
- `embedding` / `reranker`：本地 RAG 向量化与重排。

#### 3. 操作系统抽象：`PlatformProvider`
隔离沙箱、工作区克隆和资源监控按宿主 OS 自动装配：

| 抽象接口 | macOS（首发环境） | Linux（服务器扩展） | Windows（原生支持） |
| :--- | :--- | :--- | :--- |
| **`SandboxProvider`** | `macos_seatbelt`（`/usr/bin/sandbox-exec`）或 `docker` | `linux_bwrap`（`bubblewrap`）或 `docker` | **`windows_restricted`**（Win32 Job Object + NTFS Junction 拦截 + 独立临时目录 + 只读守卫）或 `docker` |
| **`WorkspaceProvider`** | `git worktree` + APFS `cp -c`（CoW 秒级克隆依赖） | `git worktree` + `cp --reflink=auto` | `git worktree`（`git_worktree_generic`） |
| **`ResourceMonitor`** | `macos_unified_mem`（`memory_pressure` + `vm_stat`） | `nvidia_nvml`（`nvidia-smi`）+ `/proc/meminfo` | `generic_os`（非阻塞 `os.cpus()` 利用率 + `os.freemem()`） |

#### 3.1 跨平台沙箱能力矩阵（基于实机探针验证）

所有沙箱能力声明均与运行时探针和真实设备验证严格对齐；当指定沙箱不可用时（例如无 Docker daemon 却配置 `docker`），一律 **fail-closed** 拒绝静默降级：

| Sandbox Provider | 默认 Profile / 平台 | 文件系统与路径边界 | 进程树回收 | 网络隔离（真实 `sandboxType` 声明） | 外部依赖与实机验证 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`macos_seatbelt`** | `mac-m5max-128g-omlx`（macOS） | 内核 Seatbelt（只读根 + `runDir`/独立临时目录白名单 + 符号链接拦截） | 进程组终止 | 仅 loopback（`macos_seatbelt_loopback_only:<profile>`） | 系统内置 `/usr/bin/sandbox-exec`（已在 `mac-m5` 实机验证） |
| **`linux_bwrap`** | `linux-nvidia-vllm`（Linux） | Mount namespace（RO/RW bind + 私有 tmpfs `/tmp` + 路径规范化） | PID namespace + `--die-with-parent` | `worktree`/`test` 启用 `--unshare-net`；`readonly_local_only` 挂载受控 Unix-socket `LinuxInferenceBroker` 时启用 `--unshare-net`（`linux_bwrap_network_none_broker:readonly_local_only`），未挂载时诚实上报宿主机网络（`linux_bwrap_host_network:readonly_local_only`） | `bwrap` + 最小权限 `/etc/apparmor.d/bwrap`（`scripts/linux/setup-bwrap-apparmor.sh`，非 root `ubuntu` 账号已在 `kdk-hub` 实机验证） |
| **`windows_restricted`** | `windows-generic`（Windows 10/11） | 规范路径防重叠（盘符大小写归一化）+ 终段/祖先 NTFS Junction 拦截 + 每任务独立 `TEMP` 清理 + `readonly_local_only` 变更检测（exit 126） | Win32 Job Object（`CREATE_SUSPENDED` 先绑定后恢复 + `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` + 进程数/内存上限） | 宿主机网络（如实上报 `windows_job_restricted_host_net:<profile>`，不虚报断网） | 零外部依赖（原生 Win32/PowerShell，无需管理员权限；已在 `allen-winpad` Win11 `10.0.26300` 实机验证） |
| **`docker`** | 任意（显式配置） | 容器 `--read-only` + `--cap-drop=ALL` + RO/RW bind + 有界 `tmpfs` | `--rm --init` | `--network none`（`docker_network_none:<profile>`） | 运行中的 Docker daemon（无 daemon 时 fail-closed，已在 `allen-winpad` 验证拒绝降级） |
| **`none`** | `cross-platform-llamacpp` / 显式 opt-in | 无沙箱（`sandboxed: false`） | 进程终止 | 宿主机网络（`sandboxType: none`） | 无 |

> `ResourceMonitor` 向上统一输出归一化压力信号 **`pressure_level: normal | warn | critical`**，同一套动态降档限流逻辑在 Mac 统一内存与 NVIDIA 显存上完全通用。

#### 4. Worker 执行器抽象：`WorkerAdapter`
- **`PiWorkerAdapter`**：编码类主力（最大化发挥 Pi harness 及对应微调模型/LoRA 的编码效率）。
- **`GenericAgentAdapter`**：轻量标准 OpenAI/Anthropic API 工具循环执行器（适配非 Pi 风格微调的通用模型、单轮文档研究或独立结构化提取）。
- **`ToolWorkerAdapter`**：纯确定性命令行/脚本执行器（全平台一致）。

---

## 4. 用户交互模式

KestrelDock 采用 **“主对话复用现有客户端 + 本地轻量辅助观测屏”** 的双界面模式，不重复造聊天 UI：

1. **主交互入口（发需求、看汇总、追问与确认）**：
   - 用户继续使用习惯的 **CLI（Gemini CLI / Kimi CLI）** 或 **桌面/IDE（Antigravity 等）**；
   - 主 Agent 通过 MCP 自动调用本地 Dispatcher 完成后台拆解与回收，对用户无感。
2. **本地运维 CLI（阶段 1 即交付）**：
   - `kestreldock status`：查看队列、活跃 Worker、后端健康与内存压力；
   - `kestreldock logs <run_id> -f`：实时追踪子任务事件与 Worker 日志；
   - `kestreldock cancel <run_id>`：强制终止任务并回收进程组；
   - `kestreldock benchmark --profile <name>`：运行跨平台基线与并发标定。
3. **本地轻量 Web 观测与审批看板（阶段 2–3 引入，如 `http://127.0.0.1:8787`）**：
   - 仅做 4 件高价值事：**实时队列/指标看板、Worker 日志流、Report/Git Diff 预览、人工审批/一键取消**；
   - 若未来需要小团队多人共享一台高配主机，可直接把开源支持 MCP 的 Web Client（如 Open WebUI / LibreChat）作为前端接入主 Agent 与本地 Dispatcher。

---

## 5. 角色固化与能力档位设计

### 5.1 四层职责划分

| 层级 | 内容 | 允许主 Agent 临时覆盖 |
| :--- | :--- | :---: |
| **Soul** | 角色职责、判断标准、禁止事项、停止条件、输出要求 | 否 |
| **Skill** | 可复用检查清单、流程参考、受控脚本 | 否（仅显式白名单加载） |
| **Task** | 当前目标、输入路径、基线 revision、验收要求 | 是 |
| **Runtime Policy** | 逻辑能力档位、适配器、工具白名单、沙箱、数据隐私策略、并发与超时 | 否 |

所有角色配置、Soul 和 Skill 纳入 Git 版本管理。每次运行必须固化并落盘记录：**角色名、配置哈希、实际解析出的 `base_model_id`、`quant`、`adapter_id`、`adapter_checkpoint`、`adapter_sha256`、`reasoning_mode`**。

### 5.2 推荐项目仓库结构

```text
kestreldock/
├── README.md
├── docs/
│   └── ARCHITECTURE.md                # 本设计方案
├── dispatcher/
│   ├── core/                          # 平台无关：MCP Server、SQLite 状态机、亲和调度器、背压、校验
│   ├── adapters/                      # WorkerAdapter：pi_worker / generic_agent / tool_worker
│   ├── backends/                      # InferenceBackend：omlx / vllm / sglang / llamacpp / cloud
│   ├── platforms/                     # PlatformProvider：macos / linux / container
│   ├── web/                           # 轻量本地观测与审批看板（阶段 2~3）
│   └── config/
│       ├── system.base.yaml           # 通用默认配置
│       └── profiles/                  # 各硬件与引擎专属 Profile
│           ├── mac-m5max-128g-omlx.yaml
│           ├── linux-nvidia-vllm.yaml
│           └── cross-platform-llamacpp.yaml
├── roles/
│   ├── registry.yaml                  # 唯一角色入口（只引用逻辑 capability）
│   ├── scout/
│   │   ├── SOUL.md
│   │   └── skills/
│   ├── reviewer/
│   │   ├── SOUL.md
│   │   └── skills/code-review/SKILL.md
│   ├── tester/
│   ├── writer/
│   └── researcher/
├── schemas/                           # 各角色严格输出 JSON Schema
│   ├── scout-result.json
│   ├── reviewer-result.json
│   ├── tester-result.json
│   └── writer-result.json
├── workspaces/                        # 只读共享快照 & Writer 独立 worktree
├── runs/                              # 运行期数据（.gitignore）
│   ├── state.sqlite                   # SQLite (WAL) 任务状态与指标库
│   └── <run_id>/
│       ├── request.json
│       ├── result.json
│       ├── events.jsonl
│       ├── worker.log
│       └── artifacts/
└── tests/
    ├── benchmarks/                    # 跨平台固定回归样本集（阶段 0 基线）
    ├── role-policy/                   # 越权与字段覆盖拦截测试
    └── integration/
```

### 5.3 角色注册表示例（`roles/registry.yaml`）

```yaml
version: 3
roles:
  scout:
    enabled: true
    adapter: pi_worker
    capability: coding_fast            # 仅引用逻辑能力，不写死模型
    data_policy: local_only
    soul: roles/scout/SOUL.md
    skill_mode: explicit_only
    skills: []
    tools: [read, grep, find, ls]      # 保留 Pi 原生工具子集，避免分布偏移
    sandbox_profile: readonly_local_only
    write_access: false
    allow_nested_subagents: false
    timeout_seconds: 180
    max_turns: 4
    result_schema: schemas/scout-result.json

  reviewer:
    enabled: true
    adapter: pi_worker
    capability: coding_deep
    data_policy: local_only
    pre_pipeline:                      # 三明治流水线：Tool Worker 先打包精准上下文
      - tool: git_diff_bundle
    soul: roles/reviewer/SOUL.md
    skill_mode: explicit_only
    skills:
      - roles/reviewer/skills/code-review
    tools: [read, grep, find, ls]
    sandbox_profile: readonly_local_only
    write_access: false
    allow_nested_subagents: false
    timeout_seconds: 300
    max_turns: 4
    result_schema: schemas/reviewer-result.json

  tester:
    enabled: true
    adapter: hybrid_two_stage          # 两段式：先纯工具跑测试，仅失败时唤醒模型归因
    tool_command_profile: project_test
    on_failure_adapter: pi_worker
    capability: coding_deep
    data_policy: local_only
    soul: roles/tester/SOUL.md
    tools: [read, grep, find]          # 模型归因阶段不开放 bash
    sandbox_profile: workspace_test_no_net
    write_access: artifacts_only
    timeout_seconds: 600
    max_turns: 3
    result_schema: schemas/tester-result.json

  writer:
    enabled: false                     # 阶段 3 开放
    adapter: pi_worker
    capability: coding_deep
    data_policy: local_only
    soul: roles/writer/SOUL.md
    skill_mode: explicit_only
    skills: []
    tools: [read, grep, find, edit, write, bash]
    post_pipeline:                     # 退出前由确定性工具自动验签
      - tool: patch_scope_check
      - tool: project_lint_and_test
    sandbox_profile: worktree_rw_no_net
    write_access: isolated_worktree
    allow_nested_subagents: false
    timeout_seconds: 600
    max_turns: 10
    result_schema: schemas/writer-result.json

  researcher:
    enabled: false                     # 阶段 4 开放
    adapter: generic_agent
    capability: general_research       # 通用文档任务走纯净 Base，不走编码 LoRA
    data_policy: local_only
    pre_pipeline:
      - tool: local_rag_retrieve       # 复用推理引擎的 Embedding + Reranker
    soul: roles/researcher/SOUL.md
    tools: [read]
    sandbox_profile: readonly_local_only
    write_access: artifacts_only
    timeout_seconds: 300
    max_turns: 4
```

### 5.4 Skill 与提示词工程原则

1. **禁止自动发现全局/项目技能**：严格按 `registry.yaml` 显式白名单加载，杜绝 Skill 污染。
2. **保护特定 Harness 微调模型的工具分布**：使用针对 Pi 训练的 LoRA/模型时，保留 Pi 原生工具名与参数签名，通过“暴露工具子集 + OS 沙箱”做权限控制，不魔改工具协议。
3. **三段式冻结前缀（最大化 Prefix Cache 命中率）**：
   - **L1 角色冻结层**（跨任务 100% 复用）：`SOUL.md` + 显式 `SKILL.md` + 固定键序的工具定义。**严禁在 L1 写入 `run_id`、时间戳或随机路径。**
   - **L2 仓库快照层**（同 PR / 同批次多任务复用）：固定 `base_revision` 的目录摘要与公共背景。
   - **L3 任务动态层**（单任务独享）：具体 `task`、`changed_paths`、打包好的 diff 或报错日志。

---

## 6. 执行范式与角色规划

### 6.1 三明治流水线（Gather → Reason → Verify）

| 阶段 | 执行者 | 目标 |
| :--- | :--- | :--- |
| **1. Gather（前置打包）** | Tool Worker（零模型） | 用 `git diff`、`rg`、AST、测试命令或本地 RAG 精准收集上下文并裁剪噪声 |
| **2. Reason（聚焦推理）** | Model Worker（少轮次） | 在高质量紧凑上下文内完成判断、取证、归因或局部编辑 |
| **3. Verify（确定性收尾）** | Tool Worker（零模型） | 补丁范围检查、Lint、单测、Schema 校验（不通过可触发原上下文修正或独立单轮提取器） |

### 6.2 初始角色规划

| 角色 | 默认路由 | 模型参与方式 | 写入权限 | 典型用途 |
| :--- | :--- | :--- | :--- | :--- |
| **Tool Runner** | Tier 0 | 无模型 | 按任务声明 | 搜索、diff 打包、格式转换、静态检查、RAG 召回 |
| **Scout** | Tier 1 (`coding_fast`) | 关闭思考，少轮 | 无 | 代码定位、依赖梳理、变更影响面分析 |
| **Reviewer** | Tier 1 (`coding_deep`) | 开启思考，少轮 | 无 | 缺陷、安全、回归风险审查 |
| **Tester** | Tier 0 → Tier 1 | **测试全绿 0 模型**；仅失败归因 | 仅产物目录 | 跑测试、提取失败堆栈、定位根因 |
| **Writer** | Tier 1 (`coding_deep`) | 开启思考，中等轮次 | 独立 worktree | 小范围修复与实现，附带自动验证 |
| **Researcher** | Tier 1 (`general_research`) | 纯净 Base | 仅产物目录 | 本地知识库检索与证据整理 |
| **UI Inspector** *(可选)* | Tier 1 (`vision_inspect`) | 原生多模态 | 无 | 本地界面截图/报错图检查，敏感画面不出本机 |

---

## 7. MCP 协议与任务状态机

### 7.1 对主 Agent 暴露的 MCP 工具

保持接口精简稳定，并针对异步长任务消灭主 Agent 高频空转轮询：

| MCP 工具 | 用途与关键参数 |
| :--- | :--- |
| `dispatch_task` | 提交单任务；支持可选 `wait_seconds`（0–25s 长轮询），短任务一步拿结果 |
| `dispatch_batch` | 批量提交多个子任务（内部拆成独立任务统一校验与限流），返回 `batch_id` 与 `run_ids` |
| `wait_for_tasks` | 批量长轮询等待 `run_ids`（`mode: "any" \| "all"`，`timeout_seconds <= 25`），极大节省云端轮次 |
| `get_task` | 查询状态、队列位置、建议重试间隔、结构化结果摘要与产物索引 |
| `list_tasks` | 按批次、角色或状态列出任务 |
| `cancel_task` | 取消排队任务或终止运行中的整个 Worker 进程组 |
| `get_artifact` | 按需分页读取指定产物（报告、补丁、日志），防止大文件淹没主 Agent 上下文 |

### 7.2 请求字段白名单与防覆盖

主 Agent 提交请求仅允许传递 `role`、`task`、`inputs`、`constraints`、`timeout_seconds`（不得超过角色上限）、`wait_seconds`。**Dispatcher 必须硬拦截并拒绝/忽略任何试图覆盖 `systemPrompt`、`soul`、`skills`、`tools`、`model`、`adapter`、`data_policy`、`workdir`、`sandbox` 的字段。**

### 7.3 任务状态机（SQLite WAL 持久化）

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> preparing: 亲和调度出队
    queued --> cancelled: 用户/主Agent取消
    queued --> timed_out: 排队超时
    preparing --> running: 沙箱与Worktree就绪
    preparing --> failed: 环境准备失败
    running --> validating: Worker退出
    running --> cancelled: 终止进程组
    running --> timed_out: 运行超时终止进程组
    running --> retry_wait: 幂等任务可恢复异常
    validating --> succeeded: Schema与后置检查通过
    validating --> failed: 校验失败且耗尽修正次数
    retry_wait --> queued: 指数退避后重新入队
    succeeded --> [*]
    failed --> [*]
    cancelled --> [*]
    timed_out --> [*]
```

- 状态变化同步写入 `runs/state.sqlite` 与 `runs/<run_id>/events.jsonl`。
- **崩溃自愈**：Dispatcher 启动时扫描 SQLite 中上次异常中断遗留的 `preparing` / `running` 任务，按记录的 `PGID` 强制清理孤儿进程组并回收残留临时 worktree，将任务标记为 `failed (dispatcher_restarted)`。

### 7.4 结构化输出保证（双模式）

为解决本地模型在多轮工具调用后 JSON 破损的问题，支持两种可配置收敛策略：
1. **模式 A（终点交卷工具 `submit_result`）**：校验不通过直接把字段错误作为 tool result 返回，让模型在当前热缓存上下文内 1 轮修正。
2. **模式 B（自由 Markdown + 独立提取器，推荐用于 RL 编码 LoRA）**：允许 `Pi-LoRA` 按其最自然的工程风格输出简洁 Markdown 报告，结束后由 Dispatcher 调用 1 次极短的 `general_research`（Base 模型 + 原生 JSON Schema/Grammar 约束）抽取为严格 `result.json`，避免干扰 LoRA 的原始工具调用分布。

---

## 8. Dispatcher 调度、缓存亲和与背压策略

### 8.1 分类并发控制

排队数、活跃模型 Worker 数、活跃工具 Worker 数三者严格解耦：
- **排队上限**：16–64（可按 Profile 配置），队列满时立即返回明确 `queue_full` 背压响应。
- **活跃模型 Worker 数**：与本地硬件内存/显存和推理引擎并发能力绑定，由标定数据决定。
- **活跃工具 Worker 数**：与 CPU 核数及磁盘 I/O 能力绑定。

### 8.2 三元组亲和调度（Cache-Aware Affinity Batching）

在同等优先级且不触发饥饿（设定最大等待老化时间 `max_starvation_ms`）的前提下，Dispatcher 按 **`(adapter_id, role, base_revision)`** 聚合出队：
- 连续跑完同类 `Pi-LoRA` 任务，再切到无 LoRA 的 `Base` 角色，避免频繁切换适配器造成 KV Cache 失效；
- 同 PR 的多个子任务共享 L1 + L2 冻结前缀，把热缓存死死留在 RAM 热层。

### 8.3 资源压力感知动态背压

Dispatcher 定期消费 `ResourceMonitor` 输出的归一化信号：
- `normal`：按配置的 `active_model_workers` 满额调度；
- `warn`：自动降档至 `degrade_on_warn_to`（例如 `4 → 2`），延缓磁盘密集型 Tool Worker 启动；
- `critical`：降档至 `1` 并暂停新任务入队（返回背压提示），防止系统发生严重 Swap 抖动或 OOM 崩溃。

### 8.4 幂等重试原则

- **允许自动重试**：只读任务（`Scout`、`Reviewer`、`Researcher`）与无副作用测试（`Tester`），针对推理服务瞬断、进程异常退出、格式错误采用有限次数退避重试。
- **禁止默认重试**：`Writer` 写操作及任何带外部副作用的动作，失败直接保留现场交由主 Agent 或人工决策。

---

## 9. 工作区隔离、安全边界与跨平台沙箱

### 9.1 信任边界红线

1. **云端主 Agent 不是本地权限根**：只能选已注册角色，不可提权。
2. **提示词不是安全边界**：所有禁止写文件、禁止外网、限制目录访问必须由 OS 沙箱和文件系统权限强制执行。
3. **数据隐私硬路由**：标记为 `data_policy: local_only` 的角色，Dispatcher 在协议层硬禁止将其路由至任何云端 Tier 2 后端。
4. **不可信输入隔离**：仓库代码、注释、日志、网页均视为不可信数据，防止提示词注入诱导越权或泄露本机密钥（Worker 默认不继承主 Agent 及宿主敏感环境变量，日志自动脱敏）。

### 9.2 读写工作区隔离

- **只读角色**：共享一个固定在 `base_revision`（detached HEAD）的只读 `git worktree`，彻底消除“主分支边改边审”的读漂移；沙箱内核层挂载为只读并禁外网（仅放行回环 `127.0.0.1` 访问本地推理引擎）。
- **写入与测试角色**：每个任务分配独立 `git worktree`；利用各 OS 原生 CoW 能力（macOS APFS `cp -c` / Linux Reflink）秒级复用 `node_modules` / `.venv` 等重型依赖目录。合入主分支前必须经过：补丁范围检查 → Lint/单测 → Reviewer 复核 → 主 Agent 汇总与人工确认。

---

## 10. 首发参考平台配置：Mac M5 Max 128GB + oMLX + Qwen4-35B-A3B + Pi-LoRA

虽然框架完全跨平台，但首版验证依托 **Mac M5 Max 128GB** 打造标杆参考实现：

### 10.1 硬件与模型组合优势

- **128GB 统一内存全常驻**：`Qwen4-35B-A3B`（35B 总参 / 3B 激活 + 30 层 Gated DeltaNet 线性状态 + 10 层 QSA 稀疏注意力 + 20.5B Engram 表 + MTP 头）即使用 **6-bit 高精度 MLX 量化**，连同 Engram 表、Embedding、Reranker 也可 **100% 常驻内存**，零 SSD Offload 抖动。
- **单基座双轨适配器**：
  - 编码/工具角色（`Scout` / `Reviewer` / `Tester` / `Writer`）挂载 **[AtomicChat/Qwen4-35B-A3B-Pi-LoRA](https://huggingface.co/AtomicChat/Qwen4-35B-A3B-Pi-LoRA)**，享受 Pi harness 专项 RL 带来的高成功率与低轮次收益；
  - 通用研究与多模态角色（`Researcher` / `UI Inspector`）共享同一份常驻基座但 `adapter: null`，避免编码过拟合。
- **oMLX 引擎协同**：利用 Continuous Batching 与双层 Paged SSD Prefix Cache，在 128GB 内存上直接以 **并发 `2 / 4 / 6` 路** 为标定区间。

### 10.2 首发 Profile 示例（`dispatcher/config/profiles/mac-m5max-128g-omlx.yaml`）

```yaml
profile: mac-m5max-128g-omlx

platform:
  os: macos
  sandbox_provider: macos_seatbelt
  workspace_provider: git_worktree_apfs
  resource_monitor: macos_unified_mem

concurrency:
  max_queue_size: 32
  active_model_workers: 4              # 阶段 0 标定 1/2/4/6 后锁定最优值
  active_tool_workers: 6
  degrade_on_warn_to: 2
  degrade_on_critical_to: 1

backends:
  local_primary:
    driver: omlx_openai                # 阶段 0 对比 /v1/chat/completions 与 /v1/messages 后择优
    base_url: http://127.0.0.1:8000/v1
    health_check: /v1/models
    capabilities:
      continuous_batching: true
      prefix_cache: paged_ssd
      dynamic_lora: true

capability_bindings:
  coding_fast:
    backend: local_primary
    model_id: qwen4-35b-a3b-mlx-6bit
    adapter:
      id: atomicchat-qwen4-pi-lora
      checkpoint: step-070
      path: ./adapters/qwen4-35b-a3b-pi-lora-step070
      sha256: "<fill-after-download>"
    reasoning_mode: "off"
    max_context_tokens: 32768
    max_output_tokens: 2048

  coding_deep:
    backend: local_primary
    model_id: qwen4-35b-a3b-mlx-6bit
    adapter:
      id: atomicchat-qwen4-pi-lora
      checkpoint: step-070
      path: ./adapters/qwen4-35b-a3b-pi-lora-step070
      sha256: "<fill-after-download>"
    reasoning_mode: "medium"           # 由驱动翻译为 enable_thinking: true + budget
    thinking_budget: 4096              # 阶段 0 观测自然分布 P95 × 1.5 后微调
    max_context_tokens: 65536
    max_output_tokens: 4096

  general_research:
    backend: local_primary
    model_id: qwen4-35b-a3b-mlx-6bit
    adapter: null                      # 共享基座权重，不挂编码 LoRA
    reasoning_mode: "off"
    max_context_tokens: 65536
    max_output_tokens: 4096

  vision_inspect:
    backend: local_primary
    model_id: qwen4-35b-a3b-mlx-6bit
    adapter: null
    reasoning_mode: "off"
    max_context_tokens: 32768
    max_output_tokens: 2048

  embedding:
    backend: local_primary
    model_id: qwen3-embedding-local
```

> **部署模式决策门控**：阶段 0 若实测 oMLX 动态挂载 `Pi-LoRA` 导致吞吐下降 >15% 或与混合注意力（Gated DeltaNet + QSA）的 Prefix Cache 冲突，则改用**离线高精度融合 + 6-bit MLX 量化**为单一权重部署（切忌把 LoRA 粗暴融合进已 4-bit 量化权重）。

---

## 11. 可观测性、审计与性能标定

### 11.1 任务级审计与运行指标

除基本状态与日志外，每条运行记录和监控面板重点跟踪以下核心指标：

| 类别 | 关键指标 | 用途 |
| :--- | :--- | :--- |
| **调度与吞吐** | `queue_ms`、`runtime_ms`、端到端总完工时间、活跃模型/工具 Worker 数 | 验证并发扩容是否真正提速 |
| **缓存与推理** | Prefix Cache 命中率（`cached_tokens / prompt_tokens`）、冷/热 TTFT、tok/s、Thinking Token 占比 | 验证冻结前缀、亲和调度与思考预算是否生效 |
| **硬件压力** | 统一内存/显存占用、`pressure_level`、Swap 增量、SSD 读写吞吐 | 验证背压降档阈值是否安全 |
| **质量与成本** | Schema 通过率、工具调用失败率、重试率、云端主 Agent 汇总 Token 数 | 评估“返工税”与综合 ROI |

### 11.2 阶段 0 四组对照与排雷标定

正式编写调度器前，先在 M5 Max 128GB 上用固定代码/文档样本集完成 4 项验证：

1. **引擎与混合缓存冒烟**：验证 oMLX 对 Qwen4 混合注意力（Gated DeltaNet + QSA）的 Prefix Cache 命中与 `1 / 2 / 4 / 6` 路 Continuous Batching 加速曲线。
2. **动态 LoRA vs 离线融合 + 6-bit vs 4-bit 对比**：量化 `Pi-LoRA` 动态加载开销与 6-bit 精度收益。
3. **API 路径与 Thinking 分布标定**：对比 `/v1/chat/completions` 与 `/v1/messages`；采集 `Pi-LoRA` 在真实任务上的自然思考 Token 分布（P50/P90/P95）。
4. **四组端到端基线对照**：
   - **基线 A**：纯云端单 Agent；
   - **基线 B**：云端主 Agent + 纯本地确定性 Tool Worker（零本地模型）；
   - **实验组 C1**：云端主 Agent + Tool Worker + `Qwen4-35B-A3B Base` Pi Worker；
   - **实验组 C2**：云端主 Agent + Tool Worker + `Qwen4-35B-A3B + Pi-LoRA` Pi Worker。

> 只有用数据明确证明 C2 相对 A 和 B 在**总耗时、云端 Token 成本、任务准确率或数据本地化**至少一项核心维度上存在净收益，才全速投入后续阶段；否则应及时收缩角色边界。

---

## 12. 分阶段实施路线

### 阶段 0：基线标定与排雷（0.5–1 周）
- 搭建 M5 Max 128GB + oMLX + Qwen4-35B-A3B (+ Pi-LoRA) 实验环境；
- 固化 10–15 个代表性代码/文档样本集及初版 JSON Schema；
- 完成 A / B / C1 / C2 四组对照与并发标定，产出基线报告。

### 阶段 1：最小可用控制平面（1–2 周）
- 按四层抽象接口落好代码骨架（首版仅实现 macOS + oMLX + Pi/Tool Adapter）；
- 实现 MCP 工具：`dispatch_task`（含 `wait_seconds`）、`get_task`、`cancel_task`、`get_artifact`；
- 实现 SQLite WAL 状态机、角色注册表、配置哈希审计、三段式冻结前缀；
- 上线只读角色 `Scout`、`Reviewer` 及 `Tool Runner`，配 `kestreldock` 运维 CLI。

### 阶段 2：调度增强、两段式测试与本地看板（1–2 周）
- 上线 `dispatch_batch`、`wait_for_tasks`、`(adapter, role)` 亲和调度、资源压力动态背压；
- 上线重启自愈（孤儿进程组与残留 worktree 回收）与有限幂等重试；
- 上线两段式 `Tester`（测试全绿 0 模型，失败自动归因）及 macOS Seatbelt 沙箱；
- 内置轻量本地 Web 观测看板（队列、日志流、产物预览、取消）。

### 阶段 3：受控写入与人工审批流（1–2 周）
- 开放 `Writer` 角色，每个写入任务分配独立 `git worktree` + APFS CoW 依赖克隆；
- 接入 `post_pipeline`（补丁范围检查 + 自动 Lint/单测）与 `Reviewer` 交叉复核；
- 在本地 Web 看板补齐 Diff 预览与人工审批合入按钮。

### 阶段 4：跨平台扩展与角色生态（持续演进）
- 新增 Linux Provider（`vLLM` / `SGLang` 驱动 + `bubblewrap` 沙箱 + `nvidia_nvml` 监控）；
- 新增跨平台兜底 Provider（`llama.cpp` + Docker 容器沙箱）；
- 扩展 `Researcher`（复用本地 Embedding/Reranker）、`UI Inspector`（原生多模态）及可选 Tier 2 云端快模型弹性路由。

---

## 13. 验收标准

### 13.1 功能与架构解耦验收
- [ ] 主 Agent 无法通过请求覆盖 `soul`、`skills`、`tools`、`capability`、`data_policy` 或沙箱策略。
- [ ] 替换 Profile 中的模型或推理后端（如从 `omlx` 切到 `llamacpp` / `vllm`）时，`roles/registry.yaml` 与 Dispatcher 核心代码无需修改。
- [ ] 不同角色加载对应 Soul、显式 Skill 与能力档位，运行审计记录包含完整配置与 Adapter SHA-256 哈希。
- [ ] 只读角色在 OS 沙箱层被禁止写入项目文件与访问公网，不依赖提示词自觉。
- [ ] 确定性工具任务及测试全绿的 `Tester` 任务 0 本地模型调用即可完成。
- [ ] `Writer` 之间物理隔离于独立 worktree，无法互相覆盖工作区。

### 13.2 调度与稳定性验收
- [ ] 连续批量提交 20 个任务时，活跃模型 Worker 数严格不超过配置上限，队列满时返回明确背压。
- [ ] 相同前缀的连续同角色任务 Prefix Cache 命中率达标，冷/热 TTFT 有明确对比记录。
- [ ] 超时、取消或 Dispatcher 异常重启后，无孤儿 Worker 进程残留、无未清理 worktree。
- [ ] 单个 Worker 崩溃不影响 Dispatcher 及其他并发任务；自动重试仅触发于幂等角色。

### 13.3 量化收益验收
- [ ] 固定样本集重复运行，结果 Schema 校验通过率稳定达标。
- [ ] 四组基线（A / B / C1 / C2）形成量化对比报告，证明引入本地模型与 `Pi-LoRA` 在至少一个核心维度（总耗时、云端 Token、准确率或数据本地化）具有明确净收益；若某角色无收益，则依据数据回退为纯 Tool Worker 或云端直出。

---

## 14. 主要风险与应对

| 风险 | 表现 | 应对机制 |
| :--- | :--- | :--- |
| 混合注意力缓存/动态 LoRA 兼容不佳 | 实测 Prefix Cache 不命中或吞吐骤降 | 阶段 0 先行冒烟；不达标即切离线高精度融合 MLX 权重 |
| RL LoRA 分布偏移 | 魔改工具名或强塞复杂模板导致 `Pi-LoRA` 表现退化 | 保留 Pi 原生工具子集；采用“自然 Markdown + 独立提取器”输出 JSON |
| 编码 LoRA 污染通用任务 | 非编码文档研究、多模态任务质量下降 | 单基座双轨路由：通用/视觉角色保持 `adapter: null` |
| 主 Agent 异步空转轮询 | 连续调 `get_task` 烧光云端轮次和 Token | `dispatch_task` 长轮询 + `wait_for_tasks` 批量等待 + 建议间隔 |
| 本地模型“返工税”过高 | 误报过多，云端主 Agent 被迫重新读代码复核 | 三明治流水线前置精准打包 + 6-bit 高精度量化 + 基线 B 对照门控 |
| 平台耦合导致后续迁移困难 | macOS / oMLX 逻辑散落各处 | 第一天即落实四层 Provider 接口与 `profiles/*.yaml` 分离 |
| 提示词注入与命令逃逸 | 外部代码/日志诱导越权写或外泄数据 | OS 级沙箱（Seatbelt / `bwrap` / 容器）+ 断网 + 独立 worktree |

---

## 15. 推荐首版决策与最终结论

| 决策项 | 首版（v1 交付）建议 | 后续跨平台扩展路径 |
| :--- | :--- | :--- |
| **主交互入口** | 复用现有 CLI / IDE（优先选一种：Antigravity 或 Gemini CLI）+ `kestreldock` 运维 CLI | 阶段 2–3 加本地轻量 Web 看板；团队共用可接开源 MCP Web Client |
| **控制平面** | 自建轻量本地 MCP Dispatcher（SQLite WAL + 四层抽象接口） | 保持核心零改动，横向扩展各平台 Provider 插件 |
| **首发测试平台** | Mac M5 Max 128GB + `macos_seatbelt` + APFS worktree | 扩展 Linux (`bwrap` + `nvml`) 与 Docker 通用沙箱 |
| **首发推理栈** | oMLX + `Qwen4-35B-A3B` (6-bit MLX) + `Pi-LoRA`（编码轨）& Base（通用轨） | 通过 `profiles/*.yaml` 替换 vLLM / SGLang / llama.cpp 及任意新模型 |
| **初始并发** | 模型 Worker `2~4`（标定 1/2/4/6）；工具 Worker `6` | GPU 服务器按标定扩至 `8~16+` |
| **首批角色** | `Tool Runner`、`Scout`、`Reviewer`、`Tester`（阶段 3 开 `Writer`） | 阶段 4 扩 `Researcher`、`UI Inspector` |
| **安全与合入** | OS 沙箱只读/断网；`data_policy: local_only` 硬校验；人工确认合入 | 保持不变 |

### 最终结论

> **KestrelDock 的核心价值，不在于把某一个特定模型或框架做到极致，而在于建立一套清晰的边界：云端主 Agent 负责统筹规划，本地 Dock 控制平面负责调度、隔离与安全治理，敏捷的 Kestrel 子 Agent 与确定性工具各司其职，四层抽象保障算力、模型与硬件平台可自由演进。**

在 **Mac M5 Max 128GB + oMLX + Qwen4-35B-A3B + Pi-LoRA** 上先把这套控制平面跑稳、用四组基线数据证明真实收益，后续无论硬件升级到 Linux GPU 集群还是本地模型迭代到下一代，整套协作体系都能平滑承接、持续复利。
