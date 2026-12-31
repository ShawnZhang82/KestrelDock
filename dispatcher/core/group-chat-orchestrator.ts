import { randomUUID } from 'node:crypto';
import type { ChatFileAttachment } from './chat-file-attachments.js';
import {
  buildAgentHandoffEnvelope,
  formatHandoffEnvelopesForPrompt,
  type AgentHandoffEnvelopeV1,
} from './agent-handoff.js';
import {
  formatSurgicalReworkPrompt,
  runDeliverableVerification,
  type DeliverableVerificationReport,
  type VerificationFinding,
} from './deliverable-verifiers.js';
import { runArtifactAllDiscussTurn } from './group-artifact-flow.js';
import {
  GroupTurnBudgetTracker,
  resolveReworkEscalatedReasoningMode,
} from './group-turn-budget.js';
import { parseFederatedRunId } from './node-federation.js';
import { redactSensitiveText } from './secret-hygiene.js';
import type { ReasoningMode } from './types.js';
import type {
  AgentChatMessageRecord,
  GroupChatMemberRecord,
  GroupChatTurnRecord,
  GroupResponsePolicy,
  GroupTurnMode,
  StateStore,
} from './state-store.js';

export interface PlanAssignment {
  memberKey: string;
  subTask: string;
  expectedDeliverable: string;
  dependsOn: string[];
}

export interface ParsedPlan {
  action: 'direct' | 'delegate';
  directReply: string | null;
  assignments: PlanAssignment[];
}

export interface ReviewVerdict {
  memberKey: string;
  approved: boolean;
  issues: string;
  reworkHint: string;
}

export type GroupRunPurpose = 'plan' | 'review' | 'summary' | 'execute' | 'direct' | 'rework' | 'discussion' | 'consensus';

export interface GroupRunMemberParams {
  member: GroupChatMemberRecord;
  prompt: string;
  purpose: GroupRunPurpose;
  traceId: string;
  targetNode?: string | null;
  workspace?: string;
  tenantId?: string | null;
  chatThreadId?: string | null;
  reworkRound?: number;
  reasoningModeOverride?: ReasoningMode;
  onTaskDispatched?: (runId: string) => void;
  isCancelled?: () => boolean;
}

export interface GroupRunMemberResult {
  taskRunId: string | null;
  status: string;
  summary: string;
  files?: ChatFileAttachment[];
  tokensUsed?: number;
}

export interface GroupOrchestratorDeps {
  stateStore: StateStore;
  runMember: (params: GroupRunMemberParams) => Promise<GroupRunMemberResult>;
  cancelTask?: (runId: string) => Promise<unknown> | unknown;
  verifyHtmlArtifact?: (absPath: string, opts?: { expectMotion?: boolean }) => Promise<import('./html-artifact-verifier.js').HtmlArtifactVerification>;
  fetchRemoteWorkspaceFile?: (params: {
    nodeId: string;
    remoteRunId: string;
    kind: 'workspace' | 'artifact';
    pathOrName: string;
  }) => Promise<{ body: Buffer } | null>;
}

export function extractJsonObjectFromText(text: string): Record<string, unknown> | null {
  if (!text) return null;
  const cleaned = text.replace(/```(?:json)?/gi, '').replace(/```/g, '');
  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned[i] !== '{') continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let j = i; j < cleaned.length; j++) {
      const ch = cleaned[j]!;
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          const candidate = cleaned.slice(i, j + 1);
          try {
            const parsed = JSON.parse(candidate) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
          } catch {
            // try next opening brace
          }
          break;
        }
      }
    }
  }
  return null;
}

export function collectMentionMemberIdsFromText(
  text: string,
  members: Array<{ memberKey: string; label: string }>,
): string[] {
  const found = new Set<string>();
  const sorted = [...members].sort((a, b) => b.label.length - a.label.length);
  for (const m of sorted) {
    const label = m.label.trim();
    if (label && text.includes(`@${label}`)) found.add(m.memberKey);
  }
  return Array.from(found);
}

export function decideGroupRouting(input: {
  mentionMemberIds: string[];
  coordinatorKey: string;
  policy: GroupResponsePolicy;
}): GroupTurnMode {
  const uniq = Array.from(new Set(input.mentionMemberIds.filter(Boolean)));
  if (uniq.includes(input.coordinatorKey)) return 'coordinator_loop';
  if (uniq.length > 0) return 'direct_mentions';
  if (input.policy === 'all_discuss') return 'all_discuss';
  if (input.policy === 'coordinator_only') return 'coordinator_only';
  return 'host_plan';
}

function decodeJsonEscapes(raw: string): string {
  return raw.replace(/\\(n|r|t|"|\\|\/)/g, (_m, c: string) => {
    if (c === 'n') return '\n';
    if (c === 'r') return '\r';
    if (c === 't') return '\t';
    return c;
  });
}

export function extractLooseJsonStringField(text: string, key: string, nextKey?: string): string | null {
  if (!text) return null;
  const keyIdx = text.indexOf(`"${key}"`);
  if (keyIdx < 0) return null;
  const colonIdx = text.indexOf(':', keyIdx + key.length + 2);
  if (colonIdx < 0) return null;
  let startQuote = colonIdx + 1;
  while (startQuote < text.length && /\s/.test(text[startQuote]!)) startQuote++;
  if (text[startQuote] !== '"') return null;
  let endQuote = -1;
  if (nextKey) {
    const re = new RegExp(`"${nextKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\s*:`, 'g');
    re.lastIndex = startQuote + 1;
    const m = re.exec(text);
    if (m) endQuote = text.lastIndexOf('"', m.index - 1);
  }
  if (endQuote < 0) {
    const lastBrace = text.lastIndexOf('}');
    if (lastBrace > startQuote) endQuote = text.lastIndexOf('"', lastBrace);
  }
  if (endQuote <= startQuote) return null;
  return decodeJsonEscapes(text.slice(startQuote + 1, endQuote)).trim();
}

export function parseConsensusCheckResult(text: string): { consensusReached: boolean; openIssues: string; convergedPlan: string } | null {
  const direct = extractJsonObjectFromText(text);
  if (direct && 'consensusReached' in direct) {
    return {
      consensusReached: direct['consensusReached'] === true || direct['consensusReached'] === 'true',
      openIssues: typeof direct['openIssues'] === 'string' ? direct['openIssues'].trim() : '',
      convergedPlan: typeof direct['convergedPlan'] === 'string' ? direct['convergedPlan'].trim() : '',
    };
  }
  const m = /"consensusReached"\s*:\s*(true|false)/i.exec(text ?? '');
  if (!m) return null;
  return {
    consensusReached: m[1]!.toLowerCase() === 'true',
    openIssues: extractLooseJsonStringField(text, 'openIssues', 'convergedPlan') ?? '',
    convergedPlan: extractLooseJsonStringField(text, 'convergedPlan') ?? '',
  };
}

/**
 * Detects coordinator directReply text that promises future work or admits no deliverable was produced,
 * so smart-host never presents a plan promise as a finished result.
 */
export function isUnfulfilledWorkPromise(text: string): boolean {
  const t = String(text ?? '').trim();
  if (!t) return false;
  if (/(尚未生成|尚未完成|尚未开始|还没有生成|还没生成|未实际生成|还没有开始|尚未写入)/.test(t)) return true;
  return /(我会|我将|我稍后|稍后|接下来|马上|立即|立刻|我这就|正在为你|随后会)(?:[^。\n]{0,24})(生成|创建|编写|制作|执行|运行|写入|开发|实现|修复|开始)/.test(t);
}

export function parsePlanAssignments(raw: Record<string, unknown> | null, validMemberKeys: Set<string>): ParsedPlan {
  if (!raw) return { action: 'direct', directReply: null, assignments: [] };
  const action = raw['action'] === 'delegate' ? 'delegate' : 'direct';
  const directReply = typeof raw['directReply'] === 'string' ? raw['directReply'].trim() : null;
  const rawList = Array.isArray(raw['assignments']) ? raw['assignments'] : [];
  const out: PlanAssignment[] = [];
  const seen = new Set<string>();
  const depSource = new Map<string, unknown[]>();
  for (const item of rawList) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>;
    const memberKey = typeof r['memberKey'] === 'string' ? r['memberKey'].trim() : '';
    const subTask = typeof r['subTask'] === 'string' ? r['subTask'].trim() : '';
    if (!validMemberKeys.has(memberKey) || !subTask || seen.has(memberKey)) continue;
    seen.add(memberKey);
    out.push({
      memberKey,
      subTask: subTask.slice(0, 2000),
      expectedDeliverable: typeof r['expectedDeliverable'] === 'string' ? r['expectedDeliverable'].trim().slice(0, 800) : '',
      dependsOn: [],
    });
    depSource.set(memberKey, Array.isArray(r['dependsOn']) ? (r['dependsOn'] as unknown[]) : []);
    if (out.length >= 8) break;
  }
  const survivingKeys = new Set(out.map((a) => a.memberKey));
  for (const a of out) {
    a.dependsOn = Array.from(
      new Set((depSource.get(a.memberKey) ?? []).filter((d): d is string => typeof d === 'string' && survivingKeys.has(d) && d !== a.memberKey)),
    );
  }
  if (action === 'delegate' && out.length === 0) return { action: 'direct', directReply, assignments: [] };
  return { action, directReply, assignments: out };
}

export function topoBatches(assignments: PlanAssignment[]): string[][] {
  const allKeys = new Set(assignments.map((a) => a.memberKey));
  const remaining = assignments.map((a) => ({ ...a, dependsOn: a.dependsOn.filter((d) => allKeys.has(d)) }));
  const completed = new Set<string>();
  const batches: string[][] = [];
  while (remaining.length > 0) {
    let ready = remaining.filter((a) => a.dependsOn.every((d) => completed.has(d)));
    if (ready.length === 0) ready = [remaining[0]!];
    const readyKeys = new Set(ready.map((r) => r.memberKey));
    batches.push(remaining.filter((r) => readyKeys.has(r.memberKey)).map((r) => r.memberKey));
    for (const r of ready) completed.add(r.memberKey);
    for (let i = remaining.length - 1; i >= 0; i--) {
      if (completed.has(remaining[i]!.memberKey)) remaining.splice(i, 1);
    }
  }
  return batches;
}

export function parseReviewVerdicts(raw: Record<string, unknown> | null, memberKeys: string[]): ReviewVerdict[] {
  const byKey = new Map<string, Record<string, unknown>>();
  if (raw && Array.isArray(raw['verdicts'])) {
    for (const v of raw['verdicts']) {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        const r = v as Record<string, unknown>;
        if (typeof r['memberKey'] === 'string') byKey.set(r['memberKey'], r);
      }
    }
  }
  return memberKeys.map((k) => {
    const v = byKey.get(k);
    if (!v) return { memberKey: k, approved: true, issues: '', reworkHint: '' };
    return {
      memberKey: k,
      approved: v['approved'] !== false,
      issues: typeof v['issues'] === 'string' ? v['issues'].slice(0, 1000) : '',
      reworkHint: typeof v['reworkHint'] === 'string' ? v['reworkHint'].slice(0, 1000) : '',
    };
  });
}

function chunkArray<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

export interface RunGroupTurnOptions {
  targetId: string;
  targetNode?: string | null;
  workspace?: string;
  tenantId?: string | null;
  maxReworkRounds?: number;
  progressIntervalMs?: number;
  discussionRounds?: number;
  artifactWorkspaceDir?: string;
  maxWallClockMs?: number;
  maxTotalTokens?: number;
  earlyStopOnConvergence?: boolean;
}

function readTaskTokensFromStore(store: StateStore, taskRunId: string | null | undefined): number {
  if (!taskRunId) return 0;
  try {
    const raw = store.getTask(taskRunId)?.metricsJson;
    if (!raw) return 0;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const direct = parsed['totalTokens'] ?? parsed['total_tokens'] ?? parsed['tokensUsed'] ?? parsed['tokens_used'];
    if (typeof direct === 'number' && Number.isFinite(direct) && direct > 0) return direct;
    const promptTok = typeof parsed['promptTokens'] === 'number' ? parsed['promptTokens'] : (typeof parsed['prompt_tokens'] === 'number' ? parsed['prompt_tokens'] : 0);
    const compTok = typeof parsed['completionTokens'] === 'number' ? parsed['completionTokens'] : (typeof parsed['completion_tokens'] === 'number' ? parsed['completion_tokens'] : 0);
    return promptTok + compTok;
  } catch {
    return 0;
  }
}

function memberTimeoutMsFallback(store: StateStore, _member: GroupChatMemberRecord, taskRunId: string): number {
  try {
    const sec = store.getTask(taskRunId)?.timeoutSeconds;
    return sec && sec > 0 ? sec * 1000 : 900_000;
  } catch {
    return 900_000;
  }
}

export function buildGroupLiveProgressText(input: {
  events: readonly { eventType?: string; ts?: string; payload?: Record<string, unknown> }[];
  startedAtMs: number;
  nowMs: number;
  timeoutMs: number;
  label: string;
}): string {
  const elapsedSec = Math.max(0, Math.floor((input.nowMs - input.startedAtMs) / 1000));
  const m = Math.floor(elapsedSec / 60);
  const s = elapsedSec % 60;
  const elapsedText = m > 0 ? `${m}m${s}s` : `${s}s`;
  let action = '模型与工具正在执行';
  for (let i = input.events.length - 1; i >= 0; i--) {
    const ev = input.events[i]!;
    const type = ev.eventType ?? '';
    const p = ev.payload ?? {};
    if (type === 'cli_worker_acp_tool') {
      const title = typeof p['title'] === 'string' ? p['title'] : (typeof p['tool'] === 'string' ? p['tool'] : '工具');
      const stRaw = typeof p['status'] === 'string' ? p['status'] : '';
      const stZh: Record<string, string> = { pending: '准备中', in_progress: '执行中', completed: '已完成', failed: '失败', cancelled: '已取消' };
      const st = stZh[stRaw] ?? stRaw;
      action = `调用工具：${title}${st ? `（${st}）` : ''}`;
      break;
    }
    if (type === 'pi_tool_call') {
      action = `调用工具：${String(p['tool'] ?? 'workspace')}`;
      break;
    }
    if (type === 'mcp_tool_call_start') {
      action = `调用 MCP 工具：${String(p['server'] ?? '')}/${String(p['tool'] ?? '')}`;
      break;
    }
    if (type === 'cli_worker_acp_thinking') {
      action = '本地模型思考中（长代码/方案推理）';
      break;
    }
    if (type === 'worker_log') {
      const msg = typeof p['message'] === 'string' ? p['message'].trim() : '';
      if (msg && !msg.startsWith('{') && !msg.startsWith('[')) {
        action = `最新输出：${msg.replace(/\s+/g, ' ').slice(-80)}`;
        break;
      }
    }
  }
  let lastTsMs = input.startedAtMs;
  for (const ev of input.events) {
    const t = ev.ts ? Date.parse(ev.ts) : Number.NaN;
    if (Number.isFinite(t) && t > lastTsMs) lastTsMs = t;
  }
  const silentSec = Math.max(0, Math.floor((input.nowMs - lastTsMs) / 1000));
  const remainingMin = Math.max(1, Math.ceil((input.timeoutMs - (input.nowMs - input.startedAtMs)) / 60_000));
  const stallLine = silentSec >= 90
    ? `\n⚠️ 最近 ${silentSec}s 无新输出事件（本地模型生成大段代码或工具运行可能较慢），剩余超时预算约 ${remainingMin} 分钟，无需重复发送。`
    : '';
  return `⏳ ${input.label} 正在执行任务（已运行 ${elapsedText}）\n${action}${stallLine}`;
}

export class GroupChatOrchestrator {
  private readonly deps: GroupOrchestratorDeps;
  private readonly cancelledTurnIds = new Set<string>();
  private readonly activeTasksByTurn = new Map<string, Set<string>>();
  private readonly steeringByTurn = new Map<string, Array<{ text: string; createdAt: string }>>();
  private readonly targetIdByTurn = new Map<string, string>();

  constructor(deps: GroupOrchestratorDeps) {
    this.deps = deps;
  }

  /**
   * P53.3: Mid-Flight Steering — inject a user correction into a running group turn
   * without cancelling in-progress work; absorbed by subsequent stages/rounds.
   */
  public steerTurn(
    turnId: string,
    instruction: string,
    tenantId?: string | null,
  ): { ok: boolean; queuedCount: number; turnId: string } {
    const clean = redactSensitiveText((instruction ?? '').trim()).slice(0, 1500);
    if (!clean) throw new Error('Steering instruction must be non-empty');
    const cur = this.deps.stateStore.getGroupTurn(turnId);
    if (!cur || cur.status !== 'running' || this.cancelledTurnIds.has(turnId)) {
      throw new Error(`No running group turn found for steering: ${turnId}`);
    }
    if (tenantId !== undefined && tenantId !== null && (cur.tenantId ?? null) !== tenantId) {
      throw new Error('Cannot steer group turn owned by another tenant');
    }
    let list = this.steeringByTurn.get(turnId);
    if (!list) {
      list = [];
      this.steeringByTurn.set(turnId, list);
    }
    if (list.length >= 10) {
      throw new Error('Maximum mid-flight steering instructions (10) reached for this turn');
    }
    const createdAt = new Date().toISOString();
    list.push({ text: clean, createdAt });
    const resolvedTargetId = this.targetIdByTurn.get(turnId) ?? cur.threadId;
    this.deps.stateStore.appendChatMessage({
      threadId: cur.threadId,
      targetKind: 'team',
      targetId: resolvedTargetId,
      senderRole: 'system',
      senderLabel: '中途纠偏',
      content: `🎯 用户中途纠偏（已注入本轮后续阶段）：${clean}`,
      metadata: {
        groupTurnId: turnId,
        speakerKind: 'system',
        stage: 'steering',
        steeringInstruction: clean,
      },
      tenantId: cur.tenantId ?? null,
    });
    // P56.4: Best-effort auto-proposal of recurring steering guidance as an unconfirmed 'proposed' rule
    // so operators can review and promote it in MemoryPanel without ever auto-activating it.
    if (clean.length >= 6) {
      try {
        const teamNs = `team:${resolvedTargetId.replace(/[^a-zA-Z0-9._:/-]/g, '_').slice(0, 64)}`;
        this.deps.stateStore.proposeAgentRuleMemory({
          namespace: teamNs,
          ruleText: clean,
          source: 'group_steering',
          autoConfirm: false,
          tenantId: cur.tenantId ?? null,
        });
      } catch { /* non-fatal */ }
    }
    return { ok: true, queuedCount: list.length, turnId };
  }

  private formatSteeringBlock(turnId: string): string {
    const list = this.steeringByTurn.get(turnId);
    if (!list || list.length === 0) return '';
    return [
      '## 用户中途纠偏指令（最高优先级，必须严格遵循）',
      ...list.map((item, idx) => `${idx + 1}. ${item.text}`),
    ].join('\n');
  }

  public cancelTurn(turnId: string): boolean {
    const cur = this.deps.stateStore.getGroupTurn(turnId);
    if (!cur) return false;
    if (cur.status !== 'running') return false;
    this.cancelledTurnIds.add(turnId);
    this.deps.stateStore.updateGroupTurn(turnId, {
      status: 'cancelled',
      stage: 'cancelled',
      finishedAt: new Date().toISOString(),
    });
    const activeTasks = this.activeTasksByTurn.get(turnId);
    if (activeTasks && this.deps.cancelTask) {
      for (const taskRunId of activeTasks) {
        void Promise.resolve(this.deps.cancelTask(taskRunId)).catch(() => {});
      }
    }
    return true;
  }

  private isCancelled(turnId: string): boolean {
    if (this.cancelledTurnIds.has(turnId)) return true;
    const row = this.deps.stateStore.getGroupTurn(turnId);
    return !row || row.status === 'cancelled';
  }

  private writeBubble(
    threadId: string,
    targetId: string,
    turnId: string,
    speakerKind: 'member' | 'coordinator' | 'system',
    label: string,
    memberKey: string | null,
    stage: string,
    content: string,
    extra: Record<string, unknown> = {},
    tenantId?: string | null,
  ): AgentChatMessageRecord {
    const memberAgentId = memberKey
      ? this.deps.stateStore.getGroupConfig(threadId).members.find((m) => m.memberKey === memberKey)?.agentId
      : undefined;
    return this.deps.stateStore.appendChatMessage({
      threadId,
      targetKind: 'team',
      targetId,
      senderRole: speakerKind === 'system' ? 'system' : 'assistant',
      senderLabel: label,
      content: content.trim() || '（无文本输出）',
      metadata: {
        groupTurnId: turnId,
        speakerKind,
        speakerMemberId: memberKey,
        ...(memberAgentId ? { agentId: memberAgentId } : {}),
        stage,
        ...extra,
      },
      tenantId: tenantId ?? null,
    });
  }

  private memberPrompt(member: GroupChatMemberRecord, taskText: string, contextSummary: string, extraBlock = ''): string {
    const roleLines = [
      `你是群聊团队中的成员「${member.label}」（角色 ${member.roleId}）。`,
      member.responsibility ? `你的分工职责：${member.responsibility}` : '',
      '请以第一人称直接给出你负责部分的专业交付内容，不要冒充其他成员，不要输出内部推理过程。',
    ].filter(Boolean).join('\n');
    return [roleLines, contextSummary ? `## 近期群聊背景（节选）\n${contextSummary}` : '', extraBlock, `## 本次任务\n${taskText}`]
      .filter(Boolean)
      .join('\n\n');
  }

  private contextSummary(threadId: string, currentTurnId: string, tenantId?: string | null): string {
    const rows = this.deps.stateStore
      .listChatMessages(threadId, {
        limit: 30,
        ...(tenantId !== undefined && tenantId !== null ? { tenantId } : {}),
      })
      .filter((m) => (m.metadata?.['groupTurnId'] ?? null) !== currentTurnId)
      .filter((m) => m.senderRole !== 'system');
    return rows
      .slice(-10)
      .map((m) => `- ${m.senderLabel || m.senderRole}：${m.content.replace(/\s+/g, ' ').slice(0, 200)}`)
      .join('\n');
  }

  public async runTurn(turnId: string, options: RunGroupTurnOptions): Promise<void> {
    const traceId = `tr_group_${randomUUID().slice(0, 12)}`;
    const store = this.deps.stateStore;
    const initialTurn = store.getGroupTurn(turnId);
    if (!initialTurn) return;
    const threadId = initialTurn.threadId;
    const effectiveTenantId = options.tenantId ?? initialTurn.tenantId ?? null;
    const turnActiveTasks = new Set<string>();
    this.activeTasksByTurn.set(turnId, turnActiveTasks);
    this.targetIdByTurn.set(turnId, options.targetId);
    const bubble = (
      speakerKind: 'member' | 'coordinator' | 'system',
      label: string,
      memberKey: string | null,
      stage: string,
      content: string,
      extra: Record<string, unknown> = {},
    ) => this.writeBubble(threadId, options.targetId, turnId, speakerKind, label, memberKey, stage, content, extra, effectiveTenantId);
    try {
      const turn = store.getGroupTurn(turnId);
      if (!turn || turn.status !== 'running') return;
      const cfg = store.getGroupConfig(turn.threadId);
      const members = cfg.members;
      const coordinator = members.find((m) => m.isCoordinator) ?? members[0];
      if (!coordinator) throw new Error('Group chat has no members configured');
      const memberByKey = new Map(members.map((m) => [m.memberKey, m]));
      const ctxSummary = this.contextSummary(turn.threadId, turnId, effectiveTenantId);
      const maxRework = Math.min(2, Math.max(0, options.maxReworkRounds ?? 1));
      const budget = new GroupTurnBudgetTracker({
        ...(options.maxWallClockMs !== undefined ? { maxWallClockMs: options.maxWallClockMs } : {}),
        ...(options.maxTotalTokens !== undefined ? { maxTotalTokens: options.maxTotalTokens } : {}),
        ...(options.earlyStopOnConvergence !== undefined ? { earlyStopOnConvergence: options.earlyStopOnConvergence } : {}),
      });
      const commonRunOpts = {
        targetNode: options.targetNode ?? null,
        workspace: options.workspace,
        tenantId: effectiveTenantId,
        chatThreadId: turn.threadId,
      };

      const progressIntervalMs = Math.max(10, options.progressIntervalMs ?? 3500);

      const updateLiveRecord = (
        rec: AgentChatMessageRecord,
        member: GroupChatMemberRecord,
        speakerKind: 'member' | 'coordinator',
        stage: string,
        content: string,
        extra: Record<string, unknown>,
      ): AgentChatMessageRecord =>
        store.updateChatMessageContent(rec.id, {
          content,
          metadata: {
            groupTurnId: turnId,
            speakerKind,
            speakerMemberId: member.memberKey,
            agentId: member.agentId,
            ...extra,
            stage,
          },
        }) ?? rec;

      const run = async (
        member: GroupChatMemberRecord,
        prompt: string,
        purpose: GroupRunPurpose,
        runExtra?: { reworkRound?: number; reasoningModeOverride?: ReasoningMode },
      ): Promise<GroupRunMemberResult & { liveMsg?: AgentChatMessageRecord | null }> => {
        let trackedTaskId: string | null = null;
        let liveMsg: AgentChatMessageRecord | null = null;
        let liveTimer: ReturnType<typeof setInterval> | null = null;
        const clearLiveTimer = () => {
          if (liveTimer) { clearInterval(liveTimer); liveTimer = null; }
        };
        const startLiveTracking = (taskRunId: string, speakerKind: 'member' | 'coordinator') => {
          if (liveMsg) return;
          const startedAtMs = Date.now();
          const timeoutMs = Math.max(60_000, memberTimeoutMsFallback(store, member, taskRunId));
          const initialText = `⏳ ${member.label} 已开始执行任务（任务 ${taskRunId}），正在启动模型与工具…`;
          liveMsg = bubble(speakerKind, member.label, member.memberKey, 'progress', initialText, {
            taskRunId,
            status: 'running',
          });
          let lastEventId = 0;
          let recentEvents: Array<{ eventType?: string; ts?: string; payload?: Record<string, unknown> }> = [];
          liveTimer = setInterval(() => {
            try {
              const fresh = store.getEvents(taskRunId, 300, lastEventId);
              if (fresh.length > 0) {
                lastEventId = fresh[fresh.length - 1]!.id;
                recentEvents = [...recentEvents, ...fresh].slice(-250);
              }
              const nowMs = Date.now();
              const text = buildGroupLiveProgressText({ events: recentEvents, startedAtMs, nowMs, timeoutMs, label: member.label });
              if (liveMsg) liveMsg = updateLiveRecord(liveMsg, member, speakerKind, 'progress', text, { taskRunId, status: 'running' });
            } catch { /* best-effort live progress update */ }
          }, progressIntervalMs);
          liveTimer.unref?.();
        };
        try {
          const res = await this.deps.runMember({
            member,
            prompt,
            purpose,
            traceId,
            ...commonRunOpts,
            ...(runExtra?.reworkRound !== undefined ? { reworkRound: runExtra.reworkRound } : {}),
            ...(runExtra?.reasoningModeOverride ? { reasoningModeOverride: runExtra.reasoningModeOverride } : {}),
            targetNode: member.nodeId ?? options.targetNode ?? null,
            isCancelled: () => this.isCancelled(turnId),
            onTaskDispatched: (taskRunId) => {
              trackedTaskId = taskRunId;
              turnActiveTasks.add(taskRunId);
              if (purpose === 'execute' || purpose === 'rework' || purpose === 'direct' || purpose === 'discussion') {
                startLiveTracking(taskRunId, member.isCoordinator ? 'coordinator' : 'member');
              }
              if (this.isCancelled(turnId) && this.deps.cancelTask) {
                void Promise.resolve(this.deps.cancelTask(taskRunId)).catch(() => {});
              }
            },
          });
          clearLiveTimer();
          budget.recordTokens(res.tokensUsed ?? readTaskTokensFromStore(store, res.taskRunId));
          if (liveMsg && this.isCancelled(turnId)) {
            liveMsg = updateLiveRecord(liveMsg, member, member.isCoordinator ? 'coordinator' : 'member', 'cancelled', '本轮已取消，该任务执行已中止。', {
              taskRunId: res.taskRunId ?? trackedTaskId,
              status: 'cancelled',
            });
          }
          return { ...res, liveMsg };
        } catch (err) {
          clearLiveTimer();
          if (liveMsg) {
            const msg = err instanceof Error ? err.message : String(err);
            updateLiveRecord(liveMsg, member, member.isCoordinator ? 'coordinator' : 'member', 'error', `执行任务失败：${msg.slice(0, 200)}`, {
              taskRunId: trackedTaskId,
              status: 'failed',
            });
          }
          throw err;
        } finally {
          clearLiveTimer();
          if (trackedTaskId) turnActiveTasks.delete(trackedTaskId);
        }
      };

      const reportRunBubble = (
        speakerKind: 'member' | 'coordinator',
        label: string,
        memberKey: string,
        stage: string,
        content: string,
        extra: Record<string, unknown>,
        tracked: { liveMsg?: AgentChatMessageRecord | null; files?: ChatFileAttachment[] },
      ) => {
        const member = memberByKey.get(memberKey);
        const mergedExtra = tracked.files && tracked.files.length > 0 ? { ...extra, files: tracked.files } : extra;
        if (tracked.liveMsg && member) {
          return updateLiveRecord(tracked.liveMsg, member, speakerKind, stage, content, mergedExtra);
        }
        return bubble(speakerKind, label, memberKey, stage, content, mergedExtra);
      };

      const finishTurn = (status: 'succeeded' | 'failed' | 'cancelled', error?: string) => {
        if (status === 'cancelled' || this.isCancelled(turnId)) return;
        store.updateGroupTurn(turnId, {
          status,
          stage: status === 'succeeded' ? 'done' : 'failed',
          ...(error ? { error } : {}),
          finishedAt: new Date().toISOString(),
        });
      };

      const mentionedMembers = turn.mentionMemberIds
        .map((k) => memberByKey.get(k))
        .filter((m): m is GroupChatMemberRecord => Boolean(m));

      if (turn.mode === 'direct_mentions' || (turn.mode !== 'coordinator_loop' && mentionedMembers.length > 0 && !mentionedMembers.some((m) => m.memberKey === coordinator.memberKey))) {
        store.updateGroupTurn(turnId, { stage: 'executing', mode: 'direct_mentions' });
        const mentionStatuses: string[] = [];
        for (const wave of chunkArray(mentionedMembers, 4)) {
          if (this.isCancelled(turnId)) return;
          await Promise.all(
            wave.map(async (m) => {
              const res = await run(m, this.memberPrompt(m, turn.prompt, ctxSummary, '## 说明\n你在群聊中被用户点名，请针对用户的点名要求作答。'), 'execute');
              mentionStatuses.push(res.status);
              if (this.isCancelled(turnId)) return;
              reportRunBubble('member', m.label, m.memberKey, 'reply', res.summary, {
                taskRunId: res.taskRunId,
                status: res.status,
              }, res);
            }),
          );
        }
        if (!this.isCancelled(turnId)) {
          const failedCount = mentionStatuses.filter((s) => s !== 'succeeded').length;
          if (failedCount > 0) {
            bubble('system', '系统提示', null, 'error', `本轮有 ${failedCount} 位被点名成员未成功完成任务，请查看上方回复详情。`);
            finishTurn('failed', `${failedCount} mentioned member task(s) did not succeed`);
          } else {
            finishTurn('succeeded');
          }
        }
        return;
      }

      if (turn.mode === 'coordinator_only') {
        store.updateGroupTurn(turnId, { stage: 'executing' });
        if (this.isCancelled(turnId)) return;
        const res = await run(coordinator, this.memberPrompt(coordinator, turn.prompt, ctxSummary), 'direct');
        if (this.isCancelled(turnId)) return;
        reportRunBubble('coordinator', coordinator.label, coordinator.memberKey, 'reply', res.summary, {
          taskRunId: res.taskRunId,
          status: res.status,
          isCoordinatorAnswer: true,
        }, res);
        if (res.status !== 'succeeded') {
          bubble('system', '系统提示', null, 'error', `协调者本次执行未成功（状态：${res.status}），详情见上方回复。`);
          finishTurn('failed', `coordinator execution ended with status '${res.status}'`);
        } else {
          finishTurn('succeeded');
        }
        return;
      }

      if (turn.mode === 'all_discuss') {
        await runArtifactAllDiscussTurn({
          store,
          threadId: turn.threadId,
          turnId,
          prompt: turn.prompt,
          ctxSummary,
          members,
          memberByKey,
          coordinator,
          artifactWorkspaceDir: options.artifactWorkspaceDir ?? null,
          maxDiscussionRounds: Math.min(3, Math.max(1, Math.round(options.discussionRounds ?? cfg.discussionRounds ?? 2))),
          tenantId: effectiveTenantId,
          budget,
          getSteeringBlock: () => this.formatSteeringBlock(turnId),
          isCancelled: () => this.isCancelled(turnId),
          updateStage: (stage) => store.updateGroupTurn(turnId, { stage } as never),
          run,
          bubble: (speakerKind, label, memberKey, stage, content, extra) => bubble(speakerKind, label, memberKey, stage, content, extra ?? {}),
          reportRunBubble,
          finishTurn,
          verifyHtmlArtifact: this.deps.verifyHtmlArtifact ?? ((absPath, opts) =>
            import('./html-artifact-verifier.js').then((m) => m.verifyHtmlArtifactInBrowser(absPath, opts))),
          ...(this.deps.fetchRemoteWorkspaceFile ? { fetchRemoteWorkspaceFile: this.deps.fetchRemoteWorkspaceFile } : {}),
          parsers: {
            extractJson: extractJsonObjectFromText,
            extractLooseString: extractLooseJsonStringField,
            parsePlan: parsePlanAssignments,
            topoBatches,
            parseConsensus: parseConsensusCheckResult,
          },
        });
        return;
      }

      // host_plan (smart host) or coordinator_loop (@coordinator explicit delegation)
      store.updateGroupTurn(turnId, { stage: 'planning' });
      const rosterLines = members.map((m) =>
        `- memberKey="${m.memberKey}" 名称="${m.label}"${m.memberKey === coordinator.memberKey ? '（协调者/调度，也可承接执行任务）' : ''} 角色=${m.roleId}${m.responsibility ? ` 职责=${m.responsibility}` : ''}`,
      );
      const allowDirect = turn.mode === 'host_plan';
      const planPrompt = [
        `你是群聊团队的协调者/调度「${coordinator.label}」。`,
        allowDirect
          ? [
              '请判断用户这句话适合【纯文字直接回复】还是【分派任务实际执行并验收】。',
              '仅当问题是闲聊、常识问答或纯咨询建议（不需要创建/修改文件、不需要运行代码或命令、不需要检索实时资料）时用 action="direct"，且 directReply 必须直接给出完整答案，严禁写“我稍后去做/我会生成/完成后给你”等未来承诺。',
              '凡涉及制作网页/游戏、编写代码或文档文件、运行脚本命令、修改代码、实时信息检索或需要真实产出交付物的任务，必须用 action="delegate" 分派执行。分派给最相关的 1–3 位成员（memberKey 可包含协调者自己；若群内只有你一位成员且任务需要动手执行，必须把任务分派给你的 memberKey 执行，不能选 direct）。',
            ].join('')
          : '用户明确要求你负责调度分工，请用 delegate 模式把任务合理拆解分派给群内成员（memberKey 必须从成员名单中选择，优先非协调者成员，也可分配给最匹配的成员包括协调者自己）。',
        '严格只输出一个 JSON 对象，不要输出任何其他文字或 Markdown 代码围栏：',
        allowDirect
          ? '{"action":"direct"|"delegate","directReply":"当 action=direct 时给用户的完整回复","assignments":[{"memberKey":"成员memberKey","subTask":"该成员具体任务","expectedDeliverable":"验收交付标准","dependsOn":["前置成员memberKey，可空数组"]}]}'
          : '{"action":"delegate","assignments":[{"memberKey":"成员memberKey","subTask":"该成员具体任务","expectedDeliverable":"验收交付标准","dependsOn":["前置成员memberKey，可空数组"]}]}',
        '## 群成员花名册',
        rosterLines.join('\n'),
      ].join('\n\n');

      if (this.isCancelled(turnId)) return;
      const planRes = await run(coordinator, `${planPrompt}\n\n## 近期群聊背景\n${ctxSummary}\n\n## 用户当前消息\n${turn.prompt}`, 'plan');
      if (this.isCancelled(turnId)) return;

      if (planRes.status !== 'succeeded') {
        bubble('system', '系统提示', null, 'error', `协调者规划调用未成功（状态：${planRes.status}），本轮已中止：${(planRes.summary || '').slice(0, 200)}`);
        finishTurn('failed', `group planning call failed with status '${planRes.status}'`);
        return;
      }

      const delegateKeys = new Set(members.map((m) => m.memberKey));
      const parsed = parsePlanAssignments(extractJsonObjectFromText(planRes.summary), delegateKeys);

      const shouldDelegate = turn.mode === 'coordinator_loop' ? parsed.assignments.length > 0 : parsed.action === 'delegate' && parsed.assignments.length > 0;
      if (!shouldDelegate) {
        if (turn.mode === 'coordinator_loop' || !parsed.directReply) {
          const directRes = await run(coordinator, this.memberPrompt(coordinator, turn.prompt, ctxSummary, '## 说明\n请直接完成用户的执行诉求（如需生成文件请真实写入当前工作区），并如实汇报执行结果与文件路径。'), 'execute');
          if (this.isCancelled(turnId)) return;
          reportRunBubble('coordinator', coordinator.label, coordinator.memberKey, 'reply', directRes.summary, {
            taskRunId: directRes.taskRunId,
            status: directRes.status,
            isCoordinatorAnswer: true,
          }, directRes);
          if (directRes.status !== 'succeeded') {
            bubble('system', '系统提示', null, 'error', `本轮执行未成功（状态：${directRes.status}），详情见上方回复。`);
            finishTurn('failed', `coordinator fallback execution ended with status '${directRes.status}'`);
          } else {
            finishTurn('succeeded');
          }
        } else if (turn.mode === 'host_plan' && isUnfulfilledWorkPromise(parsed.directReply)) {
          const directRes = await run(
            coordinator,
            this.memberPrompt(coordinator, turn.prompt, ctxSummary, '## 说明\n用户要求产出真实交付物（文件/代码/执行结果）。请立即在当前工作区实际完成并核实结果，禁止只给计划或承诺；完成后如实汇报结果与文件路径。'),
            'execute',
          );
          if (this.isCancelled(turnId)) return;
          reportRunBubble('coordinator', coordinator.label, coordinator.memberKey, 'reply', directRes.summary, {
            taskRunId: directRes.taskRunId,
            status: directRes.status,
            isCoordinatorAnswer: true,
          }, directRes);
          if (directRes.status !== 'succeeded') {
            bubble('system', '系统提示', null, 'error', `本轮执行未成功（状态：${directRes.status}），详情见上方回复。`);
            finishTurn('failed', `anti-promise execution ended with status '${directRes.status}'`);
          } else {
            finishTurn('succeeded');
          }
        } else {
          bubble('coordinator', coordinator.label, coordinator.memberKey, 'reply', parsed.directReply, {
            ...(planRes.taskRunId ? { taskRunId: planRes.taskRunId } : {}),
            status: planRes.status,
            isCoordinatorAnswer: true,
          });
          finishTurn('succeeded');
        }
        return;
      }

      store.updateGroupTurn(turnId, { stage: 'executing', plan: { assignments: parsed.assignments } as unknown as Record<string, unknown> });
      const planLines = parsed.assignments.map((a, i) => {
        const m = memberByKey.get(a.memberKey)!;
        return `${i + 1}. **${m.label}**：${a.subTask}${a.expectedDeliverable ? `（交付要求：${a.expectedDeliverable}）` : ''}`;
      });
      bubble(
        'coordinator',
        coordinator.label,
        coordinator.memberKey,
        'plan',
        `已拆解任务并分派给 ${parsed.assignments.length} 位成员：\n\n${planLines.join('\n')}`,
        { plan: parsed.assignments },
      );

      const byKeyOut = new Map<string, { summary: string; taskRunId: string | null; status: string; files?: ChatFileAttachment[]; handoff?: AgentHandoffEnvelopeV1 }>();
      const assignByKey = new Map(parsed.assignments.map((a) => [a.memberKey, a]));
      const batches = topoBatches(parsed.assignments);
      for (const batchKeys of batches) {
        if (this.isCancelled(turnId)) return;
        const steeringBlock = this.formatSteeringBlock(turnId);
        await Promise.all(
          batchKeys.map(async (mk) => {
            const m = memberByKey.get(mk)!;
            const a = assignByKey.get(mk)!;
            const depEnvelopes = a.dependsOn
              .map((dk) => byKeyOut.get(dk)?.handoff)
              .filter((env): env is AgentHandoffEnvelopeV1 => Boolean(env));
            const depContext = [
              formatHandoffEnvelopesForPrompt(depEnvelopes),
              steeringBlock,
            ].filter(Boolean).join('\n\n');
            const res = await run(m, this.memberPrompt(m, `${a.subTask}${a.expectedDeliverable ? `\n\n交付标准：${a.expectedDeliverable}` : ''}`, ctxSummary, depContext), 'execute');
            const handoff = buildAgentHandoffEnvelope({
              fromMemberKey: m.memberKey,
              fromLabel: m.label,
              roleId: m.roleId,
              status: res.status,
              goalContract: a.subTask,
              summary: res.summary,
              files: res.files,
              expectedDeliverable: a.expectedDeliverable,
            });
            byKeyOut.set(mk, { summary: res.summary, taskRunId: res.taskRunId, status: res.status, ...(res.files ? { files: res.files } : {}), handoff });
            if (this.isCancelled(turnId)) return;
            reportRunBubble('member', m.label, m.memberKey, 'reply', res.summary, {
              taskRunId: res.taskRunId,
              status: res.status,
              handoffVersion: '1',
            }, res);
          }),
        );
      }
      if (this.isCancelled(turnId)) return;

      const buildReviewPrompt = (targets: PlanAssignment[]) => {
        const reviewInput = targets.map((a) => {
          const m = memberByKey.get(a.memberKey)!;
          const out = byKeyOut.get(a.memberKey);
          return `### memberKey="${a.memberKey}" (${m.label})\n任务：${a.subTask}\n交付标准：${a.expectedDeliverable || '完成该任务'}\n产出摘要：\n${(out?.summary ?? '').slice(0, 2500)}\n状态：${out?.status ?? 'unknown'}`;
        }).join('\n\n');
        return [
          `你是群聊团队的调度验收负责人「${coordinator.label}」。请逐项检查以下成员产出是否达到交付标准与用户需求。`,
          '严格只输出 JSON：{"verdicts":[{"memberKey":"...","approved":true/false,"issues":"未达标的问题（通过则空字符串）","reworkHint":"返工改进要求（通过则空字符串）"}]}',
          `## 用户原始需求\n${turn.prompt}`,
          reviewInput,
        ].join('\n\n');
      };

      const isRemoteExecution = (member: GroupChatMemberRecord | undefined, taskRunId: string | null | undefined): boolean => {
        if (taskRunId && parseFederatedRunId(taskRunId)) return true;
        const nid = member?.nodeId?.trim();
        return Boolean(nid && nid !== 'local' && nid !== 'auto');
      };

      store.updateGroupTurn(turnId, { stage: 'reviewing' });
      const detVerifyByKey = new Map<string, DeliverableVerificationReport>();
      for (const a of parsed.assignments) {
        const out = byKeyOut.get(a.memberKey);
        if (!out) continue;
        const member = memberByKey.get(a.memberKey);
        const det = runDeliverableVerification({
          // Skip local Hub filesystem citation existence checks when output came from a remote peer node
          workspaceDir: isRemoteExecution(member, out.taskRunId) ? null : (options.workspace ?? options.artifactWorkspaceDir ?? null),
          reportText: out.summary,
          checkProjectContract: false,
        });
        detVerifyByKey.set(a.memberKey, det);
      }

      const reviewRes = await run(coordinator, buildReviewPrompt(parsed.assignments), 'review');
      if (this.isCancelled(turnId)) return;
      const verdicts = parseReviewVerdicts(extractJsonObjectFromText(reviewRes.summary), parsed.assignments.map((a) => a.memberKey));
      for (const v of verdicts) {
        const det = detVerifyByKey.get(v.memberKey);
        if (det && !det.ok) {
          v.approved = false;
          const detIssues = det.findings
            .filter((f) => f.severity === 'critical' || f.severity === 'high')
            .map((f) => `[${f.location}] ${f.observed}`)
            .join('；');
          v.issues = v.issues ? `${v.issues}；${detIssues}` : detIssues;
        }
      }
      let pendingRework = verdicts.filter((v) => !v.approved);
      const labelOf = (k: string) => memberByKey.get(k)?.label ?? k;

      bubble(
        'coordinator',
        coordinator.label,
        coordinator.memberKey,
        'review',
        pendingRework.length === 0
          ? `调度验收完成：全部 ${verdicts.length} 项成员交付均已通过检查。`
          : `调度验收结果：${verdicts.length - pendingRework.length} 项通过，${pendingRework.length} 项需返工。\n${pendingRework.map((v) => `- **${labelOf(v.memberKey)}**：${v.issues || '未达交付标准'}${v.reworkHint ? `（改进要求：${v.reworkHint}）` : ''}`).join('\n')}`,
        { verdicts },
      );

      let round = 0;
      let escalatedReasoningUsed: ReasoningMode | null = null;
      while (pendingRework.length > 0 && round < maxRework) {
        if (this.isCancelled(turnId)) return;
        const budgetExhausted = budget.isExhausted();
        if (budgetExhausted.exhausted && budgetExhausted.reason) {
          budget.markEarlyStopped(budgetExhausted.reason);
          bubble('system', '系统提示', null, 'note', `预算早停：${budgetExhausted.reason}，跳过剩余返工轮次并进入汇总。`);
          break;
        }
        round += 1;
        const escalatedMode = resolveReworkEscalatedReasoningMode(round);
        if (escalatedMode) escalatedReasoningUsed = escalatedMode;
        store.updateGroupTurn(turnId, { stage: 'rework' });
        await Promise.all(
          pendingRework.map(async (v) => {
            const m = memberByKey.get(v.memberKey)!;
            const a = assignByKey.get(v.memberKey)!;
            const prev = byKeyOut.get(v.memberKey)?.summary ?? '';
            const det = detVerifyByKey.get(v.memberKey);
            const syntheticFindings: VerificationFinding[] = det && det.findings.length > 0
              ? det.findings
              : [{
                  id: `review_${v.memberKey}_r${round}`,
                  verifierId: 'coordinator_review',
                  severity: 'high',
                  location: a.expectedDeliverable || m.label,
                  expected: a.expectedDeliverable || '达到交付标准',
                  observed: v.issues || '调度验收未达标',
                  ...(v.reworkHint ? { reproHint: v.reworkHint } : {}),
                }];
            const surgicalBlock = formatSurgicalReworkPrompt({
              findings: syntheticFindings,
              passedChecks: det?.passedChecks ?? [],
              reworkRound: round,
              escalatedReasoningMode: escalatedMode ?? null,
              reviewerNotes: v.reworkHint || v.issues,
            });
            const steeringBlock = this.formatSteeringBlock(turnId);
            const reworkPrompt = this.memberPrompt(
              m,
              `${a.subTask}`,
              '',
              [
                steeringBlock,
                `## 你之前的交付（节选）\n${prev.slice(0, 2200)}`,
                surgicalBlock,
              ].filter(Boolean).join('\n\n'),
            );
            const res = await run(m, reworkPrompt, 'rework', {
              reworkRound: round,
              ...(escalatedMode ? { reasoningModeOverride: escalatedMode } : {}),
            });
            const reworkVerify = runDeliverableVerification({
              workspaceDir: isRemoteExecution(m, res.taskRunId) ? null : (options.workspace ?? options.artifactWorkspaceDir ?? null),
              reportText: res.summary,
              checkProjectContract: false,
            });
            const reworkedHandoff = buildAgentHandoffEnvelope({
              fromMemberKey: m.memberKey,
              fromLabel: m.label,
              roleId: m.roleId,
              status: res.status,
              goalContract: a.subTask,
              summary: res.summary,
              files: res.files,
              expectedDeliverable: a.expectedDeliverable,
              verification: reworkVerify,
            });
            byKeyOut.set(v.memberKey, { summary: res.summary, taskRunId: res.taskRunId, status: res.status, ...(res.files ? { files: res.files } : {}), handoff: reworkedHandoff });
            detVerifyByKey.set(v.memberKey, reworkVerify);
            if (this.isCancelled(turnId)) return;
            reportRunBubble('member', m.label, m.memberKey, 'rework', res.summary, {
              taskRunId: res.taskRunId,
              status: res.status,
              reworkRound: round,
              ...(escalatedMode ? { reasoningMode: escalatedMode } : {}),
            }, res);
          }),
        );
        if (this.isCancelled(turnId)) return;
        if (round >= maxRework) break;
        store.updateGroupTurn(turnId, { stage: 'reviewing' });
        const reTargets = pendingRework
          .map((v) => assignByKey.get(v.memberKey))
          .filter((a): a is PlanAssignment => Boolean(a));
        const reReviewRes = await run(coordinator, buildReviewPrompt(reTargets), 'review');
        if (this.isCancelled(turnId)) return;
        const reVerdicts = parseReviewVerdicts(extractJsonObjectFromText(reReviewRes.summary), reTargets.map((a) => a.memberKey));
        for (const rv of reVerdicts) {
          const det = detVerifyByKey.get(rv.memberKey);
          if (det && !det.ok) {
            rv.approved = false;
            const detIssues = det.findings
              .filter((f) => f.severity === 'critical' || f.severity === 'high')
              .map((f) => `[${f.location}] ${f.observed}`)
              .join('；');
            rv.issues = rv.issues ? `${rv.issues}；${detIssues}` : detIssues;
          }
        }
        pendingRework = reVerdicts.filter((v) => !v.approved);
      }
      if (this.isCancelled(turnId)) return;

      store.updateGroupTurn(turnId, { stage: 'summarizing' });
      const failedFinalMembers = parsed.assignments.filter(
        (a) => (byKeyOut.get(a.memberKey)?.status ?? 'unknown') !== 'succeeded',
      );
      const finalEnvelopes = parsed.assignments
        .map((a) => byKeyOut.get(a.memberKey)?.handoff)
        .filter((env): env is AgentHandoffEnvelopeV1 => Boolean(env));
      const finalContrib = finalEnvelopes.length > 0
        ? formatHandoffEnvelopesForPrompt(finalEnvelopes, '## 成员最终结构化交付包')
        : parsed.assignments.map((a) => {
            const m = memberByKey.get(a.memberKey)!;
            const out = byKeyOut.get(a.memberKey);
            return `### ${m.label}（负责：${a.subTask}，执行状态：${out?.status ?? 'unknown'}）\n${(out?.summary ?? '').slice(0, 3000)}`;
          }).join('\n\n');
      const summarySteering = this.formatSteeringBlock(turnId);
      const sumRes = await run(
        coordinator,
        [
          `你是群聊团队协调者「${coordinator.label}」。请把成员的最终交付整合成一份面向用户的中文最终交付结论，条理清晰、可直接使用，不要描述内部协调过程。必须如实反映各项执行状态：若某项失败、超时或未达交付标准，必须明确写出来，严禁把未完成的任务说成已完成；保留成员给出的真实文件路径（若有）。`,
          `## 用户原始需求\n${turn.prompt}`,
          summarySteering,
          finalContrib,
          '只输出最终交付正文。',
        ].filter(Boolean).join('\n\n'),
        'summary',
      );
      if (this.isCancelled(turnId)) return;
      const finalVerification = runDeliverableVerification({
        workspaceDir: options.workspace ?? options.artifactWorkspaceDir ?? null,
        reportText: sumRes.summary,
        checkProjectContract: true,
      });
      const finalChildRuns = parsed.assignments
        .map((a) => {
          const out = byKeyOut.get(a.memberKey);
          if (!out?.taskRunId) return null;
          const m = memberByKey.get(a.memberKey)!;
          return { run_id: out.taskRunId, role: m.roleId, status: out.status, summary: out.summary.slice(0, 200) };
        })
        .filter((c): c is { run_id: string; role: string; status: string; summary: string } => c !== null);
      bubble('coordinator', coordinator.label, coordinator.memberKey, 'summary', sumRes.summary, {
        ...(sumRes.taskRunId ? { taskRunId: sumRes.taskRunId } : {}),
        status: sumRes.status,
        deliverableVerification: {
          ok: finalVerification.ok,
          verifiers: finalVerification.verifiers,
          blockingCount: finalVerification.blockingCount,
          findingCount: finalVerification.findings.length,
          summary: finalVerification.summary,
          reworked: round > 0,
          ...(escalatedReasoningUsed ? { escalatedReasoningMode: escalatedReasoningUsed } : {}),
        },
        turnBudget: budget.snapshot(),
        ...(finalChildRuns.length > 0 ? { childRuns: finalChildRuns } : {}),
        ...(() => {
          const merged: ChatFileAttachment[] = [];
          for (const out of byKeyOut.values()) {
            for (const f of out.files ?? []) {
              if (merged.length < 20 && !merged.some((x) => x.downloadUrl === f.downloadUrl)) merged.push(f);
            }
          }
          return merged.length > 0 ? { files: merged } : {};
        })(),
      });
      if (failedFinalMembers.length > 0 || sumRes.status !== 'succeeded') {
        bubble('system', '系统提示', null, 'error', failedFinalMembers.length > 0
          ? `本轮有 ${failedFinalMembers.length} 项成员任务未成功完成（${failedFinalMembers.map((a) => labelOf(a.memberKey)).join('、')}），请查看上方交付详情或重试。`
          : `本轮总结生成未成功（状态：${sumRes.status}）。`);
        finishTurn('failed', `${failedFinalMembers.length} member task(s) failed to complete successfully`);
      } else {
        finishTurn('succeeded');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!this.isCancelled(turnId)) {
        bubble('system', '系统提示', null, 'error', `本轮群聊执行失败：${msg.slice(0, 300)}`);
        store.updateGroupTurn(turnId, { status: 'failed', stage: 'failed', error: msg.slice(0, 500), finishedAt: new Date().toISOString() });
      }
    } finally {
      this.activeTasksByTurn.delete(turnId);
      this.cancelledTurnIds.delete(turnId);
      this.steeringByTurn.delete(turnId);
      this.targetIdByTurn.delete(turnId);
    }
  }

}
