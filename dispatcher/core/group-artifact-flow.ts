import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentChatMessageRecord, GroupChatMemberRecord, StateStore } from './state-store.js';
import type { ChatFileAttachment } from './chat-file-attachments.js';
import type { GroupRunPurpose } from './group-chat-orchestrator.js';
import {
  classifyGroupArtifactIntent,
  assertSafeWritePath,
  writeSpecVersion,
  snapshotTargetVersion,
  buildArtifactFileAttachment,
  readWorkspaceTextSafe,
  GROUP_ARTIFACT_SPEC_REL_PATH,
  type ThreadArtifactInfo,
} from './group-artifact-store.js';

export interface FlowRunResult {
  taskRunId: string | null;
  status: string;
  summary: string;
  files?: ChatFileAttachment[];
  liveMsg?: AgentChatMessageRecord | null;
}

export interface FlowPlanAssignment {
  memberKey: string;
  subTask: string;
  expectedDeliverable: string;
  dependsOn: string[];
}

interface RoundItem {
  label: string;
  roleId: string;
  summary: string;
  status: string;
}

export interface ArtifactFlowContext {
  store: StateStore;
  threadId: string;
  turnId: string;
  prompt: string;
  ctxSummary: string;
  members: GroupChatMemberRecord[];
  memberByKey: Map<string, GroupChatMemberRecord>;
  coordinator: GroupChatMemberRecord;
  artifactWorkspaceDir: string | null;
  maxDiscussionRounds: number;
  tenantId: string | null;
  isCancelled: () => boolean;
  updateStage: (stage: string) => void;
  run: (member: GroupChatMemberRecord, prompt: string, purpose: GroupRunPurpose) => Promise<FlowRunResult>;
  bubble: (
    speakerKind: 'member' | 'coordinator' | 'system',
    label: string,
    memberKey: string | null,
    stage: string,
    content: string,
    extra?: Record<string, unknown>,
  ) => unknown;
  reportRunBubble: (
    speakerKind: 'member' | 'coordinator',
    label: string,
    memberKey: string,
    stage: string,
    content: string,
    extra: Record<string, unknown>,
    tracked: { liveMsg?: AgentChatMessageRecord | null; files?: ChatFileAttachment[] },
  ) => unknown;
  finishTurn: (status: 'succeeded' | 'failed' | 'cancelled', error?: string) => void;
  parsers: {
    extractJson: (text: string) => Record<string, unknown> | null;
    extractLooseString: (text: string, key: string, nextKey?: string) => string | null;
    parsePlan: (raw: Record<string, unknown> | null, keys: Set<string>) => { action: string; directReply: string | null; assignments: FlowPlanAssignment[] };
    topoBatches: (assignments: FlowPlanAssignment[]) => string[][];
    parseConsensus: (text: string) => { consensusReached: boolean; openIssues: string; convergedPlan: string } | null;
  };
}

const DISCUSSION_RULES = [
  '## 阶段规则：方案讨论（严禁产出最终交付物）',
  '- 当前是团队多轮讨论阶段，先讨论方案与问题，方案定稿确认后才进入最终交付。',
  '- 严禁创建、编写、修改或保存任何交付文件（包括但不限于 HTML、代码文件、脚本、Word/Excel/PPT 文档），严禁编写并运行实现代码或测试。',
  '- 不要调用任何文件写入/代码执行工具（如 office_create_*、fs_write、shell_exec 实现等），不要声称已经生成了文件。直接输出精炼的观点正文。',
].join('\n');

const DISCUSSION_RULES_CRUD = [
  '## 阶段规则：基于当前产出物增删改查的讨论（严禁产出文件）',
  '- 本轮是对既有产出物做增删改查（CRUD）讨论：基于下方当前产出物全文与用户的修改要求提出修订方案。',
  '- 严禁创建、修改或保存任何文件，严禁运行代码实现；只输出讨论与修订建议正文。',
  '- 未提及要修改的条款必须保留原文，不要顺手改动无关参数。',
].join('\n');

function chunkArray<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function ensureWorkspace(ctx: ArtifactFlowContext): string {
  const dir = ctx.artifactWorkspaceDir
    ? path.resolve(ctx.artifactWorkspaceDir)
    : path.join(os.tmpdir(), 'kdk-group-artifacts', ctx.threadId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function nextArtifactVersion(ctx: ArtifactFlowContext): number {
  const active = ctx.store.getThreadArtifact(ctx.threadId);
  let maxSeen = active?.version ?? 0;
  try {
    const recent = ctx.store.listChatMessages(ctx.threadId, {
      limit: 80,
      ...(ctx.tenantId !== null ? { tenantId: ctx.tenantId } : {}),
    });
    for (const m of recent) {
      const v = (m.metadata as Record<string, unknown> | undefined)?.['artifactVersion'];
      if (typeof v === 'number' && Number.isInteger(v) && v > maxSeen) maxSeen = v;
    }
  } catch { /* best-effort */ }
  return maxSeen + 1;
}

function stripOuterMarkdownFence(text: string): string {
  const t = (text ?? '').trim();
  const m = t.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/i);
  return m ? m[1]!.trim() : t;
}

function sanitizeTargetFileName(raw: unknown, prompt: string): string {
  if (typeof raw === 'string') {
    const base = path.basename(raw.trim());
    if (/^[a-zA-Z0-9_.-]{1,80}$/.test(base) && /\.(html?|md|txt|json|csv|py|js|ts|docx|xlsx|pptx|pdf)$/i.test(base)) return base;
  }
  const m = prompt.match(/[\w.-]+\.(?:html?|docx|xlsx|pptx|pdf)\b/i);
  if (m && m[0]) return path.basename(m[0]);
  return /html/i.test(prompt) ? 'deliverable.html' : 'deliverable.md';
}

function pickPrimaryWriter(ctx: ArtifactFlowContext): GroupChatMemberRecord {
  let best: GroupChatMemberRecord | null = null;
  let bestScore = -1;
  for (const m of ctx.members) {
    let score = 0;
    if (!m.remoteAgentId) score += 4;
    if (m.memberKey !== ctx.coordinator.memberKey) score += 2;
    if (/writer|coding|tool_runner|writer|author/i.test(m.roleId)) score += 3;
    if (m.workerRef && /kimi_code|claude|codex/i.test(m.workerRef)) score += 2;
    if (score > bestScore) { bestScore = score; best = m; }
  }
  return best ?? ctx.coordinator;
}

function currentSnapshotRelForActive(active: ThreadArtifactInfo): string {
  if (active.stage === 'discussion') return `versions/plan-v${active.version}.md`;
  const base = path.basename(active.path);
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  return `versions/${stem}-v${active.version}${ext || '.md'}`;
}

function addUniqueChildRuns(target: Array<{ run_id: string; role: string; status: string; summary: string }>, items: Array<{ run_id: string; role: string; status: string; summary: string }>) {
  for (const it of items) {
    if (it.run_id && !target.some((x) => x.run_id === it.run_id)) target.push(it);
  }
}

function addUniqueFiles(target: ChatFileAttachment[], items: ChatFileAttachment[]) {
  for (const f of items) {
    if (target.length >= 20) break;
    if (!target.some((x) => x.downloadUrl === f.downloadUrl)) target.push(f);
  }
}

interface DiscussionOutcome {
  aborted: boolean;
  lastRoundItems: Array<{ label: string; roleId: string; summary: string }>;
  completedRounds: number;
  consensusReached: boolean;
  convergedPlan: string;
  discussionChildRuns: Array<{ run_id: string; role: string; status: string; summary: string }>;
  discussionHadFailure: string[];
}

async function runDiscussionPhase(
  ctx: ArtifactFlowContext,
  opts: { crudBaseText?: string; crudBaseVersion?: number },
): Promise<DiscussionOutcome> {
  const maxRounds = ctx.maxDiscussionRounds;
  const discussMembers = ctx.members.length > 1
    ? ctx.members.filter((m) => m.memberKey !== ctx.coordinator.memberKey)
    : ctx.members;
  let lastRoundItems: RoundItem[] = [];
  let completedRounds = 0;
  let consensusReached = false;
  let openIssues = '';
  let convergedPlan = '';
  const discussionHadFailure: string[] = [];
  const discussionChildRuns: Array<{ run_id: string; role: string; status: string; summary: string }> = [];
  const isCrud = typeof opts.crudBaseText === 'string' && opts.crudBaseText.length > 0;

  for (let round = 1; round <= maxRounds; round++) {
    if (ctx.isCancelled()) return { aborted: true, lastRoundItems: [], completedRounds, consensusReached, convergedPlan, discussionChildRuns, discussionHadFailure };
    ctx.updateStage('discussing');
    const prevSpeeches = round > 1
      ? `## 上一轮全体成员的观点（请互相评议、取长补短）\n${lastRoundItems.map((it) => `### ${it.label}\n${it.summary.slice(0, 1800)}`).join('\n\n')}`
      : '';
    const issueFocus = openIssues.trim()
      ? `## 调度员指出的待收敛分歧（本轮重点讨论）\n${openIssues.trim().slice(0, 1200)}`
      : '';
    const artifactBlock = isCrud
      ? `## 当前产出物文档全文（第 v${opts.crudBaseVersion} 版，本次增删改查的唯一基准）\n${opts.crudBaseText}`
      : '';
    const taskInstruction = isCrud
      ? (round === 1
          ? '基于上方当前方案文档与用户本次修改要求，逐条提出具体的修改提案（900 字以内）：\n1. **【新增】** 建议新增的条款（无则写无）\n2. **【修改】** 需要修改的旧条款 → 新条款（明确写原值与新值）\n3. **【删除】** 建议删除的条款及理由\n4. **【保留与风险】** 必须原样保留的关键条款与修改风险'
          : `基于上一轮修改提案进行第 ${round} 轮互评收敛（900 字以内）：\n1. **我赞同的修改项**（点名成员）\n2. **反对或需调整的修改项及理由**\n3. **最终修订建议汇总**（只列本次确认的增删改，未提及条款一律保持不变）`)
      : (round === 1
          ? '围绕原始话题独立提出你的专业方案（先不急于统一），按以下结构输出（总计 900 字以内）：\n1. **核心思路与方案要点**（3–5 个具体设计决策）\n2. **关键取舍与理由**\n3. **潜在问题与风险清单**（2–4 个最值得团队警惕的问题）\n4. **需要其他成员补充或拍板的开放问题**（无则写「无」）'
          : `阅读上一轮大家的观点后，结合你的专业视角进行第 ${round} 轮互评与收敛，按以下结构输出（总计 900 字以内）：\n1. **我赞同的观点**（点名成员 + 具体赞同点）\n2. **质疑 / 反对 / 补充**（理由与改进建议；无原则分歧时给出补强细节）\n3. **修订后的方案主张**（吸收合理意见后的整合方案）\n4. **剩余分歧**（若已无实质分歧请明确写「无剩余分歧」）`);

    const collected: RoundItem[] = [];
    for (const wave of chunkArray(discussMembers, 4)) {
      if (ctx.isCancelled()) return { aborted: true, lastRoundItems: [], completedRounds, consensusReached, convergedPlan, discussionChildRuns, discussionHadFailure };
      const waveItems = await Promise.all(wave.map(async (m) => {
        const prompt = [
          `你是群聊团队中的方案讨论成员「${m.label}」（角色 ${m.roleId}）。${m.responsibility ? `你的分工视角：${m.responsibility}。` : ''}`,
          isCrud ? DISCUSSION_RULES_CRUD : DISCUSSION_RULES,
          `## 你的任务（${round === 1 ? '第 1 轮：独立提案' : `第 ${round} 轮：互评与收敛`}）\n${taskInstruction}`,
          artifactBlock,
          prevSpeeches,
          issueFocus,
          ctx.ctxSummary ? `## 近期群聊背景（节选）\n${ctx.ctxSummary}` : '',
          `## 用户本次话题/指令\n${ctx.prompt}`,
        ].filter(Boolean).join('\n\n');
        const res = await ctx.run(m, prompt, 'discussion');
        const runEntries: Array<{ run_id: string; role: string; status: string; summary: string }> = [];
        if (res.taskRunId) runEntries.push({ run_id: res.taskRunId, role: m.roleId, status: res.status, summary: res.summary.slice(0, 200) });
        addUniqueChildRuns(discussionChildRuns, runEntries);
        if (!ctx.isCancelled()) {
          ctx.reportRunBubble('member', m.label, m.memberKey, round === 1 ? 'reply' : 'discuss', res.summary, {
            taskRunId: res.taskRunId,
            status: res.status,
            discussRound: round,
          }, res);
        }
        return { label: m.label, roleId: m.roleId, summary: res.summary, status: res.status };
      }));
      collected.push(...waveItems);
    }
    if (ctx.isCancelled()) return { aborted: true, lastRoundItems: [], completedRounds, consensusReached, convergedPlan, discussionChildRuns, discussionHadFailure };
    const succeededItems = collected.filter((x) => x.status === 'succeeded');
    const failedItems = collected.filter((x) => x.status !== 'succeeded');
    if (succeededItems.length === 0) {
      ctx.bubble('system', '系统提示', null, 'error', `第 ${round} 轮讨论中所有发言成员均未成功，本轮讨论已中止。`);
      ctx.finishTurn('failed', `round ${round} discussion failed for all members`);
      return { aborted: true, lastRoundItems: [], completedRounds, consensusReached, convergedPlan, discussionChildRuns, discussionHadFailure };
    }
    for (const f of failedItems) {
      const tag = `${f.label}（第${round}轮）`;
      if (!discussionHadFailure.includes(tag)) discussionHadFailure.push(tag);
    }
    lastRoundItems = succeededItems;
    completedRounds = round;

    if (maxRounds > 1) {
      ctx.updateStage('consensus_checking');
      const conPrompt = [
        `你是群聊团队的方案收敛判断人「${ctx.coordinator.label}」。请判断第 ${round} 轮讨论后，各成员的核心方案是否已无实质分歧（方向一致、细节可整合即视为达成共识）。`,
        '严格只输出一个 JSON 对象，不要 Markdown 代码围栏：',
        '{"consensusReached":true/false,"openIssues":"尚未达成一致的具体分歧点（已达成共识则填空字符串）","convergedPlan":"当前整合后的共同方案要点（精炼完整）"}',
        `## 原始话题\n${ctx.prompt}`,
        `## 第 ${round} 轮成员观点\n${lastRoundItems.map((it) => `### ${it.label}\n${it.summary.slice(0, 1800)}`).join('\n\n')}`,
      ].join('\n\n');
      let conRes: FlowRunResult | null = null;
      try { conRes = await ctx.run(ctx.coordinator, conPrompt, 'consensus'); } catch { conRes = null; }
      const parsedCon = conRes && conRes.status === 'succeeded' ? ctx.parsers.parseConsensus(conRes.summary) : null;
      if (parsedCon) {
        if (parsedCon.convergedPlan) convergedPlan = parsedCon.convergedPlan;
        openIssues = parsedCon.openIssues;
        consensusReached = parsedCon.consensusReached;
      } else {
        consensusReached = false;
      }
      if (ctx.isCancelled()) return { aborted: true, lastRoundItems: [], completedRounds, consensusReached, convergedPlan, discussionChildRuns, discussionHadFailure };
      if (consensusReached && round >= 2) break;
    }
  }

  return {
    aborted: false,
    lastRoundItems: lastRoundItems.map((x) => ({ label: x.label, roleId: x.roleId, summary: x.summary })),
    completedRounds,
    consensusReached,
    convergedPlan,
    discussionChildRuns,
    discussionHadFailure,
  };
}

interface ExecOutcome {
  outByKey: Map<string, { summary: string; taskRunId: string | null; status: string; files?: ChatFileAttachment[] }>;
  execChildRuns: Array<{ run_id: string; role: string; status: string; summary: string }>;
  execFiles: ChatFileAttachment[];
  failedCount: number;
}

async function executeAssignments(
  ctx: ArtifactFlowContext,
  assignments: FlowPlanAssignment[],
  planContextText: string,
  opts: { strictSpecText?: string },
): Promise<ExecOutcome> {
  ctx.updateStage('executing');
  const outByKey = new Map<string, { summary: string; taskRunId: string | null; status: string; files?: ChatFileAttachment[] }>();
  const assignByKey = new Map(assignments.map((a) => [a.memberKey, a]));
  const execChildRuns: Array<{ run_id: string; role: string; status: string; summary: string }> = [];
  const execFiles: ChatFileAttachment[] = [];

  for (const batchKeys of ctx.parsers.topoBatches(assignments)) {
    if (ctx.isCancelled()) break;
    await Promise.all(
      batchKeys.map(async (mk) => {
        const m = ctx.memberByKey.get(mk)!;
        const a = assignByKey.get(mk)!;
        const depContext = a.dependsOn.length > 0
          ? `## 前置依赖交付\n${a.dependsOn.map((dk) => `- ${ctx.memberByKey.get(dk)?.label ?? dk}：${(outByKey.get(dk)?.summary ?? '').slice(0, 1500)}`).join('\n')}`
          : '';
        const specHeader = opts.strictSpecText
          ? `## 定稿方案文档（唯一事实源，必须严格遵循其中的全部参数与规则，不得擅自更改或重新讨论）\n${opts.strictSpecText}`
          : `## 已定稿方案共识\n${planContextText}`;
        const execPrompt = [
          `你是群聊团队的交付执行成员「${m.label}」（角色 ${m.roleId}）。方案已经过多轮讨论并定稿，现在进入最终交付阶段，请严格按定稿方案真实产出交付物（可以编写代码、创建文件并测试验证）。`,
          `## 原始需求\n${ctx.prompt}`,
          specHeader,
          `## 你的交付任务\n${a.subTask}${a.expectedDeliverable ? `\n交付标准：${a.expectedDeliverable}` : ''}`,
          depContext,
          '要求：在当前工作区真实生成并核实交付文件，完成后如实汇报文件路径与验证结果；不要推翻已定稿整体方案。',
        ].filter(Boolean).join('\n\n');
        const res = await ctx.run(m, execPrompt, 'execute');
        outByKey.set(mk, { summary: res.summary, taskRunId: res.taskRunId, status: res.status, ...(res.files ? { files: res.files } : {}) });
        if (res.taskRunId) addUniqueChildRuns(execChildRuns, [{ run_id: res.taskRunId, role: m.roleId, status: res.status, summary: res.summary.slice(0, 200) }]);
        addUniqueFiles(execFiles, res.files ?? []);
        if (!ctx.isCancelled()) {
          ctx.reportRunBubble('member', m.label, m.memberKey, 'reply', res.summary, {
            taskRunId: res.taskRunId,
            status: res.status,
            deliveryExecution: true,
          }, res);
        }
      }),
    );
  }

  return { outByKey, execChildRuns, execFiles, failedCount: Array.from(outByKey.values()).filter((o) => o.status !== 'succeeded').length };
}

function trySnapshotLocalTarget(
  ctx: ArtifactFlowContext,
  ws: string,
  preferredTarget: string,
  version: number,
  minMtimeMs?: number,
): { relPath: string; snapshotRelPath: string; card: ChatFileAttachment } | null {
  const candidates = [preferredTarget];
  try {
    const files = fs.readdirSync(ws)
      .filter((f) => {
        if (f === 'plan.md' || !/\.(html?|md|docx|xlsx|pptx|pdf|py|js)$/i.test(f)) return false;
        try {
          const st = fs.statSync(path.join(ws, f));
          if (!st.isFile()) return false;
          // P51.3: Only consider fallback files modified during this execution turn so pre-existing repo files are not mistakenly snapshotted.
          if (minMtimeMs !== undefined && st.mtimeMs < minMtimeMs) return false;
          return true;
        } catch {
          return false;
        }
      });
    files.sort((a, b) => fs.statSync(path.join(ws, b)).mtimeMs - fs.statSync(path.join(ws, a)).mtimeMs);
    for (const f of files) if (!candidates.includes(f)) candidates.push(f);
  } catch { /* ignore */ }

  for (const rel of candidates) {
    try {
      const snap = snapshotTargetVersion(ws, rel, version);
      return { relPath: snap.relPath, snapshotRelPath: snap.snapshotRelPath, card: buildArtifactFileAttachment(ctx.threadId, snap.snapshotRelPath, snap.sizeBytes) };
    } catch { continue; }
  }
  return null;
}

function ensureAtLeastOneCard(ctx: ArtifactFlowContext, ws: string, cards: ChatFileAttachment[], bodyMarkdown: string, version: number): ChatFileAttachment[] {
  if (cards.length > 0) return cards;
  try {
    const noteRel = `versions/delivery-notes-v${version}.md`;
    const noteAbs = assertSafeWritePath(ws, noteRel);
    const content = bodyMarkdown || '# 交付记录';
    fs.writeFileSync(noteAbs, content, 'utf8');
    // Ensure thread artifact metadata is registered so /artifact-file download does not 404 when no prior artifact existed.
    if (!ctx.store.getThreadArtifact(ctx.threadId)) {
      ctx.store.setThreadArtifact(ctx.threadId, { path: noteRel, version, stage: 'delivery', workspaceDir: ws }, ctx.tenantId);
    }
    return [buildArtifactFileAttachment(ctx.threadId, noteRel, Buffer.byteLength(content, 'utf8'))];
  } catch {
    return cards;
  }
}

async function runSpecSummarizeAndSave(
  ctx: ArtifactFlowContext,
  ws: string,
  opts: {
    convergedPlan: string;
    lastRoundItems: Array<{ label: string; roleId: string; summary: string }>;
    crudBaseText?: string;
    completedRounds: number;
    consensusReached: boolean;
    discussionChildRuns: Array<{ run_id: string; role: string; status: string; summary: string }>;
    discussionHadFailure: string[];
    runMode?: 'spec_only';
  },
): Promise<{ specMarkdown: string; version: number } | null> {
  const nextVer = nextArtifactVersion(ctx);
  ctx.updateStage('planning');
  const isCrud = typeof opts.crudBaseText === 'string';
  const roster = ctx.members.map((m) => `- memberKey="${m.memberKey}" 名称="${m.label}" 角色=${m.roleId}`);
  const digest = opts.lastRoundItems.map((it) => `### ${it.label}\n${it.summary.slice(0, 2000)}`).join('\n\n');

  const buildPrompt = (retry: boolean) => [
    `你是群聊团队的协调者「${ctx.coordinator.label}」。请整合讨论成果，输出定稿方案文档。`,
    isCrud
      ? '## 本次是基于既有方案文档的修订\n你必须输出**完整的修订后方案文档 Markdown 全文**（包含所有章节与未修改条款的原文），严禁只输出修改摘要或差异列表。'
      : '## 本次输出完整定稿方案文档\n请把讨论共识整合成一份结构清晰、参数明确的完整方案文档 Markdown 正文（后续讨论和生成代码将直接读取这份文档全文，不要省略参数细节）。',
    '严格只输出一个 JSON 对象（不要 Markdown 代码围栏）：{"action":"direct","directReply":"完整方案文档 Markdown 全文","assignments":[]}',
    retry ? '【重要】上一次输出过短或不像完整文档，请这次务必输出包含全部章节与原文保留条款的完整全文！' : '',
    isCrud ? `## 原方案文档全文（未修改部分逐字保留）\n${opts.crudBaseText}` : '',
    `## 已收敛要点\n${opts.convergedPlan || '见下方讨论主张整合'}`,
    `## 最终讨论主张\n${digest}`,
    `## 成员花名册\n${roster.join('\n')}`,
    `## 原始话题\n${ctx.prompt}`,
  ].filter(Boolean).join('\n\n');

  let doc = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    let planRes: FlowRunResult | null = null;
    try { planRes = await ctx.run(ctx.coordinator, buildPrompt(attempt > 0), 'plan'); } catch { planRes = null; }
    if (ctx.isCancelled()) return null;
    const raw = planRes && planRes.status === 'succeeded' ? planRes.summary : '';
    const json = raw ? ctx.parsers.extractJson(raw) : null;
    const direct = (typeof json?.['directReply'] === 'string' && json['directReply'].trim())
      || (raw ? ctx.parsers.extractLooseString(raw, 'directReply', 'assignments') : null)
      || stripOuterMarkdownFence(raw);
    const candidate = (direct || '').trim();
    const tooShort = isCrud && opts.crudBaseText!.length >= 600 && candidate.length < opts.crudBaseText!.length * 0.35;
    if (candidate && !tooShort) { doc = candidate; break; }
    if (candidate && attempt === 1) doc = candidate;
  }
  if (!doc) doc = opts.crudBaseText ?? opts.convergedPlan ?? digest.slice(0, 3000);
  if (!doc) return null;

  const saved = writeSpecVersion(ws, doc, nextVer);
  ctx.store.setThreadArtifact(ctx.threadId, { path: saved.relPath, version: nextVer, stage: 'discussion', workspaceDir: ws }, ctx.tenantId);
  const card = buildArtifactFileAttachment(ctx.threadId, saved.snapshotRelPath, saved.sizeBytes);
  ctx.bubble('coordinator', ctx.coordinator.label, ctx.coordinator.memberKey, 'summary', doc, {
    status: 'succeeded',
    discussionRoundsRequested: ctx.maxDiscussionRounds,
    discussionRoundsCompleted: opts.completedRounds,
    consensusReached: opts.consensusReached,
    artifactVersion: nextVer,
    artifactStage: 'discussion',
    artifactPath: saved.relPath,
    files: [card],
    ...(opts.discussionChildRuns.length > 0 ? { childRuns: opts.discussionChildRuns } : {}),
  });
  if (opts.discussionHadFailure.length > 0) {
    ctx.bubble('system', '系统提示', null, 'note', `注：部分讨论发言未成功（${opts.discussionHadFailure.join('、')}），定稿基于其余成员的有效发言。`);
  }
  ctx.finishTurn('succeeded');
  return { specMarkdown: doc, version: nextVer };
}

async function runDirectDeliverWithSpec(
  ctx: ArtifactFlowContext,
  ws: string,
  sourceSpecText: string,
): Promise<void> {
  const nextVer = nextArtifactVersion(ctx);
  const allMemberKeys = new Set(ctx.members.map((m) => m.memberKey));
  const roster = ctx.members.map((m) => `- memberKey="${m.memberKey}" 名称="${m.label}"${m.memberKey === ctx.coordinator.memberKey ? '（协调者，也可执行）' : ''} 角色=${m.roleId}`);
  ctx.updateStage('planning');
  const planPrompt = [
    `你是群聊团队的协调者「${ctx.coordinator.label}」。已有定稿方案文档如下，用户要求直接基于该方案生成交付物，不需要再讨论方案。请把交付任务分派给合适的执行成员。`,
    '严格只输出一个 JSON 对象（不要 Markdown 代码围栏）：',
    '{"action":"delegate","directReply":"按定稿方案交付的安排说明","targetFileName":"deliverable.html","assignments":[{"memberKey":"执行成员memberKey","subTask":"严格按定稿方案文档实现的具体任务","expectedDeliverable":"文件与验收标准","dependsOn":[]}]}',
    '规则：\n- 只分派真正必要的执行任务（通常 1 位最擅长的成员即可产出单文件交付物），assignments 的 memberKey 从花名册选。\n- targetFileName 填用户要求的主要交付文件名（如 deliverable.html）。',
    `## 定稿方案文档全文\n${sourceSpecText}`,
    `## 成员花名册\n${roster.join('\n')}`,
    `## 用户本次交付指令\n${ctx.prompt}`,
  ].join('\n\n');

  let planRes: FlowRunResult | null = null;
  try { planRes = await ctx.run(ctx.coordinator, planPrompt, 'plan'); } catch { planRes = null; }
  if (ctx.isCancelled()) return;
  const rawPlan = planRes && planRes.status === 'succeeded' ? planRes.summary : '';
  const planJson = rawPlan ? ctx.parsers.extractJson(rawPlan) : null;
  const parsed = ctx.parsers.parsePlan(planJson, allMemberKeys);
  let assignments = parsed.assignments;
  if (assignments.length === 0) {
    const writer = pickPrimaryWriter(ctx);
    assignments = [{
      memberKey: writer.memberKey,
      subTask: `严格按照定稿方案文档生成用户要求的交付文件（${ctx.prompt}），完成后自测并汇报路径`,
      expectedDeliverable: sanitizeTargetFileName(planJson?.['targetFileName'], ctx.prompt),
      dependsOn: [],
    }];
  }
  const targetName = sanitizeTargetFileName(planJson?.['targetFileName'], ctx.prompt);
  const intro = parsed.directReply || '方案已定稿，直接按方案文档交付：';
  const planLines = assignments.map((a, i) => `${i + 1}. **${ctx.memberByKey.get(a.memberKey)?.label ?? a.memberKey}**：${a.subTask}`);
  ctx.bubble('coordinator', ctx.coordinator.label, ctx.coordinator.memberKey, 'plan', `${intro}\n\n将直接按定稿方案执行（跳过重复讨论）：\n\n${planLines.join('\n')}`, {
    plan: assignments,
    artifactMode: 'direct_deliver',
  });

  const execStartedAtMs = Date.now() - 1000;
  const exec = await executeAssignments(ctx, assignments, sourceSpecText, { strictSpecText: sourceSpecText });
  if (ctx.isCancelled()) return;

  const snap = exec.failedCount < assignments.length
    ? trySnapshotLocalTarget(ctx, ws, targetName, nextVer, execStartedAtMs)
    : null;
  const cards: ChatFileAttachment[] = [];
  if (snap) cards.push(snap.card);
  addUniqueFiles(cards, exec.execFiles);

  ctx.updateStage('summarizing');
  const execDigest = assignments.map((a) => {
    const out = exec.outByKey.get(a.memberKey);
    return `### ${ctx.memberByKey.get(a.memberKey)?.label ?? a.memberKey}（${out?.status ?? 'unknown'}）\n任务：${a.subTask}\n结果：${(out?.summary ?? '').slice(0, 2000)}`;
  }).join('\n\n');
  let sumText = '';
  try {
    const sumRes = await ctx.run(ctx.coordinator, [
      `你是群聊协调者「${ctx.coordinator.label}」。团队已严格按定稿方案文档完成了交付执行。请输出简洁清晰的交付总结：核心结论、交付物文件路径、自测/验证结果与使用说明（只基于实际结果）。`,
      `## 定稿方案文档核心要求\n${sourceSpecText.slice(0, 6000)}`,
      `## 实际执行结果\n${execDigest}`,
      '只输出总结正文。',
    ].join('\n\n'), 'summary');
    sumText = sumRes.summary.trim();
  } catch { sumText = ''; }
  if (!sumText) sumText = execDigest.slice(0, 3000);

  const finalCards = ensureAtLeastOneCard(ctx, ws, cards, sumText, nextVer);
  if (snap) {
    ctx.store.setThreadArtifact(ctx.threadId, { path: snap.relPath, version: nextVer, stage: 'delivery', workspaceDir: ws }, ctx.tenantId);
  }
  const mergedChildRuns = [...exec.execChildRuns];
  ctx.bubble('coordinator', ctx.coordinator.label, ctx.coordinator.memberKey, 'summary', sumText, {
    status: sumText ? 'succeeded' : 'failed',
    discussionRoundsRequested: 0,
    discussionRoundsCompleted: 0,
    consensusReached: true,
    ...(snap ? { artifactVersion: nextVer, artifactStage: 'delivery', artifactPath: snap.relPath } : {}),
    files: finalCards,
    ...(mergedChildRuns.length > 0 ? { childRuns: mergedChildRuns } : {}),
  });
  if (exec.failedCount > 0) {
    ctx.bubble('system', '系统提示', null, 'error', `交付执行中有 ${exec.failedCount} 项任务未成功，详见上方执行结果。`);
    ctx.finishTurn('failed', `${exec.failedCount} deliverable task(s) failed`);
  } else {
    ctx.finishTurn('succeeded');
  }
}

async function runFreshDiscussion(
  ctx: ArtifactFlowContext,
  ws: string,
  opts: { followWithDirectDeliver?: boolean },
): Promise<void> {
  const disc = await runDiscussionPhase(ctx, {});
  if (disc.aborted) return;

  // Fresh discussion: allow coordinator to choose direct spec doc OR delegate when user explicitly requested files in discussion prompt.
  ctx.updateStage('planning');
  const allMemberKeys = new Set(ctx.members.map((m) => m.memberKey));
  const discRoster = ctx.members.map((m) => `- memberKey="${m.memberKey}" 名称="${m.label}"${m.memberKey === ctx.coordinator.memberKey ? '（协调者，也可承担交付任务）' : ''} 角色=${m.roleId}${m.responsibility ? ` 职责=${m.responsibility}` : ''}`);
  const finalDigest = disc.lastRoundItems.map((it) => `### ${it.label}\n${it.summary.slice(0, 2000)}`).join('\n\n');
  const finalPlanPrompt = [
    `你是群聊团队的协调者「${ctx.coordinator.label}」。成员们已完成方案讨论，请你基于讨论共识定稿，并判断本次是否已经需要产出实体交付文件。`,
    '严格只输出一个 JSON 对象（不要 Markdown 代码围栏），两种 action 二选一：',
    '- 默认（方案讨论阶段或纯分析讨论）用 direct：{"action":"direct","directReply":"完整定稿方案文档 Markdown 全文（包含具体参数表与决策要点，供后续多轮增删改查和直接生成代码读取）","assignments":[]}',
    '- 仅当用户原始需求明确坚持本轮就必须直接产出 HTML/代码文件等实体文件时：{"action":"delegate","directReply":"定稿方案摘要","assignments":[{"memberKey":"执行成员memberKey","subTask":"严格按定稿方案交付的具体任务","expectedDeliverable":"文件与验收标准","dependsOn":[]}]}',
    `## 原始话题\n${ctx.prompt}`,
    `## 成员花名册\n${discRoster.join('\n')}`,
    `## 已收敛要点\n${disc.convergedPlan || '见下方最终轮发言整合'}`,
    `## 最终讨论主张\n${finalDigest}`,
  ].join('\n\n');

  let planRes: FlowRunResult | null = null;
  try { planRes = await ctx.run(ctx.coordinator, finalPlanPrompt, 'plan'); } catch { planRes = null; }
  if (ctx.isCancelled()) return;
  const rawPlan = planRes && planRes.status === 'succeeded' ? planRes.summary : '';
  const planJson = rawPlan ? ctx.parsers.extractJson(rawPlan) : null;
  const parsed = ctx.parsers.parsePlan(planJson, allMemberKeys);

  if (parsed.action === 'delegate' && parsed.assignments.length > 0 && !opts.followWithDirectDeliver) {
    const nextVer = nextArtifactVersion(ctx);
    const confirmedPlanContext = disc.convergedPlan || parsed.directReply || disc.lastRoundItems.map((it) => `${it.label}：${it.summary}`).join('\n').slice(0, 3000);
    const planLines = parsed.assignments.map((a, i) => `${i + 1}. **${ctx.memberByKey.get(a.memberKey)?.label ?? a.memberKey}**：${a.subTask}`);
    ctx.bubble('coordinator', ctx.coordinator.label, ctx.coordinator.memberKey, 'plan', `${parsed.directReply || '方案已定稿'} \n\n将按以下分工交付：\n\n${planLines.join('\n')}`, {
      plan: parsed.assignments,
      discussionRoundsCompleted: disc.completedRounds,
    });
    const exec = await executeAssignments(ctx, parsed.assignments, confirmedPlanContext, {});
    if (ctx.isCancelled()) return;
    const targetName = sanitizeTargetFileName(planJson?.['targetFileName'], ctx.prompt);
    const snap = trySnapshotLocalTarget(ctx, ws, targetName, nextVer);
    const cards: ChatFileAttachment[] = [];
    if (snap) cards.push(snap.card);
    addUniqueFiles(cards, exec.execFiles);

    ctx.updateStage('summarizing');
    const execDigest = parsed.assignments.map((a) => {
      const out = exec.outByKey.get(a.memberKey);
      return `### ${ctx.memberByKey.get(a.memberKey)?.label ?? a.memberKey}\n结果：${(out?.summary ?? '').slice(0, 2000)}`;
    }).join('\n\n');
    const sumRes = await ctx.run(ctx.coordinator, `你是群聊协调者「${ctx.coordinator.label}」。团队已完成方案讨论与最终交付执行。请输出简洁清晰的交付总结（只基于实际执行结果，含文件路径与验证情况）。\n\n## 定稿方案要点\n${confirmedPlanContext}\n\n## 实际交付结果\n${execDigest}\n\n只输出总结正文。`, 'summary');
    const finalCards = ensureAtLeastOneCard(ctx, ws, cards, sumRes.summary, nextVer);
    if (snap) {
      ctx.store.setThreadArtifact(ctx.threadId, { path: snap.relPath, version: nextVer, stage: 'delivery', workspaceDir: ws }, ctx.tenantId);
    }
    ctx.bubble('coordinator', ctx.coordinator.label, ctx.coordinator.memberKey, 'summary', sumRes.summary, {
      status: sumRes.status,
      discussionRoundsRequested: ctx.maxDiscussionRounds,
      discussionRoundsCompleted: disc.completedRounds,
      consensusReached: disc.consensusReached,
      ...(snap ? { artifactVersion: nextVer, artifactStage: 'delivery', artifactPath: snap.relPath } : {}),
      files: finalCards,
      ...(exec.execChildRuns.length > 0 || disc.discussionChildRuns.length > 0
        ? { childRuns: [...exec.execChildRuns, ...disc.discussionChildRuns.filter((d) => !exec.execChildRuns.some((e) => e.run_id === d.run_id))] }
        : {}),
    });
    if (exec.failedCount > 0) {
      ctx.bubble('system', '系统提示', null, 'error', `交付执行中有 ${exec.failedCount} 项任务未成功，详见上方执行结果。`);
      ctx.finishTurn('failed', `${exec.failedCount} deliverable task(s) failed`);
    } else {
      ctx.finishTurn('succeeded');
    }
    return;
  }

  // Default direct spec summary (or legacy plain-text planRes fallback)
  const looseDirect = rawPlan ? ctx.parsers.extractLooseString(rawPlan, 'directReply', 'assignments') : null;
  let summaryText = (parsed.directReply && parsed.directReply.trim())
    || looseDirect
    || (planRes && planRes.status === 'succeeded' ? stripOuterMarkdownFence(rawPlan) : '')
    || disc.convergedPlan
    || finalDigest.slice(0, 3000);
  summaryText = stripOuterMarkdownFence(summaryText) || summaryText;
  const nextVer = nextArtifactVersion(ctx);
  const savedSpec = writeSpecVersion(ws, summaryText, nextVer);
  ctx.store.setThreadArtifact(ctx.threadId, { path: savedSpec.relPath, version: nextVer, stage: 'discussion', workspaceDir: ws }, ctx.tenantId);
  const card = buildArtifactFileAttachment(ctx.threadId, savedSpec.snapshotRelPath, savedSpec.sizeBytes);
  ctx.bubble('coordinator', ctx.coordinator.label, ctx.coordinator.memberKey, 'summary', summaryText, {
    status: 'succeeded',
    discussionRoundsRequested: ctx.maxDiscussionRounds,
    discussionRoundsCompleted: disc.completedRounds,
    consensusReached: disc.consensusReached,
    artifactVersion: nextVer,
    artifactStage: 'discussion',
    artifactPath: savedSpec.relPath,
    files: [card],
    ...(disc.discussionChildRuns.length > 0 ? { childRuns: disc.discussionChildRuns } : {}),
  });
  if (disc.discussionHadFailure.length > 0) {
    ctx.bubble('system', '系统提示', null, 'note', `注：部分讨论发言未成功（${disc.discussionHadFailure.join('、')}），定稿基于其余成员的有效发言。`);
  }
  ctx.finishTurn('succeeded');
}

export async function runArtifactAllDiscussTurn(ctx: ArtifactFlowContext): Promise<void> {
  const ws = ensureWorkspace(ctx);
  let active = ctx.store.getThreadArtifact(ctx.threadId);
  let activeText: string | null = null;
  if (active) {
    try { activeText = readWorkspaceTextSafe(active.workspaceDir, active.path); } catch {
      try { activeText = readWorkspaceTextSafe(ws, active.path); } catch { activeText = null; }
    }
    if (!activeText) active = null;
  }

  const intent = classifyGroupArtifactIntent(ctx.prompt, active ? active.stage : null);

  if (intent === 'artifact_query' && active && activeText) {
    ctx.updateStage('planning');
    const ans = await ctx.run(ctx.coordinator, [
      `你是群聊成员「${ctx.coordinator.label}」。用户询问当前产出物中的内容，请直接根据下方当前产出物全文准确作答（简洁直接，不修改文件）。`,
      `## 当前产出物（v${active.version}）全文\n${activeText}`,
      `## 用户问题\n${ctx.prompt}`,
    ].join('\n\n'), 'summary');
    const snapRel = currentSnapshotRelForActive(active);
    const relForCard = fs.existsSync(path.join(ws, snapRel)) ? snapRel : active.path;
    const sizeBytes = Buffer.byteLength(activeText, 'utf8');
    ctx.bubble('coordinator', ctx.coordinator.label, ctx.coordinator.memberKey, 'summary', ans.summary, {
      status: ans.status,
      artifactVersion: active.version,
      artifactStage: active.stage,
      artifactPath: active.path,
      files: [buildArtifactFileAttachment(ctx.threadId, relForCard, sizeBytes)],
    });
    ctx.finishTurn('succeeded');
    return;
  }

  if (intent === 'direct_deliver') {
    // Prefer plan.md full text if active discussion spec exists; else canonical plan.md in workspace; else active spec text.
    let sourceSpec = '';
    if (active && active.stage === 'discussion' && activeText) {
      sourceSpec = activeText;
    } else {
      try { sourceSpec = readWorkspaceTextSafe(ws, GROUP_ARTIFACT_SPEC_REL_PATH); } catch { sourceSpec = ''; }
      if (!sourceSpec && active && active.stage === 'discussion' && activeText) sourceSpec = activeText;
    }
    if (!sourceSpec) {
      // Use latest previous summary bubble content if available (legacy discussions)
      const recent = ctx.store.listChatMessages(ctx.threadId, {
        limit: 30,
        ...(ctx.tenantId !== null ? { tenantId: ctx.tenantId } : {}),
      });
      const prevSummary = [...recent].reverse().find((m) => m.senderRole === 'assistant' && m.metadata?.['stage'] === 'summary' && !(m.metadata?.['groupTurnId'] === ctx.turnId));
      if (prevSummary && prevSummary.content.trim()) sourceSpec = prevSummary.content.trim();
    }
    if (sourceSpec) {
      await runDirectDeliverWithSpec(ctx, ws, sourceSpec);
      return;
    }
    // No spec yet -> run fresh discussion to produce spec, then directly deliver in same turn
    await runSpecDiscussionThenDeliver(ctx, ws);
    return;
  }

  if (intent === 'artifact_crud' && active && activeText) {
    if (active.stage === 'discussion') {
      const disc = await runDiscussionPhase(ctx, { crudBaseText: activeText, crudBaseVersion: active.version });
      if (disc.aborted) return;
      await runSpecSummarizeAndSave(ctx, ws, {
        convergedPlan: disc.convergedPlan,
        lastRoundItems: disc.lastRoundItems,
        crudBaseText: activeText,
        completedRounds: disc.completedRounds,
        consensusReached: disc.consensusReached,
        discussionChildRuns: disc.discussionChildRuns,
        discussionHadFailure: disc.discussionHadFailure,
      });
      return;
    }

    // Target executable incremental edit CRUD
    const nextVer = nextArtifactVersion(ctx);
    const writer = pickPrimaryWriter(ctx);
    ctx.updateStage('executing');
    const editPrompt = [
      `你是群聊团队的交付执行成员「${writer.label}」（角色 ${writer.roleId}）。请对现有交付文件做增量修改（CRUD），不是重新讨论或从头另写。`,
      `## 目标文件位置\n当前文件就在你的工作目录下，相对路径：\`${active.path}\`（当前版本 v${active.version}）`,
      `## 本次用户修改要求（只修改这里要求的内容，未提及的功能、参数与结构必须原样保留）\n${ctx.prompt}`,
      '要求：\n1. 先读取目标原文件，在**原文件路径上**直接编辑保存（不要另存为带新后缀的同名文件，不要删除未要求改动的特性）。\n2. 若文件内置了自测入口或测试方法，修改后运行自测/语法检查确认未破坏功能。\n3. 如实汇报具体改动点、参数变化和测试结果。',
    ].join('\n\n');
    const editStartedAtMs = Date.now() - 1000;
    const editRes = await ctx.run(writer, editPrompt, 'execute');
    if (ctx.isCancelled()) return;
    ctx.reportRunBubble('member', writer.label, writer.memberKey, 'reply', editRes.summary, {
      taskRunId: editRes.taskRunId,
      status: editRes.status,
      deliveryExecution: true,
    }, editRes);

    // P51.3: Never snapshot or bump artifact version when the incremental edit failed.
    const editSucceeded = editRes.status === 'succeeded';
    const snap = editSucceeded ? trySnapshotLocalTarget(ctx, ws, active.path, nextVer, editStartedAtMs) : null;
    const cards: ChatFileAttachment[] = [];
    if (snap) cards.push(snap.card);
    addUniqueFiles(cards, editRes.files ?? []);
    ctx.updateStage('summarizing');
    const finalCards = editSucceeded ? ensureAtLeastOneCard(ctx, ws, cards, editRes.summary, nextVer) : cards;
    if (snap) {
      ctx.store.setThreadArtifact(ctx.threadId, { path: snap.relPath, version: nextVer, stage: 'delivery', workspaceDir: ws }, ctx.tenantId);
    }
    const summaryText = snap
      ? `${editRes.summary}\n\n（当前产出物已更新为第 v${nextVer} 版）`
      : editSucceeded
        ? editRes.summary
        : `${editRes.summary}\n\n（增量修改未成功，产出物仍保持第 v${active.version} 版未变更）`;
    ctx.bubble('coordinator', ctx.coordinator.label, ctx.coordinator.memberKey, 'summary', summaryText, {
      status: editRes.status,
      artifactVersion: snap ? nextVer : active.version,
      artifactStage: 'delivery',
      artifactPath: snap ? snap.relPath : active.path,
      ...(finalCards.length > 0 ? { files: finalCards } : {}),
      ...(editRes.taskRunId ? { childRuns: [{ run_id: editRes.taskRunId, role: writer.roleId, status: editRes.status, summary: editRes.summary.slice(0, 200) }] } : {}),
    });
    if (editSucceeded) ctx.finishTurn('succeeded');
    else ctx.finishTurn('failed', editRes.summary.slice(0, 200));
    return;
  }

  await runFreshDiscussion(ctx, ws, { followWithDirectDeliver: false });
}

async function runSpecDiscussionThenDeliver(ctx: ArtifactFlowContext, ws: string): Promise<void> {
  const disc = await runDiscussionPhase(ctx, {});
  if (disc.aborted) return;
  // Synthesize spec doc into plan.md, then immediately deliver target in the same turn (without emitting extra spec summary bubble that confuses flow? Emit spec summary bubble WITH card then deliver -> 2 bubbles clear progression).
  const nextSpecVer = nextArtifactVersion(ctx);
  ctx.updateStage('planning');
  const digest = disc.lastRoundItems.map((it) => `### ${it.label}\n${it.summary.slice(0, 2000)}`).join('\n\n');
  let specText = '';
  try {
    const planRes = await ctx.run(ctx.coordinator, [
      `你是群聊团队的协调者「${ctx.coordinator.label}」。请把以下讨论收敛成一份完整的方案规格文档 Markdown 全文（含全部参数与规则）。`,
      '严格只输出 JSON：{"action":"direct","directReply":"完整方案文档 Markdown 全文","assignments":[]}',
      `## 原始话题\n${ctx.prompt}`,
      `## 讨论要点\n${disc.convergedPlan || digest}`,
      `## 最终轮发言\n${digest}`,
    ].join('\n\n'), 'plan');
    const raw = planRes.summary;
    const json = ctx.parsers.extractJson(raw);
    specText = (typeof json?.['directReply'] === 'string' ? json['directReply'] : '') || ctx.parsers.extractLooseString(raw, 'directReply', 'assignments') || stripOuterMarkdownFence(raw);
  } catch { specText = disc.convergedPlan || digest; }
  if (!specText) specText = digest;
  const saved = writeSpecVersion(ws, specText, nextSpecVer);
  ctx.store.setThreadArtifact(ctx.threadId, { path: saved.relPath, version: nextSpecVer, stage: 'discussion', workspaceDir: ws }, ctx.tenantId);
  ctx.bubble('coordinator', ctx.coordinator.label, ctx.coordinator.memberKey, 'summary', specText, {
    status: 'succeeded',
    artifactVersion: nextSpecVer,
    artifactStage: 'discussion',
    discussionRoundsCompleted: disc.completedRounds,
    files: [buildArtifactFileAttachment(ctx.threadId, saved.snapshotRelPath, saved.sizeBytes)],
  });
  await runDirectDeliverWithSpec(ctx, ws, specText);
}
