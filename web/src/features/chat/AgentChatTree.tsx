import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import type { ChatThreadSummary, ProjectSummary } from '../../lib/api';
import {
  agentTreeKey,
  groupTreeKey,
  type AgentTreeNode,
  type ChatTreeModel,
  type ChatTreeSelection,
  type GroupTreeNode,
} from '../../lib/chat-tree-model';
import { computeThreadMenuPosition, type ThreadMenuAction } from '../../lib/chat-thread-menu';
import { ThreadRowItem } from './ThreadRowItem';
import { AgentAvatar } from '../../components/AgentAvatar';

export type NodeMenuAction = 'new_thread' | 'edit' | 'memory' | 'delete' | 'toggle_pin';

interface AgentChatTreeProps {
  zh: boolean;
  tree: ChatTreeModel;
  selection: ChatTreeSelection;
  isChatWorkbench: boolean;
  showArchived: boolean;
  expandedKeys: ReadonlySet<string>;
  projects: readonly ProjectSummary[];
  activeGroupRunningId?: string | null;
  onToggleExpand: (key: string) => void;
  onSelectAgent: (agentId: string) => void;
  onNewAgentThread: (agentId: string) => void;
  onSelectGroup: (groupId: string) => void;
  onNewGroupThread: (groupId: string) => void;
  onSelectThread: (threadId: string) => void;
  onThreadAction: (thread: ChatThreadSummary, action: ThreadMenuAction, title?: string) => void;
  onCreateAgent: () => void;
  onCreateGroup: () => void;
  onAgentMenuAction: (agentId: string, action: NodeMenuAction, currentPinned?: boolean) => void;
  onGroupMenuAction: (groupId: string, action: NodeMenuAction) => void;
}

interface FloatingNodeMenu {
  kind: 'agent' | 'group';
  id: string;
  isSystem?: boolean;
  chatPinned?: boolean;
  anchor: DOMRect;
}

export function AgentChatTree({
  zh,
  tree,
  selection,
  isChatWorkbench,
  showArchived,
  expandedKeys,
  projects,
  activeGroupRunningId,
  onToggleExpand,
  onSelectAgent,
  onNewAgentThread,
  onSelectGroup,
  onNewGroupThread,
  onSelectThread,
  onThreadAction,
  onCreateAgent,
  onCreateGroup,
  onAgentMenuAction,
  onGroupMenuAction,
}: AgentChatTreeProps) {
  const [nodeMenu, setNodeMenu] = useState<FloatingNodeMenu | null>(null);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const menuRef = useRef<HTMLDivElement>(null);
  const [legacyOpen, setLegacyOpen] = useState(false);
  const [unpinnedOpen, setUnpinnedOpen] = useState(false);

  useLayoutEffect(() => {
    if (!nodeMenu) return;
    const w = menuRef.current?.offsetWidth || 184;
    const h = menuRef.current?.offsetHeight || 136;
    const next = computeThreadMenuPosition(nodeMenu.anchor, { width: w, height: h }, { width: window.innerWidth, height: window.innerHeight });
    setMenuPos((prev) => (prev.left === next.left && prev.top === next.top ? prev : next));
  }, [nodeMenu]);

  useEffect(() => {
    if (!nodeMenu) return;
    const onPointerDown = (ev: Event) => {
      const target = ev.target as Node | null;
      if (!target || menuRef.current?.contains(target)) return;
      setNodeMenu(null);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        setNodeMenu(null);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [nodeMenu]);

  function openNodeMenu(e: MouseEvent, payload: Omit<FloatingNodeMenu, 'anchor'>) {
    e.stopPropagation();
    const btn = e.currentTarget as HTMLElement;
    const anchor = btn.getBoundingClientRect();
    setMenuPos(computeThreadMenuPosition(anchor, { width: 184, height: payload.kind === 'agent' ? 180 : 136 }, { width: window.innerWidth, height: window.innerHeight }));
    setNodeMenu((prev) => (prev && prev.kind === payload.kind && prev.id === payload.id ? null : { ...payload, anchor }));
  }

  function renderThreadList(threads: readonly ChatThreadSummary[], emptyHint?: string) {
    if (threads.length === 0) {
      if (!emptyHint) return null;
      return <div class="tree-children-empty">{emptyHint}</div>;
    }
    return (
      <div class="tree-children" role="group">
        {threads.map((th) => {
          const projLabel = th.projectId
            ? (projects.find((p) => p.id === th.projectId)?.title ?? th.projectId)
            : null;
          return (
            <ThreadRowItem
              key={th.threadId}
              thread={th}
              active={isChatWorkbench && selection.threadId === th.threadId}
              zh={zh}
              projectLabel={projLabel}
              onSelect={() => onSelectThread(th.threadId)}
              onAction={(action, title) => onThreadAction(th, action, title)}
            />
          );
        })}
      </div>
    );
  }

  function renderAgentNode(node: AgentTreeNode) {
    const key = agentTreeKey(node.id);
    const expanded = node.forceExpand || expandedKeys.has(key);
    const isSelectedAgent = isChatWorkbench && selection.kind === 'agent' && selection.agentId === node.id;
    const isFreshDraft = isSelectedAgent && !selection.threadId;

    return (
      <div key={node.key} class={`tree-branch ${isSelectedAgent ? 'is-branch-active' : ''}`} data-tree-agent-branch={node.id}>
        <div class={`tree-node-row ${isFreshDraft ? 'active' : isSelectedAgent ? 'parent-active' : ''}`}>
          <button
            type="button"
            class="tree-chevron"
            aria-expanded={expanded}
            aria-label={zh ? `${expanded ? '收起' : '展开'} ${node.label}` : `${expanded ? 'Collapse' : 'Expand'} ${node.label}`}
            onClick={(e) => {
              e.stopPropagation();
              onToggleExpand(key);
            }}
          >
            {expanded ? '▾' : '▸'}
          </button>
          <button
            type="button"
            class="tree-node-main"
            data-tree-agent={node.id}
            onClick={() => onSelectAgent(node.id)}
            title={node.agent.description || node.agent.id}
          >
            <span class="tree-node-icon" aria-hidden="true"><AgentAvatar avatar={node.agent.avatar} agentId={node.id} size="md" /></span>
            <span class="tree-node-label">{node.label}</span>
            {node.isSystem && <span class="tree-node-pill">{zh ? '内置' : 'Built-in'}</span>}
            {!expanded && node.totalThreads > 0 && (
              <span class="tree-node-count tabular">{node.totalThreads}</span>
            )}
          </button>
          {!showArchived && (
            <div class="tree-node-actions">
              {!node.chatPinned && (
                <button
                  type="button"
                  class="tree-action-btn"
                  style={{ width: 'auto', padding: '0 6px', fontSize: '11px' }}
                  data-restore-pin={node.id}
                  title={zh ? '恢复常驻到助手列表' : 'Restore to pinned assistants'}
                  onClick={(e) => {
                    e.stopPropagation();
                    onAgentMenuAction(node.id, 'toggle_pin', node.chatPinned);
                  }}
                >
                  {zh ? '恢复' : 'Pin'}
                </button>
              )}
              <button
                type="button"
                class="tree-action-btn"
                data-tree-new-thread={node.id}
                aria-label={zh ? `在 ${node.label} 下新建会话` : `New conversation with ${node.label}`}
                title={zh ? '新建会话' : 'New chat'}
                onClick={(e) => {
                  e.stopPropagation();
                  onNewAgentThread(node.id);
                }}
              >
                ＋
              </button>
              <button
                type="button"
                class="tree-action-btn"
                data-tree-agent-more={node.id}
                aria-label={zh ? `管理 ${node.label}` : `Manage ${node.label}`}
                title={zh ? 'Agent 选项' : 'Agent options'}
                aria-haspopup="menu"
                onClick={(e) => openNodeMenu(e as unknown as MouseEvent, { kind: 'agent', id: node.id, isSystem: node.isSystem, chatPinned: node.chatPinned })}
              >
                ⋯
              </button>
            </div>
          )}
        </div>
        {expanded && renderThreadList(
          node.threads,
          isFreshDraft
            ? (zh ? '在右侧输入消息以开始新会话' : 'Type on the right to start')
            : (zh ? '暂无会话，点击 ＋ 开始' : 'No chats yet'),
        )}
      </div>
    );
  }

  function renderGroupNode(node: GroupTreeNode) {
    const key = groupTreeKey(node.id);
    const expanded = node.forceExpand || expandedKeys.has(key);
    const isSelectedGroup = isChatWorkbench && selection.kind === 'group' && selection.groupId === node.id;
    const isFreshDraft = isSelectedGroup && !selection.threadId;
    const isRunning = activeGroupRunningId === node.id;

    return (
      <div key={node.key} class={`tree-branch ${isSelectedGroup ? 'is-branch-active' : ''}`} data-tree-group-branch={node.id}>
        <div class={`tree-node-row ${isFreshDraft ? 'active' : isSelectedGroup ? 'parent-active' : ''}`}>
          <button
            type="button"
            class="tree-chevron"
            aria-expanded={expanded}
            aria-label={zh ? `${expanded ? '收起' : '展开'} ${node.label}` : `${expanded ? 'Collapse' : 'Expand'} ${node.label}`}
            onClick={(e) => {
              e.stopPropagation();
              onToggleExpand(key);
            }}
          >
            {node.threads.length > 0 ? (expanded ? '▾' : '▸') : '·'}
          </button>
          <button
            type="button"
            class="tree-node-main"
            data-tree-group={node.id}
            onClick={() => onSelectGroup(node.id)}
            title={`${node.label} (${node.memberCount})`}
          >
            <span class="tree-node-icon" aria-hidden="true">👥</span>
            <span class="tree-node-label">{node.label}</span>
            {isRunning && <span class="dot ok" title={zh ? '群聊进行中' : 'Running'} />}
            <span class="tree-node-count tabular">{node.memberCount}{zh ? '人' : ''}</span>
          </button>
          {!showArchived && (
            <div class="tree-node-actions">
              <button
                type="button"
                class="tree-action-btn"
                data-tree-new-group-thread={node.id}
                aria-label={zh ? `在 ${node.label} 开启新话题` : `New topic in ${node.label}`}
                title={zh ? '开启新话题' : 'New topic'}
                onClick={(e) => {
                  e.stopPropagation();
                  onNewGroupThread(node.id);
                }}
              >
                ＋
              </button>
              <button
                type="button"
                class="tree-action-btn"
                data-tree-group-more={node.id}
                aria-label={zh ? `管理群聊 ${node.label}` : `Manage group ${node.label}`}
                title={zh ? '群聊选项' : 'Group options'}
                aria-haspopup="menu"
                onClick={(e) => openNodeMenu(e as unknown as MouseEvent, { kind: 'group', id: node.id })}
              >
                ⋯
              </button>
            </div>
          )}
        </div>
        {expanded && node.threads.length > 0 && renderThreadList(node.threads)}
      </div>
    );
  }

  const legacyCount = tree.arenaThreads.length + tree.orphanThreads.length;

  return (
    <div class="chat-tree" role="tree" aria-label={zh ? 'Agent 与群聊目录' : 'Agents and Groups'}>
      <div class="tree-section">
        <div class="tree-section-head">
          <span class="tree-section-title">{zh ? '助手 (Agents)' : 'Agents'}</span>
          {!showArchived && (
            <button
              type="button"
              class="tree-section-add"
              data-tree-create-agent
              title={zh ? '添加自定义 Agent' : 'Add custom Agent'}
              onClick={onCreateAgent}
            >
              ＋ {zh ? '添加' : 'Add'}
            </button>
          )}
        </div>
        {tree.agentNodes.length === 0 && tree.unpinnedAgentNodes.length === 0 ? (
          <div class="tree-empty-hint">
            {showArchived
              ? (zh ? '暂无已归档的助手会话' : 'No archived agent chats')
              : (zh ? '暂无匹配的助手' : 'No matching agents')}
          </div>
        ) : tree.agentNodes.length === 0 ? (
          <div class="tree-empty-hint">{zh ? '暂无常驻助手，可在下方展开恢复' : 'No pinned assistants; expand below to restore'}</div>
        ) : (
          tree.agentNodes.map(renderAgentNode)
        )}
        {!showArchived && tree.unpinnedAgentNodes.length > 0 && (
          <div class="tree-unpinned-section" data-unpinned-agents-section style={{ marginTop: '4px' }}>
            <button
              type="button"
              class="tree-legacy-toggle"
              aria-expanded={unpinnedOpen}
              data-toggle-unpinned-agents
              onClick={() => setUnpinnedOpen((v) => !v)}
            >
              <span>{unpinnedOpen ? '▾' : '▸'} {zh ? '已隐藏/非常驻助手' : 'Hidden / Unpinned'}</span>
              <span class="tree-node-count tabular">{tree.unpinnedAgentNodes.length}</span>
            </button>
            {unpinnedOpen && (
              <div data-unpinned-agents-list>
                {tree.unpinnedAgentNodes.map(renderAgentNode)}
              </div>
            )}
          </div>
        )}
      </div>

      <div class="tree-section">
        <div class="tree-section-head">
          <span class="tree-section-title">{zh ? '群聊 (Groups)' : 'Groups'}</span>
          {!showArchived && (
            <button
              type="button"
              class="tree-section-add"
              data-tree-create-group
              title={zh ? '创建 Agent 群聊' : 'Create Agent Group'}
              onClick={onCreateGroup}
            >
              ＋ {zh ? '建群' : 'New'}
            </button>
          )}
        </div>
        {tree.groupNodes.length === 0 ? (
          showArchived ? (
            <div class="tree-empty-hint">{zh ? '暂无已归档的群聊会话' : 'No archived group chats'}</div>
          ) : (
            <button type="button" class="tree-empty-cta" data-tree-create-group-empty onClick={onCreateGroup}>
              ＋ {zh ? '创建 Agent 群聊' : 'Create Agent group'}
            </button>
          )
        ) : (
          tree.groupNodes.map(renderGroupNode)
        )}
      </div>

      {legacyCount > 0 && (
        <div class="tree-section tree-section-legacy">
          <button
            type="button"
            class="tree-legacy-toggle"
            aria-expanded={legacyOpen}
            onClick={() => setLegacyOpen((v) => !v)}
          >
            <span>{legacyOpen ? '▾' : '▸'} {zh ? '竞技场与历史记录' : 'Arena & Legacy'}</span>
            <span class="tree-node-count tabular">{legacyCount}</span>
          </button>
          {legacyOpen && (
            <div class="tree-children" role="group">
              {[...tree.arenaThreads, ...tree.orphanThreads].map((th) => {
                const projLabel = th.projectId
                  ? (projects.find((p) => p.id === th.projectId)?.title ?? th.projectId)
                  : null;
                return (
                  <ThreadRowItem
                    key={th.threadId}
                    thread={th}
                    active={isChatWorkbench && selection.threadId === th.threadId}
                    zh={zh}
                    projectLabel={projLabel}
                    onSelect={() => onSelectThread(th.threadId)}
                    onAction={(action, title) => onThreadAction(th, action, title)}
                  />
                );
              })}
            </div>
          )}
        </div>
      )}

      {nodeMenu && createPortal(
        <div
          ref={menuRef}
          class="thread-context-menu"
          role="menu"
          style={{ position: 'fixed', left: `${menuPos.left}px`, top: `${menuPos.top}px` }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            role="menuitem"
            class="thread-menu-item"
            onClick={() => {
              const m = nodeMenu;
              setNodeMenu(null);
              if (m.kind === 'agent') onAgentMenuAction(m.id, 'new_thread');
              else onGroupMenuAction(m.id, 'new_thread');
            }}
          >
            <span class="thread-menu-icon" aria-hidden="true">＋</span>
            <span>{nodeMenu.kind === 'agent' ? (zh ? '新建会话' : 'New chat') : (zh ? '开启群内新话题' : 'New group topic')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            class="thread-menu-item"
            onClick={() => {
              const m = nodeMenu;
              setNodeMenu(null);
              if (m.kind === 'agent') onAgentMenuAction(m.id, 'edit');
              else onGroupMenuAction(m.id, 'edit');
            }}
          >
            <span class="thread-menu-icon" aria-hidden="true">⚙</span>
            <span>{nodeMenu.kind === 'agent' ? (zh ? '配置 Agent' : 'Configure Agent') : (zh ? '群成员与策略' : 'Members & policy')}</span>
          </button>
          {nodeMenu.kind === 'agent' && (
            <button
              type="button"
              role="menuitem"
              class="thread-menu-item"
              data-agent-menu-toggle-pin
              onClick={() => {
                const m = nodeMenu;
                setNodeMenu(null);
                onAgentMenuAction(m.id, 'toggle_pin', m.chatPinned);
              }}
            >
              <span class="thread-menu-icon" aria-hidden="true">{nodeMenu.chatPinned === false ? '📌' : '👁'}</span>
              <span>{nodeMenu.chatPinned === false ? (zh ? '恢复常驻到侧边栏' : 'Pin to sidebar') : (zh ? '隐藏助手（取消常驻）' : 'Hide from sidebar')}</span>
            </button>
          )}
          {nodeMenu.kind === 'agent' && (
            <button
              type="button"
              role="menuitem"
              class="thread-menu-item"
              onClick={() => {
                const id = nodeMenu.id;
                setNodeMenu(null);
                onAgentMenuAction(id, 'memory');
              }}
            >
              <span class="thread-menu-icon" aria-hidden="true">🧠</span>
              <span>{zh ? '查看持久化记忆' : 'View memory'}</span>
            </button>
          )}
          {!(nodeMenu.kind === 'agent' && nodeMenu.isSystem) && (
            <>
              <div class="thread-menu-divider" role="separator" />
              <button
                type="button"
                role="menuitem"
                class="thread-menu-item danger"
                onClick={() => {
                  const m = nodeMenu;
                  setNodeMenu(null);
                  if (m.kind === 'agent') onAgentMenuAction(m.id, 'delete');
                  else onGroupMenuAction(m.id, 'delete');
                }}
              >
                <span class="thread-menu-icon" aria-hidden="true">🗑</span>
                <span>{nodeMenu.kind === 'agent' ? (zh ? '删除自定义 Agent' : 'Delete Agent') : (zh ? '删除群聊' : 'Delete Group')}</span>
              </button>
            </>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}
