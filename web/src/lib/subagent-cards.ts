import type { ChatMessageItem, SubagentProposalView } from './api';

const PROPOSAL_STATUS_ZH: Record<string, string> = {
  pending: '待确认',
  running: '子代理执行中',
  completed: '已完成',
  cancelled: '已取消',
  failed: '失败',
};
const PROPOSAL_STATUS_EN: Record<string, string> = {
  pending: 'Awaiting confirmation',
  running: 'Subagents running',
  completed: 'Completed',
  cancelled: 'Cancelled',
  failed: 'Failed',
};
const RUN_STATUS_ZH: Record<string, string> = {
  pending: '排队中',
  queued: '排队中',
  preparing: '准备中',
  running: '运行中',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
  pending_approval: '待审批',
  skipped: '已跳过',
  timed_out: '已超时',
};
const RUN_STATUS_EN: Record<string, string> = {
  pending: 'Pending',
  queued: 'Queued',
  preparing: 'Preparing',
  running: 'Running',
  succeeded: 'Succeeded',
  failed: 'Failed',
  cancelled: 'Cancelled',
  pending_approval: 'Pending approval',
  skipped: 'Skipped',
  timed_out: 'Timed out',
};

export function subagentProposalStatusLabel(status: string, lang: string): string {
  const map = lang === 'zh' ? PROPOSAL_STATUS_ZH : PROPOSAL_STATUS_EN;
  return map[status] ?? status;
}

export function subagentRunStatusLabel(status: string | undefined, lang: string): string {
  if (!status) return '—';
  const map = lang === 'zh' ? RUN_STATUS_ZH : RUN_STATUS_EN;
  return map[status] ?? status;
}

export function buildSubagentDecisionPayload(
  decision: 'approve' | 'inline' | 'cancel',
  checkedItemIds: string[],
): { decision: 'approve' | 'inline' | 'cancel'; selected_item_ids?: string[] } {
  if (decision === 'approve') return { decision, selected_item_ids: Array.from(new Set(checkedItemIds)) };
  return { decision };
}

export function isSubagentProposalRunning(p: { status: string }): boolean {
  return p.status === 'running';
}

export function proposalMatchesMessage(
  p: { originMessageId?: number | null },
  m: { id?: string | number },
): boolean {
  return p.originMessageId !== null && p.originMessageId !== undefined && m.id !== undefined && Number(m.id) === p.originMessageId;
}

export function partitionSubagentProposals(
  proposals: readonly SubagentProposalView[],
  messages: readonly ChatMessageItem[],
): { byMessageId: Map<string, SubagentProposalView[]>; orphan: SubagentProposalView[] } {
  const byMessageId = new Map<string, SubagentProposalView[]>();
  const orphan: SubagentProposalView[] = [];
  const seen = new Set<string>();
  const messageIds = new Set(messages.map((m) => String(m.id)));

  for (const p of proposals) {
    if (seen.has(p.proposalId)) continue;
    seen.add(p.proposalId);
    let matchedKey: string | null = null;
    for (const m of messages) {
      if (proposalMatchesMessage(p, m)) {
        matchedKey = String(m.id);
        break;
      }
    }
    if (matchedKey !== null && messageIds.has(matchedKey)) {
      const arr = byMessageId.get(matchedKey) ?? [];
      arr.push(p);
      byMessageId.set(matchedKey, arr);
    } else {
      orphan.push(p);
    }
  }
  return { byMessageId, orphan };
}

export function subagentProposalSignature(proposals: readonly SubagentProposalView[]): string {
  return proposals
    .map((p) => `${p.proposalId}:${p.status}:${p.items.map((it) => `${it.itemId}=${it.runId ?? ''}:${it.run_status ?? ''}`).join(',')}`)
    .join('|');
}

const TERMINAL_RUN_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'timed_out']);

export function isTerminalSubagentRunStatus(status: string | undefined | null): boolean {
  return Boolean(status && TERMINAL_RUN_STATUSES.has(status));
}

export function shouldPollSubagentProposals(
  proposals: ReadonlyArray<{ status: string; items: ReadonlyArray<{ runId?: string | null; run_status?: string }> }>,
): boolean {
  for (const p of proposals) {
    if (p.status === 'running') return true;
    for (const it of p.items) {
      if (it.runId && it.run_status && !isTerminalSubagentRunStatus(it.run_status)) return true;
    }
  }
  return false;
}

export function normalizeReasoningModeSetting(raw: string | null | undefined): '' | 'off' | 'low' | 'medium' | 'high' {
  return raw === 'off' || raw === 'low' || raw === 'medium' || raw === 'high' ? raw : '';
}

export function reasoningModeBadgeLabel(mode: unknown, lang: string): string {
  const zh = lang !== 'en';
  if (mode === 'off') return zh ? '思考：关闭' : 'Thinking: Off';
  if (mode === 'low') return zh ? '思考：轻量' : 'Thinking: Low';
  if (mode === 'medium') return zh ? '思考：均衡' : 'Thinking: Medium';
  if (mode === 'high') return zh ? '思考：深度' : 'Thinking: High';
  return '';
}

export function hasProposalCompletionMessage(
  proposalId: string,
  messages: ReadonlyArray<{ role?: string; senderRole?: string; metadata?: Record<string, unknown> | null }>,
): boolean {
  if (!proposalId) return false;
  return messages.some((m) =>
    (m.senderRole === 'assistant' || m.role === 'assistant') &&
    Boolean(m.metadata && m.metadata['proposalId'] === proposalId),
  );
}

export function isSingleChoiceProposal(p: { selectionMode?: string }): boolean {
  return p.selectionMode === 'single';
}

export function visibleSubagentProposalItems<T extends { itemId: string; runId: string | null }>(
  p: { status: string; decision: string | null; selectionMode?: string; items: readonly T[] },
): T[] {
  if (isSingleChoiceProposal(p) && p.status !== 'pending' && p.decision === 'approve') {
    return p.items.filter((it) => Boolean(it.runId));
  }
  return [...p.items];
}

export function defaultSingleChoiceItemId(items: ReadonlyArray<{ itemId: string }>): string {
  return items[0]?.itemId ?? '';
}

export function subagentChannelBadgeLabel(
  channelId: string | undefined,
  lang: string,
  workerRef?: string | null,
): string {
  const zh = lang === 'zh';
  if (channelId === 'direct_write') return zh ? '本地 · 零模型秒级' : 'Local · zero-model instant';
  if (channelId === 'external_worker_write') {
    const cleanRef = workerRef?.trim();
    return zh
      ? (cleanRef ? `外部执行器 · ${cleanRef}` : '外部 CLI/ACP 执行器')
      : (cleanRef ? `External worker · ${cleanRef}` : 'External CLI/ACP worker');
  }
  if (channelId === 'kimi_code_write') return zh ? '云端 · Kimi 订阅推理' : 'Cloud · Kimi subscription';
  if (channelId === 'worktree_writer') return zh ? '本地 · worktree 工程流' : 'Local · worktree workflow';
  return '';
}

export function formatSubagentToolSummary(inputs: Record<string, unknown> | undefined | null): string | null {
  if (!inputs || typeof inputs !== 'object') return null;
  const tool = typeof inputs['tool'] === 'string' && inputs['tool'].trim() ? inputs['tool'].trim() : '';
  if (!tool) return null;
  if (tool === 'shell_exec') {
    const ta = inputs['tool_args'] && typeof inputs['tool_args'] === 'object' ? (inputs['tool_args'] as Record<string, unknown>) : null;
    const cmd = ta && typeof ta['command'] === 'string' ? ta['command'].trim() : '';
    return cmd ? `shell_exec · ${cmd.slice(0, 160)}` : 'shell_exec';
  }
  return tool;
}
