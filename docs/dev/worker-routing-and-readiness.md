# 模型后端、Worker 路由与三层就绪设计

> **适用场景**：排查模型 429/超时回退失效、`<think>` 截断、外部 Worker 报 `invalid_worker_inference`、`Tool Ready` 假阳/假阴性、`Worker Ready` 判定异常、或零模型降级行为。

---

## 1. 模块边界与源码清单（25 个文件）

### 1.1 推理后端与弹性路由（`dispatcher/backends/` — 6 文件）

| 源码文件 | 核心职责 |
| :--- | :--- |
| `dispatcher/backends/index.ts` | 后端实例工厂与统一注册入口 |
| `dispatcher/backends/omlx.ts` | Apple Silicon `oMLX` 协议适配器（含 KV-Cache 提示与健康检查） |
| `dispatcher/backends/openai-compat.ts` | 标准 OpenAI 兼容协议适配器（Ollama / vLLM / NVIDIA NIM / OpenRouter / 云端兼容接口），含 `<think>` 解析与响应完整性校验 |
| `dispatcher/backends/resilient-router.ts` | `ResilientBackendRouter`：多 API Key / 多模型主备切换、错误分类（`429` / `5xx` / timeout / auth）、熔断与冷却 |
| `dispatcher/backends/model-prober.ts` | 主动模型探活引擎：发送真实最小推理探测并校验可解析输出，区分配置可用与真实可推理 |
| `dispatcher/backends/loopback-proxy.ts` | 仅监听 `127.0.0.1` 的本机推理回环代理，供 `kdk_backend` 模式的外部 Worker 复用 KestrelDock 模型池 |

### 1.2 Worker 注册、推理模式与三层健康（`dispatcher/core/` — 10 文件）

| 源码文件 | 核心职责 |
| :--- | :--- |
| `dispatcher/core/backend-store.ts` | 后端与模型池持久化存储（支持 Web Dashboard 启停模型、维护多 API Key 与兜底链） |
| `dispatcher/core/worker-registry.ts` | 外部与内置 Worker 注册表（元数据、状态、能力声明） |
| `dispatcher/core/worker-inference.ts` | **v0.9.5 强契约**：校验外部 Worker 的 `inference_mode`（`kdk_backend` / `local_backend` / `self_managed_cloud`） |
| `dispatcher/core/worker-health.ts` | **P29 核心**：构建 `NodeWorkerHealthProfile` 与三层就绪状态机（`Node Ready` / `Tool Ready` / `Worker Ready`）及状态迁移观测 |
| `dispatcher/core/tool-readiness-prober.ts` | **P29 核心**：`ToolReadinessProber` 对 `ToolWorker` 执行真实沙箱探活（TTL 120s、超时 3s、连续失败 2 次触发 60s 冷却） |
| `dispatcher/core/worker-candidates.ts` | 按角色要求编译候选筛选规则并逐一评估候选 Worker/节点（`compileRoleWorkerRequirements`, `evaluateRoleWorkerCandidate`） |
| `dispatcher/core/role-fallback-plans.ts` | 按角色维度声明与解析模型/Worker 回退计划 |
| `dispatcher/core/zero-model-fallback.ts` | 当所有推理后端不可用（`isBackendUnavailableError`）时的受控零模型降级路径，配合显式履约标注防止静默伪装成功 |
| `dispatcher/core/post-pipeline.ts` | 执行后处理管线：输出清洗、Schema 校验、摘要提取、产物归集 |
| `dispatcher/core/worker-log.ts` | Worker 执行过程日志采集、截断保护与检索 |

### 1.3 Worker 适配器与工具集（`dispatcher/adapters/` — 9 文件）

| 源码文件 | 核心职责 |
| :--- | :--- |
| `dispatcher/adapters/index.ts` | `WorkerAdapter` 统一注册与工厂分发 |
| `dispatcher/adapters/tool-worker.ts` | 确定性 `ToolWorker`（不依赖 LLM 即可在沙箱中执行 `general/tool_runner` 和工作流工具阶段） |
| `dispatcher/adapters/generic-agent.ts` | 通用内置多步工具调用 Agent 适配器 |
| `dispatcher/adapters/hybrid-two-stage.ts` | 双阶段混合适配器（例如推理规划 + 确定性工具执行） |
| `dispatcher/adapters/pi-worker.ts` | `pi` 外部 coding worker 适配器（支持外部注入模型参数或走本机 loopback 代理） |
| `dispatcher/adapters/cli-worker.ts` | 通用外部 CLI Worker 封装适配器（如 Claude/Codex/自定义 CLI） |
| `dispatcher/adapters/workspace-tools.ts` | 文件读取、检索、目录列举、补丁/构建测试等工作区确定性工具 |
| `dispatcher/adapters/office-ooxml.ts` | `.docx` / `.xlsx` / `.pptx` 原生 OOXML 结构读写与审校工具 |
| `dispatcher/adapters/ops-deployment-tools.ts` | 面向 `ops/deployer` 角色的受控发布/健康检查/升级运维工具 |

---

## 2. 核心设计原理与不变量

### 2.1 三层节点就绪模型（P29 — `worker-health.ts` + `tool-readiness-prober.ts` + `model-prober.ts`）

历史版本仅用单一 `backends_ok` 或汇总 `backend.summary.health == "ready"` 判断节点可用性，导致两个严重缺陷：（1）某节点一个备用后端离线就把整机标为 `degraded`，连带阻断所有推理和工具任务；（2）纯工具节点或 API Key 失效节点无法被精确区分。

P29 将健康度解耦为三个正交层级：

1. **Tier 1 — `Node Ready`**：节点在线、心跳处于 `fresh` 窗口、联邦协议版本兼容。
2. **Tier 2 — `Tool Ready`**：由 `ToolReadinessProber` 周期性在真实沙箱内执行最小工具探活（默认 `TTL=120s`，`timeout=3s`）。若真实任务中连续 2 次工具失败（`DEFAULT_TOOL_FAILURE_THRESHOLD = 2`），立即进入 60s 冷却期并降级 `Tool Ready`，防止故障节点持续吞噬工作流工具阶段。
3. **Tier 3 — `Worker Ready`**：由 `ModelProber` 与运行时真实调用反馈共同驱动，要求至少一个目标角色所需模型后端真实完成一次推理并通过结果完整性校验（排除空响应、纯 `<think>` 截断、401/429 持续失败）。

调度与工作流匹配时：
- 工具型角色（如 `general/tool_runner`）只需 `Node Ready && Tool Ready`。
- 推理型角色只需目标角色对应的后端链路满足 `Worker Ready`，不再因无关后端离线而被整机一票否决。

### 2.2 外部 Worker 推理模式强校验（v0.9.5 — `worker-inference.ts`）

`validateExternalWorkerInferenceConfig` 和 `resolveExternalWorkerInference` 强制三种显式互斥模式，杜绝“看似本地运行却悄悄外发云端 API”的配置漂移：

| `inference_mode` | 必填条件 | 禁止字段 | 适用场景 |
| :--- | :--- | :--- | :--- |
| `kdk_backend` | `use_node_backend_proxy: true` | 不得填写 worker 级 `backend` / `model_id` | 让 `pi-worker` 等外部 Worker 复用本节点 `loopback-proxy.ts` + `ResilientBackendRouter` 弹性模型池 |
| `local_backend` | `network_policy: "local_only"` + `backend` + `model_id` | 禁止外网 egress | 外部 Worker 直连本机 Ollama / vLLM / oMLX |
| `self_managed_cloud` | `network_policy: "allow_egress"` | 不得填写 worker 级 `backend` / `model_id` | 外部 Worker 自行管理云端模型凭据与调用 |

### 2.3 多模型弹性路由与履约诚实性（P22 / P27）

- `ResilientBackendRouter` 维护按优先级排序的 `RoutedModelCandidate[]`：遇到可重试错误（`429` / `502` / `503` / `504` / 网络超时）时立即切换到下一个健康候选，并对故障候选施加退避冷却。
- 对于推理型模型（如 DeepSeek-R1 / Qwen-Thinking 等输出 `<think>` 的模型），`openai-compat.ts` 会识别并剥离思考块，同时检测“耗尽 `max_tokens` 仍无正文”的截断情形，判定为推理失败而非把残缺思考文本当作有效结果。
- 当所有模型候选均不可用时，仅允许在策略许可下进入 `zero-model-fallback.ts`，并在返回元数据中显式标记降级履约状态（P27）。

---

## 3. 高频 Bug 定位速查表

| 现象 / 错误码 | 首查源码文件 | 排查方向 |
| :--- | :--- | :--- |
| 模型未自动切到兜底 Key / 兜底模型 | `dispatcher/backends/resilient-router.ts`, `backend-store.ts` | 检查错误类型是否被归类为不可重试（如 `400`），以及兜底候选是否被标记为禁用或仍在冷却期 |
| 推理模型返回空内容或只剩 `<think>` | `dispatcher/backends/openai-compat.ts`, `model-prober.ts` | 检查 `reasoning_content` / `<think>` 解析分支与角色 `max_tokens` 配额 |
| 报 `invalid_worker_inference` | `dispatcher/core/worker-inference.ts` | 对照 2.2 节三种 `inference_mode` 互斥约束核对 Worker 配置 |
| `Tool Ready` 突然变 `unavailable` | `dispatcher/core/tool-readiness-prober.ts`, `worker-health.ts` | 检查是否连续 2 次触发工具失败进入 60s 冷却，或底层沙箱探活超时（>3s） |
| `pi-worker` 无法访问模型池 | `dispatcher/backends/loopback-proxy.ts`, `dispatcher/adapters/pi-worker.ts` | 核对 `127.0.0.1` 回环代理端口注入、临时 Token 以及 Linux `LinuxInferenceBroker` 放行 |
| 任务失败却错误返回成功 / 未标注降级 | `dispatcher/core/zero-model-fallback.ts`, `post-pipeline.ts` | 检查 `fulfillment` 状态字段赋值路径与 `isBackendUnavailableError` 判定条件 |
