# KestrelDock

> **Cloud-Steered, Local-Docked Multi-Agent Control Plane**  
> 云端主控规划 · 本地受控执行 · 跨平台可插拔推理与多 Agent 调度框架

[![Status](https://img.shields.io/badge/status-phase--0..4%20complete-brightgreen)](./docs/ARCHITECTURE.md)
[![Protocol](https://img.shields.io/badge/protocol-MCP-purple)](./docs/ARCHITECTURE.md#7-mcp-协议与任务状态机)
[![Architecture](https://img.shields.io/badge/docs-Architecture%20v3.0-green)](./docs/ARCHITECTURE.md)

**KestrelDock** 是一个面向工程落地的混合多 Agent 协作与控制平面框架：

- **Kestrel（红隼）**：受云端强模型指派、在明确边界内敏捷出击并干净回传结果的轻量本地子 Agent（`Scout`、`Reviewer`、`Tester`、`Writer` 等）。
- **Dock（坞站）**：本地无头 MCP Dispatcher，作为统一的调度中心与安全信任边界，提供分类有界并发、前缀缓存亲和、OS 级沙箱隔离、Git Worktree 写隔离以及版本化角色注册表。

---

## 核心理念

1. **云端强规划 + 本地稳执行**：由云端强模型（Kimi / Gemini CLI / Antigravity 等）负责任务理解、拆解、交叉审查与最终汇总；本地执行层处理边界清晰、上下文可控、或有强隐私本地化要求的子任务。
2. **三明治流水线（Gather → Reason → Verify）**：先用确定性 Tool Worker 打包精准上下文（零模型消耗），再让本地模型做短轮次聚焦推理，最后由确定性工具执行 Lint、单测与 Schema 校验，大幅降低本地模型的“返工税”。
3. **不锁死硬件、引擎与模型（四层可插拔抽象）**：
   - **推理引擎层（`InferenceBackend`）**：支持按平台切换 **oMLX**（Apple Silicon）、**vLLM / SGLang**（Linux GPU）、**llama.cpp / Ollama**（通用跨平台）及可选云端快模型补充层。
   - **能力档位层（`Logical Capability`）**：角色只绑定逻辑能力档位（`coding_fast` / `coding_deep` / `general_research` / `vision_inspect`），更换本地模型或可选 LoRA 适配器零核心代码改动。
   - **平台隔离层（`PlatformProvider`）**：自动适配 macOS（Seatbelt + APFS CoW）、Linux（`bubblewrap` + Reflink + NVML）与 Docker 容器沙箱。
   - **执行器层（`WorkerAdapter`）**：支持 `PiWorkerAdapter`、`GenericAgentAdapter` 与纯确定性 `ToolWorkerAdapter`。
4. **复用现有交互入口**：主对话直接复用你习惯的 CLI / IDE（Antigravity / Gemini CLI / Kimi CLI），零重复造轮子；配合 `kestreldock` 运维 CLI 与本地轻量只读 Web 看板用于任务追踪、日志查看、Diff 预览与人工审批。

---

## 总体架构

```text
用户（Gemini CLI / Kimi CLI / Antigravity + 本地 Web 观测审批看板）
                          │
                          ▼
              云端主 Agent（规划 / 拆解 / 交叉审查 / 汇总）
                          │ MCP（含长轮询 wait_seconds + wait_for_tasks）
                          ▼
      KestrelDock 本地 MCP Dispatcher（SQLite WAL 状态机 · 亲和调度 · 沙箱治理）
         ┌────────────────┼────────────────┐
         ▼                ▼                ▼
  Tool Worker Pool  Kestrel Worker Pool  (可选) 云端快模型
  (零模型确定性)    (Pi / Generic + 沙箱)  (仅 cloud_allowed)
         └────────────────┼────────────────┘
                          ▼
        可插拔本地推理引擎（oMLX / vLLM / SGLang / llama.cpp）
        └─ 可替换基座模型 + 可选动态/融合 LoRA + Embedding/Reranker
```

---

## 首发参考配置（Reference Platform）

框架本身完全跨平台，首版标杆测试与基准标定基于以下组合推进：

- **测试硬件**：Mac M5 Max 128GB（统一内存全常驻，无需 SSD 卸载核心权重）
- **推理引擎**：`oMLX`（Continuous Batching + 双层 Paged SSD Prefix Cache + 模块化 LoRA）
- **基座模型**：`Qwen4-35B-A3B`（6-bit MLX 高精度量化起步，单基座双轨路由）
- **编码增强**：[AtomicChat/Qwen4-35B-A3B-Pi-LoRA](https://huggingface.co/AtomicChat/Qwen4-35B-A3B-Pi-LoRA)（编码/工具角色挂载，通用文档与多模态角色保留纯净 Base）

---

## 快速开始（TypeScript / Node.js）

前置条件：Node.js `>=22.5`（使用内置 `node:sqlite`）、`git`、`rg`、`pi` CLI，以及本地推理引擎（如 `oMLX` / `vLLM` / `llama.cpp`）。

```bash
# 1. 安装依赖并编译
npm install
npm run build

# 2. 检查后端健康、内存压力与注册角色
node dist/dispatcher/cli/index.js status
node dist/dispatcher/cli/index.js roles

# 3. 运行离线单元测试（策略防覆盖 / SQLite WAL / 并发背压 / macOS Seatbelt / Benchmark）
npm test

# 4. 运行 Phase 0 真机基准标定（输出 report.json 与 report.md）
npm run benchmark -- --suite all --concurrency 1,2,4

# 5. 启动本地轻量 Web 观测看板（默认仅监听 127.0.0.1:8787）
npm run web

# 6. 生成 Antigravity / MCP 客户端配置片段
node dist/dispatcher/cli/index.js antigravity-config
```

也可以通过 CLI 直接试跑各角色：

```bash
# 零模型确定性工具
node dist/dispatcher/cli/index.js dispatch --role tool_runner --task "Snapshot repo" --tool repo_snapshot --sync

# 两段式 Tester（测试全绿 0 模型；失败时自动唤醒本地模型只读归因）
node dist/dispatcher/cli/index.js dispatch --role tester --task "Run project unit tests" --sync

# 本地 Scout 角色（macOS Seatbelt 只读断网沙箱 + Pi + oMLX）
node dist/dispatcher/cli/index.js dispatch --role scout --task "Locate policy validation entry points" --paths dispatcher/core --sync

# 知识库研究（local_rag_retrieve 前置检索 + 纯净 Base 模型 GenericAgentAdapter）
node dist/dispatcher/cli/index.js dispatch --role researcher --task "Summarize four-layer abstraction" --paths docs/ARCHITECTURE.md --sync

# 本地多模态 UI 检查（local_only，敏感截图不出本机，直连本地 VLM）
node dist/dispatcher/cli/index.js dispatch --role ui_inspector --task "Check screenshot for layout issues" --paths path/to/screenshot.png --sync

# 受控 Writer 角色（独立 git worktree + APFS CoW + 自动范围/测试验签 + 人工审批合入）
node dist/dispatcher/cli/index.js dispatch --role writer --task "Fix bug in src/foo.ts" --paths src/foo.ts --sync
node dist/dispatcher/cli/index.js diff <run_id>
node dist/dispatcher/cli/index.js review-patch <run_id>   # 可选：派发 Reviewer 交叉复核
node dist/dispatcher/cli/index.js approve <run_id> --note "LGTM"
# 或 node dist/dispatcher/cli/index.js reject <run_id> --note "Discard"
```

---

## 文档导航

- **[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)** — KestrelDock 完整架构设计方案 v3.0（包含四层跨平台抽象、角色注册表规范、MCP 协议与状态机、亲和调度与背压策略、安全沙箱边界、M5 Max 128GB 首发 Profile 及分阶段验收清单）
- **[docs/PHASE0_BASELINE.md](./docs/PHASE0_BASELINE.md)** — M5 Max 128GB + oMLX (`Qwen4-35B-A3B`) Phase 0 实机基准标定报告

---

## 实施路线图

- [x] **Phase 0：基线标定与排雷** — 完成 `kestreldock benchmark` 跨平台标定工具、固定回归样本集，并在 M5 Max 128GB + oMLX 上完成 Prefix Cache、1/2/4 路并发曲线、Thinking 分布及 Baseline B vs Experiment C 对照标定（详见 [PHASE0_BASELINE.md](./docs/PHASE0_BASELINE.md)）。
- [x] **Phase 1：最小可用控制平面** — 落地四层抽象接口、完整 MCP 工具集（`dispatch_task` / `dispatch_batch` / `wait_for_tasks` / `get_task` / `list_tasks` / `cancel_task` / `get_artifact`）、SQLite WAL 状态机与崩溃自愈、macOS Seatbelt 只读断网沙箱、三段式冻结前缀、只读角色 `Tool Runner` / `Scout` / `Reviewer` 与 `kestreldock` CLI。
- [x] **Phase 2：调度增强、两段式测试与观测看板** — 上线两段式 `Tester`（测试全绿 0 模型，失败自动唤醒只读归因，命令白名单硬校验）、幂等任务指数退避重试（`retry_wait`）、亲和批量出队验证，以及本地轻量 Web 监控看板（`http://127.0.0.1:8787`，SSE 实时队列/事件与日志流/产物预览/一键取消）。
- [x] **Phase 3：受控写入与审批流** — 开放 `Writer`（独立 Git Worktree + macOS APFS CoW 依赖克隆、`worktree_rw_no_net` 沙箱、严格非幂等）、退出前确定性 `post_pipeline`（`patch_scope_check` 范围守卫 + `patch.diff` 生成 + `project_lint_and_test` 自动验签）、`Reviewer` 交叉复核，以及 Web 看板与 CLI 人工审批合入/拒绝流。
- [x] **Phase 4：跨平台扩展与角色生态** — 新增 Linux Provider（`bubblewrap` 沙箱 + `cp --reflink=auto` worktree + `nvidia-smi` NVML 显存监控）、Docker 容器兜底 Provider、通用 `GenericAgentAdapter`、确定性 `local_rag_retrieve` 检索，并正式启用 `Researcher` 与多模态 `UI Inspector`（本地 VLM 视觉审查）。
