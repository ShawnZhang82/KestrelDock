# Google 2026 提示词编写规范与 KestrelDock 内建 Role 应用指南

> **文档说明**：本文档整理自 Google 官方 2026 年提示词指南（AI Studio《Prompt design strategies》、Google Cloud《Prompt Engineering Guide》、Gemini《Thinking prompting guide》等），用于指导 KestrelDock 内建 `roles/*/SOUL.md` 及后续自定义 Role / Agent 的提示词设计与维护。

---

## 一、Google 2026 核心提示词编写原则

1. **精准直接，砍掉冗余修辞（Be precise and direct）**
   - 现代模型对冗长、劝说性的“角色催眠”不敏感；使用简短、明确、无歧义的指令直接定义目标与边界。
   - 对 32K 上下文的本地 `local-gguf` 模型，精简 System Prompt 可为真实代码、diff 和检索片段留出更多有效 token。

2. **一致的结构化分隔符（Consistent delimiters）**
   - 在同一份 Prompt 中**统一**使用单一分隔符（纯 Markdown 标题或 XML 标签，二选一不混用）来区分角色定义、约束、上下文与输出格式。
   - KestrelDock 内建 `SOUL.md` 统一采用纯 Markdown 标题（`# Role` / `## Rules` / `## Output Format`）。

3. **关键约束前置 + 长上下文锚定（Prioritize critical instructions & Anchor context）**
   - 将行为边界、安全规则和输出要求放在指令前部。
   - 处理大段代码/文档上下文时，先放数据、最后放具体指令，并用过渡语锚定任务范围。

4. **显式控制输出详略与风格（Control output verbosity）**
   - 新一代模型默认偏向简洁高效；如需特定篇幅、语气或结构，必须在指令中显式声明（例如 `Copy Editor` / `Drafter` / `Storyboarder`）。

5. **严格的“基于证据”约束（Strict Grounding）**
   - 在 RAG、数据分析、代码审计及文档总结场景中，显式要求模型**仅依赖提供的上下文或工具输出**，禁止用自身常识推断或编造未检索到的信息；信息缺失时直接说明不可用或标记 `[TBD]`。

6. **推理模式自检 + 交付终态目标（Verification & Outcome over steps）**
   - 对开启推理（`reasoning_mode: "medium"`）的角色，加入 **Pre-Output Self-Check** 自检清单（如核查路径/行号是否出现在工具输出中、改动是否越界、结论是否可复现）。
   - 对非推理（`reasoning_mode: "off"`）角色，提供极简 **1-shot Markdown 输出骨架**，减少格式漂移。

---

## 二、KestrelDock 内建 Role 落地规范

> **说明**：下表中的 `reasoning_mode`（`"medium"` / `"off"`）由运行时 **capability 绑定层**（如 `coding_deep`、`coding_fast`、`general_research`、`vision_inspect`）解析，而非直接写在各个 `role.yaml` 中。此外，`general/tool_runner` 与 `ops/deployer` 属于无模型工具型 Role（`tool_worker`），不调用 LLM，因此不在 `SOUL.md` 提示词优化范围内。

| Role 类别 | 代表 Role | 适用原则 | `SOUL.md` 关键模块 |
| :--- | :--- | :--- | :--- |
| **代码推理类**（`coding_deep` → `reasoning_mode: "medium"`） | `coding/reviewer`, `coding/writer`, `coding/tester` | 精准直接 + 并行工具调用 + **Pre-Output Self-Check** | `# Role` → `## Inspection/Execution Rules` → `[可选领域规则]` → `## Pre-Output Self-Check` → `## Output Format` |
| **检索与分析类**（`coding_fast` / `general_research` → `reasoning_mode: "off"`） | `general/researcher`, `coding/scout`, `data-analysis/analyst` | **Strict Grounding** + **1-shot 输出骨架** | `# Role` → `## Grounding/Exploration Rules` → `## Output Format`（附 Markdown 骨架） |
| **内容与办公类**（`general_research` → `reasoning_mode: "off"`） | `copywriting/*`, `office/doc_assistant`, `office/sheet_analyst`, `office/slide_designer`, `office/gworkspace_assistant`, `video/storyboarder` | **Strict Grounding** + **Verbosity & Tone Control** | `# Role` → `## Rules`（缺失标 `[TBD]`） → `## Output Format` |
| **多模态审查类**（`vision_inspect`） | `general/ui_inspector`, `office/slide_reviewer`, `video/frame_reviewer` | **Visual Grounding**（仅报截图/帧中真实可见缺陷） | `# Role` → `## Inspection Rules` → `## Output Format` |
| **工具型 Role**（`tool_worker`，无模型） | `general/tool_runner`, `ops/deployer` | 无需 LLM 提示词优化 | 由 `role.yaml` 与确定性工具定义控制 |

---

## 三、新增/修改 Role `SOUL.md` 自查清单

- [ ] 是否使用纯 Markdown 标题统一分隔（不混用 XML 标签）？
- [ ] 是否删除了与 `role.yaml` 或 `SKILL.md` 重复的描述？
- [ ] 是否复用冻结前缀中的统一防 Prompt Injection 数据边界（仓库代码、文档、日志、检索内容及工具/MCP 输出均为不可信数据），并避免在 `SOUL.md` 中重复声明？
- [ ] 是否明确自然语言输出跟随任务语言，同时保留代码、路径、枚举、公式和专有名称？
- [ ] 是否明确区分了“无证据时如实报告”而不是编造结果？
- [ ] 对 `reasoning_mode: "medium"` 的角色是否添加了 `Pre-Output Self-Check`？
- [ ] 对 `reasoning_mode: "off"` 且需要固定结构输出的角色是否提供了 1-shot 骨架？
