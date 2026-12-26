# `topic-to-narrated-video` (v4.2.0) 架构边界与维护指南

本文档固化 KestrelDock (`kdk`) 平台通用 Workflow 机制与 `topic-to-narrated-video` 工作流专属资产的职责边界，便于后续复用、跨节点迁移与在 Web Dashboard 中维护。

---

## 1. KestrelDock 平台通用机制（引擎内置，所有工作流复用）

以下能力由 KestrelDock 控制平面原生提供，编排新工作流时直接声明即可，无需重复实现：

- **版本化生命周期**：`draft -> validate -> publish -> deprecate / archive / rollback`，每次运行冻结不可变 `snapshot` 与 `definitionHash`。
- **DAG 编排与五类节点**：`agent`（LLM 角色）、`worker_tool`（确定性工具）、`quality_gate`（质量门控）、`approval`（HITL 人工审批）、`artifact`（交付物登记），支持条件边（`condition`）。
- **变量与数据流映射**：引擎统一解析 `$input.*` 与 `$node.<id>.*` 并在阶段间传递。
- **能力驱动的跨节点放置**：依据 `roleReadinessPolicy` 与 `runtimeDependencies`（二进制、CJK 字体、自定义工具、外网出站、CPU 核数等）在联邦节点间自动完成 `per_stage` 调度。
- **HITL 人工审批与局部返工**：暂停并返回紧凑审阅包（`approvalContext`），支持 `decisions`、`redo_stages` 与 `input_overrides`。
- **质量门控与有界返工**：消费 `verificationResult` / `semanticEvaluation`，支持 `maxReworkIterations` 阻断升级。
- **产物与联邦分发**：短时效 SHA-256 签名下载流、Artifact 血缘追踪（`lineage`）、脱敏 `.kdkwf` 工作流包导入/导出、以及 Hub 到节点的 SHA-256 自定义工具同步（`sync-tools` / `pull-tool`）。

---

## 2. 本工作流专属流程要求与资产（`topic-to-narrated-video@4.2.0`）

### 2.1 阶段拓扑与质量关卡
1. **并行创作层**（自动路由至具备推理能力的节点，如 `gcp-us` / `mac-m5` / `tokyo-vps`）：
   - `research_outline`（`copywriting/drafter`）
   - `quant_data_verify`（`data-analysis/analyst`）
   - `visual_blueprint`（`office/slide_designer`）
2. **文案校验与审批（Gate #1）**：
   - `validate_deck_spec`（确定性占位符与结构校验）
   - `review_content_quality`（`copywriting/copy_editor` 独立审校打分）
   - `copy_approval`（人工审批 #1）
3. **动态编译、PPT 渲染与视觉门控（Gate #2）**：
   - `compile_deck_spec`（消费本次运行上游输出，生成当次专属 `deck_spec.json`，兼容 `charts`/`chart` 及 `series`/`values`/`data`，禁止回退旧文件）
   - `render_topic_deck`（调用 `render_deck.py` 生成 300-DPI 图表/示意图与 16:9 PPTX）
   - `ppt_qa_check` + `ppt_qa_gate`（校验页数、主题对齐、≥75% 图文密度、演讲者备注，经 `soffice` + `pdftoppm` 光栅化非空白检查并产出 `slides_preview_grid.png`）
   - `ppt_approval`（人工审批 #2）
4. **配音、视频编码与终审（Gate #3）**：
   - `synth_topic_tts`（Edge-TTS 并发合成每页 MP3 与 VTT 时间戳）
   - `encode_topic_video`（PPTX 光栅化 1080p PNG + 合成软字幕 MP4 与 SRT）
   - `media_qa_check` + `final_qa_gate`（`ffprobe` 检查 1080p、音视频流、音画同步与 SRT 合法性）
   - `video_review_approval`（人工审批 #3，支持换音色/字幕局部返工，或决定 `burn_hardsub`）
   - `burn_final_hardsub`（条件分支：仅 `burn_hardsub == true` 时压制硬字幕）
   - `deliverables_artifact`（归档登记最终交付物）

### 2.2 专属自定义工具（`~/.kestreldock/tools/`）
- `validate_deck_spec`
- `compile_deck_spec`
- `render_topic_deck`
- `ppt_qa_check`
- `synth_topic_tts`
- `encode_topic_video`
- `media_qa_check`
- `burn_topic_hardsub`

### 2.3 底层媒体渲染脚本与运行环境（`~/.kestreldock/pipelines/topic-video/`）
- `render_deck.py`（Matplotlib + python-pptx，已注册 NotoSansCJK Regular + Bold）
- `synth_tts.py`（edge-tts）
- `encode_video.py`（LibreOffice + pdftoppm + ffmpeg）
- `.venv/`（Python 依赖：`python-pptx`, `matplotlib`, `numpy`, `Pillow`, `edge-tts`）
- 渲染节点系统依赖：`soffice`、`pdftoppm`、`ffmpeg`、`ffprobe`、Noto CJK 字体、访问 `speech.platform.bing.com:443` 外网出站。

---

## 3. Web Dashboard (`kdk web`) 维护边界

访问 `http://127.0.0.1:8787` → **Workflow Studio**：
- **可直接在 Web UI 完成**：DAG 可视化（含条件边虚线标注）/JSON 双模式编辑、节点 Prompt / `inputMappings` / `outputFields` / `qualityGatePolicy` / `runtimeDependencies` 修改、历史版本载入与 `PUT` 草稿原地更新、实时校验与放置预览、草稿/发布（含破坏性升级确认）/回滚生命周期管理、表单启动、内联 `approvalContext` 审批卡片（含 `decisions` / `redo_stages` / `input_overrides`）、血缘追踪、Fleet Readiness 查看、一键 `sync-tools` 以及 `.kdkwf` 导入导出。
- **需通过 CLI / MCP 或节点部署维护**：自定义工具源码（`~/.kestreldock/tools/*/run.*`）、底层 Python 渲染管线（`~/.kestreldock/pipelines/topic-video/*.py`）及渲染节点 Python `.venv` 环境（注意：`.kdkwf` 工作流包与 `sync-tools` 仅同步工作流定义与单文件自定义工具，跨节点迁移渲染能力时需同步配置目标节点的 `pipelines/topic-video/` 目录与 `.venv`）。
