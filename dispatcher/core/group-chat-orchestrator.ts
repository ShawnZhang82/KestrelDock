import { randomUUID } from 'node:crypto';
import type {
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

export type GroupRunPurpose = 'plan' | 'review' | 'summary' | 'execute' | 'direct' | 'rework';

export interface GroupRunMemberParams {
  member: GroupChatMemberRecord;
  prompt: string;
  purpose: GroupRunPurpose;
  traceId: string;
  targetNode?: string | null;
  workspace?: string;
  tenantId?: string | null;
  chatThreadId?: string | null;
  onTaskDispatched?: (runId: string) => void;
  isCancelled?: () => boolean;
}

export interface GroupRunMemberResult {
  taskRunId: string | null;
  status: string;
  summary: string;
}

export interface GroupOrchestratorDeps {
  stateStore: StateStore;
  runMember: (params: GroupRunMemberParams) => Promise<GroupRunMemberResult>;
  cancelTask?: (runId: string) => Promise<unknown> | unknown;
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
}

export class GroupChatOrchestrator {
  private readonly deps: GroupOrchestratorDeps;
  private readonly cancelledTurnIds = new Set<string>();
  private readonly activeTasksByTurn = new Map<string, Set<string>>();

  constructor(deps: GroupOrchestratorDeps) {
    this.deps = deps;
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
  ): void {
    const memberAgentId = memberKey
      ? this.deps.stateStore.getGroupConfig(threadId).members.find((m) => m.memberKey === memberKey)?.agentId
      : undefined;
    this.deps.stateStore.appendChatMessage({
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
      const commonRunOpts = {
        targetNode: options.targetNode ?? null,
        workspace: options.workspace,
        tenantId: effectiveTenantId,
        chatThreadId: turn.threadId,
      };

      const run = async (member: GroupChatMemberRecord, prompt: string, purpose: GroupRunPurpose) => {
        let trackedTaskId: string | null = null;
        try {
          const res = await this.deps.runMember({
            member,
            prompt,
            purpose,
            traceId,
            ...commonRunOpts,
            isCancelled: () => this.isCancelled(turnId),
            onTaskDispatched: (taskRunId) => {
              trackedTaskId = taskRunId;
              turnActiveTasks.add(taskRunId);
              if (this.isCancelled(turnId) && this.deps.cancelTask) {
                void Promise.resolve(this.deps.cancelTask(taskRunId)).catch(() => {});
              }
            },
          });
          return res;
        } finally {
          if (trackedTaskId) turnActiveTasks.delete(trackedTaskId);
        }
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
              bubble('member', m.label, m.memberKey, 'reply', res.summary, {
                taskRunId: res.taskRunId,
                status: res.status,
              });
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
        bubble('coordinator', coordinator.label, coordinator.memberKey, 'reply', res.summary, {
          taskRunId: res.taskRunId,
          status: res.status,
          isCoordinatorAnswer: true,
        });
        if (res.status !== 'succeeded') {
          bubble('system', '系统提示', null, 'error', `协调者本次执行未成功（状态：${res.status}），详情见上方回复。`);
          finishTurn('failed', `coordinator execution ended with status '${res.status}'`);
        } else {
          finishTurn('succeeded');
        }
        return;
      }

      if (turn.mode === 'all_discuss') {
        store.updateGroupTurn(turnId, { stage: 'executing' });
        const discussMembers = members.length > 1 ? members.filter((m) => m.memberKey !== coordinator.memberKey) : members;
        const discussStatuses: string[] = [];
        for (const wave of chunkArray(discussMembers, 4)) {
          if (this.isCancelled(turnId)) return;
          await Promise.all(
            wave.map(async (m) => {
              const res = await run(m, this.memberPrompt(m, turn.prompt, ctxSummary, '## 说明\n请围绕话题发表你职责视角的观点与建议，供全群讨论。'), 'execute');
              discussStatuses.push(res.status);
              if (this.isCancelled(turnId)) return;
              bubble('member', m.label, m.memberKey, 'reply', res.summary, {
                taskRunId: res.taskRunId,
                status: res.status,
              });
            }),
          );
        }
        if (this.isCancelled(turnId)) return;
        const recentMembers = store
          .listChatMessages(turn.threadId, {
            limit: 30,
            ...(effectiveTenantId !== null ? { tenantId: effectiveTenantId } : {}),
          })
          .filter((m) => m.metadata?.['groupTurnId'] === turnId && m.metadata?.['stage'] === 'reply');
        const contrib = recentMembers.map((m) => `### ${m.senderLabel}\n${m.content.slice(0, 2000)}`).join('\n\n');
        store.updateGroupTurn(turnId, { stage: 'summarizing' });
        const sumRes = await run(coordinator, `你是群聊协调者「${coordinator.label}」。请把以下群成员的讨论整合成一份清晰、不冗余的总结结论，指出共识与分歧。\n\n## 原始话题\n${turn.prompt}\n\n## 成员发言\n${contrib}\n\n只输出总结正文。`, 'summary');
        if (this.isCancelled(turnId)) return;
        bubble('coordinator', coordinator.label, coordinator.memberKey, 'summary', sumRes.summary, {
          ...(sumRes.taskRunId ? { taskRunId: sumRes.taskRunId } : {}),
          status: sumRes.status,
        });
        const failedDiscuss = discussStatuses.filter((s) => s !== 'succeeded').length;
        if (failedDiscuss > 0) {
          bubble('system', '系统提示', null, 'error', `本轮讨论中有 ${failedDiscuss} 位成员执行未成功，详见上方发言。`);
          finishTurn('failed', `${failedDiscuss} discussion member task(s) failed`);
        } else {
          finishTurn('succeeded');
        }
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
          bubble('coordinator', coordinator.label, coordinator.memberKey, 'reply', directRes.summary, {
            taskRunId: directRes.taskRunId,
            status: directRes.status,
            isCoordinatorAnswer: true,
          });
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
          bubble('coordinator', coordinator.label, coordinator.memberKey, 'reply', directRes.summary, {
            taskRunId: directRes.taskRunId,
            status: directRes.status,
            isCoordinatorAnswer: true,
          });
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

      const byKeyOut = new Map<string, { summary: string; taskRunId: string | null; status: string }>();
      const assignByKey = new Map(parsed.assignments.map((a) => [a.memberKey, a]));
      const batches = topoBatches(parsed.assignments);
      for (const batchKeys of batches) {
        if (this.isCancelled(turnId)) return;
        await Promise.all(
          batchKeys.map(async (mk) => {
            const m = memberByKey.get(mk)!;
            const a = assignByKey.get(mk)!;
            const depContext = a.dependsOn.length > 0
              ? `## 前置依赖成员的交付摘要\n${a.dependsOn.map((dk) => {
                  const depMember = memberByKey.get(dk);
                  const out = byKeyOut.get(dk);
                  return `- ${depMember?.label ?? dk}：${(out?.summary ?? '').slice(0, 2000)}`;
                }).join('\n')}`
              : '';
            const res = await run(m, this.memberPrompt(m, `${a.subTask}${a.expectedDeliverable ? `\n\n交付标准：${a.expectedDeliverable}` : ''}`, ctxSummary, depContext), 'execute');
            byKeyOut.set(mk, { summary: res.summary, taskRunId: res.taskRunId, status: res.status });
            if (this.isCancelled(turnId)) return;
            bubble('member', m.label, m.memberKey, 'reply', res.summary, {
              taskRunId: res.taskRunId,
              status: res.status,
            });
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

      store.updateGroupTurn(turnId, { stage: 'reviewing' });
      const reviewRes = await run(coordinator, buildReviewPrompt(parsed.assignments), 'review');
      if (this.isCancelled(turnId)) return;
      const verdicts = parseReviewVerdicts(extractJsonObjectFromText(reviewRes.summary), parsed.assignments.map((a) => a.memberKey));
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
      while (pendingRework.length > 0 && round < maxRework) {
        if (this.isCancelled(turnId)) return;
        round += 1;
        store.updateGroupTurn(turnId, { stage: 'rework' });
        await Promise.all(
          pendingRework.map(async (v) => {
            const m = memberByKey.get(v.memberKey)!;
            const a = assignByKey.get(v.memberKey)!;
            const prev = byKeyOut.get(v.memberKey)?.summary ?? '';
            const reworkPrompt = this.memberPrompt(
              m,
              `${a.subTask}`,
              '',
              `## 你之前的交付（初稿）\n${prev.slice(0, 3000)}\n\n## 调度验收未通过原因\n${v.issues}\n\n## 返工要求\n${v.reworkHint || '请针对验收问题修正并给出完整修订后的交付物'}`,
            );
            const res = await run(m, reworkPrompt, 'rework');
            byKeyOut.set(v.memberKey, { summary: res.summary, taskRunId: res.taskRunId, status: res.status });
            if (this.isCancelled(turnId)) return;
            bubble('member', m.label, m.memberKey, 'rework', res.summary, {
              taskRunId: res.taskRunId,
              status: res.status,
              reworkRound: round,
            });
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
        pendingRework = reVerdicts.filter((v) => !v.approved);
      }
      if (this.isCancelled(turnId)) return;

      store.updateGroupTurn(turnId, { stage: 'summarizing' });
      const failedFinalMembers = parsed.assignments.filter(
        (a) => (byKeyOut.get(a.memberKey)?.status ?? 'unknown') !== 'succeeded',
      );
      const finalContrib = parsed.assignments.map((a) => {
        const m = memberByKey.get(a.memberKey)!;
        const out = byKeyOut.get(a.memberKey);
        return `### ${m.label}（负责：${a.subTask}，执行状态：${out?.status ?? 'unknown'}）\n${(out?.summary ?? '').slice(0, 3000)}`;
      }).join('\n\n');
      const sumRes = await run(
        coordinator,
        `你是群聊团队协调者「${coordinator.label}」。请把成员的最终交付整合成一份面向用户的中文最终交付结论，条理清晰、可直接使用，不要描述内部协调过程。必须如实反映各项执行状态：若某项失败、超时或未达交付标准，必须明确写出来，严禁把未完成的任务说成已完成；保留成员给出的真实文件路径（若有）。\n\n## 用户原始需求\n${turn.prompt}\n\n## 成员最终交付\n${finalContrib}\n\n只输出最终交付正文。`,
        'summary',
      );
      if (this.isCancelled(turnId)) return;
      bubble('coordinator', coordinator.label, coordinator.memberKey, 'summary', sumRes.summary, {
        ...(sumRes.taskRunId ? { taskRunId: sumRes.taskRunId } : {}),
        status: sumRes.status,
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
    }
  }

}
