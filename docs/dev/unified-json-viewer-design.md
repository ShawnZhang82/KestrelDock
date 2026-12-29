# Dashboard 统一 JSON 展示模板设计

> 日期：2026-12-29 · 目标：所有只读 JSON 文本展示框采用统一模板，告别乱截断、无层级、转义串难读的问题。

## Intent & Goals
- 提供唯一公共组件 `JsonViewer`（树形折叠 + 高亮代码双视图）与 `JsonTextViewer`（字符串自动识别 JSON/JSONL 美化，普通文本统一卡片展示），全站替换约 18 个文件 30+ 处散乱 `<pre>` JSON 框。
- 零新增依赖：语法高亮复用现有 `highlightCode(text, 'json')` 与 `.md-tok-*` / `--code-*` 主题变量。
- 取消所有只读 JSON 展示框的 `.slice(0, N)` 字符硬截断；代码视图完整输出，复制按钮复制完整美化 JSON；树形视图单节点超过阈值才折叠为预览并可点击展开。

## Non-goals / Anti-goals
- 不改可编辑 JSON 输入框（Workflow Studio 源码编辑器、MCP args 数组编辑框、Schedule JSON 默认值文本框）的内容语义，避免破坏表单解析。
- 不使用 `dangerouslySetInnerHTML` / `innerHTML`（安全测试门禁强制禁止）。
- 普通 Markdown / diff / shell 日志原文框保持原渲染，不把普通日志误判为 JSON。

## Approaches considered
1. **树形折叠 + 高亮代码双模式（已选定）**：树形适合深嵌套快速定位（默认展开前 2 层、显示子项数徽标、长字符串可展开），代码视图适合逐行对照/复制；两者一键切换。
2. 仅语法高亮代码视图：实现最轻，但深层嵌套仍无法按层级折叠。
3. 纯文本缩进美化：提升太小，不解决长行折行与结构导航。

## How it works
- **纯模型层 `web/src/lib/json-view-model.ts`**（无 DOM 依赖，单测直接覆盖并纳入 `SECURITY_TEST_FILES`）：
  - `parseEmbeddedJson(text)`：识别合法 JSON 对象/数组（以及每行均为 JSON 的 JSONL），普通字符串（含普通数字/纯文本）不误判。
  - `safeJsonStringify(value, indent=2)`：处理 `BigInt`、循环引用、特殊值，永不抛异常。
  - `normalizeJsonInput(value)`：对象/数组直接格式化；字符串若是 JSON/JSONL 则解析成结构化对象格式化，否则按原文纯文本返回（不加多余引号）。
  - `flattenJsonTree(value, expandedPaths, maxRows)`：生成稳定 path 标识的可视行模型（`keyLabel`、深度、类型、子项数、折叠预览、长字符串预览、是否可展开），支持默认展开深度、全部展开（限量保护）、全部收起、单行超长字符串展开。
  - `summarizeJsonValue(value)`：头部摘要徽标（如 `对象 · 12 键` / `数组 · 34 项`）。
- **组件层 `web/src/components/JsonViewer.tsx`**：
  - 统一卡片头（JSON 徽标 + 摘要 + 树形/代码切换 + 树形下「展开/收起」+ 代码下「自动换行」切换 + 「复制」按钮，中英随 `zh`/`lang` 自动适配）。
  - 树形视图：缩进引导线、键与值分色（复用 `--code-*` 变量）、折叠预览、长字符串点击展开完整内容；行数上限保护（1500 行，超出提示切代码视图，不丢代码/复制数据）。
  - 代码视图：`whiteSpace: pre` 默认横向滚动保持缩进层级（可切 `pre-wrap` 自动换行），完整文本无截断。
- **样式**：统一写入 `web/src/styles/shell.css`（`.kdk-json-*` 前缀，全部使用主题 CSS 变量，适配浅色/深色主题与移动端宽度）。

## Replacement coverage
- Work：`TaskDetailModal`（本地 `JsonBlock`、事件流单行 JSON 改可折叠卡片、JSON 产物预览）、`SessionDetailPanel`（JSONL transcript 美化）。
- Agents：`AgentRunDetailModal`（本地 `JsonPre`）、`AgentRouteSection`、`AgentCatalogSection`、`AgentQualitySection`、`MemoryPanel`（记忆对象折叠详情展示）。
- Workflows：`WorkflowRunDetailModal`（审批上下文、血缘、事件 payload、黑板、竞争、委派、inputs/outputs 共 7 处 `.slice` 硬截断）、`WorkflowFleetPanel`（readiness、syncResult、pullResult）、`WorkflowTemplatesPanel`（manifest、importResult）、`WorkflowStudio`（validationRaw）。
- Fleet/Ops：`UpgradeSyncSection`、`StorageSection`、`MetricsSection`、`IncidentsSection`、`CapabilityMatchCard`。
- Artifacts / Chat：`ArtifactPreviewDrawer`（`.json` 或 JSON 文本内容美化显示）、`ArenaRunDetailModal`（finalOutput）。

## Verification
- TDD：先写 `tests/unit/json-view-model.test.ts` 跑 RED，再实现纯模型 GREEN，纳入 `SECURITY_TEST_FILES`。
- 源码守卫测试：断言所有替换页面不再残留旧硬截断 JSON `<pre>` 与禁用 `innerHTML`。
- `npm run typecheck`、`npm test`、`npm run test:security` 全绿。
- 重新构建并重启本机 8787/8790，用真实 Chrome（Computer Use）逐页截图验收树形/代码切换、深色/浅色主题与长对象展开效果。
