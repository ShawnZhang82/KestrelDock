import { useEffect, useState } from 'preact/hooks';
import { statusLabel } from '../../lib/labels';
import { api, type NodeSummary, type SessionRecordView } from '../../lib/api';
import type { Lang } from '../../lib/i18n';
import { SessionDetailModal } from './SessionDetailPanel';
import { PaginationControls, usePagination } from '../../components/PaginationBar';
import { buildSessionCreateBody, buildSessionsQuery, type SessionFilterMode } from './work-models';

function defaultSessionTitle(): string {
  return `Daily Session ${new Date().toISOString().slice(0, 10)}`;
}

export function SessionsPanel({ lang, externalNodeId = null, nodeContextNonce = 0 }: {
  lang: Lang;
  externalNodeId?: string | null;
  nodeContextNonce?: number;
}) {
  const zh = lang === 'zh';
  const [nodeScope, setNodeScope] = useState('local');
  const [filterMode, setFilterMode] = useState<SessionFilterMode>('active');
  const [search, setSearch] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [sessions, setSessions] = useState<SessionRecordView[]>([]);
  const [currentNodeId, setCurrentNodeId] = useState('');
  const [nodes, setNodes] = useState<NodeSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [newTitle, setNewTitle] = useState(() => defaultSessionTitle());
  const [newMode, setNewMode] = useState<'session' | 'project'>('session');
  const [newClientId, setNewClientId] = useState('web');
  const [newNodeId, setNewNodeId] = useState('');
  const [newProjectId, setNewProjectId] = useState('');
  const [createBusy, setCreateBusy] = useState(false);
  const [createErr, setCreateErr] = useState<string | null>(null);

  async function loadList() {
    const built = buildSessionsQuery({ nodeScope, filterMode, query: appliedQuery, limit: 200 });
    if (!built.ok) return;
    setBusy(true);
    try {
      const res = await api.listSessions(built.query);
      setSessions(res.sessions ?? []);
      if (res.current_node_id) setCurrentNodeId(res.current_node_id);
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void loadList();
  }, [nodeScope, filterMode, appliedQuery]);

  useEffect(() => {
    const timer = window.setTimeout(() => setAppliedQuery(search), 350);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    void api.getNodes(false).then((r) => setNodes(r.nodes ?? [])).catch(() => {});
  }, []);

  useEffect(() => {
    if (!nodeContextNonce) return;
    const next = externalNodeId && externalNodeId.trim() ? externalNodeId : 'local';
    setNodeScope(next);
  }, [nodeContextNonce]);

  async function submitCreate() {
    const built = buildSessionCreateBody({ title: newTitle, workMode: newMode, clientId: newClientId, defaultNodeId: newNodeId, projectId: newProjectId });
    if (!built.ok) {
      setCreateErr(built.error);
      return;
    }
    setCreateBusy(true);
    setCreateErr(null);
    try {
      const res = await api.createSession(built.body);
      setCreateOpen(false);
      setNewTitle(defaultSessionTitle());
      await loadList();
      if (res.session?.sessionId) setSelectedId(res.session.sessionId);
    } catch (err) {
      setCreateErr(err instanceof Error ? err.message : String(err));
    } finally {
      setCreateBusy(false);
    }
  }

  const paged = usePagination(sessions, 10, [nodeScope, filterMode, appliedQuery]);

  const nodeOptions = Array.from(new Set([
    ...nodes.map((n) => n.id),
    ...(nodeScope !== 'local' && nodeScope !== 'all' ? [nodeScope] : []),
  ]));

  return (
    <div class="field-stack" data-sessions-panel style={{ gap: '12px' }}>
      <div class="inline-card">
        <div class="inline-card-head">
          <strong>{zh ? '会话列表' : 'Sessions'}（{sessions.length}）</strong>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            <button type="button" class="pill-btn" disabled={busy} onClick={() => void loadList()}>{zh ? '刷新' : 'Refresh'}</button>
            <button type="button" class="pill-btn primary" data-open-create-session onClick={() => { setCreateOpen(true); setCreateErr(null); }}>{zh ? '+ 新建会话' : '+ New Session'}</button>
          </div>
        </div>
        <div class="agent-form-grid" style={{ marginTop: '8px' }}>
          <label class="field-group">
            <span class="field-label">{zh ? '节点范围' : 'Node scope'}</span>
            <select class="field-select" data-field="session-node-scope" value={nodeScope} onChange={(e) => setNodeScope((e.currentTarget as HTMLSelectElement).value)}>
              <option value="local">{zh ? '本机节点' : 'Local node'}{currentNodeId ? `（${currentNodeId}）` : ''}</option>
              <option value="all">{zh ? '全部节点' : 'All nodes'}</option>
              {nodeOptions.map((id) => <option key={id} value={id}>{zh ? '指定节点：' : 'Node: '}{id}</option>)}
            </select>
          </label>
          <label class="field-group">
            <span class="field-label">{zh ? '状态筛选' : 'Group'}</span>
            <select class="field-select" data-field="session-filter-mode" value={filterMode} onChange={(e) => setFilterMode((e.currentTarget as HTMLSelectElement).value as SessionFilterMode)}>
              <option value="active">{zh ? '进行中会话' : 'Active sessions'}</option>
              <option value="pinned">{zh ? '已置顶' : 'Pinned'}</option>
              <option value="session">{zh ? '日常会话' : 'Session'}</option>
              <option value="project">{zh ? '项目会话' : 'Project'}</option>
              <option value="archived">{zh ? '已归档' : 'Archived'}</option>
            </select>
          </label>
          <label class="field-group">
            <span class="field-label">{zh ? '关键词' : 'Search'}</span>
            <input type="search" class="field-input" value={search} placeholder="搜索标题 / 摘要…" onInput={(e) => setSearch((e.currentTarget as HTMLInputElement).value)} />
          </label>
        </div>
      </div>

      {notice && <div class={`status-chip ${notice.tone}`} data-sessions-notice style={{ whiteSpace: 'normal' }}>{notice.text}</div>}

      <div class="inline-card" style={{ padding: 0, overflow: 'hidden' }} data-sessions-table>
        <div class="wb-scroll-x">
          <table >
            <colgroup><col style={{ width: '27%' }} /><col style={{ width: '8%' }} /><col style={{ width: '11%' }} /><col style={{ width: '17%' }} /><col style={{ width: '5%' }} /><col style={{ width: '10%' }} /><col style={{ width: '14%' }} /><col style={{ width: '76px' }} /></colgroup>
            <thead>
              <tr style={{ textAlign: 'left' }}>
                {zh ? ['标题 / 会话 ID', '模式', '最近状态', '客户端 · 节点', '任务数', '项目', '最后更新', '操作'] : ['Title / Session ID', 'Mode', 'Latest Status', 'Client · Node', 'Tasks', 'Project', 'Updated', 'Actions'].map((h) => (
                  <th key={h} style={{ position: 'sticky', top: 0, background: 'var(--bg-surface-2)', padding: '9px 10px', borderBottom: '1px solid var(--border-default)', whiteSpace: 'nowrap', zIndex: 1 }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {paged.rows.length === 0 && (
                <tr><td colSpan={8} style={{ padding: '18px', textAlign: 'center', color: 'var(--text-muted)' }}>{busy ? (zh ? '加载中…' : 'Loading…') : (zh ? '当前筛选条件下暂无会话。' : 'No matching sessions.') }</td></tr>
              )}
              {paged.rows.map((s) => (
                <tr
                  key={s.sessionId}
                  data-session-card={s.sessionId}
                  data-session-row={s.sessionId}
                  style={{ cursor: 'pointer', borderBottom: '1px solid var(--border-subtle)' }}
                  onClick={() => setSelectedId(s.sessionId)}
                  onMouseEnter={(e) => { (e.currentTarget as HTMLTableRowElement).style.background = 'var(--bg-hover)'; }}
                  onMouseLeave={(e) => { (e.currentTarget as HTMLTableRowElement).style.background = ''; }}
                >
                  <td style={{ padding: '8px 10px', maxWidth: '280px' }}>
                    <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 600 }} title={s.title}>{s.pinned ? '★ ' : ''}{s.title}</div>
                    <div class="mono" style={{ fontSize: '10.5px', color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.sessionId}</div>
                  </td>
                  <td style={{ padding: '8px 10px' }}><span class="status-chip accent">{s.workMode === 'project' ? (zh ? '项目' : 'Project') : (zh ? '会话' : 'Session')}</span></td>
                  <td style={{ padding: '8px 10px', whiteSpace: 'nowrap' }}>
                    {s.lastTaskStatus ? (
                      <span class={`status-chip ${s.lastTaskStatus === 'succeeded' ? 'ok' : s.lastTaskStatus === 'failed' || s.lastTaskStatus === 'timed_out' ? 'err' : 'warn'}`}>{statusLabel(s.lastTaskStatus, zh)}</span>
                    ) : <span style={{ color: 'var(--text-muted)' }}>—</span>}
                    {s.archived && <span class="status-chip warn" style={{ marginLeft: '4px' }}>已归档</span>}
                  </td>
                  <td class="mono" style={{ padding: '8px 10px', fontSize: '11px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.clientId || 'local'} · {s.defaultNodeId || currentNodeId || 'local'}</td>
                  <td style={{ padding: '8px 10px' }}>{s.taskCount}</td>
                  <td class="mono" style={{ padding: '8px 10px', fontSize: '11px', maxWidth: '140px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.projectId || '—'}</td>
                  <td class="mono" style={{ padding: '8px 10px', fontSize: '11px', whiteSpace: 'nowrap' }}>{s.updatedAt ? s.updatedAt.replace('T', ' ').slice(0, 19) : '—'}</td>
                  <td style={{ padding: '8px 10px', textAlign: 'right' }}>
                    <button type="button" class="pill-btn" onClick={(e) => { e.stopPropagation(); setSelectedId(s.sessionId); }}>详情</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <PaginationControls p={paged} />
      </div>

      {createOpen && (
        <div class="kdk-modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) setCreateOpen(false); }}>
          <div class="kdk-modal-card" data-session-create-modal style={{ maxWidth: '640px', width: '94vw', background: 'var(--bg-surface)' }}>
            <div class="inline-card-head">
              <strong>{zh ? '新建会话' : 'New Session'}</strong>
              <button type="button" class="pill-btn" onClick={() => setCreateOpen(false)}>✕</button>
            </div>
            {createErr && <div class="status-chip err" style={{ display: 'block', marginTop: '8px' }}>{createErr}</div>}
            <div class="field-stack" style={{ marginTop: '10px' }}>
              <label class="field-group">
                <span class="field-label">标题 title</span>
                <input class="field-input" data-field="new-session-title" value={newTitle} onInput={(e) => setNewTitle((e.currentTarget as HTMLInputElement).value)} />
              </label>
              <div class="agent-form-grid">
                <label class="field-group">
                  <span class="field-label">work_mode</span>
                  <select class="field-select" value={newMode} onChange={(e) => setNewMode((e.currentTarget as HTMLSelectElement).value as 'session' | 'project')}>
                    <option value="session">session（日常会话）</option>
                    <option value="project">project（项目会话）</option>
                  </select>
                </label>
                <label class="field-group">
                  <span class="field-label">client_id</span>
                  <input class="field-input mono" value={newClientId} onInput={(e) => setNewClientId((e.currentTarget as HTMLInputElement).value)} />
                </label>
                <label class="field-group">
                  <span class="field-label">默认节点 default_node_id</span>
                  <select class="field-select" value={newNodeId} onChange={(e) => setNewNodeId((e.currentTarget as HTMLSelectElement).value)}>
                    <option value="">本机默认</option>
                    {nodes.map((n) => <option key={n.id} value={n.id}>{n.title || n.id}</option>)}
                  </select>
                </label>
                <label class="field-group">
                  <span class="field-label">关联项目 ID（可选）</span>
                  <input class="field-input mono" value={newProjectId} onInput={(e) => setNewProjectId((e.currentTarget as HTMLInputElement).value)} />
                </label>
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
                <button type="button" class="pill-btn" onClick={() => setCreateOpen(false)}>取消</button>
                <button type="button" class="pill-btn primary" data-confirm-create-session disabled={createBusy || !newTitle.trim()} onClick={() => void submitCreate()}>
                  {createBusy ? '创建中…' : '创建会话'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {selectedId && (
        <SessionDetailModal
          zh={zh}
          sessionId={selectedId}
          nodes={nodes.map((n) => ({ id: n.id, ...(n.title ? { title: n.title } : {}) }))}
          onClose={() => setSelectedId(null)}
          onChanged={() => void loadList()}
          onDeleted={(text) => setNotice({ tone: 'ok', text })}
        />
      )}
    </div>
  );
}
