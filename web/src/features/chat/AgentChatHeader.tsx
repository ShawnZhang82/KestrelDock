import { useEffect, useState } from 'preact/hooks';
import {
  api,
  type AgentSummary,
  type ChatThreadSummary,
  type ThreadAnalyticsLedger,
  type ThreadContextStatsView,
} from '../../lib/api';
import { chatAgentLabel } from '../../lib/domain-normalizers';
import { isSystemAssistantId } from '../../lib/chat-tree-model';
import { AgentAvatar } from '../../components/AgentAvatar';

interface AgentChatHeaderProps {
  zh: boolean;
  agent: AgentSummary | null;
  fallbackAgentId?: string;
  activeThread: ChatThreadSummary | null;
  hasMessages?: boolean;
  projectLabel?: string | null;
  initialContextStats?: ThreadContextStatsView | null;
  onCompactThread?: (threadId: string) => Promise<{ compactedCount: number; savedTokens: number; stats: ThreadContextStatsView }>;
  onCompacted?: () => void;
  onNewThread: () => void;
  onEditAgent?: () => void;
  onOpenMemory?: () => void;
  onDistillWorkflow?: () => Promise<void>;
  onCaptureEvalCase?: () => Promise<void>;
  onNotify?: (tone: 'ok' | 'err' | 'accent', text: string) => void;
}

export function AgentChatHeader({
  zh,
  agent,
  fallbackAgentId,
  activeThread,
  hasMessages = false,
  projectLabel,
  initialContextStats,
  onCompactThread,
  onCompacted,
  onNewThread,
  onEditAgent,
  onOpenMemory,
  onDistillWorkflow,
  onCaptureEvalCase,
  onNotify,
}: AgentChatHeaderProps) {
  const [busy, setBusy] = useState(false);
  const [ledger, setLedger] = useState<ThreadAnalyticsLedger | null>(null);
  const [contextStats, setContextStats] = useState<ThreadContextStatsView | null>(initialContextStats ?? null);
  const id = agent?.id ?? fallbackAgentId ?? '';
  const isSystem = isSystemAssistantId(id);
  const title = agent ? chatAgentLabel(agent) : (id || (zh ? '通用助手' : 'Assistant'));
  const skillCount = agent?.skills?.length ?? 0;
  const mcpCount = agent?.mcp_tools?.length ?? 0;

  useEffect(() => {
    if (initialContextStats !== undefined) {
      setContextStats(initialContextStats);
      return;
    }
    const tid = activeThread?.threadId;
    if (!tid || !hasMessages) {
      setLedger(null);
      setContextStats(null);
      return;
    }
    let alive = true;
    api.getThreadAnalytics(tid)
      .then((res) => { if (alive) setLedger(res.ledger ?? null); })
      .catch(() => { if (alive) setLedger(null); });
    api.getThreadContextStats(tid)
      .then((res) => { if (alive) setContextStats(res.contextStats ?? null); })
      .catch(() => { if (alive) setContextStats(null); });
    return () => { alive = false; };
  }, [activeThread?.threadId, hasMessages, initialContextStats]);

  async function handleCompact() {
    const tid = activeThread?.threadId;
    if (!tid) return;
    setBusy(true);
    try {
      const fn = onCompactThread ?? ((tId: string) => api.compactChatThread(tId, 4));
      const res = await fn(tid);
      if (res.stats) setContextStats(res.stats);
      onNotify?.(
        'ok',
        zh
          ? `已压缩 ${res.compactedCount} 条历史消息（节省约 ${res.savedTokens.toLocaleString()} tok）`
          : `Compacted ${res.compactedCount} messages (~${res.savedTokens.toLocaleString()} tok saved)`,
      );
      onCompacted?.();
    } catch (err) {
      onNotify?.('err', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="agent-chat-header" data-agent-chat-header={id}>
      <div class="agent-chat-header-info">
        <span class="agent-chat-avatar" aria-hidden="true"><AgentAvatar avatar={agent?.avatar} agentId={id} size="lg" /></span>
        <div class="agent-chat-header-text">
          <div class="agent-chat-title-row">
            <strong class="agent-chat-title">{title}</strong>
            {isSystem && <span class="status-chip accent" style={{ fontSize: '10.5px', padding: '1px 6px' }}>{zh ? '系统内置' : 'Built-in'}</span>}
            {!agent && fallbackAgentId && (
              <span class="status-chip warn" style={{ fontSize: '10.5px', padding: '1px 6px' }}>{zh ? '已停用 · 仅查看历史' : 'Unavailable · Read-only'}</span>
            )}
            {activeThread && (
              <span class="agent-chat-topic-crumb" title={activeThread.title}>
                / {activeThread.title}
              </span>
            )}
            {projectLabel && (
              <span class="status-chip" style={{ fontSize: '10.5px', padding: '1px 6px' }}>📁 {projectLabel}</span>
            )}
          </div>
          <div class="agent-chat-meta-row">
            {agent?.role && <span class="mono">{agent.role}</span>}
            {skillCount > 0 && <span>· {skillCount} Skills</span>}
            {mcpCount > 0 && <span>· {mcpCount} MCP</span>}
            {agent?.description && agent.description !== title && (
              <span class="agent-chat-desc">· {agent.description}</span>
            )}
          </div>
        </div>
      </div>

      <div class="agent-chat-header-actions">
        {contextStats && contextStats.activeMessages > 0 && (
          <span
            class={`status-chip ${contextStats.utilizationPct >= 85 ? 'err' : contextStats.utilizationPct >= 55 || contextStats.recommendCompact ? 'warn' : ''}`}
            data-thread-context-meter
            style={{ fontSize: '10.5px' }}
            title={zh
              ? `当前活跃上下文约 ${contextStats.activeEstTokens.toLocaleString()} / ${contextStats.contextWindowTokens.toLocaleString()} tok（${contextStats.activeMessages} 条活跃消息）`
              : `Active context ~${contextStats.activeEstTokens.toLocaleString()} / ${contextStats.contextWindowTokens.toLocaleString()} tok (${contextStats.activeMessages} active msgs)`}
          >
            {zh ? `上下文 ${contextStats.utilizationPct}%` : `Ctx ${contextStats.utilizationPct}%`}
          </span>
        )}
        {activeThread && hasMessages && (!contextStats || contextStats.activeMessages >= 4) && (
          <button
            type="button"
            class={`pill-btn ${contextStats?.recommendCompact ? 'primary' : ''}`}
            data-agent-compact-thread
            disabled={busy}
            title={zh ? '将早期历史对话压缩为结构化摘要检查点，节省上下文窗口与 Token 费用' : 'Compact older messages into a structured summary checkpoint'}
            onClick={() => void handleCompact()}
          >
            🗜 {zh ? '压缩上下文' : 'Compact'}
          </button>
        )}
        {ledger && ledger.totalTokens > 0 && (
          <span
            class="status-chip"
            data-agent-cost-ledger
            style={{ fontSize: '10.5px' }}
            title={zh ? `会话累计 Token：${ledger.totalTokens.toLocaleString()}` : `Thread tokens: ${ledger.totalTokens.toLocaleString()}`}
          >
            {ledger.totalTokens.toLocaleString()} tok
          </span>
        )}
        {hasMessages && onDistillWorkflow && (
          <button
            type="button"
            class="pill-btn"
            data-agent-distill-workflow
            disabled={busy}
            title={zh ? '从当前对话一键提炼工作流草稿' : 'Distill thread to Workflow draft'}
            onClick={async () => {
              setBusy(true);
              try { await onDistillWorkflow(); } catch (err) { onNotify?.('err', err instanceof Error ? err.message : String(err)); } finally { setBusy(false); }
            }}
          >
            ⚡ {zh ? '提炼工作流' : 'Distill'}
          </button>
        )}
        {hasMessages && onCaptureEvalCase && (
          <button
            type="button"
            class="pill-btn"
            data-agent-capture-eval
            disabled={busy}
            title={zh ? '将当前对话录制为 Golden Eval 回归用例' : 'Save thread as Golden Eval case'}
            onClick={async () => {
              setBusy(true);
              try { await onCaptureEvalCase(); } catch (err) { onNotify?.('err', err instanceof Error ? err.message : String(err)); } finally { setBusy(false); }
            }}
          >
            📌 {zh ? '录为评测' : 'Save Eval'}
          </button>
        )}
        {agent && (
          <button type="button" class="pill-btn" data-agent-header-new-thread onClick={onNewThread}>
            ＋ {zh ? '新会话' : 'New chat'}
          </button>
        )}
        {agent && onOpenMemory && (
          <button type="button" class="pill-btn" onClick={onOpenMemory} title={zh ? '查看与编辑持久化记忆' : 'View persistent memory'}>
            🧠 {zh ? '记忆' : 'Memory'}
          </button>
        )}
        {agent && onEditAgent && (
          <button type="button" class="pill-btn" data-agent-header-edit onClick={onEditAgent}>
            ⚙ {zh ? '配置' : 'Config'}
          </button>
        )}
      </div>
    </div>
  );
}
