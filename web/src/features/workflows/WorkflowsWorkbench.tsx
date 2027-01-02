import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { WorkbenchHeader, WorkbenchScaffold, WorkbenchTabs } from '../../components/WorkbenchLayout';
import { confirmAction } from '../../components/GlobalFeedbackHost';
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
import {
  formatWorkflowTimestamp,
  isSystemDefaultWorkflow,
  makeEmptyWorkflowDoc,
  nextDraftVersionFor,
  workflowDefinitionFromVersionRes,
} from './workflow-model';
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
  uiMode?: 'simple' | 'pro';
  onEnableProMode?: () => void;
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
  publishedAt?: string | null;
  createdAt?: string;
}

interface CatalogEvent {
  id: number;
  action: string;
  version: string;
  fromState?: string | null;
  toState?: string;
  actor?: string;
  reason?: string | null;
  recordedAt?: string;
}

interface VersionsState {
  wfId: string;
  data: VersionRow[];
  events: CatalogEvent[];
  loading: boolean;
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
  uiMode = 'pro',
  onEnableProMode,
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
  const [systemListOpen, setSystemListOpen] = useState(false);
  const [expandedWfId, setExpandedWfId] = useState<string | null>(null);
  const [versionsState, setVersionsState] = useState<VersionsState>({ wfId: '', data: [], events: [], loading: false });
  const versionsReqSeqRef = useRef(0);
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

  const customFilteredWfs = useMemo(() => filteredWfs.filter((w) => !isSystemDefaultWorkflow(w)), [filteredWfs]);
  const systemFilteredWfs = useMemo(() => filteredWfs.filter((w) => isSystemDefaultWorkflow(w)), [filteredWfs]);
  const customWfs = useMemo(() => workflows.filter((w) => !isSystemDefaultWorkflow(w)), [workflows]);

  useEffect(() => {
    if (!expandedWfId) {
      setVersionsState({ wfId: '', data: [], events: [], loading: false });
      return;
    }
    if (!workflows.some((w) => w.workflowId === expandedWfId)) {
      setExpandedWfId(null);
      return;
    }
    void loadVersions(expandedWfId);
  }, [expandedWfId, verStamp, workflows.length]);

  async function loadVersions(wfId: string) {
    const seq = ++versionsReqSeqRef.current;
    setVersionsState((prev) => (
      prev.wfId === wfId ? { ...prev, loading: true } : { wfId, data: [], events: [], loading: true }
    ));
    try {
      const res = await api.getWorkflowVersions(wfId);
      if (seq !== versionsReqSeqRef.current) return;
      setVersionsState((cur) => (
        cur.wfId === wfId ? { wfId, data: res.versions ?? [], events: res.events ?? [], loading: false } : cur
      ));
    } catch {
      if (seq !== versionsReqSeqRef.current) return;
      setVersionsState((cur) => (cur.wfId === wfId ? { wfId, data: [], events: [], loading: false } : cur));
    }
  }

  function toggleExpand(wfId: string) {
    setReasonBar(null);
    setNotice(null);
    if (expandedWfId === wfId) {
      setExpandedWfId(null);
      return;
    }
    if (isSystemDefaultWorkflow(workflows.find((w) => w.workflowId === wfId))) {
      setSystemListOpen(true);
    }
    setExpandedWfId(wfId);
  }

  function refreshVersions() {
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

  async function openVersionInStudio(wfId: string, rec?: VersionRow | null, forceNewDraft = false) {
    if (!wfId) return;
    setBusy(true);
    setNotice(null);
    try {
      const vers = await safeVersionsFor(wfId);
      const wfSummary = workflows.find((w) => w.workflowId === wfId);
      const target = rec
        ? rec
        : (vers.find((v) => v.active) ?? vers.find((v) => v.version === wfSummary?.activeVersion) ?? vers[vers.length - 1]);

      let doc: WorkflowDefinitionDoc | null = null;
      if (target?.version) {
        try {
          const r = await api.getWorkflowVersion(wfId, target.version);
          doc = workflowDefinitionFromVersionRes(r);
        } catch {
          doc = null;
        }
        if (!doc && target.definition) {
          doc = JSON.parse(JSON.stringify(target.definition)) as WorkflowDefinitionDoc;
        }
      } else if (target?.definition) {
        doc = JSON.parse(JSON.stringify(target.definition)) as WorkflowDefinitionDoc;
      }

      const baseVer = target?.version || '1.0.0';
      if (!doc) {
        if (target) {
          setNotice({ tone: 'err', text: zh ? `无法加载 ${wfId}@${baseVer} 的定义` : `Definition unavailable for ${wfId}@${baseVer}` });
          return;
        }
        doc = makeEmptyWorkflowDoc(wfId, '1.0.0');
      }
      const isDraftEdit = !forceNewDraft && target?.state === 'draft';
      setStudio({
        doc: { ...doc, workflowId: wfId },
        initialVersion: isDraftEdit ? baseVer : nextDraftVersionFor(vers, baseVer),
        versions: vers,
        openMode: isDraftEdit ? 'edit_draft' : 'new_draft',
      });
    } finally {
      setBusy(false);
    }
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

  async function handleDeleteWorkflow(wfId: string) {
    if (!wfId) return;
    if (!(await confirmAction({
      title: zh ? '永久删除工作流' : 'Delete workflow',
      message: zh
        ? `确定从目录中永久删除工作流 ${wfId} 的全部版本？\n\n规则：存在未结束运行（queued/running/awaiting_approval/partial）或被其他工作流 subworkflow 引用时会被拒绝；已完成的历史运行与产物保留可查。`
        : `Delete all catalog versions of ${wfId}? Historical runs are kept.`,
      confirmText: zh ? '永久删除' : 'Delete',
      cancelText: zh ? '取消' : 'Cancel',
    }))) return;
    setBusy(true);
    setNotice(null);
    try {
      await api.deleteWorkflow(wfId);
      if (expandedWfId === wfId) setExpandedWfId(null);
      setVersionsState((cur) => (cur.wfId === wfId ? { wfId: '', data: [], events: [], loading: false } : cur));
      setVerStamp((s) => s + 1);
      setNotice({ tone: 'ok', text: zh ? `已删除目录工作流：${wfId}` : `Deleted workflow: ${wfId}` });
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
      refreshVersions();
      setNotice({ tone: 'ok', text: label });
    } catch (err) {
      const e = err as Error & { references?: string[]; runIds?: string[] };
      const extra = e.references?.length ? ` [引用: ${e.references.join(', ')}]` : e.runIds?.length ? ` [运行: ${e.runIds.join(', ')}]` : '';
      setNotice({ tone: 'err', text: `${e.message}${extra}` });
    } finally {
      setBusy(false);
    }
  }

  async function publishRow(wfId: string, v: VersionRow) {
    if (!v.version) return;
    await runVersionAction(zh ? `已发布 ${wfId}@${v.version}` : `Published ${wfId}@${v.version}`, async () => {
      if (v.state === 'draft') {
        await api.validateWorkflowVersion(wfId, v.version!);
      }
      await api.publishWorkflowVersion(wfId, v.version!, allowBreaking);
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
          refreshVersions();
        }}
      />
    );
  }

  function renderVersionRow(wfId: string, activeVersion: string | null | undefined) {
    return (v: VersionRow) => {
      const isActive = typeof v.active === 'boolean' ? v.active : v.version === activeVersion;
      const bundleHref = `/api/workflows/${encodeURIComponent(wfId)}/versions/${encodeURIComponent(v.version ?? '')}/bundle?sanitize=${sanitizeExport ? 'true' : 'false'}&download=1`;
      return (
        <div key={v.version} class="entity-card" data-version-row={v.version}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
              <span class="mono" style={{ fontWeight: 700 }}>v{v.version}</span>
              <span class={`status-chip ${v.state === 'published' ? 'ok' : v.state === 'draft' ? 'accent' : ''}`}>{statusLabel(v.state, zh)}</span>
              {isActive && <span class="status-chip ok">{statusLabel('active', zh)}</span>}
            </div>
            <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
              {zh ? '更新于 ' : 'Updated '}{formatWorkflowTimestamp(v.updatedAt)}
              {v.publishedAt ? ` · ${zh ? '发布于 ' : 'Published '}${formatWorkflowTimestamp(v.publishedAt)}` : ''}
            </span>
          </div>
          <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap', marginTop: '6px' }}>
            <button type="button" class="pill-btn" disabled={busy} onClick={() => void openVersionInStudio(wfId, v, false)}>
              {v.state === 'draft' ? (zh ? '编辑草稿' : 'Edit') : (zh ? '载入编排' : 'Load')}
            </button>
            <button type="button" class="pill-btn" disabled={busy} onClick={() => void openVersionInStudio(wfId, v, true)}>+ {zh ? '新草稿' : 'Draft'}</button>
            {v.state === 'draft' && (
              <button
                type="button"
                class="pill-btn"
                disabled={busy}
                onClick={() => void runVersionAction(zh ? `校验通过 ${v.version}` : `Validated ${v.version}`, () => api.validateWorkflowVersion(wfId, v.version!))}
              >
                {zh ? '校验' : 'Validate'}
              </button>
            )}
            {(v.state === 'draft' || v.state === 'validated') && (
              <button type="button" class="pill-btn primary" disabled={busy} onClick={() => void publishRow(wfId, v)}>{zh ? '发布' : 'Publish'}</button>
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
                onClick={() => void runVersionAction(zh ? '已归档版本' : `Archived ${v.version}`, () => api.archiveWorkflowVersion(wfId, v.version!))}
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
                  message: zh ? `确定删除版本 ${wfId}@${v.version}？` : `Delete version ${v.version}?`,
                  confirmText: zh ? '删除' : 'Delete',
                  cancelText: zh ? '取消' : 'Cancel',
                }))) return;
                void runVersionAction(zh ? `已删除版本 ${v.version}` : `Deleted version ${v.version}`, () => api.deleteWorkflowVersion(wfId, v.version!));
              }}
            >
              {zh ? '删除' : 'Delete'}
            </button>
          </div>
        </div>
      );
    };
  }

  function renderWorkflowCard(w: WorkflowCatalogSummary, showSystemBadge = false) {
    const expanded = expandedWfId === w.workflowId;
    const ready = expanded && versionsState.wfId === w.workflowId;
    const cardVersions = ready ? versionsState.data : [];
    const cardEvents = ready ? versionsState.events : [];
    const activeVersion = w.activeVersion ?? null;
    const versionCount = ready ? cardVersions.length : (w.versionsCount ?? 0);

    return (
      <div
        key={w.workflowId}
        class="inline-card"
        data-wf-card={w.workflowId}
        style={expanded ? { borderColor: 'var(--accent)', boxShadow: '0 0 0 1px var(--accent) inset' } : undefined}
      >
        <div class="inline-card-head" style={{ flexWrap: 'wrap', gap: '10px', alignItems: 'flex-start' }}>
          <div style={{ minWidth: 0, flex: '1 1 280px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
              <strong style={{ fontSize: '14px' }}>{w.name || w.workflowId}</strong>
              {activeVersion ? (
                <span class="status-chip ok">{zh ? `已发布 v${activeVersion}` : `Published v${activeVersion}`}</span>
              ) : (
                <span class="status-chip accent">{statusLabel('draft', zh)}</span>
              )}
              {showSystemBadge && <span class="status-chip">{zh ? '系统内置' : 'System'}</span>}
            </div>
            <div class="mono" style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '4px' }}>{w.workflowId}</div>
            {w.description && (
              <div style={{ fontSize: '12.5px', color: 'var(--text-secondary)', marginTop: '6px', lineHeight: 1.55 }}>{w.description}</div>
            )}
          </div>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexShrink: 0, flexWrap: 'wrap' }}>
            <button
              type="button"
              class="pill-btn primary"
              disabled={busy}
              data-wf-edit-card={w.workflowId}
              onClick={() => void openVersionInStudio(w.workflowId)}
            >
              ✎ {zh ? '编排' : 'Edit'}
            </button>
            <button
              type="button"
              class="pill-btn"
              aria-expanded={expanded}
              data-wf-expand={w.workflowId}
              style={expanded ? { borderColor: 'var(--accent)', color: 'var(--accent)' } : undefined}
              onClick={() => toggleExpand(w.workflowId)}
            >
              {expanded
                ? (zh ? '收起版本 ▴' : 'Collapse ▴')
                : `${zh ? '版本历史' : 'Versions'}（${versionCount}）▾`}
            </button>
          </div>
        </div>

        {expanded && (
          <div data-wf-versions-panel={w.workflowId} style={{ marginTop: '10px', paddingTop: '10px', borderTop: '1px solid var(--border-subtle)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
              <strong style={{ fontSize: '13px' }}>
                {w.name || w.workflowId} · {zh ? '版本历史' : 'Versions'}（{versionCount}）
              </strong>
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
                        bar.kind === 'rollback'
                          ? (zh ? '已回滚版本' : `Rolled back to ${bar.version}`)
                          : (zh ? '已弃用版本' : `Deprecated ${bar.version}`),
                        () => bar.kind === 'rollback'
                          ? api.rollbackWorkflowVersion(w.workflowId, bar.version, bar.reason.trim())
                          : api.deprecateWorkflowVersion(w.workflowId, bar.version, bar.reason.trim()),
                      );
                    }}
                  >
                    {zh ? '确认' : 'Confirm'}
                  </button>
                  <button type="button" class="pill-btn" onClick={() => setReasonBar(null)}>{zh ? '取消' : 'Cancel'}</button>
                </div>
              </div>
            )}

            {versionsState.loading && (
              <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '8px' }}>{zh ? '正在加载该工作流的版本…' : 'Loading versions…'}</div>
            )}
            <div class="field-stack" style={{ marginTop: '8px' }}>
              {ready && cardVersions.length > 0 && (
                <PaginatedItems items={cardVersions.slice().reverse()} resetKey={w.workflowId} renderItem={renderVersionRow(w.workflowId, activeVersion)} />
              )}
              {!versionsState.loading && ready && cardVersions.length === 0 && (
                <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{zh ? '暂无版本记录，可点击上方「编排」创建草稿' : 'No versions yet'}</div>
              )}
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '8px', marginTop: '10px' }}>
              <details style={{ flex: '1 1 260px' }}>
                <summary style={{ cursor: 'pointer', fontSize: '12px', color: 'var(--text-muted)' }}>{zh ? `目录审计事件（${cardEvents.length}）` : `Catalog events (${cardEvents.length})`}</summary>
                <div class="field-stack" style={{ marginTop: '6px', maxHeight: '200px', overflow: 'auto' }}>
                  {cardEvents.slice().reverse().map((ev) => (
                    <div key={ev.id} style={{ fontSize: '11.5px' }}>
                      <span class="mono">#{ev.id} {ev.action}</span> · v{ev.version} · {ev.fromState ?? ''}→{ev.toState} · {ev.actor}{ev.reason ? ` · ${ev.reason}` : ''} · <span style={{ color: 'var(--text-muted)' }}>{ev.recordedAt}</span>
                    </div>
                  ))}
                </div>
              </details>
              <button type="button" class="pill-btn" disabled={busy} style={{ color: 'var(--err)' }} onClick={() => void handleDeleteWorkflow(w.workflowId)}>
                {zh ? '删除工作流' : 'Delete Workflow'}
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  const systemSectionOpen = systemListOpen || Boolean(query.trim());

  useEffect(() => {
    if (uiMode === 'simple' && (subTab === 'templates' || subTab === 'fleet')) {
      changeSubTab('catalog');
    }
  }, [uiMode]);

  return (
    <WorkbenchScaffold
      header={(
        <WorkbenchHeader
          title={zh ? '工作流' : 'Workflows'}
          subtitle={uiMode === 'simple'
            ? (zh ? '把常用多步任务固化为工作流，随时发起运行与审批' : 'Run and manage repeatable multi-step workflows and approvals')
            : (zh ? '编排与发布版本化工作流，处理运行审批、导入导出与跨节点工具同步' : 'Author and publish versioned workflows, review runs, bundles, and fleet tool sync')}
          actions={uiMode === 'simple' && onEnableProMode ? (
            <button type="button" class="pill-btn" data-workflows-unlock-pro onClick={onEnableProMode}>
              ⚡ {zh ? '专业模式（模板打包 / 集群工具同步）' : 'Pro Mode (Bundles / Fleet Tools)'}
            </button>
          ) : undefined}
        />
      )}
      tabs={(
        <WorkbenchTabs
          active={subTab}
          onChange={changeSubTab}
          label={zh ? '工作流功能分类' : 'Workflow sections'}
          tabs={uiMode === 'simple' ? [
            { id: 'catalog', label: zh ? '目录与编排' : 'Catalog & Studio' },
            { id: 'runs', label: zh ? '运行与审批' : 'Runs & Approvals', count: runs.length },
          ] : [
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
            <button type="button" class="pill-btn" style={{ marginLeft: '10px' }} onClick={() => { changeSubTab('runs'); setNotice(null); }}>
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

          <div data-wf-custom-section>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', marginBottom: '8px', flexWrap: 'wrap' }}>
              <div class="field-label" style={{ marginBottom: 0 }}>{zh ? `自定义工作流（${customFilteredWfs.length}）` : `Custom Workflows (${customFilteredWfs.length})`}</div>
              <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{zh ? '点「编排」直接编辑当前版本；点「版本历史」在本卡片内展开' : 'Click Edit to open Studio directly, or expand versions inline'}</div>
            </div>
            <div class="field-stack" data-wf-custom-cards style={{ gap: '8px' }}>
              {customFilteredWfs.map((w) => renderWorkflowCard(w))}
            </div>
            {customFilteredWfs.length === 0 && (
              <div class="inline-card" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', fontSize: '12.5px', color: 'var(--text-muted)' }}>
                <span>{query || stateFilter !== 'all' ? (zh ? '筛选条件下暂无自定义工作流' : 'No custom workflows match filters') : (zh ? '暂无自定义工作流。系统默认工作流已收起在下方，可直接新建你的工作流。' : 'No custom workflows yet. System default workflows are collapsed below.')}</span>
                <button type="button" class="pill-btn primary" onClick={() => setNewOpen(true)}>＋ {zh ? '新建工作流' : 'New Workflow'}</button>
              </div>
            )}
          </div>

          {systemFilteredWfs.length > 0 && (
            <details
              class="inline-card"
              data-wf-system-section
              open={systemSectionOpen}
              onToggle={(e) => {
                if (!query.trim()) setSystemListOpen((e.currentTarget as HTMLDetailsElement).open);
              }}
              style={{ padding: '10px 12px' }}
            >
              <summary class="wf-disclosure-summary">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                  <span
                    aria-hidden="true"
                    data-wf-system-arrow
                    style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: '22px', height: '22px', borderRadius: '6px', background: 'color-mix(in srgb, var(--accent) 14%, transparent)', color: 'var(--accent)', fontSize: '14px', fontWeight: 700, lineHeight: 1 }}
                  >
                    {systemSectionOpen ? '▾' : '▸'}
                  </span>
                  <span class="field-label" style={{ marginBottom: 0, fontSize: '13px', color: 'var(--text-primary)' }}>{zh ? `系统默认工作流（${systemFilteredWfs.length}）` : `System Default Workflows (${systemFilteredWfs.length})`}</span>
                </span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{zh ? '系统自带内置，通常无需修改设置' : 'Built-in defaults, rarely need edits'}</span>
                  <span class="pill-btn" data-wf-system-toggle-label style={{ pointerEvents: 'none', minHeight: '30px', color: 'var(--accent)', borderColor: 'color-mix(in srgb, var(--accent) 40%, transparent)' }}>
                    {systemSectionOpen ? (zh ? '收起 ▴' : 'Collapse ▴') : (zh ? '展开 ▾' : 'Expand ▾')}
                  </span>
                </span>
              </summary>
              <div class="field-stack" data-wf-system-cards style={{ gap: '8px', marginTop: '10px' }}>
                {systemFilteredWfs.map((w) => renderWorkflowCard(w, true))}
              </div>
            </details>
          )}
        </div>
      )}

      {subTab === 'runs' && onOpenRunDetail && (
        <WorkflowRunConsole
          zh={zh}
          workflows={workflows}
          runs={runs}
          initialWorkflowId={expandedWfId ?? customWfs[0]?.workflowId ?? ''}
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
            setExpandedWfId(wfId);
            if (isSystemDefaultWorkflow(workflows.find((w) => w.workflowId === wfId))) setSystemListOpen(true);
            changeSubTab('catalog');
          }}
          onRefresh={onRefresh}
        />
      )}

      {subTab === 'fleet' && <WorkflowFleetPanel zh={zh} workflows={workflows} />}
    </WorkbenchScaffold>
  );
}
