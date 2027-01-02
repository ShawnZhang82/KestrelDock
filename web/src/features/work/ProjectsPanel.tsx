import { useEffect, useMemo, useState } from 'preact/hooks';
import { api, type NodeSummary, type ProjectSummary } from '../../lib/api';
import { QuickDispatchModal } from './QuickDispatchModal';
import { ProjectExtensionsSection } from './ProjectExtensionsSection';
import { ProjectVerificationSection } from './ProjectVerificationSection';
import { ModalDialog } from '../../components/ModalDialog';
import { confirmAction } from '../../components/GlobalFeedbackHost';
import { buildProjectPatchBody, buildProjectSaveBody, canDeleteProjectFiles } from './work-models';

export function ProjectsPanel({ zh }: { zh: boolean }) {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [projectsDir, setProjectsDir] = useState('');
  const [localNodeId, setLocalNodeId] = useState('');
  const [allowedWorkspaces, setAllowedWorkspaces] = useState<string[]>([]);
  const [nodes, setNodes] = useState<NodeSummary[]>([]);
  const [showArchived, setShowArchived] = useState(false);
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);

  const [formMode, setFormMode] = useState<'create' | 'attach' | null>(null);
  const [fPath, setFPath] = useState('');
  const [fTitle, setFTitle] = useState('');
  const [fId, setFId] = useState('');
  const [fNode, setFNode] = useState('');
  const [fGitInit, setFGitInit] = useState(false);
  const [fDesc, setFDesc] = useState('');
  const [formErr, setFormErr] = useState<string | null>(null);
  const [formBusy, setFormBusy] = useState(false);

  const [detail, setDetail] = useState<ProjectSummary | null>(null);
  const [selectedId, setSelectedId] = useState('');
  const [dTitle, setDTitle] = useState('');
  const [dDesc, setDDesc] = useState('');
  const [detailErr, setDetailErr] = useState<string | null>(null);
  const [detailBusy, setDetailBusy] = useState(false);
  const [dispatchProjectId, setDispatchProjectId] = useState<string | null>(null);

  async function load() {
    setBusy(true);
    const [pj, nd] = await Promise.allSettled([api.listProjects(true), api.getNodes(false)]);
    if (pj.status === 'fulfilled') {
      setProjects(pj.value.projects ?? []);
      setProjectsDir(pj.value.projects_dir ?? '');
      setLocalNodeId(pj.value.local_node_id ?? '');
      setAllowedWorkspaces(pj.value.allowed_workspaces ?? []);
    } else {
      setNotice({ tone: 'err', text: pj.reason instanceof Error ? pj.reason.message : String(pj.reason) });
    }
    if (nd.status === 'fulfilled') setNodes(nd.value.nodes ?? []);
    setBusy(false);
  }

  useEffect(() => {
    void load();
  }, []);

  async function openDetail(id: string) {
    setDetailErr(null);
    try {
      const res = await api.getProject(id);
      setDetail(res.project);
      setDTitle(res.project.title || res.project.id);
      setDDesc(res.project.description || '');
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  }

  function openForm(mode: 'create' | 'attach') {
    setFormMode(mode);
    setFPath('');
    setFTitle('');
    setFId('');
    setFNode('');
    setFGitInit(false);
    setFDesc('');
    setFormErr(null);
  }

  async function submitForm() {
    const built = buildProjectSaveBody({ action: formMode || 'create', id: fId, title: fTitle, path: fPath, description: fDesc, nodeId: fNode, gitInit: fGitInit });
    if (!built.ok) {
      setFormErr(built.error);
      return;
    }
    setFormBusy(true);
    setFormErr(null);
    try {
      const res = await api.saveProject(built.body);
      setFormMode(null);
      setNotice({ tone: 'ok', text: `已${formMode === 'attach' ? '关联' : '创建'}项目: ${res.project?.id ?? ''}` });
      await load();
      if (res.project?.id) await selectProject(res.project.id);
    } catch (err) {
      setFormErr(err instanceof Error ? err.message : String(err));
    } finally {
      setFormBusy(false);
    }
  }

  async function patchDetail(extra: Record<string, unknown> = {}) {
    if (!detail) return;
    setDetailBusy(true);
    setDetailErr(null);
    try {
      const res = await api.updateProject(detail.id, extra);
      setDetail(res.project);
      setDTitle(res.project.title || res.project.id);
      setDDesc(res.project.description || '');
      await load();
    } catch (err) {
      setDetailErr(err instanceof Error ? err.message : String(err));
    } finally {
      setDetailBusy(false);
    }
  }

  async function removeDetail(deleteFiles: boolean) {
    if (!detail) return;
    const msg = deleteFiles
      ? (zh
          ? `危险操作：确认永久删除项目 ${detail.id} 及其磁盘目录 ${detail.root_path || detail.path}？`
          : `Dangerous action: permanently delete project ${detail.id} and its directory ${detail.root_path || detail.path}?`)
      : (zh
          ? `确认从注册表移除/解绑项目 ${detail.id}（不会删除磁盘目录文件）？`
          : `Unregister project ${detail.id} (files on disk will not be deleted)?`);
    if (!(await confirmAction({
      title: deleteFiles ? (zh ? '永久删除项目' : 'Delete project files') : (zh ? '移除项目注册' : 'Unregister project'),
      message: msg,
      confirmText: deleteFiles ? (zh ? '永久删除' : 'Delete permanently') : (zh ? '确认移除' : 'Remove'),
      cancelText: zh ? '取消' : 'Cancel',
    }))) return;
    setDetailBusy(true);
    setDetailErr(null);
    try {
      await api.deleteProject(detail.id, deleteFiles);
      setDetail(null);
      setNotice({ tone: 'ok', text: deleteFiles ? `已删除项目及目录 ${detail.id}` : `已移除项目注册 ${detail.id}` });
      await load();
    } catch (err) {
      setDetailErr(err instanceof Error ? err.message : String(err));
    } finally {
      setDetailBusy(false);
    }
  }

  const q = search.trim().toLowerCase();
  const visible = useMemo(() => projects.filter((p) => {
    if (!showArchived && p.archived) return false;
    if (q && !`${p.id} ${p.title || ''} ${p.root_path || p.path}`.toLowerCase().includes(q)) return false;
    return true;
  }), [projects, showArchived, search]);

  async function selectProject(id: string) {
    setSelectedId(id);
    await openDetail(id);
  }

  return (
    <div class="field-stack" data-projects-panel style={{ gap: '12px' }}>
      <div class="inline-card">
        <div class="inline-card-head">
          <strong>{zh ? '项目管理' : 'Projects'}（{projects.length})</strong>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            <button type="button" class="pill-btn" data-toggle-archived onClick={() => setShowArchived(!showArchived)}>
              {showArchived ? '隐藏已归档' : '显示已归档'}
            </button>
            <button type="button" class="pill-btn" disabled={busy} onClick={() => void load()}>{busy ? '刷新中…' : '刷新'}</button>
            <button type="button" class="pill-btn" data-open-attach-project onClick={() => openForm('attach')}>{zh ? '+ 关联目录' : '+ Attach Directory'}</button>
            <button type="button" class="pill-btn primary" data-open-create-project onClick={() => openForm('create')}>{zh ? '+ 新建项目' : '+ New Project'}</button>
          </div>
        </div>
        <input type="search" class="field-input" style={{ marginTop: '8px' }} value={search} placeholder="按标题、ID 或路径过滤" onInput={(e) => setSearch((e.currentTarget as HTMLInputElement).value)} />
        <div class="mono" style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: '6px' }}>
          {projectsDir ? `默认目录: ${projectsDir} · ` : ''}本机节点: {localNodeId || '—'}
          {allowedWorkspaces.length ? ` · 允许工作区根: ${allowedWorkspaces.join(', ')}` : ''}
        </div>
      </div>

      {notice && <div class={`status-chip ${notice.tone}`} data-projects-notice style={{ whiteSpace: 'normal' }}>{notice.text}</div>}

      <div class="inline-card" data-project-tabs-card style={{ padding: '10px 12px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
          <div class="field-label">{zh ? `选择项目（${visible.length}）` : `Projects (${visible.length})`}</div>
          <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{zh ? '选择项目查看或编辑配置' : 'Select a project to view or edit'}</div>
        </div>
        <div role="tablist" data-project-tabs class="entity-tabs">
          {visible.map((p) => {
            const isSel = selectedId === p.id;
            return (
              <button
                key={p.id}
                type="button"
                role="tab"
                aria-selected={isSel}
                data-project-tab={p.id}
                data-project-card={p.id}
                class={`entity-tab${isSel ? 'active' : ''}`}
                onClick={() => void selectProject(p.id)}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', width: '100%', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                  <strong style={{ fontSize: '12.5px' }}>{p.title || p.id}</strong>
                  <span class={`status-chip ${p.mode === 'managed' ? 'accent' : ''}`}>{p.mode === 'managed' ? (zh ? '托管' : 'Managed') : (zh ? '关联' : 'Attached')}</span>
                  {p.archived && <span class="status-chip warn">{zh ? '已归档' : 'Archived'}</span>}
                </div>
                <span class="mono" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{p.id} · {p.node_id || localNodeId || 'local'}</span>
                <span class="mono" style={{ fontSize: '11px', color: 'var(--text-muted)', overflowWrap: 'anywhere' }}>{p.root_path || p.path}</span>
              </button>
            );
          })}
          {visible.length === 0 && <div style={{ fontSize: '12.5px', color: 'var(--text-muted)', gridColumn: '1 / -1' }}>{zh ? '暂无匹配项目' : 'No matching projects'}</div>}
        </div>
      </div>

      {formMode && (
        <div class="kdk-modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) setFormMode(null); }}>
          <div class="kdk-modal-card" data-project-form-modal style={{ maxWidth: '720px', width: '94vw', background: 'var(--bg-surface)' }}>
            <div class="inline-card-head">
              <strong>{formMode === 'attach' ? (zh ? '关联已有目录' : 'Attach Directory') : (zh ? '新建项目' : 'New Project')}</strong>
              <button type="button" class="pill-btn" onClick={() => setFormMode(null)}>✕</button>
            </div>
            {formErr && <div class="status-chip err" style={{ display: 'block', marginTop: '8px' }}>{formErr}</div>}
            <div class="field-stack" style={{ marginTop: '10px' }}>
              <label class="field-group">
                <span class="field-label">Path（{formMode === 'attach' ? '必填，已存在的本地目录路径' : '可选，不填用默认项目目录'}）</span>
                <input class="field-input mono" data-field="proj-path" value={fPath} onInput={(e) => setFPath((e.currentTarget as HTMLInputElement).value)} placeholder="/Volumes/Data/Workspace/my-project" />
              </label>
              <div class="agent-form-grid">
                <label class="field-group">
                  <span class="field-label">{zh ? '标题' : 'Title'}</span>
                  <input class="field-input" data-field="proj-title" value={fTitle} onInput={(e) => setFTitle((e.currentTarget as HTMLInputElement).value)} placeholder="My Project" />
                </label>
                <label class="field-group">
                  <span class="field-label">Id（可选 slug）</span>
                  <input class="field-input mono" data-field="proj-id" value={fId} onInput={(e) => setFId((e.currentTarget as HTMLInputElement).value)} placeholder="my-project" />
                </label>
                <label class="field-group">
                  <span class="field-label">Node 所属节点</span>
                  <select class="field-select" value={fNode} onChange={(e) => setFNode((e.currentTarget as HTMLSelectElement).value)}>
                    <option value="">{localNodeId || 'local'}（本机默认）</option>
                    {nodes.filter((n) => n.enabled !== false).map((n) => (
                      <option key={n.id} value={n.id}>{n.id} ({n.online === false ? 'offline' : 'online'})</option>
                    ))}
                  </select>
                </label>
                {formMode === 'create' && (
                  <label class="field-group">
                    <span class="field-label">{zh ? '初始化 Git 仓库' : 'Initialize Git repository'}</span>
                    <select class="field-select" value={fGitInit ? 'true' : 'false'} onChange={(e) => setFGitInit((e.currentTarget as HTMLSelectElement).value === 'true')}>
                      <option value="false">No</option>
                      <option value="true">Yes</option>
                    </select>
                  </label>
                )}
              </div>
              <label class="field-group">
                <span class="field-label">{zh ? '描述' : 'Description'}</span>
                <textarea class="field-textarea" rows={3} value={fDesc} onInput={(e) => setFDesc((e.currentTarget as HTMLTextAreaElement).value)} />
              </label>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
                <button type="button" class="pill-btn" onClick={() => setFormMode(null)}>取消</button>
                <button type="button" class="pill-btn primary" data-submit-project-form disabled={formBusy} onClick={() => void submitForm()}>
                  {formBusy ? '提交中…' : (formMode === 'attach' ? '关联目录' : '创建项目')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {detail && (
        <ModalDialog
          size="lg"
          testId="project-detail-modal"
          title={`${zh ? '项目详情' : 'Project detail'} · ${detail.title || detail.id}`}
          onClose={() => setDetail(null)}
          headerRight={(
            <span class="status-chip accent">{detail.mode === 'managed' ? (zh ? '托管项目' : 'Managed') : (zh ? '关联项目' : 'Attached')}</span>
          )}
          footer={(
            <>
              <button type="button" class="pill-btn" onClick={() => setDetail(null)}>{zh ? '关闭' : 'Close'}</button>
              <button type="button" class="pill-btn" disabled={detailBusy} onClick={() => void removeDetail(false)}>移除/解绑项目（保留磁盘目录）</button>
              {canDeleteProjectFiles(detail, localNodeId) && (
                <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} disabled={detailBusy} onClick={() => void removeDetail(true)}>
                  删除项目及磁盘文件
                </button>
              )}
            </>
          )}
        >
          <div class="field-stack" data-project-detail-panel data-project-detail-modal data-project-id={detail.id}>
            {detailErr && <div class="status-chip err" style={{ whiteSpace: 'normal' }}>{detailErr}</div>}
            <div class="field-stack">
              <div class="wb-meta-grid">
                <div><span class="wb-meta-key">{zh ? '执行节点' : 'Node'}</span><span class="mono">{detail.node_id || 'local'}</span></div>
                <div><span class="wb-meta-key">{zh ? '目录状态' : 'Directory'}</span>{detail.exists_locally === false ? (zh ? '目录缺失' : 'Missing') : (zh ? '可访问' : 'Accessible')}</div>
                <div><span class="wb-meta-key">{zh ? '创建时间' : 'Created'}</span><span class="mono">{detail.created_at ? detail.created_at.replace('T', ' ').slice(0, 19) : '—'}</span></div>
                <div><span class="wb-meta-key">{zh ? '最近使用' : 'Last active'}</span><span class="mono">{detail.last_active_at ? detail.last_active_at.replace('T', ' ').slice(0, 19) : '—'}</span></div>
              </div>
              <div class="mono" style={{ fontSize: '12px', color: 'var(--text-muted)', overflowWrap: 'anywhere' }}>{zh ? '项目路径：' : 'Path: '}{detail.root_path || detail.path}</div>
              <label class="field-group">
                <span class="field-label">{zh ? '标题' : 'Title'}</span>
                <input class="field-input" data-field="proj-detail-title" value={dTitle} onInput={(e) => setDTitle((e.currentTarget as HTMLInputElement).value)} />
              </label>
              <label class="field-group">
                <span class="field-label">{zh ? '描述' : 'Description'}</span>
                <textarea class="field-textarea" rows={3} value={dDesc} onInput={(e) => setDDesc((e.currentTarget as HTMLTextAreaElement).value)} />
              </label>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  class="pill-btn primary"
                  data-save-project-detail
                  disabled={detailBusy}
                  onClick={() => {
                    const built = buildProjectPatchBody({ title: dTitle, description: dDesc });
                    if (!built.ok) { setDetailErr(built.error); return; }
                    void patchDetail(built.body);
                  }}
                >
                  保存信息
                </button>
                {!detail.archived && (
                  <button type="button" class="pill-btn" onClick={() => setDispatchProjectId(detail.id)}>在此项目中派发任务</button>
                )}
                <button type="button" class="pill-btn" disabled={detailBusy} onClick={() => void patchDetail({ archived: !detail.archived })}>
                  {detail.archived ? '取消归档' : '归档'}
                </button>
              </div>

              <div class="inline-card">
                <strong style={{ fontSize: '12.5px' }}>Outputs ({detail.output_files?.length ?? 0})</strong>
                {(detail.output_files ?? []).length === 0 ? (
                  <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>暂无输出文件</div>
                ) : (
                  (detail.output_files ?? []).map((f) => (
                    <div key={f.name} class="mono" style={{ fontSize: '11.5px' }}>{f.name}{typeof f.size === 'number' ? ` — ${f.size} B` : ''}{f.mtime ? ` · ${f.mtime}` : ''}</div>
                  ))
                )}
              </div>
              <div class="inline-card">
                <strong style={{ fontSize: '12.5px' }}>PROJECT.md 上下文</strong>
                <pre class="mono" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: '11.5px', maxHeight: '220px', overflowY: 'auto' }}>{detail.context_markdown || '（无上下文文件）'}</pre>
              </div>

              <ProjectExtensionsSection
                zh={zh}
                projectId={detail.id}
                isRemote={Boolean(detail.node_id && localNodeId && detail.node_id !== localNodeId)}
              />

              <ProjectVerificationSection zh={zh} projectId={detail.id} />

            </div>
          </div>
        </ModalDialog>
      )}

      {dispatchProjectId && (
        <QuickDispatchModal
          zh={zh}
          initialProjectId={dispatchProjectId}
          onClose={() => setDispatchProjectId(null)}
          onDispatched={(runId) => setNotice({ tone: 'ok', text: `已派发任务${runId ? `: ${runId}` : ''}` })}
        />
      )}
    </div>
  );
}
