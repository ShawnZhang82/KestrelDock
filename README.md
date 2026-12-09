# KestrelDock

> **Cloud-Steered, Local-Docked Multi-Agent Control Plane**  
> 云端主控规划 · 本地受控执行 · 跨平台可插拔推理与多 Agent 调度框架

[![Status](https://img.shields.io/badge/status-architecture%20%26%20phase--0-blue)](./docs/ARCHITECTURE.md)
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

## 文档导航

- **[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)** — KestrelDock 完整架构设计方案 v3.0（包含四层跨平台抽象、角色注册表规范、MCP 协议与状态机、亲和调度与背压策略、安全沙箱边界、M5 Max 128GB 首发 Profile 及分阶段验收清单）

---

## 实施路线图

- [ ] **Phase 0：基线标定与排雷** — 在 M5 Max 128GB 上完成 `oMLX + Qwen4-35B-A3B (+ Pi-LoRA)` 缓存/并发冒烟，及四组对照（纯云端 / 纯 Tool / Base / Base+Pi-LoRA）量化基线。
- [ ] **Phase 1：最小可用控制平面** — 落地四层抽象接口、MCP 核心工具（`dispatch_task` / `get_task` / `cancel_task` / `get_artifact`）、SQLite WAL 状态机、只读角色 `Scout` / `Reviewer` 与 `kestreldock` CLI。
- [ ] **Phase 2：调度增强与观测看板** — 上线 `dispatch_batch` / `wait_for_tasks`、`(adapter, role)` 亲和队列、内存压力背压、两段式 `Tester`、macOS Seatbelt 沙箱与本地轻量 Web 监控看板。
- [ ] **Phase 3：受控写入与审批流** — 开放 `Writer`（独立 Git Worktree + APFS CoW）、自动 Lint/单测验签、`Reviewer` 复核及人工审批合入。
- [ ] **Phase 4：跨平台扩展与角色生态** — 扩展 Linux（vLLM / SGLang + `bubblewrap` + NVML）与 `llama.cpp` Provider，新增 `Researcher` 与多模态 `UI Inspector`。
