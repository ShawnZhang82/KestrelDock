# 群聊「全员讨论后总结」多轮互评收敛 + 先方案后交付设计（短稿）

日期：2026-12-30

## 目标与用户已确认决策

- 用户确认「全员讨论后总结」（`all_discuss`）不再默认只各说一次、且第 1 轮直接做最终产物。
- 已确认的 3 项产品决策：
  1. **确认方式**：调度员在每轮讨论后自动判断是否达成共识，达成共识或达到设定最大讨论轮数后自动定稿进入交付，无需用户再回复。
  2. **按需交付**：纯分析/方案讨论只由调度员输出定稿方案正文（不强制生成代码/HTML/Word）；仅当用户原始需求明确要求代码、游戏、HTML、文档等实体交付物时，按定稿方案分派给擅长成员分工实现并输出总结。
  3. **默认讨论轮数**：默认 `2` 轮，可在群设置中调整 `1–3` 轮（1 = 单轮方案讨论后直接定稿交付，不再在讨论轮做文件）。
- 核心约束：**讨论阶段严禁产出最终交付物**（不写 HTML/代码/Office 文件、不跑实现测试），先讨论方案和问题，确认后才做最后交付。

## 数据模型与持久化

- 在 `agent_chat_thread_meta` 新增可空列 `discussion_rounds INTEGER`（`schema.ts` 新库 DDL 与 `PRAGMA table_info` 迁移 `ALTER TABLE` 同步加），`NULL` 时默认 `2`；合法值整数 `1..3`（非法值在 service/route 层报 400/Error）。
- `TeamRepository`：`getGroupConfig` 返回增加 `discussionRounds: number`；新增 `getDiscussionRounds` / `setDiscussionRounds`（upsert 时保留原 `group_policy`）；`replaceGroupMembers` 支持可选 `discussionRounds`。`StateStore` 增加对应代理方法。
- 范围：仅对当前群会话（thread）生效；不改 `agents` 角色定义、不破坏 `policy` 现有语义。

## 后端接口与执行链路

- `AgentTeamService`：
  - `saveGroupConfig` 支持 `discussionRounds` 并校验 `1..3`。
  - `startGroupTurn` 支持可选 `discussionRounds`（显式传入时写入 thread 配置），`runTurn` options 传 `discussionRounds`（orchestrator 亦从 `store.getGroupConfig` 兜底读取 `cfg.discussionRounds`）。
  - `runMember`：`purpose === 'discussion' || purpose === 'consensus'` 对本地成员走 `completeText` 纯文本通道（其系统提示已强制「禁止调用任何工具或直接创建、修改文件」）；若 `'discussion'` 的 `completeText` 异常则降级为带严禁交付物约束提示词的任务执行兜底；远端成员（`remoteAgentId`）仍在远端节点执行，但 discussion/consensus prompt 均带严禁创建文件与 Office 工具的强约束。
- 路由 `dispatcher/web/routes/teams.ts`：
  - `PUT /api/agent-chat/threads/:id/group` 接受 `discussion_rounds`（整数 1–3），传给 `saveGroupConfig`。
  - `POST /api/agent-chat/group/send` 接受可选 `discussion_rounds`，传给 `startGroupTurn`。
- `GroupRunPurpose` 扩展 `'discussion' | 'consensus'`；`RunGroupTurnOptions` 增加 `discussionRounds?: number`。

## 编排算法（`GroupChatOrchestrator` 的 `all_discuss` 分支）

参与者：`discussMembers`（多人时排除调度员；只有 1 人时用调度员本人）。`maxRounds = clamp(discussionRounds, 1, 3)`。

1. **第 1 轮（独立提案，stage `'discussing'`，成员气泡 `stage: 'reply'`, metadata `discussRound: 1`）**：
   - 强约束 prompt：严禁创建文件/写代码/跑测试，只输出：核心思路要点、关键取舍与理由、风险/问题清单、待团队确认的开放问题（≤900 字）。
   - 并发每批最多 4 人（沿用 `chunkArray`）。
2. **共识梳理与提前收敛判断（每轮后执行；第 1 轮不提前退出，仅提取 `openIssues` 聚焦第 2 轮互评）**：
   - 调度员 `purpose: 'consensus'` 严格输出 JSON：`{"consensusReached": true|false, "openIssues": "未解决分歧", "convergedPlan": "当前已收敛的共同方案要点"}`（带容错字符串边界提取，容忍 Markdown 内未转义引号）。
   - 第 1 轮后即使 `consensusReached: true` 也继续进入第 2 轮互评（成员必须先交叉看到观点）；从第 2 轮起 `consensusReached === true` 可提前结束剩余轮次（如 3 轮配置在第 2 轮达成共识即跳过第 3 轮）；未达成共识且未满设定轮数则将 `openIssues` 带入下一轮，直至设定最大轮数定稿。
3. **第 2..N 轮（互评与收敛，气泡 `stage: 'discuss'`, metadata `discussRound: r`）**：
   - prompt 包含**上一轮**全体成员发言（每条截断 1800 字）与上轮共识判断的 `openIssues`（如有），要求输出：我赞同谁的观点、我质疑/补充什么及理由、修订后的方案主张、剩余分歧（没有则明确写「无剩余分歧」），严禁产出文件。
4. **定稿与按需交付（stage `'planning'` → `'summarizing'` 或 `'executing'`）**：
   - 调度员 `purpose: 'plan'` 读取最终轮发言、定稿共识要点与原始话题，按现有 `parsePlanAssignments` 兼容 schema 输出严格 JSON：`{"action":"direct"|"delegate","directReply":"定稿方案总结正文（纯讨论时直接作为最终总结）","assignments":[{"memberKey":"...","subTask":"按定稿方案实现的具体任务","expectedDeliverable":"交付验收标准","dependsOn":[]}]}`。
   - `action !== 'delegate'` 或无有效 assignments：直接把 `directReply`（空则回退原始 summary 文本）作为 coordinator `'summary'` 气泡输出，结束 turn（纯讨论，零额外交付文件）。
   - `action === 'delegate'` 且有效 assignments：先输出定稿方案 + 分工的 coordinator `'plan'` 气泡，然后复用 `topoBatches` 并发执行 assignments（`purpose: 'execute'`，prompt 明确「严格按已定稿方案实现，不得推翻整体方案」），最后调度员 `purpose: 'summary'` 输出交付总结（含定稿要点、实际产出文件路径与结果，文件卡片 `allFiles` 优先收录本次执行产物并去重）。
5. **失败与取消**：任意取消点复用 `isCancelled(turnId)`；若第 1 轮所有讨论成员都失败，发系统提示并 `finishTurn('failed')`；部分失败时继续用成功发言讨论并在结尾发非致命系统提示。最终总结气泡 metadata 带 `discussionRoundsRequested`、`discussionRoundsCompleted`、`consensusReached`。

## 前端改动

- `group-chat-model.ts`：`GroupConfigView` 增加 `discussionRounds?: number`；`groupStageBadgeLabel(stage, speakerKind, zh, discussRound?)`：当 `discussRound` 为数字且 stage 为 `'reply'`/`'discuss'` 时返回 `第 ${n} 轮提案`（n=1）或 `第 ${n} 轮互评`；`groupTurnStageLabel` 增加 `'discussing'`（`多轮讨论中`）与 `'consensus_checking'`（`共识确认中`）。
- `ConversationStage.tsx`：调用 `groupStageBadgeLabel` 传第 4 参 `metaObj['discussRound']`，成员讨论气泡直接显示「第 1 轮提案」「第 2 轮互评」徽标。
- `use-group-chat-controller.ts`：`applyConfig` 的 `opts` 支持 `discussionRounds?: number`，保存到 `saveGroupConfig`（`discussion_rounds`），fallback/draft 状态也带上 `discussionRounds`。
- `api.ts`：`saveGroupConfig` body 类型加 `discussion_rounds?: number`。
- `GroupMembersModal.tsx`：props 加 `initialDiscussionRounds?: number` 与 `onSave` opts 支持 `discussionRounds`；在策略下拉旁加「讨论轮数」下拉（1/2/3 轮，默认 2），仅策略为 `all_discuss` 时启用，附说明「先讨论方案不做交付物，达成共识或满轮后按需产出交付」。
- `GroupChatBar.tsx`：当 `group.policy === 'all_discuss'` 时，在策略快选旁显示讨论轮数快选下拉（`讨论 N 轮`），保存到 thread 配置。

## 测试计划

- 后端单测（`tests/unit/group-live-progress.test.ts`、`tests/unit/group-chat-orchestrator.test.ts`、`tests/unit/group-chat-store.test.ts`、`tests/unit/group-chat-ui-model.test.ts`）：
  - store 默认 `discussionRounds === 2`、持久化 `1..3`、非法值拒绝、更新轮数不改 policy。
  - 默认 2 轮：round 1 prompt 含「严禁」交付物约束且 `purpose === 'discussion'`；round 2 收到第 1 轮各成员观点与 `openIssues`；达成共识（`consensusReached: true`）在第 2 轮提前结束；纯讨论 `action: 'direct'` 不触发任何 `'execute'` 调用，最终只输出定稿 `summary`。
  - 提前共识：第 1 轮后 consensus 返回 `true` 时不跑第 2 轮。
  - 需要交付物：`action: 'delegate'` 带 assignments 时才调用 `purpose: 'execute'` 执行分工并产总结。
  - `discussionRounds: 1` 时只跑一轮提案，不做 consensus，直接定稿；既有 live-progress 测试显式设 `discussionRounds: 1` 保持验证单轮气泡语义。
- 全量 `npm test`、`npm run typecheck`、`npm run build`。
- 本机重启后真实「测试团队」实测（`all_discuss`、2 轮，提问「设计一款好的俄罗斯方块游戏」纯方案讨论，以及如需文件可再测一次）：检查群里出现「第 1 轮提案」「第 2 轮互评」徽标气泡，讨论阶段消息不含伪造文件卡片，最终定稿总结正常产出；保存实测记录。
