import { useEffect, useState } from 'preact/hooks';
import { api, type NodeSummary, type ProjectSummary, type RoleGroupSummary } from '../../lib/api';
import { buildQuickDispatchBody } from './work-models';

interface QuickDispatchModalProps {
  zh: boolean;
  initialProjectId?: string;
  initialRole?: string;
  onClose: () => void;
  onDispatched: (runId: string | null) => void;
}

export function QuickDispatchModal({ zh, initialProjectId = '', initialRole, onClose, onDispatched }: QuickDispatchModalProps) {
  const [roles, setRoles] = useState<Array<{ id: string; adapter?: string; effectiveEnabled?: boolean }>>([]);
  const [nodes, setNodes] = useState<NodeSummary[]>([]);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [role, setRole] = useState(initialRole || 'general/tool_runner');
  const [targetNode, setTargetNode] = useState('local');
  const [projectId, setProjectId] = useState(initialProjectId);
  const [task, setTask] = useState('');
  const [workspace, setWorkspace] = useState('');
  const [pathsText, setPathsText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void Promise.allSettled([api.getRoleGroups(), api.getNodes(), api.listProjects(true)]).then(([rg, nd, pj]) => {
      if (!alive) return;
      if (rg.status === 'fulfilled') {
        const flat: Array<{ id: string; adapter?: string; effectiveEnabled?: boolean }> = [];
        for (const g of (rg.value as { groups?: RoleGroupSummary[] }).groups ?? []) {
          for (const r of g.roles ?? []) {
            if (r.effectiveEnabled !== false) flat.push({ id: r.id, adapter: r.adapter, effectiveEnabled: r.effectiveEnabled });
          }
        }
        if (flat.length) {
          setRoles(flat);
          setRole((cur) => (flat.some((r) => r.id === cur) ? cur : (flat[0]?.id ?? cur)));
        }
      }
      if (nd.status === 'fulfilled') setNodes((nd.value.nodes ?? []).filter((n) => n.enabled !== false));
      if (pj.status === 'fulfilled') setProjects((pj.value.projects ?? []).filter((p) => !p.archived));
    });
    return () => { alive = false; };
  }, []);

  const roleOptions = roles.length ? roles : [{ id: 'general/tool_runner' }, { id: 'coding/scout' }];

  async function submit() {
    const built = buildQuickDispatchBody({ role, task, targetNode, projectId, workspace, pathsText });
    if (!built.ok) {
      setError(built.error);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api.dispatchTask(built.body);
      onDispatched(typeof res.task?.run_id === 'string' ? res.task.run_id : null);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="kdk-modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div class="kdk-modal-card" data-quick-dispatch-modal style={{ maxWidth: '680px', width: '94vw', background: 'var(--bg-surface)' }}>
        <div class="inline-card-head">
          <strong>{zh ? '快速派发任务 (Quick Dispatch)' : 'Quick Dispatch'}</strong>
          <button type="button" class="pill-btn" onClick={onClose}>✕</button>
        </div>
        {error && <div class="status-chip err" data-qd-error style={{ display: 'block', marginTop: '10px' }}>{error}</div>}
        <div class="field-stack" style={{ marginTop: '12px' }}>
          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">执行角色 (Role)</span>
              <select class="field-select" data-field="qd-role" value={role} onChange={(e) => setRole((e.currentTarget as HTMLSelectElement).value)}>
                {role && !roleOptions.some((r) => r.id === role) && <option value={role}>{role}</option>}
                {roleOptions.map((r) => <option key={r.id} value={r.id}>{r.id}{r.adapter ? ` (${r.adapter})` : ''}</option>)}
              </select>
            </label>
            <label class="field-group">
              <span class="field-label">目标节点 (Target node)</span>
              <select class="field-select" data-field="qd-node" value={targetNode} onChange={(e) => setTargetNode((e.currentTarget as HTMLSelectElement).value)}>
                <option value="local">local（本机）</option>
                <option value="auto">auto（自动路由）</option>
                {nodes.filter((n) => !n.local).map((n) => (
                  <option key={n.id} value={n.id}>{n.id} ({n.online === false ? 'offline' : 'online'})</option>
                ))}
              </select>
            </label>
          </div>
          <label class="field-group">
            <span class="field-label">绑定项目 (Project)</span>
            <select class="field-select" data-field="qd-project" value={projectId} onChange={(e) => setProjectId((e.currentTarget as HTMLSelectElement).value)}>
              <option value="">不绑定项目</option>
              {projectId && !projects.some((p) => p.id === projectId) && <option value={projectId}>{projectId}</option>}
              {projects.map((p) => <option key={p.id} value={p.id}>{p.id} — {p.title || p.id}</option>)}
            </select>
          </label>
          <label class="field-group">
            <span class="field-label">任务指令 (Task)</span>
            <textarea class="field-textarea" rows={4} data-field="qd-task" value={task} onInput={(e) => setTask((e.currentTarget as HTMLTextAreaElement).value)} placeholder={zh ? '描述要执行的任务目标与产出要求…' : 'Describe the task…'} />
          </label>
          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">Workspace（可选）</span>
              <input class="field-input mono" data-field="qd-workspace" value={workspace} onInput={(e) => setWorkspace((e.currentTarget as HTMLInputElement).value)} placeholder="/path/to/workspace" />
            </label>
            <label class="field-group">
              <span class="field-label">Paths（可选，逗号分隔）</span>
              <input class="field-input mono" data-field="qd-paths" value={pathsText} onInput={(e) => setPathsText((e.currentTarget as HTMLInputElement).value)} placeholder="src/a.ts, README.md" />
            </label>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
            <button type="button" class="pill-btn" disabled={busy} onClick={onClose}>{zh ? '取消' : 'Cancel'}</button>
            <button type="button" class="pill-btn primary" data-qd-submit disabled={busy} onClick={() => void submit()}>
              {busy ? (zh ? '派发中…' : 'Dispatching…') : (zh ? '派发任务' : 'Dispatch')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
