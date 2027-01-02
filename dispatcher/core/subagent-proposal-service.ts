import path from 'node:path';
import type { StateStore } from './state-store.js';
import { cleanupStagedContent, readAndVerifyStagedContent } from './file-write-channels.js';
import type {
  SubagentProposalItem,
  SubagentProposalRecord,
} from './store/subagent-proposal-repository.js';
import type { RoleRegistry } from './registry.js';
import { PolicyViolationError } from './policy.js';
import { redactSensitiveText } from './secret-hygiene.js';
import { TERMINAL_TASK_STATUSES, type ReasoningMode, type TaskAuditContext } from './types.js';

function resolveParentReasoningMode(stateStore: StateStore, parentRunId: string): ReasoningMode | undefined {
  try {
    const raw = stateStore.getTask(parentRunId)?.requestJson;
    const rm = raw ? (JSON.parse(raw) as Record<string, unknown>)['reasoning_mode'] : undefined;
    return rm === 'off' || rm === 'low' || rm === 'medium' || rm === 'high' ? rm : undefined;
  } catch {
    return undefined;
  }
}
import { summarizeDelegationResultForTool } from './delegation-result-budget.js';
import { resolveSubagentSessionGrantCategory, SUBAGENT_SESSION_GRANT_KIND, type SubagentPolicy } from './subagent-instance.js';
import { applyPermissionProfileEnvelope, type PermissionProfileId } from './permission-profile.js';

export interface SubagentProposalItemView extends SubagentProposalItem {
  run_status?: string;
  run_summary?: string | null;
  prompt_tokens?: number | null;
  completion_tokens?: number | null;
}

export type SubagentProposalView = Omit<SubagentProposalRecord, 'items'> & {
  items: SubagentProposalItemView[];
};

export interface SubagentProposalServiceDeps {
  stateStore: StateStore;
  roleRegistry: RoleRegistry;
  getAgentPermissionProfile?: (agentId: string) => PermissionProfileId | null | undefined;
  cancelTask?: (runId: string) => Promise<unknown> | unknown;
  /** Optional override for unit tests; defaults to computeSubagentRunTimeoutMs over task row. */
  runTimeoutMs?: (task: { runId: string; timeoutSeconds?: number; maxRetries?: number }) => number;
  dispatchTask: (
    req: Record<string, unknown>,
    opts?: {
      auditContext?: Partial<TaskAuditContext>;
      allowRuntimeDelegation?: boolean;
      subagentPolicy?: SubagentPolicy;
      skipParentContractInheritance?: boolean;
    },
  ) => Promise<{ run_id: string; status: string; summary?: string | null }>;
}

export function buildSubagentSynthesisPrompt(args: {
  decision: 'approve' | 'inline';
  originalRequest: string;
  parentSummary: string | null;
  items: Array<{ label: string; role: string; status: string; summary: string | null; result?: Record<string, unknown> | null }>;
  selectionMode?: 'multi' | 'single';
  channelIds?: string[];
}): string {
  const requestText = String(args.originalRequest ?? '').slice(0, 4000);
  const parentSummaryText = String(args.parentSummary ?? '').slice(0, 2000);

  if (args.decision === 'inline') {
    return [
      '[InlineContinuation] User declined launching subagents and asked you to complete the request directly.',
      'Complete the original request now using your own abilities and tools (runtime delegation is disabled for this turn). Reply in the user\'s language with a concrete, complete answer.',
      ...(args.selectionMode === 'single'
        ? [
            '用户选择了“只在对话中给出代码（不写文件）”：请直接在回复中用 Markdown 代码块给出完整可运行的文件源码（例如完整 HTML）。',
            '必须明确告知用户：该文件目前尚未写入工作区；如需直接写入文件，请用户重新发起请求并在卡片中选择写入通道。',
            '禁止调用 office_create_docx、office_create_pptx 等文档工具把代码打包成 .docx 或其他文档冒充交付。',
          ]
        : []),
      '',
      '## Original Request Context',
      requestText,
      ...(parentSummaryText ? ['', '## Your Earlier Assessment', parentSummaryText] : []),
    ].join('\n').slice(0, 12_000);
  }

  const itemBlocks: string[] = [];
  let budget = 12_000;
  for (const it of args.items.slice(0, 6)) {
    const compact = summarizeDelegationResultForTool(
      { ok: it.status === 'succeeded', decision: 'approved', summary: it.summary ?? '', result: it.result ?? null },
      { maxSummaryChars: 1000, maxPreviewChars: 600 },
    );
    const summaryPart = String(compact['summary'] ?? '').slice(0, 1000);
    const findingsPart = compact['findings'] ? `\nKey findings JSON: ${JSON.stringify(compact['findings']).slice(0, 800)}` : '';
    const previewPart = compact['result_preview'] ? `\nResult excerpt: ${String(compact['result_preview']).slice(0, 600)}` : '';
    const block = `### Subagent Report: ${it.label.slice(0, 80)} (${it.role}) — status=${it.status}\n${summaryPart || '(no summary)'}${findingsPart}${previewPart}`.slice(0, 2000);
    if (block.length > budget) break;
    itemBlocks.push(block);
    budget -= block.length;
  }

  return [
    '[SubagentSynthesis] The user approved launching bounded subagents and their runs have finished.',
    'Synthesize the final answer to the user\'s original request based on the subagent reports below. Integrate verified findings, call out unresolved or failed checks honestly, and reply in the user\'s language. Do not request more subagents in this turn.',
    '',
    '## Original Request Context',
    requestText,
    ...(parentSummaryText ? ['', '## Your Earlier Assessment Before Delegation', parentSummaryText] : []),
    '',
    '## Subagent Execution Reports',
    ...(itemBlocks.length > 0 ? itemBlocks : ['(No subagents were selected for execution.)']),
    ...(args.channelIds && args.channelIds.length > 0
      ? [
          '',
          '通道交付诚实规则（必须遵守）：',
          '1. 只能根据子代理报告中的实际证据陈述结果；报告中没有成功回读文件证据时，禁止声称“已回读验证”或“内容已验证完整”。',
          '2. 若子代理失败或目标文件未确认写入，直接说明未完成及原因并建议用户重新选择执行通道，禁止声称“搞定了”或成功交付。',
          '3. 禁止使用 office_create_docx 等文档工具把 HTML/代码打包成 .docx 来代替目标文件交付。',
          '4. 若报告涉及 coding/writer 或 worktree，明确说明修改在隔离 worktree/补丁中，需用户审批合并后才进入源目录。',
        ]
      : []),
  ].join('\n').slice(0, 22_000);
}

export function computeSubagentRunTimeoutMs(task: { timeoutSeconds?: number; maxRetries?: number } | null | undefined): number {
  const singleSec = Math.max(10, task?.timeoutSeconds ?? 300);
  const attempts = Math.max(1, Math.min(6, (task?.maxRetries ?? 0) + 1));
  const totalMs = singleSec * attempts * 1000 + 90_000;
  return Math.max(120_000, Math.min(3_600_000, totalMs));
}

function isTaskTerminal(t: { status: string } | null | undefined): boolean {
  return Boolean(t && TERMINAL_TASK_STATUSES.has(t.status as never));
}

function parseJsonRecord(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function taskReplyText(task: { summary: string | null; resultJson: string | null } | null | undefined): string {
  if (!task) return '';
  if (task.summary && task.summary.trim()) return task.summary.trim();
  const res = parseJsonRecord(task.resultJson);
  if (res && typeof res['summary'] === 'string' && res['summary'].trim()) return res['summary'].trim();
  return task.resultJson ? task.resultJson.slice(0, 2000) : '';
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export class SubagentProposalService {
  private readonly deps: SubagentProposalServiceDeps;
  private readonly inflight = new Map<string, Promise<void>>();

  constructor(deps: SubagentProposalServiceDeps) {
    this.deps = deps;
  }

  public recoverInterruptedProposals(options: { isOwnerAlive?: (pid: number) => boolean } = {}): number {
    const isOwnerAlive = options.isOwnerAlive ?? isPidAlive;
    const running = this.deps.stateStore.listSubagentProposals({ status: 'running', limit: 200 });
    let recovered = 0;
    for (const p of running) {
      if (p.ownerPid !== null && isOwnerAlive(p.ownerPid)) continue;
      this.deps.stateStore.finishSubagentProposal(
        p.proposalId,
        'failed',
        'Subagent proposal execution was interrupted by a dispatcher restart; please review and submit a new request.',
      );
      recovered += 1;
    }
    return recovered;
  }

  private enrich(proposal: SubagentProposalRecord): SubagentProposalView {
    const items: SubagentProposalItemView[] = proposal.items.map((item) => {
      if (!item.runId) return { ...item };
      const t = this.deps.stateStore.getTask(item.runId);
      if (!t) return { ...item };
      const metrics = parseJsonRecord(t.metricsJson) ?? {};
      const effectiveStatus = item.wait_timed_out && !isTaskTerminal(t) ? 'timed_out' : t.status;
      return {
        ...item,
        run_status: effectiveStatus,
        run_summary: t.summary ?? (t.errorMessage ? redactSensitiveText(t.errorMessage).slice(0, 300) : null),
        ...(typeof metrics['promptTokens'] === 'number' ? { prompt_tokens: metrics['promptTokens'] } : {}),
        ...(typeof metrics['completionTokens'] === 'number' ? { completion_tokens: metrics['completionTokens'] } : {}),
      };
    });
    return { ...proposal, items };
  }

  public getForThread(threadId: string, tenantId?: string): SubagentProposalView[] {
    return this.deps.stateStore
      .listSubagentProposals({ threadId, ...(tenantId !== undefined ? { tenantId } : {}), limit: 50 })
      .map((p) => this.enrich(p));
  }

  public getById(proposalId: string, tenantId?: string): SubagentProposalView | null {
    const p = this.deps.stateStore.getSubagentProposal(proposalId);
    if (!p) return null;
    if (tenantId !== undefined && (p.tenantId ?? null) !== tenantId) return null;
    return this.enrich(p);
  }

  public onParentTurnCompleted(parentRunId: string, summary: string, originMessageId: number): void {
    this.deps.stateStore.setSubagentProposalParentSummary(parentRunId, summary.slice(0, 4000), originMessageId);
  }

  public async decide(
    proposalId: string,
    decision: 'approve' | 'inline' | 'cancel',
    opts: { tenantId?: string; selectedItemIds?: string[]; rememberSession?: boolean } = {},
  ): Promise<{ proposal: SubagentProposalView; started: boolean }> {
    const existing = this.deps.stateStore.getSubagentProposal(proposalId);
    if (!existing || (opts.tenantId !== undefined && (existing.tenantId ?? null) !== opts.tenantId)) {
      throw new PolicyViolationError('subagent_proposal_not_found', `Subagent proposal '${proposalId}' not found`);
    }
    if (decision === 'approve' && existing.selectionMode === 'single') {
      const ids = opts.selectedItemIds ?? [];
      if (ids.length !== 1 || !existing.items.some((it) => it.itemId === ids[0])) {
        throw new PolicyViolationError('subagent_proposal_invalid_selection', 'Single-choice proposal requires exactly one valid selected item');
      }
    }
    const claim = this.deps.stateStore.claimSubagentProposalDecision(proposalId, decision);
    if (!claim.ok) {
      if (claim.code === 'not_found') {
        throw new PolicyViolationError('subagent_proposal_not_found', `Subagent proposal '${proposalId}' not found`);
      }
      throw new PolicyViolationError('subagent_proposal_already_decided', `Subagent proposal '${proposalId}' was already decided`);
    }

    if (decision === 'cancel') {
      for (const it of existing.items) await cleanupStagedContent(it.fileContentRef);
      return { proposal: this.enrich(claim.proposal), started: false };
    }

    if (decision === 'approve' && opts.rememberSession && existing.threadId && existing.selectionMode !== 'single') {
      const selectedSet = opts.selectedItemIds ? new Set(opts.selectedItemIds) : null;
      const categories = new Set<string>();
      for (const it of claim.proposal.items) {
        if (selectedSet && !selectedSet.has(it.itemId)) continue;
        const role = this.deps.roleRegistry.resolve(it.role);
        if (!role) continue;
        const effectiveRole = applyPermissionProfileEnvelope(
          role,
          it.agentId ? (this.deps.getAgentPermissionProfile?.(it.agentId) ?? null) : null,
        );
        const cat = resolveSubagentSessionGrantCategory(effectiveRole, it.inputs);
        if (cat) categories.add(cat);
      }
      for (const category of categories) {
        this.deps.stateStore.upsertSessionApprovalGrant({
          threadId: existing.threadId,
          kind: SUBAGENT_SESSION_GRANT_KIND,
          category,
          tenantId: existing.tenantId ?? null,
        });
      }
    }

    const selectedSet = opts.selectedItemIds ? new Set(opts.selectedItemIds) : null;
    const job = this.executeApproved(claim.proposal, decision, selectedSet)
      .catch(async (err: unknown) => {
        try {
          const msg = redactSensitiveText(err instanceof Error ? err.message : String(err)).slice(0, 600);
          this.deps.stateStore.finishSubagentProposal(proposalId, 'failed', msg);
          const latest = this.deps.stateStore.getSubagentProposal(proposalId);
          if (latest?.threadId) {
            this.deps.stateStore.appendChatMessage({
              threadId: latest.threadId,
              targetKind: 'agent',
              targetId: latest.parentAgentId ?? latest.parentRole,
              senderRole: 'assistant',
              senderLabel: latest.parentAgentId ?? latest.parentRole,
              content: `子代理执行流程未能完成：${msg}`,
              metadata: { proposalId, subagentError: true, ...(latest.parentAgentId ? { agentId: latest.parentAgentId } : {}) },
              tenantId: latest.tenantId ?? null,
            });
          }
        } catch { /* persistence failure inside catch handler must never escape */ }
      })
      .then(
        () => { this.inflight.delete(proposalId); },
        () => { this.inflight.delete(proposalId); },
      );
    this.inflight.set(proposalId, job);

    const current = this.deps.stateStore.getSubagentProposal(proposalId) ?? claim.proposal;
    return { proposal: this.enrich(current), started: true };
  }

  public async waitForIdle(proposalId: string, timeoutMs = 20_000): Promise<void> {
    const p = this.inflight.get(proposalId);
    if (!p) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, timeoutMs);
      timer.unref();
      void p.then(done, done);
      function done() {
        clearTimeout(timer);
        resolve();
      }
    });
  }

  private async waitTaskTerminal(runId: string, timeoutMs: number) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const task = this.deps.stateStore.getTask(runId);
      if (isTaskTerminal(task)) return task;
      await new Promise((r) => setTimeout(r, 250));
    }
    return this.deps.stateStore.getTask(runId);
  }

  private resolveTimeoutMs(runId: string): number {
    const t = this.deps.stateStore.getTask(runId) as unknown as { timeoutSeconds?: number; maxRetries?: number } | null;
    if (this.deps.runTimeoutMs) {
      return this.deps.runTimeoutMs({ runId, timeoutSeconds: t?.timeoutSeconds, maxRetries: t?.maxRetries });
    }
    return computeSubagentRunTimeoutMs(t);
  }

  private async executeApproved(
    proposal: SubagentProposalRecord,
    decision: 'approve' | 'inline',
    selectedSet: Set<string> | null,
  ): Promise<void> {
    const proposalId = proposal.proposalId;
    const items = proposal.items.map((it) => ({ ...it }));
    const persistItems = () => {
      this.deps.stateStore.updateSubagentProposalProgress(proposalId, { items });
    };

    const selected =
      decision === 'approve'
        ? items.filter((it) => (selectedSet ? selectedSet.has(it.itemId) : true)).slice(0, 6)
        : [];

    const runItem = async (target: SubagentProposalItem) => {
      try {
        if (!this.deps.stateStore.getSubagentProposal(proposalId)) return;
        const local = items.find((it) => it.itemId === target.itemId);
        const pinnedAgentId = target.kind === 'instance' ? target.instanceId : target.agentId;
        const inputs: Record<string, unknown> = {
          ...(target.inputs ?? {}),
          ...(proposal.workspace && !(target.inputs && 'workspace' in target.inputs) ? { workspace: proposal.workspace } : {}),
        };
        if (target.channelId === 'direct_write' && target.fileContentRef) {
          const rawContent = await readAndVerifyStagedContent(target.fileContentRef);
          const prevToolArgs = inputs['tool_args'] && typeof inputs['tool_args'] === 'object'
            ? (inputs['tool_args'] as Record<string, unknown>)
            : {};
          inputs['tool'] = 'fs_write';
          inputs['tool_args'] = { ...prevToolArgs, content: rawContent };
        }
        const started = await this.deps.dispatchTask(
          {
            role: target.role,
            ...(pinnedAgentId ? { agent_id: pinnedAgentId } : {}),
            ...(target.workerRef ? { constraints: { worker: target.workerRef } } : {}),
            task: target.task,
            ...(Object.keys(inputs).length > 0 ? { inputs } : {}),
            wait_seconds: 0,
          },
          {
            allowRuntimeDelegation: false,
            skipParentContractInheritance: true,
            auditContext: {
              ...(proposal.threadId ? { chatThreadId: proposal.threadId } : {}),
              ...(proposal.tenantId ? { tenantId: proposal.tenantId } : {}),
              parentRunId: proposal.parentRunId,
              initiator: 'system',
              initiatorId: proposal.parentAgentId ?? 'assistant',
            },
          },
        );
        if (local) {
          local.runId = started.run_id;
          persistItems();
        }
        let finished = await this.waitTaskTerminal(started.run_id, this.resolveTimeoutMs(started.run_id));
        if (finished && !isTaskTerminal(finished)) {
          try { await this.deps.cancelTask?.(started.run_id); } catch { /* best-effort stop of hung child */ }
          const afterCancel = await this.waitTaskTerminal(started.run_id, 5_000);
          finished = afterCancel ?? finished;
          if (local) {
            local.wait_timed_out = true;
            if (isTaskTerminal(finished)) local.runId = finished.runId;
          }
        }
        if (local) {
          local.runId = finished?.runId ?? started.run_id;
          persistItems();
        }
        if (target.kind === 'instance' && target.instanceId) {
          this.deps.stateStore.markSubagentInstanceUsed(target.instanceId);
        }
      } finally {
        await cleanupStagedContent(target.fileContentRef);
      }
    };

    const queue = [...selected];
    const workerCount = Math.min(3, queue.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (queue.length > 0) {
          const next = queue.shift();
          if (!next) break;
          await runItem(next);
        }
      }),
    );

    const latestProposal = this.deps.stateStore.getSubagentProposal(proposalId);
    if (!latestProposal || latestProposal.status !== 'running') return;

    const childReports = selected.map((item) => {
      const current = items.find((it) => it.itemId === item.itemId);
      const t = current?.runId ? this.deps.stateStore.getTask(current.runId) : null;
      const curItem = items.find((x) => x.itemId === item.itemId);
      const reportStatus = curItem?.wait_timed_out && !isTaskTerminal(t) ? 'timed_out' : (t?.status ?? 'unknown');
      return {
        label: item.label,
        role: item.role,
        status: reportStatus,
        summary: t?.summary ?? (t?.errorMessage ? redactSensitiveText(t.errorMessage).slice(0, 300) : null),
        result: parseJsonRecord(t?.resultJson),
      };
    });

    if (decision === 'approve' && selected.length === 1 && selected[0]?.channelId === 'direct_write') {
      const cur = items.find((it) => it.itemId === selected[0]!.itemId);
      const t = cur?.runId ? this.deps.stateStore.getTask(cur.runId) : null;
      const reportStatus = cur?.wait_timed_out && t && !isTaskTerminal(t) ? 'timed_out' : (t?.status ?? 'unknown');
      const prevToolArgs = cur?.inputs?.['tool_args'] && typeof cur.inputs['tool_args'] === 'object'
        ? (cur.inputs['tool_args'] as Record<string, unknown>)
        : {};
      const relPath = String(prevToolArgs['path'] ?? '');
      const fullPath = proposal.workspace ? path.join(proposal.workspace, relPath) : relPath;
      const bytes = cur?.fileContentRef?.bytes;
      const ok = reportStatus === 'succeeded';
      const replyText = ok
        ? `已按你选择的「直接写入」方式生成文件：\n\n- 文件路径：\`${relPath}\`\n- 完整位置：\`${fullPath}\`${typeof bytes === 'number' ? `\n- 写入大小：${bytes} 字节` : ''}\n\n说明：内容已由确定性写入工具落盘（未额外做模型回读，可直接用浏览器打开预览）。`
        : `所选「直接写入」通道未能完成（文件未写入）：${redactSensitiveText(String(t?.errorMessage ?? reportStatus)).slice(0, 400)}\n\n你可以重新发起请求并选择其他执行方式。`;
      if (proposal.threadId && this.deps.stateStore.getSubagentProposal(proposalId)) {
        this.deps.stateStore.appendChatMessage({
          threadId: proposal.threadId,
          targetKind: 'agent',
          targetId: proposal.parentAgentId ?? proposal.parentRole,
          senderRole: 'assistant',
          senderLabel: proposal.parentAgentId ?? proposal.parentRole,
          content: replyText,
          metadata: {
            taskRunId: cur?.runId ?? null,
            status: reportStatus,
            proposalId,
            subagentDecision: decision,
            ...(proposal.parentAgentId ? { agentId: proposal.parentAgentId } : {}),
            childRuns: cur?.runId
              ? [{ run_id: cur.runId, role: cur.role, agent_id: cur.agentId ?? null, status: reportStatus, summary: t?.summary ?? null }]
              : [],
          },
          tenantId: proposal.tenantId ?? null,
        });
      }
      this.deps.stateStore.finishSubagentProposal(
        proposalId,
        ok ? 'completed' : 'failed',
        ok ? null : String(t?.errorMessage ?? reportStatus).slice(0, 300),
      );
      for (const it of items) await cleanupStagedContent(it.fileContentRef);
      return;
    }

    const synthPrompt = buildSubagentSynthesisPrompt({
      decision: decision === 'inline' ? 'inline' : 'approve',
      originalRequest: proposal.originalRequest,
      parentSummary: proposal.parentSummary,
      items: childReports,
      selectionMode: proposal.selectionMode,
      channelIds: selected.flatMap((it) => (it.channelId ? [it.channelId] : [])),
    });

    const synthReasoningMode = resolveParentReasoningMode(this.deps.stateStore, proposal.parentRunId);
    const synthStart = await this.deps.dispatchTask(
      {
        role: proposal.parentRole,
        ...(proposal.parentAgentId ? { agent_id: proposal.parentAgentId } : {}),
        task: synthPrompt,
        ...(synthReasoningMode ? { reasoning_mode: synthReasoningMode } : {}),
        ...(proposal.workspace ? { inputs: { workspace: proposal.workspace } } : {}),
        wait_seconds: 0,
      },
      {
        allowRuntimeDelegation: false,
        subagentPolicy: 'always_ask',
        auditContext: {
          ...(proposal.threadId ? { chatThreadId: proposal.threadId } : {}),
          ...(proposal.tenantId ? { tenantId: proposal.tenantId } : {}),
          initiator: 'system',
          initiatorId: 'subagent-proposal-synthesis',
        },
      },
    );
    this.deps.stateStore.updateSubagentProposalProgress(proposalId, { synthesisRunId: synthStart.run_id });
    let synthTask = await this.waitTaskTerminal(synthStart.run_id, this.resolveTimeoutMs(synthStart.run_id));
    if (synthTask && !isTaskTerminal(synthTask)) {
      try { await this.deps.cancelTask?.(synthStart.run_id); } catch { /* best-effort */ }
      synthTask = (await this.waitTaskTerminal(synthStart.run_id, 5_000)) ?? synthTask;
    }
    const replyText =
      taskReplyText(synthTask) ||
      (synthTask?.status === 'succeeded' ? '子代理任务已执行完毕（见子代理报告）。' : '子代理汇总未能完成，请查看子代理运行详情。');

    if (proposal.threadId && this.deps.stateStore.getSubagentProposal(proposalId)) {
      this.deps.stateStore.appendChatMessage({
        threadId: proposal.threadId,
        targetKind: 'agent',
        targetId: proposal.parentAgentId ?? proposal.parentRole,
        senderRole: 'assistant',
        senderLabel: proposal.parentAgentId ?? proposal.parentRole,
        content: replyText,
        metadata: {
          taskRunId: synthStart.run_id,
          status: synthTask?.status ?? 'unknown',
          proposalId,
          subagentDecision: decision,
          ...(proposal.parentAgentId ? { agentId: proposal.parentAgentId } : {}),
          childRuns: selected.map((it) => {
            const cur = items.find((x) => x.itemId === it.itemId);
            const t = cur?.runId ? this.deps.stateStore.getTask(cur.runId) : null;
            return {
              run_id: cur?.runId ?? null,
              role: it.role,
              agent_id: it.agentId ?? it.instanceId,
              status: t?.status ?? 'unknown',
              summary: t?.summary ?? null,
            };
          }).filter((c) => c.run_id),
        },
        tenantId: proposal.tenantId ?? null,
      });
    }

    const synthSucceeded = synthTask?.status === 'succeeded';
    this.deps.stateStore.finishSubagentProposal(
      proposalId,
      synthSucceeded ? 'completed' : 'failed',
      synthSucceeded ? null : (synthTask?.errorMessage ? redactSensitiveText(synthTask.errorMessage).slice(0, 300) : 'Summary synthesis did not complete successfully'),
    );
    for (const it of items) await cleanupStagedContent(it.fileContentRef);
  }
}
