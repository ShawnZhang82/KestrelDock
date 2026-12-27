import { useEffect, useState } from 'preact/hooks';
import { api, type NodeSummary, type SessionRecordView } from '../../lib/api';
import type { Lang } from '../../lib/i18n';
import { SessionDetailModal } from './SessionDetailPanel';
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
    const built = buildSessionsQuery({ nodeScope, filterMode, query: appliedQuery });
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

  const nodeOptions = Array.from(new Set([
    ...nodes.map((n) => n.id),
    ...(nodeScope !== 'local' && nodeScope !== 'all' ? [nodeScope] : []),
  ]));

  return (
    <div class="field-stack" data-sessions-panel style={{ gap: '12px' }}>
      <div class="inline-card">
        <div class="inline-card-head">
          <strong>{zh ? '会话管理' : 'Sessions'} ({sessions.length})</strong>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            <button type="button" class="pill-btn" disabled={busy} onClick={() => void loadList()}>{zh ? '刷新' : 'Refresh'}</button>
            <button type="button" class="pill-btn primary" data-open-create-session onClick={() => { setCreateOpen(true); setCreateErr(null); }}>+ 手动新建会话</button>
          </div>
        </div>
        <div class="agent-form-grid" style={{ marginTop: '8px' }}>
          <label class="field-group">
            <span class="field-label">节点范围 (node_id)</span>
            <select class="field-select" data-field="session-node-scope" value={nodeScope} onChange={(e) => setNodeScope((e.currentTarget as HTMLSelectElement).value)}>
              <option value="local">当前节点 ({currentNodeId || 'local'})</option>
              <option value="all">全部节点 (all)</option>
              {nodeOptions.map((id) => <option key={id} value={id}>节点: {id}</option>)}
            </select>
          </label>
          <label class="field-group">
            <span class="field-label">分组 / 归档筛选</span>
            <select class="field-select" data-field="session-filter-mode" value={filterMode} onChange={(e) => setFilterMode((e.currentTarget as HTMLSelectElement).value as SessionFilterMode)}>
              <option value="active">进行中会话 (active)</option>
              <option value="pinned">置顶 (Pinned)</option>
              <option value="session">日常会话 (session)</option>
              <option value="project">项目会话 (project)</option>
              <option value="archived">已归档 (Archived)</option>
            </select>
          </label>
          <label class="field-group">
            <span class="field-label">搜索 (q，自动防抖查询)</span>
            <input type="search" class="field-input" value={search} placeholder="搜索标题 / 摘要…" onInput={(e) => setSearch((e.currentTarget as HTMLInputElement).value)} />
          </label>
        </div>
      </div>

      {notice && <div class={`status-chip ${notice.tone}`} data-sessions-notice style={{ whiteSpace: 'normal' }}>{notice.text}</div>}

      <div class="grid-cards">
        {sessions.length === 0 && (
          <div class="inline-card" style={{ color: 'var(--text-muted)', fontSize: '13px' }}>当前筛选条件下暂无会话。</div>
        )}
        {sessions.map((s) => (
          <div key={s.sessionId} class="entity-card" data-session-card={s.sessionId} style={{ cursor: 'pointer' }} onClick={() => setSelectedId(s.sessionId)}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
              <strong>{s.pinned ? '★ ' : ''}{s.title}</strong>
              <span class="status-chip accent">{s.workMode === 'project' ? 'project' : 'session'}</span>
            </div>
            <div style={{ display: 'flex', gap: '5px', marginTop: '4px' }}>
              {s.lastTaskStatus && (
                <span class={`status-chip ${s.lastTaskStatus === 'succeeded' ? 'ok' : s.lastTaskStatus === 'failed' || s.lastTaskStatus === 'timed_out' ? 'err' : 'warn'}`}>{s.lastTaskStatus}</span>
              )}
              {s.archived && <span class="status-chip warn">archived</span>}
            </div>
            <div class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
              {s.clientId || 'local'} · node: {s.defaultNodeId || currentNodeId || 'local'} · turns: {s.taskCount}
              {s.projectId ? ` · project: ${s.projectId}` : ''}
              {s.updatedAt ? ` · 更新: ${s.updatedAt}` : ''}
            </div>
            <div class="mono" style={{ fontSize: '10.5px', color: 'var(--text-muted)' }}>{s.sessionId}</div>
          </div>
        ))}
      </div>

      {createOpen && (
        <div class="kdk-modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) setCreateOpen(false); }}>
          <div class="kdk-modal-card" data-session-create-modal style={{ maxWidth: '640px', width: '94vw', background: 'var(--bg-surface)' }}>
            <div class="inline-card-head">
              <strong>手动新建会话</strong>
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
