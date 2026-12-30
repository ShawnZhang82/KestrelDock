# 对话框思考深度选择器设计（短设计）

日期：2026-12-30
状态：待批准

## 1. 背景与目标

旺财当前使用的 `general_research` 绑定 `reasoning_mode` 为 `'off'`，且 `OmlxBackend.translateReasoningParams` 只传 `enable_thinking` 开关、忽略深度档位，导致生成复杂 HTML 时模型没有真正的推理过程，产出细节一般。

目标：在聊天输入框工具栏提供**消息级思考深度选择**，仅对本次发送的任务（及其提案汇总）生效，不修改全局 `backends.yaml`；同时在本地 omlx 后端真实传递推理档位参数，确保档位确实改变推理行为，并预留足够的输出 token 预算防止“思考 + HTML 源码”把输出撑爆截断。

## 2. 已实测确认的底层事实

对本地 `127.0.0.1:8800` 的 `Qwen4-35B-A3B-Uncensored-MLX-AD-8bit` 实测：
- `enable_thinking: false`：思考 token = 0；
- `enable_thinking: true`（默认）：思考 token ≈ 110（小题基准）；
- 加 `reasoning_effort: 'low'`：思考 token ≈ 51（明显下降）；
- `reasoning_effort: 'medium' / 'high'`：思考 token ≈ 110+；`reasoning_effort` 非法值会被服务安全回退到默认（HTTP 200 不报错）。
- 本地 `max_model_len` 为 1,048,576，但 profile `max_context_tokens` 为 65,536；当前 `general_research.max_output_tokens` 为 16,384，思考 token 计入 `max_tokens`，高档位下需要提高本次运行的输出预算避免截断。

## 3. 方案对比与选择（用户已选 A）

- **方案 A（已选）消息级下拉框 + 底层档位接通**：输入框工具栏加“思考深度”下拉，随消息透传 `reasoning_mode`，后端本轮覆盖 `capability.reasoning_mode`；改动小、按需切换、不污染全局配置。
- 方案 B 直接改默认 `backends` 绑定：全局生效、无法按消息切换，且影响同绑定的所有角色与后台任务。未选。
- 方案 C 纯提示词引导：模型思考被 `off` 关闭，无真正推理通道。未选。

## 4. 具体改动设计

### 4.1 输入框 UI（`web/src/features/chat/OmniComposer.tsx`、`web/src/App.tsx`、`web/src/lib/api.ts`）
- 在 `OmniComposer` 底部 `effectiveMode === 'agent'` 工具栏（“允许委派”旁）新增 `<select data-reasoning-mode-select>`：
  - `''` → `思考：默认`（跟随系统配置，即当前 `off`）
  - `'off'` → `思考：关闭`
  - `'low'` → `思考：轻量 (low)`
  - `'medium'` → `思考：均衡 (medium)`
  - `'high'` → `思考：深度 (high)`
- 状态保存在 `OmniComposer` 并用 `localStorage`（键 `kdk_composer_reasoning_mode`）持久化，下次发送记住用户上次选择；默认 `''`。
- `OmniSubmitPayload` 增加可选 `reasoningMode?: 'off' | 'low' | 'medium' | 'high'`；`App.tsx` `handleOmniSubmit` 在 `agent` 分支调 `api.sendChatMessage` 时，仅当 `payload.reasoningMode` 非空传入 `reasoning_mode`。
- `web/src/lib/api.ts` `sendChatMessage` payload 类型增加 `reasoning_mode?: 'off' | 'low' | 'medium' | 'high'`。
- 适用范围说明（诚实边界）：下拉对 `agent` 单聊模式显示；档位在本地推理模型（`generic_agent` 驱动的旺财等）上直接生效；外部 ACP worker（Kimi 直连）的内部推理由 Kimi CLI 自管理，该参数不改变 ACP 内部思考深度（选择器 title 提示“适用于本地推理模型”）。

### 4.2 请求校验与后端透传（`types.ts`、`policy.ts`、`teams.ts`、`agent-team-service.ts`）
- `DispatchRequest`（`types.ts`）增加 `reasoning_mode?: 'off' | 'low' | 'medium' | 'high'`。
- `policy.ts`：`ALLOWED_TOP_LEVEL_FIELDS` 加 `'reasoning_mode'`；在 `validateDispatchRequest` 中校验若存在必须是 `'off' | 'low' | 'medium' | 'high'` 之一，否则抛 `PolicyViolationError('invalid_request', ...)`；把合法 `reasoning_mode` 写入返回的 `validated.request`（沿用 `persistedRequest` 展开逻辑，自动落进 `request_json`）。
- `teams.ts` `/api/agent-chat/send`：读取并白名单校验 `body.reasoning_mode`（非法值返回 400，不静默忽略），传给 `dispatcher.agentTeams.sendChatMessage({ ..., reasoningMode })`。
- `agent-team-service.ts`：
  - `sendChatMessage` 入参新增可选 `reasoningMode?: ReasoningMode`；`dispatchAndAwaitMember` 入参新增 `reasoningMode?: ReasoningMode`，构造 `dispatchTask` 请求时带上 `reasoning_mode`。
  - 主回复 `appendChatMessage` 的 `metadata` 增加 `...(input.reasoningMode ? { reasoningMode: input.reasoningMode } : {})`，供气泡展示档位徽标。

### 4.3 执行层覆盖与输出预算保护（`task-execution-engine.ts`、`generic-agent.ts`、`subagent-proposal-service.ts`）
- `executeTaskLifecycle`（首次执行与重试都汇聚到这里，`request: DispatchRequest` 已透传到该函数）在构造 `execCtx` 前，若 `request.reasoning_mode` 存在且 `capability` 存在，构造本轮有效 capability 覆盖：
  - `reasoning_mode: request.reasoning_mode`；
  - 当 `reasoning_mode !== 'off'` 时，`max_output_tokens = Math.min(Math.floor(capability.max_context_tokens * 0.75), Math.max(capability.max_output_tokens, 32768))`（对 65,536 上下文得到 32,768 输出预算，给思考 + HTML 留足空间；`off` 或默认未指定时保持原值）。
  - 将该有效 `capability` 传给 `execCtx`（`generic-agent.ts` 原有 `ctx.capability.reasoning_mode` 逻辑自然读到新档位，无需大改）。
- `subagent-proposal-service.ts` 提案汇总（`buildSubagentSynthesisPrompt` 调用后的 `dispatchTask`，含非 direct_write 的 LLM 汇总分支）：从 `stateStore.getTask(proposal.parentRunId)?.requestJson` 解析 `reasoning_mode`（若合法），一并放入汇总任务的 `dispatchTask` 请求，让选定的深度延续到汇总生成阶段（direct_write 是确定性回复本就不调 LLM 汇总，不受影响）。

### 4.4 气泡档位标识（`ConversationStage.tsx`）
- 助手气泡头部已有状态标签区：当 `metaObj['reasoningMode']` 为合法档位时显示小徽标，如 `思考：深度` / `思考：轻量` / `思考：关闭`（`默认` 不显示徽标，避免噪音）。

### 4.5 omlx 驱动档位透传（`dispatcher/backends/omlx.ts`）
- `translateReasoningParams` 对非 `'off'` 档位改为返回：
  `{ reasoning_effort: reasoningMode, chat_template_kwargs: { enable_thinking: true, reasoning_effort: reasoningMode } }`（已实测该组合在本地 omlx 返回 HTTP 200 且 `low` 与默认思考量显著不同）。

## 5. 测试与验收

- 后端 TDD 单测：
  - `policy.ts` `validateDispatchRequest` 接受合法 `reasoning_mode` 并写入 `validated.request.reasoning_mode`，拒绝非法值；
  - `OmlxBackend.translateReasoningParams` 在 `off` 时发 `enable_thinking: false` 且不带 `reasoning_effort`，在 `low/medium/high` 时同时带 `reasoning_effort` 和 `enable_thinking: true`（可用真实子类实例调用或通过 `chatCompletion` mock fetch 断言请求 body）；
  - `executeTaskLifecycle` 覆盖后的 `ctx.capability`：选 `'high'` 时 `reasoning_mode === 'high'` 且 `max_output_tokens >= 32768`（65k 上下文下）；未指定或 `'off'` 时保持原 `max_output_tokens`（通过 mock adapter 捕获 `execCtx.capability` 验证）；
  - 提案 LLM 汇总继承父请求 `reasoning_mode`（在现有 `subagent-proposal-service` 测试夹具上加断言）。
- 前端纯函数/组件源断言 + `npm run typecheck` + `npm run build` + 完整 `npm test`（要求保持 100% 全绿）。
- 真实端到端：重启 8790 与 8787 服务，通过 API 以 `reasoning_mode: 'high'` 给旺财发一次简单生成请求，确认子任务请求 JSON 带 `reasoning_mode: 'high'`、`worker.log` 出现非零 reasoning token（`reasoning=` 或 `rc` 指标非零），且回复 metadata 带 `reasoningMode: 'high'`；完成后将改动 commit 并 push 到 GitHub（延续用户已明确的固化流程）。

## 6. 默认决定（交由实施者）

- 选择器只在 `agent` 单聊模式显示，默认项为 `''`（跟随系统默认，保持向后兼容）；`localStorage` 记住上次选择。
- 非 `off` 档位的输出预算下限设为 32,768（不超过上下文窗口的 75%），不改全局配置。
