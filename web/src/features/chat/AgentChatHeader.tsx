import type { AgentSummary, ChatThreadSummary } from '../../lib/api';
import { chatAgentLabel } from '../../lib/domain-normalizers';
import { isSystemAssistantId } from '../../lib/chat-tree-model';
import { AgentAvatar } from '../../components/AgentAvatar';

interface AgentChatHeaderProps {
  zh: boolean;
  agent: AgentSummary | null;
  fallbackAgentId?: string;
  activeThread: ChatThreadSummary | null;
  projectLabel?: string | null;
  onNewThread: () => void;
  onEditAgent?: () => void;
  onOpenMemory?: () => void;
}

export function AgentChatHeader({
  zh,
  agent,
  fallbackAgentId,
  activeThread,
  projectLabel,
  onNewThread,
  onEditAgent,
  onOpenMemory,
}: AgentChatHeaderProps) {
  const id = agent?.id ?? fallbackAgentId ?? '';
  const isSystem = isSystemAssistantId(id);
  const title = agent ? chatAgentLabel(agent) : (id || (zh ? '通用助手' : 'Assistant'));
  const skillCount = agent?.skills?.length ?? 0;
  const mcpCount = agent?.mcp_tools?.length ?? 0;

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
