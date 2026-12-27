import { useEffect, useMemo, useState } from 'preact/hooks';
import {
  api,
  type RoleGroupSummary,
  type TeamSummary,
  type WorkflowCatalogSummary,
  type WorkflowDefinitionDoc,
  type WorkflowNodeDef,
  type WorkflowRunSummary,
} from '../../lib/api';
import type { Lang } from '../../lib/i18n';
import { buildNewWorkflowDefinition, shouldOpenStudioAfterCreate } from '../../lib/domain-normalizers';
import {
  isWorkflowVersionPublished,
  resolveWorkflowRunVersion,
  saveAndPublishWorkflowDraft,
  unwrapBundleInput,
  unwrapWorkflowValidation,
} from './workflow-actions';
import { type ArtifactPreviewTarget, WorkflowStepperCard } from '../chat/InlineCards';

interface WorkflowsWorkbenchProps {
  lang: Lang;
  workflows: WorkflowCatalogSummary[];
  runs: WorkflowRunSummary[];
  teams: TeamSummary[];
  roleGroups: RoleGroupSummary[];
  onInspectRun: (run: WorkflowRunSummary) => void;
  onPreviewArtifact: (art: ArtifactPreviewTarget) => void;
  onRefresh: () => void;
}

const KIND_COLORS: Record<string, { fill: string; stroke: string; badge: string }> = {
  agent: { fill: 'rgba(37, 99, 235, 0.12)', stroke: '#3b82f6', badge: 'Agent' },
  worker_tool: { fill: 'rgba(16, 185, 129, 0.12)', stroke: '#10b981', badge: 'Tool' },
  team: { fill: 'rgba(139, 92, 246, 0.14)', stroke: '#8b5cf6', badge: 'Team' },
  compete: { fill: 'rgba(168, 85, 247, 0.14)', stroke: '#a855f7', badge: 'Compete' },
  quality_gate: { fill: 'rgba(245, 158, 11, 0.14)', stroke: '#f59e0b', badge: 'Gate' },
  approval: { fill: 'rgba(234, 88, 12, 0.15)', stroke: '#ea580c', badge: 'Approval' },
  artifact: { fill: 'rgba(100, 116, 139, 0.14)', stroke: '#64748b', badge: 'Artifact' },
  subworkflow: { fill: 'rgba(14, 165, 233, 0.14)', stroke: '#0ea5e9', badge: 'SubWF' },
};

function computeDagLayout(nodes: WorkflowNodeDef[]) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const depthMemo = new Map<string, number>();
  const depthOf = (id: string, visiting = new Set<string>()): number => {
    const cached = depthMemo.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const n = byId.get(id);
    let d = 0;
    for (const dep of n?.dependsOn ?? []) {
      if (byId.has(dep)) d = Math.max(d, depthOf(dep, visiting) + 1);
    }
    visiting.delete(id);
    depthMemo.set(id, d);
    return d;
  };

  const cols = new Map<number, WorkflowNodeDef[]>();
  for (const n of nodes) {
    const d = depthOf(n.id);
    const arr = cols.get(d) ?? [];
    arr.push(n);
    cols.set(d, arr);
  }

  const nodeW = 166;
  const nodeH = 54;
  const gapX = 56;
  const gapY = 20;
  const padX = 20;
  const padY = 20;
  const pos = new Map<string, { x: number; y: number }>();
  let maxRows = 1;
  const maxCol = Math.max(0, ...cols.keys());

  for (let c = 0; c <= maxCol; c += 1) {
    const colNodes = cols.get(c) ?? [];
    maxRows = Math.max(maxRows, colNodes.length);
    colNodes.forEach((n, rowIdx) => {
      pos.set(n.id, {
        x: padX + c * (nodeW + gapX),
        y: padY + rowIdx * (nodeH + gapY),
      });
    });
  }

  const width = padX * 2 + (maxCol + 1) * nodeW + maxCol * gapX;
  const height = padY * 2 + maxRows * nodeH + Math.max(0, maxRows - 1) * gapY;
  return { pos, width, height, nodeW, nodeH };
}

function bumpPatch(ver?: string | null): string {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec((ver ?? '').trim());
  if (!m) return '1.0.1';
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
}

export function WorkflowsWorkbench({
  lang,
  workflows,
  runs,
  teams,
  roleGroups,
  onInspectRun,
  onPreviewArtifact,
  onRefresh,
}: WorkflowsWorkbenchProps) {
  const zh = lang === 'zh';
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string>('');
  const [studioMode, setStudioMode] = useState(false);
  const [defDoc, setDefDoc] = useState<WorkflowDefinitionDoc | null>(null);
  const [draftDoc, setDraftDoc] = useState<WorkflowDefinitionDoc | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [draftVersion, setDraftVersion] = useState('1.0.1');
  const [inputValues, setInputValues] = useState<Record<string, string>>({});
  const [rawJsonInputs, setRawJsonInputs] = useState('{}');
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [readinessJson, setReadinessJson] = useState<string | null>(null);
  const [importText, setImportText] = useState('');
  const [importInspect, setImportInspect] = useState<string | null>(null);
  const [newWorkflowOpen, setNewWorkflowOpen] = useState(false);
  const [newWorkflowId, setNewWorkflowId] = useState('');
  const [newWorkflowName, setNewWorkflowName] = useState('');
  const [pendingStudioId, setPendingStudioId] = useState('');

  const activeWf = useMemo(() => {
    const found = workflows.find((w) => w.workflowId === selectedId);
    return found ?? workflows[0] ?? null;
  }, [selectedId, workflows]);

  const activeVersion = resolveWorkflowRunVersion(activeWf) || '1.0.0';

  const allRoleIds = useMemo(() => {
    const out: string[] = [];
    for (const g of roleGroups) {
      for (const r of g.roles ?? []) {
        out.push(r.id.includes('/') ? r.id : `${g.id}/${r.name}`);
      }
    }
    return out;
  }, [roleGroups]);

  useEffect(() => {
    if (!activeWf) {
      setDefDoc(null);
      setDraftDoc(null);
      return;
    }
    let alive = true;
    setNotice(null);
    setReadinessJson(null);
    api
      .getWorkflowVersion(activeWf.workflowId, activeVersion)
      .then((res) => {
        if (!alive) return;
        const d = res.version?.definition ?? res.definition ?? null;
        setDefDoc(d);
        setDraftDoc(d ? (JSON.parse(JSON.stringify(d)) as WorkflowDefinitionDoc) : null);
        setSelectedNodeId(d?.nodes[0]?.id ?? null);
        setDraftVersion(bumpPatch(activeVersion));
        const initInputs: Record<string, string> = {};
        for (const [k, spec] of Object.entries(d?.inputSchema?.fields ?? {})) {
          initInputs[k] = spec.default !== undefined ? String(spec.default) : '';
        }
        setInputValues(initInputs);
      })
      .catch(() => {
        if (alive) setDefDoc(null);
      });
    return () => {
      alive = false;
    };
  }, [activeWf?.workflowId, activeVersion]);

  useEffect(() => {
    if (shouldOpenStudioAfterCreate(pendingStudioId, activeWf?.workflowId ?? '', Boolean(defDoc), Boolean(draftDoc))) {
      setStudioMode(true);
      setPendingStudioId('');
    }
  }, [activeWf?.workflowId, defDoc, draftDoc, pendingStudioId]);

  const filteredWfs = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return workflows;
    return workflows.filter((w) =>
      `${w.workflowId} ${w.name ?? ''} ${w.description ?? ''}`.toLowerCase().includes(q),
    );
  }, [query, workflows]);

  const wfRuns = useMemo(
    () => (activeWf ? runs.filter((r) => r.workflowId === activeWf.workflowId) : runs),
    [activeWf, runs],
  );

  async function handleCreateNewWorkflow() {
    const id = newWorkflowId.trim();
    if (!id) return;
    setBusy(true);
    setNotice(null);
    try {
      await api.createWorkflowDraft(id, '1.0.0', buildNewWorkflowDefinition(id, newWorkflowName.trim() || id));
      setSelectedId(id);
      setPendingStudioId(id);
      setNewWorkflowOpen(false);
      setNewWorkflowId('');
      setNewWorkflowName('');
      onRefresh();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Create workflow failed' });
    } finally {
      setBusy(false);
    }
  }

  async function handleLaunchRun() {
    if (!activeWf) return;
    if (!isWorkflowVersionPublished(activeWf, activeVersion)) {
      setNotice({ tone: 'err', text: zh ? `版本 ${activeVersion} 尚未发布，请先在 Studio 校验并发布` : `Version ${activeVersion} is not published; validate and publish it in Studio first` });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const schemaFields = defDoc?.inputSchema?.fields ?? {};
      let inputs: Record<string, unknown> = {};
      if (Object.keys(schemaFields).length > 0) {
        for (const [k, spec] of Object.entries(schemaFields)) {
          const raw = (inputValues[k] ?? '').trim();
          if (!raw) continue;
          if (spec.type === 'number') inputs[k] = Number(raw);
          else if (spec.type === 'boolean') inputs[k] = raw === 'true';
          else inputs[k] = raw;
        }
      } else {
        inputs = JSON.parse(rawJsonInputs || '{}') as Record<string, unknown>;
      }
      const res = await api.startWorkflowRun(activeWf.workflowId, inputs, activeVersion);
      setNotice({ tone: 'ok', text: zh ? `已启动运行：${res.run.runId}` : `Started run: ${res.run.runId}` });
      onInspectRun(res.run);
      onRefresh();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Failed to start run' });
    } finally {
      setBusy(false);
    }
  }

  async function handleCheckReadiness() {
    if (!activeWf) return;
    setBusy(true);
    try {
      const res = await api.getWorkflowFleetReadiness(activeWf.workflowId, activeVersion);
      setReadinessJson(JSON.stringify(res, null, 2).slice(0, 4000));
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Readiness check failed' });
    } finally {
      setBusy(false);
    }
  }

  async function handleSyncTools() {
    if (!activeWf) return;
    setBusy(true);
    try {
      await api.syncWorkflowTools(activeWf.workflowId);
      setNotice({ tone: 'ok', text: zh ? '已触发 Hub → 节点自定义工具同步' : 'Synced workflow custom tools to fleet' });
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Tool sync failed' });
    } finally {
      setBusy(false);
    }
  }

  function updateDraftNode(nodeId: string, patch: Partial<WorkflowNodeDef>) {
    setDraftDoc((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        nodes: prev.nodes.map((n) => (n.id === nodeId ? { ...n, ...patch } : n)),
      };
    });
  }

  function addDraftNode(kind: WorkflowNodeDef['kind']) {
    setDraftDoc((prev) => {
      if (!prev) return prev;
      const newId = `${kind}_${prev.nodes.length + 1}`;
      const lastId = prev.nodes[prev.nodes.length - 1]?.id;
      const node: WorkflowNodeDef = {
        id: newId,
        kind,
        dependsOn: lastId ? [lastId] : [],
        ...(kind === 'agent' ? { roleId: allRoleIds[0] || 'coding/reviewer', timeoutSeconds: 240, taskPrompt: 'Describe task objective' } : {}),
        ...(kind === 'worker_tool' ? { toolName: 'custom_tool_run', timeoutSeconds: 120 } : {}),
        ...(kind === 'team' ? { teamConfig: { teamId: teams[0]?.id || 'default-team' }, taskPrompt: 'Collaborate on goal' } : {}),
        ...(kind === 'approval' ? { approverPolicy: 'operator_manual', description: 'Human review checkpoint' } : {}),
      };
      setSelectedNodeId(newId);
      return { ...prev, nodes: [...prev.nodes, node] };
    });
  }

  function deleteDraftNode(nodeId: string) {
    setDraftDoc((prev) => {
      if (!prev) return prev;
      const remaining = prev.nodes
        .filter((n) => n.id !== nodeId)
        .map((n) => ({ ...n, dependsOn: n.dependsOn.filter((d) => d !== nodeId) }));
      setSelectedNodeId(remaining[0]?.id ?? null);
      return { ...prev, nodes: remaining };
    });
  }

  async function handleValidateDraft() {
    if (!draftDoc) return;
    setBusy(true);
    try {
      const validation = unwrapWorkflowValidation(await api.validateWorkflowDefinition(draftDoc));
      if (validation.ok) {
        setNotice({ tone: 'ok', text: zh ? 'DAG 与契约校验通过 ✓' : 'DAG & schema validation passed ✓' });
      } else {
        setNotice({ tone: 'err', text: validation.issues.map((i) => `${i.path ?? ''}: ${i.message}`).join(' | ') || 'Validation failed' });
      }
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Validate failed' });
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveAndPublish(publish: boolean) {
    if (!draftDoc || !activeWf) return;
    setBusy(true);
    setNotice(null);
    try {
      const ver = draftVersion.trim() || bumpPatch(activeVersion);
      await saveAndPublishWorkflowDraft(api, activeWf.workflowId, ver, draftDoc, publish);
      if (publish) {
        setNotice({ tone: 'ok', text: zh ? `已保存并发布 ${activeWf.workflowId}@${ver}` : `Saved & published ${activeWf.workflowId}@${ver}` });
      } else {
        setNotice({ tone: 'ok', text: zh ? `已保存草稿 ${activeWf.workflowId}@${ver}` : `Saved draft ${activeWf.workflowId}@${ver}` });
      }
      onRefresh();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Save/publish failed' });
    } finally {
      setBusy(false);
    }
  }

  async function handleInspectBundle() {
    setBusy(true);
    setNotice(null);
    try {
      const parsed = unwrapBundleInput(importText);
      const res = await api.inspectWorkflowBundle(parsed);
      setImportInspect(JSON.stringify(res, null, 2).slice(0, 3000));
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Invalid .kdkwf JSON bundle' });
    } finally {
      setBusy(false);
    }
  }

  async function handleImportBundle() {
    setBusy(true);
    setNotice(null);
    try {
      const parsed = unwrapBundleInput(importText);
      await api.importWorkflowBundle(parsed, false);
      setNotice({ tone: 'ok', text: zh ? '已安全导入 .kdkwf 工作流草稿' : 'Imported .kdkwf workflow draft safely' });
      setImportText('');
      setImportInspect(null);
      onRefresh();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Bundle import failed' });
    } finally {
      setBusy(false);
    }
  }

  // ---- Full-Screen Visual DAG Studio Mode ----
  if (studioMode && draftDoc && activeWf) {
    const layout = computeDagLayout(draftDoc.nodes);
    const activeNode = draftDoc.nodes.find((n) => n.id === selectedNodeId) ?? draftDoc.nodes[0] ?? null;

    return (
      <div class="workbench-frame" style={{ maxInlineSize: '1280px' }}>
        <div class="inline-card">
          <div class="inline-card-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              <button type="button" class="pill-btn" onClick={() => setStudioMode(false)}>
                ← {zh ? '返回运行台' : 'Exit Studio'}
              </button>
              <strong>{draftDoc.name || activeWf.workflowId}</strong>
              <span class="mono" style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                {activeWf.workflowId}
              </span>
            </div>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
              <input
                class="thread-filter-input mono"
                style={{ inlineSize: '96px' }}
                value={draftVersion}
                onInput={(e) => setDraftVersion((e.currentTarget as HTMLInputElement).value)}
                aria-label="Version"
              />
              <button type="button" class="pill-btn" disabled={busy} onClick={() => void handleValidateDraft()}>
                ✓ {zh ? '校验 DAG' : 'Validate'}
              </button>
              <button type="button" class="pill-btn" disabled={busy} onClick={() => void handleSaveAndPublish(false)}>
                {zh ? '存为草稿' : 'Save Draft'}
              </button>
              <button type="button" class="pill-btn primary" disabled={busy} onClick={() => void handleSaveAndPublish(true)}>
                🚀 {zh ? '发布版本' : 'Publish'}
              </button>
            </div>
          </div>
          {notice && <div class={`status-chip ${notice.tone}`}>{notice.text}</div>}

          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            <span style={{ fontSize: '12px', color: 'var(--text-muted)', alignSelf: 'center' }}>
              {zh ? '添加阶段：' : 'Add stage:'}
            </span>
            {(['agent', 'worker_tool', 'team', 'quality_gate', 'approval'] as const).map((k) => (
              <button key={k} type="button" class="pill-btn" onClick={() => addDraftNode(k)}>
                + {KIND_COLORS[k]?.badge ?? k}
              </button>
            ))}
          </div>
        </div>

        <div class="dag-studio-grid">
          <div class="dag-canvas-box">
            <svg class="dag-svg" viewBox={`0 0 ${layout.width} ${layout.height}`}>
              {/* Directional Bezier Edges */}
              {draftDoc.nodes.flatMap((n) =>
                n.dependsOn.map((depId) => {
                  const p1 = layout.pos.get(depId);
                  const p2 = layout.pos.get(n.id);
                  if (!p1 || !p2) return null;
                  const x1 = p1.x + layout.nodeW;
                  const y1 = p1.y + layout.nodeH / 2;
                  const x2 = p2.x;
                  const y2 = p2.y + layout.nodeH / 2;
                  const cx = (x1 + x2) / 2;
                  return (
                    <path
                      key={`${depId}->${n.id}`}
                      d={`M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`}
                      fill="none"
                      stroke="var(--border-strong)"
                      stroke-width="1.6"
                    />
                  );
                }),
              )}

              {/* Stage Nodes */}
              {draftDoc.nodes.map((n) => {
                const p = layout.pos.get(n.id);
                if (!p) return null;
                const style = KIND_COLORS[n.kind] ?? KIND_COLORS['agent']!;
                const isSelected = activeNode?.id === n.id;
                return (
                  <g key={n.id} transform={`translate(${p.x}, ${p.y})`} onClick={() => setSelectedNodeId(n.id)}>
                    <rect
                      class="dag-node-rect"
                      width={layout.nodeW}
                      height={layout.nodeH}
                      rx="10"
                      fill={style.fill}
                      stroke={style.stroke}
                      stroke-width={isSelected ? '2.5' : '1.2'}
                    />
                    <text x="12" y="22" font-size="12" font-weight="650" fill="var(--text-primary)">
                      {n.id.length > 20 ? `${n.id.slice(0, 19)}…` : n.id}
                    </text>
                    <text x="12" y="40" font-size="10.5" fill="var(--text-muted)">
                      {style.badge} · {(n.roleId || n.toolName || n.teamConfig?.teamId || n.approverPolicy || n.kind).slice(0, 18)}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>

          <div class="inline-card">
            {!activeNode ? (
              <div style={{ color: 'var(--text-muted)', fontSize: '13px' }}>
                {zh ? '点击左侧画布节点以编辑属性' : 'Click any node on the canvas to edit'}
              </div>
            ) : (
              <div class="field-stack">
                <div class="inline-card-head">
                  <strong class="mono">{activeNode.id}</strong>
                  <button
                    type="button"
                    class="pill-btn"
                    style={{ color: 'var(--err)' }}
                    onClick={() => deleteDraftNode(activeNode.id)}
                  >
                    {zh ? '删除阶段' : 'Delete'}
                  </button>
                </div>

                <div class="field-group">
                  <label class="field-label">{zh ? '节点类型 (kind)' : 'Kind'}</label>
                  <select
                    class="field-select"
                    value={activeNode.kind}
                    onChange={(e) => updateDraftNode(activeNode.id, { kind: (e.currentTarget as HTMLSelectElement).value as WorkflowNodeDef['kind'] })}
                  >
                    {(['agent', 'worker_tool', 'team', 'compete', 'quality_gate', 'approval', 'artifact'] as const).map((k) => (
                      <option key={k} value={k}>{k}</option>
                    ))}
                  </select>
                </div>

                {activeNode.kind === 'agent' && (
                  <div class="field-group">
                    <label class="field-label">{zh ? '角色 (roleId)' : 'Role ID'}</label>
                    <select
                      class="field-select"
                      value={activeNode.roleId ?? ''}
                      onChange={(e) => updateDraftNode(activeNode.id, { roleId: (e.currentTarget as HTMLSelectElement).value })}
                    >
                      <option value="">—</option>
                      {allRoleIds.map((rid) => (
                        <option key={rid} value={rid}>{rid}</option>
                      ))}
                    </select>
                  </div>
                )}

                {activeNode.kind === 'worker_tool' && (
                  <div class="field-group">
                    <label class="field-label">{zh ? '工具名称 (toolName)' : 'Tool Name'}</label>
                    <input
                      class="field-input mono"
                      value={activeNode.toolName ?? ''}
                      onInput={(e) => updateDraftNode(activeNode.id, { toolName: (e.currentTarget as HTMLInputElement).value })}
                    />
                  </div>
                )}

                {activeNode.kind === 'team' && (
                  <div class="field-group">
                    <label class="field-label">{zh ? '绑定团队 (teamId)' : 'Team'}</label>
                    <select
                      class="field-select"
                      value={activeNode.teamConfig?.teamId ?? ''}
                      onChange={(e) =>
                        updateDraftNode(activeNode.id, {
                          teamConfig: { ...(activeNode.teamConfig ?? { teamId: '' }), teamId: (e.currentTarget as HTMLSelectElement).value },
                        })
                      }
                    >
                      <option value="">—</option>
                      {teams.map((tm) => (
                        <option key={tm.id} value={tm.id}>{tm.name} ({tm.mode})</option>
                      ))}
                    </select>
                  </div>
                )}

                {activeNode.kind === 'approval' && (
                  <div class="field-group">
                    <label class="field-label">{zh ? '审批策略 (approverPolicy)' : 'Approver Policy'}</label>
                    <input
                      class="field-input mono"
                      value={activeNode.approverPolicy ?? ''}
                      onInput={(e) => updateDraftNode(activeNode.id, { approverPolicy: (e.currentTarget as HTMLInputElement).value })}
                    />
                  </div>
                )}

                <div class="field-group">
                  <label class="field-label">{zh ? '上游依赖 (dependsOn)' : 'Depends On'}</label>
                  <div class="arena-team-chips">
                    {draftDoc.nodes
                      .filter((other) => other.id !== activeNode.id)
                      .map((other) => {
                        const checked = activeNode.dependsOn.includes(other.id);
                        return (
                          <button
                            key={other.id}
                            type="button"
                            class={`team-chip ${checked ? 'selected' : ''}`}
                            onClick={() => {
                              const next = checked
                                ? activeNode.dependsOn.filter((d) => d !== other.id)
                                : [...activeNode.dependsOn, other.id];
                              updateDraftNode(activeNode.id, { dependsOn: next });
                            }}
                          >
                            {checked ? '✓' : '+'} {other.id}
                          </button>
                        );
                      })}
                  </div>
                </div>

                <div class="field-group">
                  <label class="field-label">{zh ? '超时秒数 (timeoutSeconds)' : 'Timeout (sec)'}</label>
                  <input
                    class="field-input tabular"
                    type="number"
                    min={10}
                    max={3600}
                    value={activeNode.timeoutSeconds ?? ''}
                    onInput={(e) => {
                      const val = Number((e.currentTarget as HTMLInputElement).value);
                      updateDraftNode(activeNode.id, { timeoutSeconds: Number.isFinite(val) && val > 0 ? val : undefined });
                    }}
                  />
                </div>

                {(activeNode.kind === 'agent' || activeNode.kind === 'team' || activeNode.kind === 'compete') && (
                  <div class="field-group">
                    <label class="field-label">{zh ? '阶段提示词 (taskPrompt)' : 'Task Prompt'}</label>
                    <textarea
                      class="field-textarea"
                      value={activeNode.taskPrompt ?? ''}
                      onInput={(e) => updateDraftNode(activeNode.id, { taskPrompt: (e.currentTarget as HTMLTextAreaElement).value })}
                    />
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  // ---- Default Mode: Run & Deliver ----
  const schemaFields = Object.entries(defDoc?.inputSchema?.fields ?? {});

  return (
    <div class="workbench-frame">
      <div class="inline-card-head">
        <div>
          <strong style={{ fontSize: '16px' }}>{zh ? '工作流运行与交付台' : 'Workflows — Run & Deliver'}</strong>
          <div style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>
            {zh ? '默认聚焦参数启动、阶段进度与交付产物；点击「可视化 DAG 编排」进入全屏编辑器。' : 'Launch runs, inspect stage progress & deliverables, or open the full-screen Visual DAG Studio.'}
          </div>
        </div>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <button type="button" class="pill-btn" disabled={busy} onClick={() => setNewWorkflowOpen((open) => !open)}>
            + {zh ? '新建工作流' : 'New Workflow'}
          </button>
          {activeWf && defDoc && (
            <button type="button" class="pill-btn primary" onClick={() => setStudioMode(true)}>
              ✎ {zh ? '可视化 DAG 编排' : 'Visual DAG Studio'}
            </button>
          )}
          <a class="pill-btn" href="/legacy#workflows">{zh ? '旧版工作流页 ↗' : 'Legacy View ↗'}</a>
        </div>
      </div>

      {notice && <div class={`status-chip ${notice.tone}`}>{notice.text}</div>}

      {newWorkflowOpen && (
        <div class="inline-card">
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <input class="field-input mono" value={newWorkflowId} onInput={(e) => setNewWorkflowId((e.currentTarget as HTMLInputElement).value)} placeholder={zh ? 'Workflow ID（如 kdk.my_flow）' : 'Workflow ID (e.g. kdk.my_flow)'} />
            <input class="field-input" value={newWorkflowName} onInput={(e) => setNewWorkflowName((e.currentTarget as HTMLInputElement).value)} placeholder={zh ? '显示名称（可选）' : 'Display name (optional)'} />
            <button type="button" class="pill-btn primary" disabled={busy || !newWorkflowId.trim()} onClick={() => void handleCreateNewWorkflow()}>
              {zh ? '创建并打开 Studio' : 'Create & open Studio'}
            </button>
          </div>
        </div>
      )}

      <div class="wb-split">
        {/* Left Catalog */}
        <div class="inline-card">
          <input
            class="thread-filter-input"
            type="search"
            value={query}
            onInput={(e) => setQuery((e.currentTarget as HTMLInputElement).value)}
            placeholder={zh ? '搜索工作流…' : 'Search workflows…'}
          />
          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
            {filteredWfs.map((wf) => (
              <button
                key={wf.workflowId}
                type="button"
                class={`thread-item ${activeWf?.workflowId === wf.workflowId ? 'active' : ''}`}
                style={{ flexDirection: 'column', alignItems: 'flex-start', gap: '2px' }}
                onClick={() => setSelectedId(wf.workflowId)}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', inlineSize: '100%', gap: '6px' }}>
                  <strong style={{ fontSize: '13px' }}>{wf.name || wf.workflowId}</strong>
                  <span class="mono" style={{ fontSize: '11px', color: 'var(--ok)' }}>
                    v{wf.latestPublishedVersion ?? wf.latestVersion ?? '-'}
                  </span>
                </div>
                <span class="mono" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{wf.workflowId}</span>
              </button>
            ))}
          </div>

          <details style={{ marginTop: '6px' }}>
            <summary style={{ cursor: 'pointer', fontSize: '12px', color: 'var(--accent)' }}>
              📦 {zh ? '导入 .kdkwf 分享包' : 'Import .kdkwf Bundle'}
            </summary>
            <div class="field-stack" style={{ marginTop: '8px' }}>
              <textarea
                class="field-textarea mono"
                style={{ fontSize: '11.5px' }}
                value={importText}
                onInput={(e) => setImportText((e.currentTarget as HTMLTextAreaElement).value)}
                placeholder={zh ? '粘贴 .kdkwf JSON 内容…' : 'Paste .kdkwf JSON bundle…'}
              />
              <div style={{ display: 'flex', gap: '6px' }}>
                <button type="button" class="pill-btn" disabled={busy || !importText.trim()} onClick={() => void handleInspectBundle()}>
                  {zh ? '安全预检' : 'Inspect'}
                </button>
                <button type="button" class="pill-btn primary" disabled={busy || !importText.trim()} onClick={() => void handleImportBundle()}>
                  {zh ? '导入草稿' : 'Import'}
                </button>
              </div>
              {importInspect && <pre class="diff-pre" style={{ maxBlockSize: '180px' }}>{importInspect}</pre>}
            </div>
          </details>
        </div>

        {/* Right Run Launcher + Runs + Readiness */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', minWidth: 0 }}>
          {activeWf && (
            <div class="inline-card">
              <div class="inline-card-head">
                <div>
                  <strong style={{ fontSize: '15px' }}>{defDoc?.name || activeWf.name || activeWf.workflowId}</strong>
                  <div class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                    {activeWf.workflowId}@{activeVersion} · {defDoc?.nodes.length ?? 0} {zh ? '阶段' : 'stages'}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                  <a
                    class="pill-btn"
                    href={`/api/workflows/${encodeURIComponent(activeWf.workflowId)}/versions/${encodeURIComponent(activeVersion)}/bundle?download=1`}
                    download={`${activeWf.workflowId}-${activeVersion}.kdkwf`}
                  >
                    ↓ .kdkwf
                  </a>
                  <button type="button" class="pill-btn" disabled={busy} onClick={() => void handleCheckReadiness()}>
                    {zh ? '集群就绪预检' : 'Readiness'}
                  </button>
                  <button type="button" class="pill-btn" disabled={busy} onClick={() => void handleSyncTools()}>
                    ↻ {zh ? '同步工具' : 'Sync Tools'}
                  </button>
                </div>
              </div>

              {defDoc?.description && (
                <div style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>{defDoc.description}</div>
              )}

              <div class="field-stack">
                {schemaFields.length > 0 ? (
                  schemaFields.map(([key, spec]) => (
                    <div key={key} class="field-group">
                      <label class="field-label">
                        {key}{spec.required ? ' *' : ''}
                        {spec.description && <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}> — {spec.description}</span>}
                      </label>
                      <input
                        class="field-input"
                        value={inputValues[key] ?? ''}
                        onInput={(e) => setInputValues((prev) => ({ ...prev, [key]: (e.currentTarget as HTMLInputElement).value }))}
                        placeholder={spec.default !== undefined ? String(spec.default) : key}
                      />
                    </div>
                  ))
                ) : (
                  <div class="field-group">
                    <label class="field-label">{zh ? '运行参数 (JSON)' : 'Run Inputs (JSON)'}</label>
                    <textarea
                      class="field-textarea mono"
                      value={rawJsonInputs}
                      onInput={(e) => setRawJsonInputs((e.currentTarget as HTMLTextAreaElement).value)}
                    />
                  </div>
                )}

                <div>
                  <button type="button" class="pill-btn primary" disabled={busy} onClick={() => void handleLaunchRun()}>
                    ▶ {zh ? '启动工作流运行' : 'Launch Workflow Run'}
                  </button>
                </div>
              </div>

              {readinessJson && (
                <details open>
                  <summary style={{ cursor: 'pointer', fontSize: '12px', color: 'var(--accent)' }}>
                    {zh ? '集群就绪度报告' : 'Fleet Readiness Report'}
                  </summary>
                  <pre class="diff-pre" style={{ maxBlockSize: '220px', marginTop: '6px' }}>{readinessJson}</pre>
                </details>
              )}
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            {wfRuns.slice(0, 8).map((run) => (
              <WorkflowStepperCard
                key={run.runId}
                lang={lang}
                run={run}
                onInspectRun={onInspectRun}
                onPreviewArtifact={onPreviewArtifact}
              />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
