import { useEffect, useMemo, useState } from 'preact/hooks';
import { WorkbenchHeader, WorkbenchScaffold, WorkbenchTabs } from '../../components/WorkbenchLayout';
import { confirmAction, showToast } from '../../components/GlobalFeedbackHost';
import { statusLabel } from '../../lib/labels';
import {
  api,
  type AgentSummary,
  type RoleGroupSummary,
  type TeamSummary,
  type WorkflowCatalogSummary,
  type WorkflowDefinitionDoc,
  type WorkflowRunSummary,
} from '../../lib/api';
import type { Lang } from '../../lib/i18n';
import type { ArtifactPreviewTarget } from '../chat/InlineCards';
import { makeEmptyWorkflowDoc, nextDraftVersionFor, workflowDefinitionFromVersionRes } from './workflow-model';
import { WorkflowStudio } from './WorkflowStudio';
import { WorkflowRunConsole } from './WorkflowRunConsole';
import { WorkflowTemplatesPanel } from './WorkflowTemplatesPanel';
import { WorkflowFleetPanel } from './WorkflowFleetPanel';
import { PaginatedItems } from '../../components/PaginationBar';

interface WorkflowsWorkbenchProps {
  lang: Lang;
  workflows: WorkflowCatalogSummary[];
  runs: WorkflowRunSummary[];
  teams: TeamSummary[];
  roleGroups: RoleGroupSummary[];
  agents?: AgentSummary[];
  onInspectRun?: (run: WorkflowRunSummary) => void;
  onPreviewArtifact: (art: ArtifactPreviewTarget) => void;
  onOpenRunDetail?: (runId: string) => void;
  onRefresh: () => void;
  initialSubTab?: WorkflowSubTab | null;
  onSubTabChange?: (tab: WorkflowSubTab) => void;
}

type WorkflowSubTab = 'catalog' | 'runs' | 'templates' | 'fleet';

interface VersionRow {
  version?: string;
  state?: string;
  active?: boolean;
  definition?: WorkflowDefinitionDoc;
  updatedAt?: string;
}

export function WorkflowsWorkbench({
  lang,
  workflows,
  runs,
  teams,
  roleGroups,
  agents = [],
  onOpenRunDetail,
  onRefresh,
  initialSubTab,
  onSubTabChange,
}: WorkflowsWorkbenchProps) {
  const zh = lang === 'zh';
  const [subTab, setSubTab] = useState<WorkflowSubTab>(initialSubTab ?? 'catalog');
  useEffect(() => {
    if (initialSubTab) setSubTab(initialSubTab);
  }, [initialSubTab]);
  const changeSubTab = (next: WorkflowSubTab) => {
    setSubTab(next);
    onSubTabChange?.(next);
  };
  const [query, setQuery] = useState('');
  const [stateFilter, setStateFilter] = useState('all');
  const [selectedWfId, setSelectedWfId] = useState('');
  const [versionsData, setVersionsData] = useState<VersionRow[]>([]);
  const [events, setEvents] = useState<Array<{ id: number; action: string; version: string; fromState?: string | null; toState?: string; actor?: string; reason?: string | null; recordedAt?: string }>>([]);
  const [verStamp, setVerStamp] = useState(0);
  const [allowBreaking, setAllowBreaking] = useState(false);
  const [sanitizeExport, setSanitizeExport] = useState(true);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string; runsAction?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [reasonBar, setReasonBar] = useState<{ kind: 'rollback' | 'deprecate'; version: string; reason: string } | null>(null);

  const [newOpen, setNewOpen] = useState(false);
  const [newId, setNewId] = useState('');
  const [newName, setNewName] = useState('');

  const [studio, setStudio] = useState<{
    doc: WorkflowDefinitionDoc;
    initialVersion: string;
    versions: VersionRow[];
    openMode: 'edit_draft' | 'new_draft';
  } | null>(null);

  const filteredWfs = useMemo(() => {
    const q = query.trim().toLowerCase();
    return workflows.filter((w) => {
      if (q && !`${w.workflowId} ${w.name ?? ''} ${w.description ?? ''}`.toLowerCase().includes(q)) return false;
      if (stateFilter === 'published' && !w.activeVersion) return false;
      if (stateFilter === 'draft' && w.activeVersion) return false;
      return true;
    });
  }, [workflows, query, stateFilter]);

  const selectedWf = workflows.find((w) => w.workflowId === selectedWfId) ?? null;

  useEffect(() => {
    if (workflows.length === 0) {
      if (selectedWfId) setSelectedWfId('');
      return;
    }
    if (!selectedWfId || !filteredWfs.some((w) => w.workflowId === selectedWfId)) {
      if (filteredWfs[0]) setSelectedWfId(filteredWfs[0].workflowId);
    }
  }, [workflows, filteredWfs, selectedWfId]);

  async function loadVersions(wfId: string) {
    if (!wfId) {
      setVersionsData([]);
      setEvents([]);
      return;
    }
    try {
      const res = await api.getWorkflowVersions(wfId);
      setVersionsData(res.versions ?? []);
      setEvents(res.events ?? []);
    } catch {
      setVersionsData([]);
      setEvents([]);
    }
  }

  useEffect(() => {
    void loadVersions(selectedWfId);
  }, [selectedWfId, verStamp]);

  async function refreshVersions() {
    await loadVersions(selectedWfId);
    setVerStamp((s) => s + 1);
    onRefresh();
  }

  async function safeVersionsFor(wfId: string): Promise<VersionRow[]> {
    try {
      const res = await api.getWorkflowVersions(wfId);
      return (res.versions ?? []) as VersionRow[];
    } catch {
      return [];
    }
  }

  async function openVersionInStudio(rec: VersionRow, forceNewDraft: boolean) {
    if (!selectedWfId) return;
    let doc = rec.definition ? (JSON.parse(JSON.stringify(rec.definition)) as WorkflowDefinitionDoc) : null;
    if (!doc && rec.version) {
      try {
        const r = await api.getWorkflowVersion(selectedWfId, rec.version);
        doc = workflowDefinitionFromVersionRes(r);
      } catch (err) {
        setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
        return;
      }
    }
    if (!doc) {
      setNotice({ tone: 'err', text: zh ? '无法加载该版本定义' : 'Definition unavailable' });
      return;
    }
    const vers = await safeVersionsFor(selectedWfId);
    const baseVer = rec.version || '1.0.0';
    const isDraftEdit = !forceNewDraft && rec.state === 'draft';
    setStudio({
      doc: { ...doc, workflowId: selectedWfId },
      initialVersion: isDraftEdit ? baseVer : nextDraftVersionFor(vers, baseVer),
      versions: vers,
      openMode: isDraftEdit ? 'edit_draft' : 'new_draft',
    });
  }

  async function openNewDocInStudio(doc: WorkflowDefinitionDoc, preferredVer = '1.0.0') {
    const vers = await safeVersionsFor(doc.workflowId);
    const initVer = vers.some((v) => v.version === preferredVer) ? nextDraftVersionFor(vers, preferredVer) : preferredVer;
    setStudio({
      doc: JSON.parse(JSON.stringify(doc)) as WorkflowDefinitionDoc,
      initialVersion: initVer,
      versions: vers,
      openMode: 'new_draft',
    });
  }

  async function handleCreateNew() {
    const id = newId.trim();
    if (!id) return;
    const doc = makeEmptyWorkflowDoc(id, '1.0.0');
    if (newName.trim()) doc.name = newName.trim();
    setNewOpen(false);
    setNewId('');
    setNewName('');
    await openNewDocInStudio(doc, '1.0.0');
  }

  async function handleDeleteWorkflow() {
    if (!selectedWfId) return;
    if (!(await confirmAction({
      title: zh ? '永久删除工作流' : 'Delete workflow',
      message: zh
        ? `确定从目录中永久删除工作流 ${selectedWfId} 的全部版本？\n\n规则：存在未结束运行（queued/running/awaiting_approval/partial）或被其他工作流 subworkflow 引用时会被拒绝；已完成的历史运行与产物保留可查。`
        : `Delete all catalog versions of ${selectedWfId}? Historical runs are kept.`,
      confirmText: zh ? '永久删除' : 'Delete',
      cancelText: zh ? '取消' : 'Cancel',
    }))) return;
    setBusy(true);
    setNotice(null);
    try {
      await api.deleteWorkflow(selectedWfId);
      setSelectedWfId('');
      setVersionsData([]);
      setVerStamp((s) => s + 1);
      setNotice({ tone: 'ok', text: zh ? `已删除目录工作流：${selectedWfId}` : `Deleted workflow: ${selectedWfId}` });
      onRefresh();
    } catch (err) {
      const e = err as Error & { runIds?: string[]; references?: string[] };
      const extra = e.runIds?.length
        ? ` (未结束运行: ${e.runIds.join(', ')})`
        : e.references?.length
          ? ` (引用方: ${e.references.join(', ')})`
          : '';
      setNotice({
        tone: 'err',
        text: `${e.message}${extra}`,
        ...(e.runIds?.length ? { runsAction: true } : {}),
      });
    } finally {
      setBusy(false);
    }
  }

  async function runVersionAction(label: string, fn: () => Promise<unknown>) {
    setBusy(true);
    setNotice(null);
    try {
      await fn();
      await refreshVersions();
      setNotice({ tone: 'ok', text: label });
    } catch (err) {
      const e = err as Error & { references?: string[]; runIds?: string[] };
      const extra = e.references?.length ? ` [引用: ${e.references.join(', ')}]` : e.runIds?.length ? ` [运行: ${e.runIds.join(', ')}]` : '';
      setNotice({ tone: 'err', text: `${e.message}${extra}` });
    } finally {
      setBusy(false);
    }
  }

  async function publishRow(v: VersionRow) {
    if (!v.version) return;
    await runVersionAction(`已发布 ${selectedWfId}@${v.version}`, async () => {
      if (v.state === 'draft') {
        await api.validateWorkflowVersion(selectedWfId, v.version!);
      }
      await api.publishWorkflowVersion(selectedWfId, v.version!, allowBreaking);
    });
  }

  if (studio) {
    return (
      <WorkflowStudio
        zh={zh}
        initialVersion={studio.initialVersion}
        initialDoc={studio.doc}
        initialVersions={studio.versions}
        openMode={studio.openMode}
        agents={agents}
        roleGroups={roleGroups}
        teams={teams}
        onClose={() => setStudio(null)}
        onSaved={() => {
          void refreshVersions();
        }}
      />
    );
  }

  const catalogActive = selectedWf?.activeVersion ?? null;

  return (
    <WorkbenchScaffold
      header={(
        <WorkbenchHeader
          title={zh ? '工作流' : 'Workflows'}
          subtitle={zh ? '编排与发布版本化工作流，处理运行审批、导入导出与跨节点工具同步' : 'Author and publish versioned workflows, review runs, bundles, and fleet tool sync'}
        />
      )}
      tabs={(
        <WorkbenchTabs
          active={subTab}
          onChange={changeSubTab}
          label={zh ? '工作流功能分类' : 'Workflow sections'}
          tabs={[
            { id: 'catalog', label: zh ? '目录与编排' : 'Catalog & Studio' },
            { id: 'runs', label: zh ? '运行与审批' : 'Runs & Approvals', count: runs.length },
            { id: 'templates', label: zh ? '模板与导入导出' : 'Templates & Bundles' },
            { id: 'fleet', label: zh ? '集群与工具' : 'Fleet & Tools' },
          ]}
        />
      )}
    >

      {notice && (
        <div class={`status-chip ${notice.tone}`} style={{ display: 'block', marginBottom: '8px', whiteSpace: 'pre-wrap' }}>
          {notice.text}
          {notice.runsAction && (
            <button type="button" class="pill-btn" style={{ marginLeft: '10px' }} onClick={() => { setSubTab('runs'); setNotice(null); }}>
              {zh ? '前往运行控制台取消' : 'Go to Runs'}
            </button>
          )}
        </div>
      )}

      {subTab === 'catalog' && (
        <div class="field-stack" style={{ gap: '12px' }}>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            <input class="field-input" style={{ flex: '1 1 200px' }} value={query} onInput={(e) => setQuery((e.currentTarget as HTMLInputElement).value)} placeholder={zh ? '搜索 ID、名称或描述…' : 'Search workflows…'} />
            <select class="field-select" style={{ width: 'auto' }} value={stateFilter} onChange={(e) => setStateFilter((e.currentTarget as HTMLSelectElement).value)}>
              <option value="all">{zh ? '全部' : 'All'}</option>
              <option value="published">{zh ? '有已发布版本' : 'Published'}</option>
              <option value="draft">{zh ? '仅草稿 / 未发布' : 'Draft only'}</option>
            </select>
            <button type="button" class="pill-btn primary" onClick={() => setNewOpen((o) => !o)}>＋ {zh ? '新建工作流' : 'New Workflow'}</button>
          </div>

          {newOpen && (
            <div class="inline-card">
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <input class="field-input mono" value={newId} onInput={(e) => setNewId((e.currentTarget as HTMLInputElement).value)} placeholder="Workflow ID（如 custom.my_flow）" />
                <input class="field-input" value={newName} onInput={(e) => setNewName((e.currentTarget as HTMLInputElement).value)} placeholder={zh ? '显示名称（可选）' : 'Display name (optional)'} />
                <button type="button" class="pill-btn primary" disabled={!newId.trim()} onClick={() => void handleCreateNew()}>{zh ? '创建并编排' : 'Create & Edit'}</button>
              </div>
            </div>
          )}

          <div class="inline-card" data-wf-tabs-card style={{ padding: '10px 12px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
              <div class="field-label">{zh ? `工作流列表（${filteredWfs.length}）` : `Workflows (${filteredWfs.length})`}</div>
              <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{zh ? '选择工作流查看版本详情，或在下方进入编排' : 'Select a workflow to inspect versions and edit'}</div>
            </div>
            <div role="tablist" data-wf-tabs class="entity-tabs" style={{ maxHeight: '220px', overflowY: 'auto' }}>
              {filteredWfs.map((w) => {
                const isSel = selectedWfId === w.workflowId;
                return (
                <button
                  key={w.workflowId}
                  type="button"
                  role="tab"
                  aria-selected={isSel}
                  data-wf-tab={w.workflowId}
                  data-wf-row={w.workflowId}
                  class={`entity-tab${isSel ? ' active' : ''}`}
                  onClick={() => setSelectedWfId(w.workflowId)}
                >
                  <span class="entity-tab-title">{w.name || w.workflowId}</span>
                  <span class="entity-tab-meta" title={`${w.workflowId}`}>
                    {w.workflowId} · {w.activeVersion ? `v${w.activeVersion}` : statusLabel('draft', zh)}
                  </span>
                </button>
                );
              })}
              {filteredWfs.length === 0 && <div style={{ fontSize: '12px', color: 'var(--text-muted)', padding: '6px 4px' }}>{zh ? '暂无匹配工作流' : 'No workflows'}</div>}
            </div>
          </div>

          <div class="field-stack" data-wf-detail-panel>
              {selectedWf ? (
                <>
                  <div class="inline-card">
                    <div class="inline-card-head" style={{ flexWrap: 'wrap', gap: '8px' }}>
                      <div>
                        <strong>{selectedWf.name || selectedWf.workflowId}</strong>
                        <div class="mono" style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                          {selectedWf.workflowId} · {zh ? '当前发布版本' : 'Active version'}: {selectedWf.activeVersion ?? '—'}
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          class="pill-btn primary"
                          onClick={() => {
                            const target = versionsData.find((v) => v.version === catalogActive) ?? versionsData[versionsData.length - 1];
                            if (target) void openVersionInStudio(target, false);
                            else void openNewDocInStudio(makeEmptyWorkflowDoc(selectedWf.workflowId), '1.0.0');
                          }}
                        >
                          ✎ {zh ? '编辑工作流' : 'Edit Workflow'}
                        </button>
                        <button type="button" class="pill-btn" disabled={busy} onClick={() => void handleDeleteWorkflow()} style={{ color: 'var(--err)' }}>
                          {zh ? '删除工作流' : 'Delete Workflow'}
                        </button>
                      </div>
                    </div>
                  </div>

                  <div class="inline-card">
                    <div class="inline-card-head" style={{ flexWrap: 'wrap', gap: '8px' }}>
                      <strong>{zh ? `版本历史（${versionsData.length}）` : `Versions (${versionsData.length})`}</strong>
                      <div style={{ display: 'flex', gap: '10px', fontSize: '12px', flexWrap: 'wrap' }}>
                        <label style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
                          <input type="checkbox" checked={allowBreaking} onChange={(e) => setAllowBreaking((e.currentTarget as HTMLInputElement).checked)} />
                          {zh ? '允许破坏性变更升级' : 'Allow breaking upgrade'}
                        </label>
                        <label style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
                          <input type="checkbox" checked={sanitizeExport} onChange={(e) => setSanitizeExport((e.currentTarget as HTMLInputElement).checked)} />
                          {zh ? '脱敏导出' : 'Sanitize on export'}
                        </label>
                      </div>
                    </div>

                    {reasonBar && (
                      <div class="inline-card" style={{ marginTop: '8px' }}>
                        <div style={{ fontSize: '12.5px', fontWeight: 600 }}>
                          {reasonBar.kind === 'rollback' ? (zh ? `回滚到 ${reasonBar.version}` : `Rollback to ${reasonBar.version}`) : (zh ? `弃用 ${reasonBar.version}` : `Deprecate ${reasonBar.version}`)}
                        </div>
                        <div style={{ display: 'flex', gap: '6px', marginTop: '6px' }}>
                          <input class="field-input" value={reasonBar.reason} onInput={(e) => setReasonBar((p) => (p ? { ...p, reason: (e.currentTarget as HTMLInputElement).value } : p))} placeholder={zh ? '填写原因（必填）' : 'Reason (required)'} />
                          <button
                            type="button"
                            class="pill-btn primary"
                            disabled={!reasonBar.reason.trim() || busy}
                            onClick={() => {
                              const bar = reasonBar;
                              setReasonBar(null);
                              void runVersionAction(
                                bar.kind === 'rollback' ? '已回滚版本' : '已弃用版本',
                                () => bar.kind === 'rollback'
                                  ? api.rollbackWorkflowVersion(selectedWfId, bar.version, bar.reason.trim())
                                  : api.deprecateWorkflowVersion(selectedWfId, bar.version, bar.reason.trim()),
                              );
                            }}
                          >
                            {zh ? '确认' : 'Confirm'}
                          </button>
                          <button type="button" class="pill-btn" onClick={() => setReasonBar(null)}>{zh ? '取消' : 'Cancel'}</button>
                        </div>
                      </div>
                    )}

                    <div class="field-stack" style={{ marginTop: '8px' }}>
                      <PaginatedItems items={versionsData.slice().reverse()} resetKey={selectedWfId} renderItem={(v) => {
                        const isActive = typeof v.active === 'boolean' ? v.active : v.version === catalogActive;
                        const bundleHref = `/api/workflows/${encodeURIComponent(selectedWfId)}/versions/${encodeURIComponent(v.version ?? '')}/bundle?sanitize=${sanitizeExport ? 'true' : 'false'}&download=1`;
                        return (
                          <div key={v.version} class="entity-card" data-version-row={v.version}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                              <div>
                                <span class="mono" style={{ fontWeight: 700 }}>v{v.version}</span>
                                <span class={`status-chip ${v.state === 'published' ? 'ok' : v.state === 'draft' ? 'accent' : ''}`} style={{ marginLeft: '6px' }}>{statusLabel(v.state, zh)}</span>
                                {isActive && <span class="status-chip ok" style={{ marginLeft: '4px' }}>{statusLabel('active', zh)}</span>}
                              </div>
                            </div>
                            <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap', marginTop: '6px' }}>
                              <button type="button" class="pill-btn" onClick={() => void openVersionInStudio(v, false)}>
                                {v.state === 'draft' ? (zh ? '编辑草稿' : 'Edit') : (zh ? '载入编辑' : 'Load')}
                              </button>
                              <button type="button" class="pill-btn" onClick={() => void openVersionInStudio(v, true)}>+ {zh ? '新草稿' : 'Draft'}</button>
                              {v.state === 'draft' && (
                                <button
                                  type="button"
                                  class="pill-btn"
                                  disabled={busy}
                                  onClick={() => void runVersionAction(`校验通过 ${v.version}`, () => api.validateWorkflowVersion(selectedWfId, v.version!))}
                                >
                                  {zh ? '校验' : 'Validate'}
                                </button>
                              )}
                              {(v.state === 'draft' || v.state === 'validated') && (
                                <button type="button" class="pill-btn primary" disabled={busy} onClick={() => void publishRow(v)}>{zh ? '发布' : 'Publish'}</button>
                              )}
                              {(v.state === 'published' || v.state === 'deprecated') && !isActive && (
                                <button type="button" class="pill-btn" onClick={() => setReasonBar({ kind: 'rollback', version: v.version ?? '', reason: '' })}>{zh ? '回滚' : 'Rollback'}</button>
                              )}
                              {v.state === 'published' && !isActive && (
                                <button type="button" class="pill-btn" onClick={() => setReasonBar({ kind: 'deprecate', version: v.version ?? '', reason: '' })}>{zh ? '弃用' : 'Deprecate'}</button>
                              )}
                              {v.state === 'deprecated' && !isActive && (
                                <button
                                  type="button"
                                  class="pill-btn"
                                  disabled={busy}
                                  onClick={() => void runVersionAction('已归档版本', () => api.archiveWorkflowVersion(selectedWfId, v.version!))}
                                >
                                  {zh ? '归档' : 'Archive'}
                                </button>
                              )}
                              <a class="pill-btn" href={bundleHref} download>{zh ? '导出分享包' : 'Bundle'}</a>
                              <button
                                type="button"
                                class="pill-btn"
                                style={{ color: 'var(--err)' }}
                                disabled={Boolean(v.active) || isActive || busy}
                                title={isActive ? (zh ? '当前 active 版本不可单独删除，请先回滚或删除整个工作流' : 'Active version cannot be deleted alone') : ''}
                                onClick={async () => {
                                  if (!(await confirmAction({
                                    title: zh ? '删除工作流版本' : 'Delete workflow version',
                                    message: zh ? `确定删除版本 ${selectedWfId}@${v.version}？` : `Delete version ${v.version}?`,
                                    confirmText: zh ? '删除' : 'Delete',
                                    cancelText: zh ? '取消' : 'Cancel',
                                  }))) return;
                                  void runVersionAction(`已删除版本 ${v.version}`, () => api.deleteWorkflowVersion(selectedWfId, v.version!));
                                }}
                              >
                                {zh ? '删除' : 'Delete'}
                              </button>
                            </div>
                          </div>
                        );
                      }} />
                      {versionsData.length === 0 && <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{zh ? '暂无版本记录' : 'No versions'}</div>}
                    </div>

                    <details style={{ marginTop: '10px' }}>
                      <summary style={{ cursor: 'pointer', fontSize: '12.5px' }}>{zh ? `目录审计事件（${events.length}）` : `Catalog events (${events.length})`}</summary>
                      <div class="field-stack" style={{ marginTop: '6px', maxHeight: '200px', overflow: 'auto' }}>
                        {events.slice().reverse().map((ev) => (
                          <div key={ev.id} style={{ fontSize: '11.5px' }}>
                            <span class="mono">#{ev.id} {ev.action}</span> · v{ev.version} · {ev.fromState ?? ''}→{ev.toState} · {ev.actor}{ev.reason ? ` · ${ev.reason}` : ''} · <span style={{ color: 'var(--text-muted)' }}>{ev.recordedAt}</span>
                          </div>
                        ))}
                      </div>
                    </details>
                  </div>
                </>
              ) : (
                <div class="inline-card">{zh ? '选择或新建一个工作流以查看版本' : 'Select or create a workflow'}</div>
              )}
          </div>
        </div>
      )}

      {subTab === 'runs' && onOpenRunDetail && (
        <WorkflowRunConsole
          zh={zh}
          workflows={workflows}
          runs={runs}
          initialWorkflowId={selectedWfId}
          agents={agents}
          onOpenRunDetail={onOpenRunDetail}
          onRefresh={onRefresh}
        />
      )}

      {subTab === 'templates' && (
        <WorkflowTemplatesPanel
          zh={zh}
          onLoadInStudio={(doc) => void openNewDocInStudio(doc, '1.0.0')}
          onOpenCatalogWorkflow={(wfId) => {
            setSelectedWfId(wfId);
            setSubTab('catalog');
            void refreshVersions();
          }}
          onRefresh={onRefresh}
        />
      )}

      {subTab === 'fleet' && <WorkflowFleetPanel zh={zh} workflows={workflows} />}
    </WorkbenchScaffold>
  );
}
