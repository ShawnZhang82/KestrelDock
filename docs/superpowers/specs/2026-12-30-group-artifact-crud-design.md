# 群聊产出物驱动多轮讨论与版本化 CRUD 设计（已获用户确认）

日期：2026-12-30

## 目标与已确认原则

用户认可「产出物驱动」方案：
1. **每次群聊总结都必须有真实落盘的产出物文件并附可打开卡片，绝不只产一段文本**。卡片指向该次总结的**不可变版本快照**（历史总结的卡片永远打开那一版内容，不被后续更新覆盖）。
2. **多轮讨论基于当前产出物做增删改查（CRUD）**：prompt 注入当前产出物文件全文（不再依赖 200 字截断的聊天摘要），成员围绕当前版本提出增/删/改/保留意见，未提及条款保持不变，避免参数漂移。
3. **分级产出策略（默认）**：
   - 讨论阶段每次总结产出**方案规格文件** `plan.md`（同时保存 `versions/plan-v<N>.md`）。
   - 当用户要求「按方案生成 HTML/交付物」时，直接读取当前 `plan.md` **全文**作为唯一事实源生成目标交付文件（如 `tetris.html`，跳过重新多轮讨论），并更新产出物阶段为 `delivery`、快照到 `versions/<stem>-v<N>.<ext>`。
   - 进入交付阶段后，用户再提修改（如「把标准档 DAS 改成 115ms」）直接在当前目标文件上增量修改、回归自测，产新版本快照。
4. **跨节点安全**：所有版本快照与当前方案文件统一由主控节点（本机）落盘在工作区；远端成员只通过 prompt 全文参与讨论/评审，不各自在远端机器写分叉副本。

## 意图分类（纯函数，可单测）

`classifyGroupArtifactIntent(prompt, activeArtifactStage | null)`：
- `'direct_deliver'`：明确要求按方案/讨论结果生成 HTML/代码/文档等交付物（或「生成可执行的html」「基于以上方案产出」等）。若已有 `discussion` 阶段 `plan.md` -> 跳过讨论直接交付；若尚无产出物/定稿但近期有 summary -> 用最近 summary 全文做方案源；若连 summary 都没有 -> 先正常多轮讨论产 `plan.md`，随后在同一 turn 内继续交付目标文件。
- `'artifact_query'`：已有产出物时询问当前参数/内容是什么（不修改文件，回答文本但 summary 气泡仍挂当前版本卡片）。
- `'artifact_crud'`：已有产出物且指令为修改类（「把/将/修改/删除/新增/换成/改为/更新…」等）：
  - 当前 `stage === 'discussion'`（方案文件）：走基于当前 `plan.md` 全文的聚焦多轮 CRUD 讨论（沿用 `discussionRounds` 轮数约束），合并产出完整新版 `plan.md`（v+1）并快照。
  - 当前 `stage === 'delivery'`（目标代码/HTML）：跳过方案重讨论，选主写者（优先本地代码执行角色如 writer/coding 成员）直接在原文件上增量修改并自测，产出目标文件 v+1 快照。
- `'fresh_discussion'`：新话题或明确要求重新讨论。走多轮方案讨论（不产目标代码），总结落盘 `plan.md` 新版本（版本号单调递增）。
- 兜底规则：无匹配时，有活跃产出物且无新话题关键词默认 `'artifact_crud'`，无活跃产出物默认 `'fresh_discussion'`。

## 存储与工作区

- `agent_chat_thread_meta` 新增可空列（`schema.ts` DDL + PRAGMA 迁移）：`active_artifact_path TEXT`、`active_artifact_version INTEGER`、`artifact_stage TEXT`、`active_artifact_workspace TEXT`。
- `TeamRepository` + `StateStore`：`getThreadArtifact(threadId)`、`setThreadArtifact(threadId, info | null)`（upsert 仅更新 artifact 字段，保留 `group_policy` 与 `discussion_rounds`）。
- `getGroupConfig`（service 层）返回 `activeArtifact`（`{ path, version, stage } | null`），供前端顶栏显示「当前产出物 plan.md · v2」。
- `AgentTeamServiceDeps` 新增可选 `resolveArtifactWorkspaceDir?: (threadId) => string`，在 `dispatcher.ts` 接线为 `path.join(config.paths.workspacesDir, 'chats', sanitizedThreadId)`（与任务执行引擎默认线程工作区公式一致）；`startGroupTurn` 传 `artifactWorkspaceDir`（显式 `input.workspace` 优先）给 `runTurn`。直接调 `orchestrator.runTurn` 未传时回退到系统临时目录，确保测试不污染真实工作区。

## 文件快照与下载接口

- 方案文件：canonical 固定 `plan.md`；快照 `versions/plan-v${version}.md`。
- 目标文件：canonical 保持原文件（如 `tetris.html`），若执行者改写在同工作区则后端将其复制快照到 `versions/<stem>-v${version}${ext}`。若执行在远端导致本地无此文件，回退使用已有的 `execFiles` 远端验证卡片。
- 卡片 `ChatFileAttachment`：`source: 'workspace'`，`name` 为快照文件名（天然带 `-v<N>` 版本号），`downloadUrl`/`previewUrl` 指向新接口：
  `GET /api/agent-chat/threads/:threadId/artifact-file?path=<snapshotRelPath>`（`&inline=1` 预览）。
- 新路由（注册在 `teams.ts` 通用 `/threads/:id` 匹配之前）：
  - 校验 `path` 必须是 `activeArtifact.path` 或以 `versions/` 开头且无 `..` 的相对路径；
  - 通过 `agentTeams.getGroupConfig(threadId, tenantId)` 做租户归属校验；
  - 调用 `resolveSafeWorkspaceFileForDelivery([workspaceDir], workspaceDir, relPath)` 做 realpath 边界与软链接逃逸检查（只允许工作区内文件），用 `getWorkspaceFileResponseHeaders` 返回安全预览/下载头与文件字节。

## 流程要点

- 复用现有 `purpose: 'discussion'`（本地 `completeText` 纯文本无工具）做多轮提案/CRUD 讨论；`purpose: 'consensus'` 做每轮分歧梳理（第 1 轮不提前退出，第 2 轮起达成共识可提前结束）。
- `fresh_discussion` / 方案 CRUD 的最终步骤调用 `purpose: 'plan'` 产出 `{"action":"direct","directReply":"<完整方案 Markdown 全文>","assignments":[]}`（容错提取 `directReply`，支持未闭合 assignments 边界）；后端将完整正文写入 `plan.md` 新版本，summary 气泡 content 同为该正文并附快照文件卡片与 `artifactVersion`/`artifactStage`/`discussionRoundsCompleted` 等元数据。方案修订若模型输出过短（明显只给了摘要而非全文）会做一次强调全文的补写兜底。
- `direct_deliver` 跳过讨论时：`plan` 生成 `{action, directReply, assignments, targetFileName}`，执行 prompt 中注入 **方案文档全文** 并要求严格按文档参数实现、不得擅自改参；执行后快照主目标文件、更新 thread artifact 为 `delivery`；最终 `summary` 输出交付总结，附目标快照卡片（执行者产物卡片一并合并去重）。
- 目标文件 CRUD 直接编辑时：选本地主写者（优先角色含 `writer`/`coding` 的非协调者成员），prompt 指定在原工作区相对路径上 Read/Edit 增量修改、未要求部分不动、运行自测；后端校验文件存在非空后快照 v+1，summary 输出变更与测试结果摘要并附新快照卡片。

## 前端

- `GroupConfigView` 增加 `activeArtifact?: { path: string; version: number; stage: string } | null`。
- `GroupChatBar` 在有活跃产出物时显示小标签芯片（如 `产出物 plan.md · v2`），提示当前多轮增删改查指向的版本。

## 测试

- 纯函数与存储：`group-artifact-store.test.ts`（意图分类矩阵、spec 写入+快照、目标文件快照、卡片 URL、meta 读写保留 policy/discussionRounds）。
- 编排端到端 mock：已有 `plan.md` 时 `direct_deliver` 完全跳过 `discussion` purpose 调用、执行 prompt 含 `plan.md` 中后段独特字符串（验证全文未截断）、产物快照与卡片 URL 可路由返回 200；方案 CRUD 修订写新版保留未改条款；目标 CRUD 原文件增量更新、v1/v2/v3 快照互不覆盖。
- 下载路由：正常快照路径 200，路径穿越/非产物路径拒绝。
- 全量 `npm test`、typecheck、本机重启后在真实「测试团队」群跑「新讨论出方案文档卡片 → 基于方案直接生成 HTML → 继续改参数产新版本」实测。
