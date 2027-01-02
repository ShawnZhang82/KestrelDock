import { useState } from 'preact/hooks';
import type { SubagentProposalView } from '../../lib/api';
import type { Lang } from '../../lib/i18n';
import {
  defaultSingleChoiceItemId,
  formatSubagentToolSummary,
  isSingleChoiceProposal,
  subagentChannelBadgeLabel,
  subagentProposalStatusLabel,
  subagentRunStatusLabel,
  visibleSubagentProposalItems,
} from '../../lib/subagent-cards';

interface SubagentProposalCardProps {
  lang: Lang;
  proposal: SubagentProposalView;
  busy: boolean;
  onDecide: (proposalId: string, decision: 'approve' | 'inline' | 'cancel', selectedItemIds?: string[], rememberSession?: boolean) => Promise<void>;
  onInspectRun?: (runId: string) => void;
}

export function SubagentProposalCard({ lang, proposal, busy, onDecide, onInspectRun }: SubagentProposalCardProps) {
  const [uncheckedIds, setUncheckedIds] = useState<Record<string, boolean>>({});
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [expandedBriefs, setExpandedBriefs] = useState<Record<string, boolean>>({});
  const [chosenId, setChosenId] = useState<string>(() => defaultSingleChoiceItemId(proposal.items));
  const zh = lang === 'zh';
  const isSingle = isSingleChoiceProposal(proposal);
  const effectiveChosen = proposal.items.some((it) => it.itemId === chosenId)
    ? chosenId
    : defaultSingleChoiceItemId(proposal.items);
  const isPending = proposal.status === 'pending';
  const isRunning = proposal.status === 'running';
  const visibleItems = visibleSubagentProposalItems(proposal);
  const checkedIds = proposal.items.filter((it) => !uncheckedIds[it.itemId]).map((it) => it.itemId);

  const statusTone = proposal.status === 'completed' ? 'ok' : proposal.status === 'failed' ? 'err' : isRunning || isPending ? 'warn' : undefined;

  return (
    <div class="inline-card" data-subagent-proposal={proposal.proposalId} data-subagent-status={proposal.status} style={{ marginTop: '8px' }}>
      <div class="inline-card-head" style={{ alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
        <span class="inline-card-title">
          {statusTone ? <span class={`dot ${statusTone}`} /> : null}
          {isSingle ? (zh ? '选择文件执行方式' : 'Choose File Execution') : (zh ? '子代理执行方案' : 'Subagent Plan')} · {subagentProposalStatusLabel(proposal.status, lang)}
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <span class="mono" style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>{visibleItems.length}</span>
          {isPending && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }} data-subagent-actions-top="true">
              {!isSingle && (
                <>
                  <button
                    type="button"
                    class="pill-btn primary"
                    data-subagent-decision="approve"
                    disabled={busy || checkedIds.length === 0}
                    onClick={() => void onDecide(proposal.proposalId, 'approve', checkedIds)}
                  >
                    {busy ? (zh ? '处理中…' : 'Working…') : (zh ? `批准并启动（${checkedIds.length}）` : `Approve & Launch (${checkedIds.length})`)}
                  </button>
                  <button
                    type="button"
                    class="pill-btn"
                    data-subagent-decision="approve_session"
                    title={zh ? '批准本次启动，并在本会话内对同风险类别（不含 shell / 部署 / admin）的子代理委派免重复确认；24 小时内有效，可随时撤销' : 'Approve now and skip repeat confirmation for same-category subagent delegations in this conversation'}
                    disabled={busy || checkedIds.length === 0}
                    onClick={() => void onDecide(proposal.proposalId, 'approve', checkedIds, true)}
                  >
                    {zh ? '批准，本会话同类免问' : 'Approve, remember in session'}
                  </button>
                </>
              )}
              {isSingle && (
                <button
                  type="button"
                  class="pill-btn primary"
                  data-subagent-decision="approve_single"
                  disabled={busy || !effectiveChosen}
                  onClick={() => void onDecide(proposal.proposalId, 'approve', effectiveChosen ? [effectiveChosen] : [])}
                >
                  {busy ? (zh ? '处理中…' : 'Working…') : (zh ? '按所选方式执行' : 'Run selected method')}
                </button>
              )}
              <button
                type="button"
                class="pill-btn"
                data-subagent-decision="inline"
                disabled={busy}
                onClick={() => void onDecide(proposal.proposalId, 'inline')}
              >
                {isSingle
                  ? (zh ? '只在对话中给出代码（不写文件）' : 'Reply with code only (no file write)')
                  : (zh ? '不用子代理，直接做' : 'Do it directly')}
              </button>
              <button
                type="button"
                class="pill-btn"
                data-subagent-decision="cancel"
                disabled={busy}
                onClick={() => void onDecide(proposal.proposalId, 'cancel')}
              >
                {zh ? '取消' : 'Cancel'}
              </button>
            </div>
          )}
        </div>
      </div>

      {isRunning && (
        <div role="status" style={{ display: 'flex', alignItems: 'center', gap: '8px', margin: '4px 0 8px', fontSize: '12px', color: 'var(--text-secondary)' }}>
          <span class="working-spinner" aria-hidden="true" />
          <span>{proposal.decision === 'inline' ? (zh ? '按你的选择不启动子代理，正在直接作答…' : 'Skipping subagents; answering directly…') : (zh ? '子代理并行执行中，全部结束后再汇总回复…' : 'Subagents running; synthesis follows once all settle…')}</span>
        </div>
      )}

      {isPending && (
        <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginBottom: '4px' }}>
          {isSingle
            ? (zh ? '请选择一种执行方式（单选，确认后才开始执行）' : 'Choose one execution method (runs only after confirmation)')
            : (zh ? '可勾选需要的子代理（也可只取消勾选单个项目）' : 'Select which subagents to launch')}
        </div>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
        {visibleItems.map((it) => {
          const runState = it.run_status ?? (isRunning && proposal.decision !== 'inline' ? 'queued' : undefined);
          const isExpanded = Boolean(expandedIds[it.itemId]);
          const briefExpanded = Boolean(expandedBriefs[it.itemId]);
          const toolSummary = formatSubagentToolSummary(it.inputs);
          return (
            <div key={it.itemId} data-subagent-item={it.itemId} style={{ border: '1px solid var(--border-subtle)', borderRadius: '6px', padding: '6px 8px' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: '6px', flex: 1, minWidth: 0 }}>
                  {isPending && (isSingle ? (
                    <input
                      type="radio"
                      name={`channel-${proposal.proposalId}`}
                      data-subagent-radio={it.itemId}
                      checked={effectiveChosen === it.itemId}
                      disabled={busy}
                      onChange={() => setChosenId(it.itemId)}
                    />
                  ) : (
                    <input
                      type="checkbox"
                      data-subagent-item-checkbox={it.itemId}
                      checked={!uncheckedIds[it.itemId]}
                      disabled={busy}
                      onChange={(e) => {
                        const checked = (e.currentTarget as HTMLInputElement).checked;
                        setUncheckedIds((prev) => ({ ...prev, [it.itemId]: !checked }));
                      }}
                    />
                  ))}
                  <strong style={{ fontSize: '12.5px' }}>{it.label || it.role}</strong>
                  <span class="mono" style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>{it.role}</span>
                </label>
                {runState && (
                  <span class={`status-chip ${runState === 'succeeded' ? 'accent' : ''}`}>
                    {subagentRunStatusLabel(runState, lang)}
                    {typeof it.prompt_tokens === 'number' ? ` · ${it.prompt_tokens} tok` : ''}
                  </span>
                )}
              </div>
              {isSingle && it.channelId && (
                <div style={{ marginTop: '3px', fontSize: '11.5px' }}>
                  <span class="status-chip" data-channel-badge>
                    {subagentChannelBadgeLabel(it.channelId, lang, it.workerRef)}
                    {it.fileContentRef ? ` · ${it.fileContentRef.bytes} B` : ''}
                  </span>
                </div>
              )}
              {isSingle && it.channelId === 'worktree_writer' && (
                <div style={{ marginTop: '3px', fontSize: '11.5px', color: 'var(--text-muted)' }}>
                  {zh ? '变更在隔离 git worktree 中生成，需审批合并后进入源目录' : 'Changes are created in an isolated git worktree and require merge approval'}
                </div>
              )}
              {toolSummary && (
                <div style={{ marginTop: '2px', fontSize: '11.5px' }}>
                  <span class="status-chip" data-subagent-tool-summary>{zh ? '执行工具' : 'Tool'}: {toolSummary}</span>
                </div>
              )}
              {isPending && (
                <div style={{ marginTop: '2px' }}>
                  <div
                    style={briefExpanded
                      ? { fontSize: '12px', color: 'var(--text-secondary)', whiteSpace: 'pre-wrap' }
                      : { fontSize: '12px', color: 'var(--text-secondary)', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}
                  >
                    {it.task}
                  </div>
                  {it.task.length > 100 && (
                    <button
                      type="button"
                      class="pill-btn"
                      data-subagent-toggle-brief={it.itemId}
                      style={{ padding: '1px 6px', fontSize: '11px', marginTop: '2px' }}
                      onClick={() => setExpandedBriefs((prev) => ({ ...prev, [it.itemId]: !prev[it.itemId] }))}
                    >
                      {briefExpanded ? (zh ? '收起简报' : 'Collapse') : (zh ? '展开完整简报' : 'Expand brief')}
                    </button>
                  )}
                </div>
              )}
              {!isPending && it.run_summary && (
                <div style={{ marginTop: '4px' }}>
                  <button
                    type="button"
                    class="pill-btn"
                    data-subagent-toggle-report={it.itemId}
                    onClick={() => setExpandedIds((prev) => ({ ...prev, [it.itemId]: !prev[it.itemId] }))}
                  >
                    {isExpanded ? (zh ? '收起报告' : 'Hide report') : (zh ? '查看子代理报告' : 'View subagent report')}
                  </button>
                </div>
              )}
              {!isPending && isExpanded && it.run_summary && (
                <div style={{ fontSize: '12.5px', marginTop: '6px', whiteSpace: 'pre-wrap', color: 'var(--text-primary)' }}>{it.run_summary}</div>
              )}
              {it.runId && onInspectRun && (
                <div style={{ marginTop: '4px' }}>
                  <button type="button" class="pill-btn" onClick={() => onInspectRun(it.runId!)}>
                    {zh ? '运行详情' : 'Inspect run'} <span class="mono">{it.runId.slice(0, 12)}…</span>
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {proposal.status === 'failed' && proposal.error && (
        <div style={{ marginTop: '8px', fontSize: '12.5px', color: 'var(--err)' }}>{proposal.error}</div>
      )}
    </div>
  );
}
