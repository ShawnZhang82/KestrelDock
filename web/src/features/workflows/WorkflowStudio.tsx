import { useState } from 'preact/hooks';
import { confirmAction } from '../../components/GlobalFeedbackHost';
import {
  api,
  type AgentSummary,
  type RoleGroupSummary,
  type TeamSummary,
  type WorkflowDefinitionDoc,
  type WorkflowNodeDef,
} from '../../lib/api';
import { unwrapWorkflowValidation } from './workflow-actions';
import {
  WORKFLOW_FIELD_TYPES,
  WORKFLOW_STAGE_KINDS,
  appendStage,
  applyNodeExecutorSelection,
  buildWorkflowExecutorOptions,
  deleteStage,
  duplicateStage,
  formatExecutorSelectValue,
  getNodeExecutorSelection,
  moveStage,
  nextDraftVersionFor,
  parseExecutorSelectValue,
  renameSchemaField,
  renameWorkflowStage,
  resolveDraftSaveMode,
  setStageDependsOn,
  studioJsonParse,
  studioJsonSerialize,
  updateStageKind,
  type WorkflowStageKind,
} from './workflow-model';
import { WorkflowDag } from './WorkflowDag';
import { JsonField } from './JsonTextField';
import { JsonTextViewer } from '../../components/JsonViewer';

export interface WorkflowStudioProps {
  zh: boolean;
  initialVersion: string;
  initialDoc: WorkflowDefinitionDoc;
  initialVersions: Array<{ version?: string; state?: string; active?: boolean }>;
  openMode: 'edit_draft' | 'new_draft';
  agents: AgentSummary[];
  roleGroups: RoleGroupSummary[];
  teams?: TeamSummary[];
  onClose: () => void;
  onSaved: (saved: { workflowId: string; version: string; published: boolean }) => void;
}

function csv(s: string): string[] {
  return Array.from(new Set(s.split(',').map((x) => x.trim()).filter(Boolean)));
}

function SchemaFieldsEditor({
  title,
  fields,
  zh,
  onChange,
}: {
  title: string;
  fields: Record<string, { type?: string; required?: boolean; description?: string }>;
  zh: boolean;
  onChange: (next: Record<string, { type?: string; required?: boolean; description?: string }>) => void;
}) {
  const entries = Object.entries(fields);
  return (
    <div class="inline-card" style={{ marginBottom: '8px' }}>
      <div class="inline-card-head">
        <strong>{title}</strong>
        <button
          type="button"
          class="pill-btn"
          onClick={() => {
            let n = entries.length + 1;
            let key = `field_${n}`;
            while (key in fields) key = `field_${++n}`;
            onChange({ ...fields, [key]: { type: 'string', required: false } });
          }}
        >
          + {zh ? '添加字段' : 'Add field'}
        </button>
      </div>
      <div class="field-stack">
        {entries.map(([name, spec], idx) => (
          <div key={idx} class="schema-field-row" style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
            <input
              class="field-input mono"
              style={{ flex: '1 1 120px' }}
              value={name}
              onInput={(e) => onChange(renameSchemaField(fields, name, (e.currentTarget as HTMLInputElement).value))}
            />
            <select
              class="field-select"
              style={{ width: 'auto' }}
              value={spec.type ?? 'string'}
              onChange={(e) => onChange({ ...fields, [name]: { ...spec, type: (e.currentTarget as HTMLSelectElement).value } })}
            >
              {WORKFLOW_FIELD_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
            <label style={{ fontSize: '12px', display: 'flex', gap: '4px', alignItems: 'center' }}>
              <input
                type="checkbox"
                checked={spec.required === true}
                onChange={(e) => onChange({ ...fields, [name]: { ...spec, required: (e.currentTarget as HTMLInputElement).checked } })}
              />
              {zh ? '必填' : 'req'}
            </label>
            <button
              type="button"
              class="pill-btn"
              style={{ color: 'var(--err)' }}
              onClick={() => {
                const next = { ...fields };
                delete next[name];
                onChange(next);
              }}
            >
              ✕
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

interface StageInspectorProps {
  node: WorkflowNodeDef;
  allNodes: WorkflowNodeDef[];
  inputFieldNames: string[];
  executorOptions: { subagents: Array<{ value: string; label: string }>; roles: Array<{ value: string; label: string }> };
  teams?: TeamSummary[];
  zh: boolean;
  onPatch: (patch: Partial<WorkflowNodeDef>) => void;
  onReplace: (node: WorkflowNodeDef) => void;
  onRename: (newId: string) => void;
  onDeps: (deps: string[]) => void;
}

function StageInspector({
  node,
  allNodes,
  inputFieldNames,
  executorOptions,
  teams,
  zh,
  onPatch,
  onReplace,
  onRename,
  onDeps,
}: StageInspectorProps) {
  const [idDraft, setIdDraft] = useState(node.id);
  const [toolArgsText, setToolArgsText] = useState(() => JSON.stringify(node.toolArgs ?? {}, null, 2));
  const [runtimeDepsText, setRuntimeDepsText] = useState(() => JSON.stringify(node.runtimeDependencies ?? {}, null, 2));
  const [mcpToolsText, setMcpToolsText] = useState(() => JSON.stringify(node.mcpTools ?? [], null, 2));
  const [competeText, setCompeteText] = useState(() => JSON.stringify(node.competeConfig ?? {}, null, 2));
  const [inputMapText, setInputMapText] = useState(() => JSON.stringify(node.inputMappings ?? {}, null, 2));
  const [gatePolicyText, setGatePolicyText] = useState(() => JSON.stringify(node.qualityGatePolicy ?? {}, null, 2));

  const sel = getNodeExecutorSelection(node);
  const subSet = new Set(executorOptions.subagents.map((o) => o.value));
  const roleSet = new Set(executorOptions.roles.map((o) => o.value));
  let curSelectVal: string;
  let legacyMissing = false;
  if (sel.mode === 'requirements') curSelectVal = 'requirements';
  else if (sel.mode === 'subagent') {
    curSelectVal = subSet.has(sel.value) ? formatExecutorSelectValue('subagent', sel.value) : `legacy:${sel.value}`;
    legacyMissing = !subSet.has(sel.value);
  } else {
    curSelectVal = roleSet.has(sel.value) ? formatExecutorSelectValue('role', sel.value) : `legacy:${sel.value}`;
    legacyMissing = !roleSet.has(sel.value);
  }

  return (
    <div class="field-stack">
      <div class="field-group">
        <span class="field-label">{zh ? '阶段 ID（修改后点应用）' : 'Stage ID'}</span>
        <div style={{ display: 'flex', gap: '6px' }}>
          <input class="field-input mono" value={idDraft} onInput={(e) => setIdDraft((e.currentTarget as HTMLInputElement).value)} />
          <button type="button" class="pill-btn" disabled={!idDraft.trim() || idDraft === node.id} onClick={() => onRename(idDraft)}>应用 ID</button>
        </div>
      </div>

      <div class="agent-form-grid">
        <label class="field-group">
          <span class="field-label">kind</span>
          <select class="field-select" value={node.kind} onChange={(e) => onReplace({ ...node, ...(updateStageKind({ ...({} as WorkflowDefinitionDoc), schemaVersion: 1, workflowId: '', name: '', nodes: [node] }, node.id, (e.currentTarget as HTMLSelectElement).value as WorkflowStageKind).nodes[0]!) })}>
            {WORKFLOW_STAGE_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
          </select>
        </label>
        <label class="field-group">
          <span class="field-label">timeoutSeconds</span>
          <input type="number" class="field-input mono" value={node.timeoutSeconds ?? 300} onInput={(e) => onPatch({ timeoutSeconds: Number((e.currentTarget as HTMLInputElement).value) })} />
        </label>
      </div>

      <label class="field-group">
        <span class="field-label">{zh ? '描述' : 'Description'}</span>
        <input class="field-input" value={node.description ?? ''} onInput={(e) => onPatch({ description: (e.currentTarget as HTMLInputElement).value })} />
      </label>

      <label class="field-group">
        <span class="field-label">requiredPermissionTier</span>
        <select class="field-select" value={node.requiredPermissionTier ?? ''} onChange={(e) => onPatch({ requiredPermissionTier: (e.currentTarget as HTMLSelectElement).value || undefined })}>
          <option value="">继承默认</option>
          {['read', 'write', 'execute', 'deploy', 'admin'].map((t) => <option key={t} value={t}>{t}</option>)}
        </select>
      </label>

      <div class="field-group">
        <span class="field-label">{zh ? '上游依赖 dependsOn' : 'Dependencies'}</span>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
          {allNodes.filter((n) => n.id !== node.id).map((n) => (
            <label key={n.id} style={{ fontSize: '12px', display: 'flex', alignItems: 'center', gap: '4px' }}>
              <input
                type="checkbox"
                checked={(node.dependsOn ?? []).includes(n.id)}
                onChange={(e) => {
                  const on = (e.currentTarget as HTMLInputElement).checked;
                  const cur = node.dependsOn ?? [];
                  onDeps(on ? [...cur, n.id] : cur.filter((x) => x !== n.id));
                }}
              />
              <span class="mono">{n.id}</span>
            </label>
          ))}
        </div>
      </div>

      {node.kind === 'agent' && (
        <>
          <label class="field-group">
            <span class="field-label">{zh ? '执行器（子 Agent 或 Role 蓝图）' : 'Executor (Subagent or Role)'}</span>
            <select
              class="field-select"
              value={curSelectVal}
              onChange={(e) => {
                const val = (e.currentTarget as HTMLSelectElement).value;
                const p = parseExecutorSelectValue(val);
                if (p.mode === 'legacy') return;
                onReplace(applyNodeExecutorSelection(node, p.mode, p.value));
              }}
            >
              <optgroup label="子 Agent">
                {executorOptions.subagents.map((o) => <option key={o.value} value={formatExecutorSelectValue('subagent', o.value)}>{o.label}</option>)}
              </optgroup>
              <optgroup label="Role 蓝图">
                {executorOptions.roles.map((o) => <option key={o.value} value={formatExecutorSelectValue('role', o.value)}>{o.label}</option>)}
              </optgroup>
              {legacyMissing && (
                <optgroup label="当前绑定（需修改）">
                  <option value={curSelectVal}>⚠ {sel.value}（非子 Agent 或不存在）</option>
                </optgroup>
              )}
              <option value="requirements">按 agentRequirements 路由（旧兼容）</option>
            </select>
          </label>
          {legacyMissing && (
            <div class="status-chip" style={{ color: 'var(--err)' }}>
              {zh ? '当前绑定不是启用的子 Agent，发布前请改为上方“子 Agent”或“Role 蓝图”选项。' : 'Change binding to a Subagent or Role before publishing.'}
            </div>
          )}
          <label class="field-group">
            <span class="field-label">taskPrompt</span>
            <textarea class="field-textarea" rows={4} value={node.taskPrompt ?? ''} onInput={(e) => onPatch({ taskPrompt: (e.currentTarget as HTMLTextAreaElement).value })} />
            {inputFieldNames.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginTop: '4px' }}>
                {inputFieldNames.map((k) => (
                  <button key={k} type="button" class="pill-btn" style={{ fontSize: '11px' }} onClick={() => onPatch({ taskPrompt: `${node.taskPrompt ?? ''} {{${k}}}`.trim() })}>
                    {`{{${k}}}`}
                  </button>
                ))}
              </div>
            )}
          </label>
          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">maxTurns</span>
              <input type="number" class="field-input mono" value={node.maxTurns ?? ''} onInput={(e) => onPatch({ maxTurns: (e.currentTarget as HTMLInputElement).value ? Number((e.currentTarget as HTMLInputElement).value) : undefined })} />
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: '6px', marginTop: '18px' }}>
              <input type="checkbox" checked={node.acceptDegradedFulfillment === true} onChange={(e) => onPatch({ acceptDegradedFulfillment: (e.currentTarget as HTMLInputElement).checked })} />
              <span>acceptDegradedFulfillment</span>
            </label>
          </div>
          <JsonField label="mcpTools（JSON 数组 [{server, allow}]，可留空）" text={mcpToolsText} onText={setMcpToolsText} rows={3} onParsed={(v) => onPatch({ mcpTools: Array.isArray(v) ? (v as Array<{ server: string; allow: string[] }>) : undefined })} />
          <label class="field-group">
            <span class="field-label">blackboardWriteNamespaces（逗号分隔）</span>
            <input class="field-input mono" value={(node.blackboardWriteNamespaces ?? []).join(', ')} onInput={(e) => onPatch({ blackboardWriteNamespaces: csv((e.currentTarget as HTMLInputElement).value) })} />
          </label>
        </>
      )}

      {node.kind === 'worker_tool' && (
        <>
          <label class="field-group">
            <span class="field-label">toolName</span>
            <input class="field-input mono" list="wf-studio-tool-names" value={node.toolName ?? ''} onInput={(e) => onPatch({ toolName: (e.currentTarget as HTMLInputElement).value })} />
            <datalist id="wf-studio-tool-names">
              {['shell_exec', 'fs_read', 'fs_search', 'git_diff', 'custom_tool_run'].map((t) => <option key={t} value={t} />)}
            </datalist>
          </label>
          <JsonField label="toolArgs（JSON 对象）" text={toolArgsText} onText={setToolArgsText} onParsed={(v) => onPatch({ toolArgs: (v as Record<string, unknown>) ?? {} })} />
          <JsonField label="runtimeDependencies（JSON 对象，可留空）" text={runtimeDepsText} onText={setRuntimeDepsText} rows={3} onParsed={(v) => onPatch({ runtimeDependencies: (v as Record<string, unknown>) ?? undefined })} />
        </>
      )}

      {node.kind === 'team' && (
        <>
          <label class="field-group">
            <span class="field-label">teamConfig.teamId</span>
            <input class="field-input mono" list="wf-studio-team-ids" value={node.teamConfig?.teamId ?? ''} onInput={(e) => onPatch({ teamConfig: { ...(node.teamConfig ?? { teamId: '' }), teamId: (e.currentTarget as HTMLInputElement).value } })} />
            <datalist id="wf-studio-team-ids">
              {(teams ?? []).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </datalist>
          </label>
          <label class="field-group">
            <span class="field-label">modeOverride</span>
            <select class="field-select" value={node.teamConfig?.modeOverride ?? ''} onChange={(e) => onPatch({ teamConfig: { teamId: node.teamConfig?.teamId ?? '', modeOverride: (e.currentTarget as HTMLSelectElement).value || undefined } })}>
              <option value="">默认模式</option>
              {['collaborative', 'pipeline', 'debate', 'supervisor'].map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
          </label>
          <label class="field-group">
            <span class="field-label">taskPrompt</span>
            <textarea class="field-textarea" rows={3} value={node.taskPrompt ?? ''} onInput={(e) => onPatch({ taskPrompt: (e.currentTarget as HTMLTextAreaElement).value })} />
          </label>
        </>
      )}

      {node.kind === 'compete' && (
        <>
          <JsonField label="competeConfig（JSON 对象，含 candidates 2–6 项与 selectionStrategy）" text={competeText} onText={setCompeteText} rows={7} onParsed={(v) => { if (v && typeof v === 'object') onPatch({ competeConfig: v as Record<string, unknown> }); }} />
          <button
            type="button"
            class="pill-btn"
            onClick={() => {
              const cands = executorOptions.subagents.slice(0, 2).map((s, i) => ({ id: `c${i + 1}`, agentId: s.value }));
              const next = cands.length >= 2 ? cands : [
                { id: 'c1', roleId: executorOptions.roles[0]?.value ?? 'general/researcher' },
                { id: 'c2', roleId: executorOptions.roles[1]?.value ?? executorOptions.roles[0]?.value ?? 'general/researcher' },
              ];
              const cfg = { candidates: next, selectionStrategy: 'first_verified' };
              setCompeteText(JSON.stringify(cfg, null, 2));
              onPatch({ competeConfig: cfg });
            }}
          >
            {zh ? '填入默认候选配置' : 'Insert default compete config'}
          </button>
        </>
      )}

      {node.kind === 'approval' && (
        <label class="field-group">
          <span class="field-label">approverPolicy</span>
          <input class="field-input mono" value={node.approverPolicy ?? 'operator_manual'} onInput={(e) => onPatch({ approverPolicy: (e.currentTarget as HTMLInputElement).value })} />
        </label>
      )}

      {node.kind === 'quality_gate' && (
        <>
          <label class="field-group">
            <span class="field-label">qualityGateValidatorIds（逗号分隔）</span>
            <input class="field-input mono" value={(node.qualityGateValidatorIds ?? []).join(', ')} onInput={(e) => onPatch({ qualityGateValidatorIds: csv((e.currentTarget as HTMLInputElement).value) })} />
          </label>
          <JsonField label="qualityGatePolicy（JSON 对象）" text={gatePolicyText} onText={setGatePolicyText} rows={5} onParsed={(v) => onPatch({ qualityGatePolicy: (v as Record<string, unknown>) ?? {} })} />
        </>
      )}

      {node.kind === 'condition' && (
        <label class="field-group">
          <span class="field-label">conditionExpression</span>
          <input class="field-input mono" value={node.conditionExpression ?? ''} onInput={(e) => onPatch({ conditionExpression: (e.currentTarget as HTMLInputElement).value })} />
        </label>
      )}

      {node.kind === 'artifact' && (
        <label class="field-group">
          <span class="field-label">artifactName</span>
          <input class="field-input mono" value={node.artifactName ?? ''} onInput={(e) => onPatch({ artifactName: (e.currentTarget as HTMLInputElement).value })} />
        </label>
      )}

      {node.kind === 'subworkflow' && (
        <>
          <label class="field-group">
            <span class="field-label">subworkflowId</span>
            <input class="field-input mono" value={node.subworkflowId ?? ''} onInput={(e) => onPatch({ subworkflowId: (e.currentTarget as HTMLInputElement).value })} />
          </label>
          <label class="field-group">
            <span class="field-label">subworkflowVersion（可选）</span>
            <input class="field-input mono" value={node.subworkflowVersion ?? ''} onInput={(e) => onPatch({ subworkflowVersion: (e.currentTarget as HTMLInputElement).value || undefined })} />
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <input type="checkbox" checked={node.approvedSubworkflow === true} onChange={(e) => onPatch({ approvedSubworkflow: (e.currentTarget as HTMLInputElement).checked })} />
            <span>approvedSubworkflow（必须勾选确认才能通过校验）</span>
          </label>
        </>
      )}

      <JsonField label="inputMappings（JSON 对象）" text={inputMapText} onText={setInputMapText} rows={3} onParsed={(v) => onPatch({ inputMappings: (v as Record<string, string>) ?? {} })} />
      <label class="field-group">
        <span class="field-label">outputFields（逗号分隔）</span>
        <input class="field-input mono" value={(node.outputFields ?? []).join(', ')} onInput={(e) => onPatch({ outputFields: csv((e.currentTarget as HTMLInputElement).value) })} />
      </label>
    </div>
  );
}

export function WorkflowStudio({
  zh,
  initialVersion,
  initialDoc,
  initialVersions,
  openMode,
  agents,
  roleGroups,
  teams,
  onClose,
  onSaved,
}: WorkflowStudioProps) {
  const [wfId, setWfId] = useState(initialDoc.workflowId);
  const [ver, setVer] = useState(initialVersion);
  const [doc, setDoc] = useState<WorkflowDefinitionDoc>(() => JSON.parse(JSON.stringify(initialDoc)) as WorkflowDefinitionDoc);
  const [versions, setVersions] = useState(initialVersions);
  const [viewMode, setViewMode] = useState<'visual' | 'json'>('visual');
  const [jsonText, setJsonText] = useState(() => studioJsonSerialize(initialDoc));
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [selectedStageId, setSelectedStageId] = useState<string | null>(initialDoc.nodes[0]?.id ?? null);
  const [allowBreaking, setAllowBreaking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);
  const [validation, setValidation] = useState<{ ok: boolean; issues: Array<{ path?: string; message: string; code?: string }> } | null>(null);
  const [validationRaw, setValidationRaw] = useState<string | null>(null);

  const executorOptions = buildWorkflowExecutorOptions(agents, roleGroups);
  const selectedNode = doc.nodes.find((n) => n.id === selectedStageId) ?? doc.nodes[0] ?? null;

  function updateDoc(next: WorkflowDefinitionDoc) {
    setDoc(next);
    setDirty(true);
  }

  function currentDoc(): { doc: WorkflowDefinitionDoc | null; error?: string } {
    if (viewMode === 'json') {
      const r = studioJsonParse(jsonText);
      return r.ok ? { doc: r.doc } : { doc: null, error: r.error };
    }
    return { doc };
  }

  function switchToJson() {
    setJsonText(studioJsonSerialize(doc));
    setJsonError(null);
    setViewMode('json');
  }

  function switchToVisual() {
    const r = studioJsonParse(jsonText);
    if (!r.ok) {
      setJsonError(r.error);
      return;
    }
    setDoc(r.doc);
    setSelectedStageId((prev) => (prev && r.doc.nodes.some((n) => n.id === prev) ? prev : r.doc.nodes[0]?.id ?? null));
    setJsonError(null);
    setViewMode('visual');
    setDirty(true);
  }

  async function tryClose() {
    if (dirty && !(await confirmAction({
      title: zh ? '放弃未保存的修改？' : 'Discard unsaved changes?',
      message: zh ? '有未保存的修改，确定退出 Studio？' : 'You have unsaved changes. Exit Studio?',
      confirmText: zh ? '确认退出' : 'Exit Studio',
      cancelText: zh ? '继续编辑' : 'Keep editing',
    }))) return;
    onClose();
  }

  async function safeFetchVersions(id: string) {
    try {
      const r = await api.getWorkflowVersions(id);
      return r.versions ?? [];
    } catch {
      return [];
    }
  }

  async function handleValidate() {
    const cur = currentDoc();
    if (!cur.doc) {
      setNotice({ tone: 'err', text: `JSON 格式错误: ${cur.error}` });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const payload = { ...cur.doc, workflowId: wfId.trim() || cur.doc.workflowId };
      const res = await api.validateWorkflowDefinition(payload, true);
      const v = unwrapWorkflowValidation(res);
      setValidation({ ok: v.ok, issues: v.issues });
      setValidationRaw(JSON.stringify(res, null, 2));
      setNotice(v.ok ? { tone: 'ok', text: zh ? '校验通过（含执行器绑定预检）' : 'Validation passed' } : { tone: 'err', text: zh ? `校验未通过：${v.issues.length} 个问题` : `${v.issues.length} validation issues` });
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  async function handleSave(publish: boolean) {
    const cur = currentDoc();
    if (!cur.doc) {
      setNotice({ tone: 'err', text: `JSON 格式错误: ${cur.error}` });
      return;
    }
    const targetId = wfId.trim();
    const targetVer = ver.trim();
    if (!/^[a-z][a-z0-9._:-]{0,63}$/.test(targetId)) {
      setNotice({ tone: 'err', text: 'workflowId 格式不合法（小写字母开头，仅限 a-z 0-9 . _ : -，≤64 字符）' });
      return;
    }
    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(targetVer)) {
      setNotice({ tone: 'err', text: 'version 必须是合法 SemVer（如 1.0.0）' });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const freshVersions = await safeFetchVersions(targetId);
      const mode = resolveDraftSaveMode(freshVersions, targetVer).action;
      if (mode === 'blocked') {
        setVersions(freshVersions);
        throw new Error(`版本 ${targetVer} 已存在且非草稿不可覆盖，请点击“自动分配新版本号”或修改版本号`);
      }
      if (mode === 'validated_only' && !publish) {
        setVersions(freshVersions);
        throw new Error(`版本 ${targetVer} 已是 validated 状态不可覆盖：请直接点“保存并发布”或先点“自动分配新版本号”`);
      }
      const payloadDoc = { ...cur.doc, workflowId: targetId };
      if (mode === 'update') {
        await api.updateWorkflowDraft(targetId, targetVer, payloadDoc);
      } else if (mode === 'create') {
        await api.createWorkflowDraft(targetId, targetVer, payloadDoc);
      }
      if (publish) {
        if (mode !== 'validated_only') {
          const vr = await api.validateWorkflowVersion(targetId, targetVer);
          const uv = unwrapWorkflowValidation(vr);
          if (!uv.ok) {
            throw new Error(uv.issues.map((i) => `${i.code ? `${i.code}: ` : ''}${i.message}`).join(' | ') || 'Workflow validation failed');
          }
        }
        await api.publishWorkflowVersion(targetId, targetVer, allowBreaking);
      }
      const updatedVersions = await safeFetchVersions(targetId);
      setVersions(updatedVersions);
      setDirty(false);
      setNotice({
        tone: 'ok',
        text: publish ? (zh ? `已保存并发布 ${targetId}@${targetVer}` : `Published ${targetId}@${targetVer}`) : (zh ? `已保存草稿 ${targetId}@${targetVer}` : `Draft saved ${targetId}@${targetVer}`),
      });
      onSaved({ workflowId: targetId, version: targetVer, published: publish });
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  const saveMode = resolveDraftSaveMode(versions, ver.trim()).action;

  return (
    <div class="workbench-frame" style={{ maxInlineSize: '1400px' }}>
      <div class="inline-card">
        <div class="inline-card-head" style={{ flexWrap: 'wrap', gap: '8px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <button type="button" class="pill-btn" onClick={tryClose}>← {zh ? '返回' : 'Back'}</button>
            <strong>{zh ? '可视化工作流 Studio' : 'Visual Workflow Studio'}</strong>
            <span class="status-chip accent">{openMode === 'edit_draft' ? (zh ? '编辑草稿' : 'Edit draft') : (zh ? '新建草稿版本' : 'New draft')}</span>
          </div>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
            <div class="mode-tabs">
              <button type="button" class={`mode-tab ${viewMode === 'visual' ? 'active' : ''}`} onClick={() => (viewMode === 'visual' ? undefined : switchToVisual())}>{zh ? 'Visual 视图' : 'Visual'}</button>
              <button type="button" class={`mode-tab ${viewMode === 'json' ? 'active' : ''}`} onClick={() => (viewMode === 'json' ? undefined : switchToJson())}>{zh ? 'JSON 源码' : 'JSON'}</button>
            </div>
            <label style={{ fontSize: '12px', display: 'flex', alignItems: 'center', gap: '4px' }}>
              <input type="checkbox" checked={allowBreaking} onChange={(e) => setAllowBreaking((e.currentTarget as HTMLInputElement).checked)} />
              {zh ? '允许破坏性升级' : 'allow_breaking'}
            </label>
            <button type="button" class="pill-btn" disabled={busy} onClick={() => void handleValidate()}>{zh ? '校验' : 'Validate'}</button>
            <button type="button" class="pill-btn primary" disabled={busy} onClick={() => void handleSave(false)}>{zh ? '保存草稿' : 'Save Draft'}</button>
            <button type="button" class="pill-btn primary" disabled={busy} onClick={() => void handleSave(true)}>{zh ? '保存并发布' : 'Save & Publish'}</button>
          </div>
        </div>

        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', margin: '10px 0' }}>
          <label class="field-group" style={{ flex: '2 1 240px' }}>
            <span class="field-label">workflowId</span>
            <input class="field-input mono" value={wfId} onInput={(e) => { setWfId((e.currentTarget as HTMLInputElement).value); setDirty(true); }} />
          </label>
          <label class="field-group" style={{ flex: '1 1 120px' }}>
            <span class="field-label">version (SemVer)</span>
            <input class="field-input mono" value={ver} onInput={(e) => { setVer((e.currentTarget as HTMLInputElement).value); setDirty(true); }} />
          </label>
          <button type="button" class="pill-btn" style={{ marginTop: '18px' }} onClick={() => { setVer(nextDraftVersionFor(versions, ver)); setDirty(true); }}>
            {zh ? '自动分配新版本号' : 'Bump version'}
          </button>
        </div>

        {(saveMode === 'blocked' || saveMode === 'validated_only') && (
          <div class="status-chip" style={{ marginBottom: '8px' }}>
            {saveMode === 'blocked'
              ? (zh ? `版本 ${ver} 已存在且不可覆盖（published/deprecated 等），请点“自动分配新版本号”。` : `Version ${ver} exists and is immutable; bump version.`)
              : (zh ? `版本 ${ver} 已是 validated 状态，可直接点“保存并发布”，或分配新版本号修改。` : `Version ${ver} is validated; publish directly or bump version to edit.`)}
          </div>
        )}
        {notice && <div class={`status-chip ${notice.tone}`} style={{ display: 'block', marginBottom: '8px', whiteSpace: 'pre-wrap' }}>{notice.text}</div>}
        {jsonError && <div class="status-chip" style={{ color: 'var(--err)', display: 'block', marginBottom: '8px' }}>JSON: {jsonError}</div>}

        {validation && (
          <div class="inline-card" style={{ marginBottom: '10px' }}>
            <div class="inline-card-head">
              <strong>{zh ? '校验结果' : 'Validation'}</strong>
              <span class={`status-chip ${validation.ok ? 'ok' : 'err'}`}>{validation.ok ? 'PASS' : 'FAIL'}</span>
            </div>
            {validation.issues.length > 0 && (
              <div class="field-stack" style={{ marginTop: '6px' }}>
                {validation.issues.map((iss, idx) => (
                  <div key={idx} style={{ fontSize: '12.5px' }}>
                    <span class="mono" style={{ color: 'var(--err)' }}>{iss.code ?? 'issue'}</span>
                    {iss.path ? <span class="mono" style={{ color: 'var(--text-muted)' }}> @{iss.path}</span> : null} — {iss.message}
                  </div>
                ))}
              </div>
            )}
            {validationRaw && (
              <details style={{ marginTop: '6px' }}>
                <summary style={{ cursor: 'pointer', fontSize: '12px' }}>{zh ? '查看完整校验与 Placement 详情' : 'Raw validation/placement JSON'}</summary>
                <JsonTextViewer text={validationRaw} zh={zh} maxHeight={280} />
              </details>
            )}
          </div>
        )}

        {viewMode === 'json' ? (
          <textarea class="field-textarea mono" rows={28} value={jsonText} onInput={(e) => { setJsonText((e.currentTarget as HTMLTextAreaElement).value); setDirty(true); }} />
        ) : (
          <>
            <details class="inline-card" open style={{ marginBottom: '10px' }}>
              <summary style={{ cursor: 'pointer', fontWeight: 600 }}>{zh ? '基本、权限与调度配置' : 'Metadata, Permissions & Placement'}</summary>
              <div class="agent-form-grid" style={{ marginTop: '10px' }}>
                <label class="field-group">
                  <span class="field-label">name</span>
                  <input class="field-input" value={doc.name} onInput={(e) => updateDoc({ ...doc, name: (e.currentTarget as HTMLInputElement).value })} />
                </label>
                <label class="field-group">
                  <span class="field-label">owner</span>
                  <input class="field-input" value={doc.owner ?? ''} onInput={(e) => updateDoc({ ...doc, owner: (e.currentTarget as HTMLInputElement).value })} />
                </label>
                <label class="field-group">
                  <span class="field-label">tags（逗号分隔）</span>
                  <input class="field-input" value={(doc.tags ?? []).join(', ')} onInput={(e) => updateDoc({ ...doc, tags: csv((e.currentTarget as HTMLInputElement).value) })} />
                </label>
                <label class="field-group">
                  <span class="field-label">description</span>
                  <input class="field-input" value={doc.description ?? ''} onInput={(e) => updateDoc({ ...doc, description: (e.currentTarget as HTMLInputElement).value })} />
                </label>
                <label class="field-group">
                  <span class="field-label">maxParallel (1-16)</span>
                  <input type="number" min={1} max={16} class="field-input mono" value={doc.maxParallel ?? 1} onInput={(e) => updateDoc({ ...doc, maxParallel: Number((e.currentTarget as HTMLInputElement).value) || 1 })} />
                </label>
                <label class="field-group">
                  <span class="field-label">failurePolicy</span>
                  <select class="field-select" value={doc.failurePolicy ?? 'stop'} onChange={(e) => updateDoc({ ...doc, failurePolicy: (e.currentTarget as HTMLSelectElement).value })}>
                    {['stop', 'continue', 'fallback'].map((f) => <option key={f} value={f}>{f}</option>)}
                  </select>
                </label>
                <label class="field-group">
                  <span class="field-label">permissionRequirements.maxTier</span>
                  <select class="field-select" value={doc.permissionRequirements?.maxTier ?? 'read'} onChange={(e) => updateDoc({ ...doc, permissionRequirements: { ...(doc.permissionRequirements ?? {}), maxTier: (e.currentTarget as HTMLSelectElement).value } })}>
                    {['read', 'write', 'execute', 'deploy', 'admin'].map((t) => <option key={t} value={t}>{t}</option>)}
                  </select>
                </label>
                <label class="field-group">
                  <span class="field-label">allowedTools（逗号分隔）</span>
                  <input class="field-input mono" value={(doc.permissionRequirements?.allowedTools ?? []).join(', ')} onInput={(e) => updateDoc({ ...doc, permissionRequirements: { ...(doc.permissionRequirements ?? { maxTier: 'read' }), allowedTools: csv((e.currentTarget as HTMLInputElement).value) } })} />
                </label>
                <label class="field-group">
                  <span class="field-label">placement.scope</span>
                  <select class="field-select" value={doc.placement?.scope ?? 'fleet_portable'} onChange={(e) => updateDoc({ ...doc, placement: { ...(doc.placement ?? {}), scope: (e.currentTarget as HTMLSelectElement).value } })}>
                    {['fleet_portable', 'pool_restricted', 'node_restricted'].map((s) => <option key={s} value={s}>{s}</option>)}
                  </select>
                </label>
                <label class="field-group">
                  <span class="field-label">placement.strategy</span>
                  <select class="field-select" value={doc.placement?.strategy ?? 'per_stage'} onChange={(e) => updateDoc({ ...doc, placement: { ...(doc.placement ?? {}), strategy: (e.currentTarget as HTMLSelectElement).value } })}>
                    {['per_stage', 'single_node', 'multi_node'].map((s) => <option key={s} value={s}>{s}</option>)}
                  </select>
                </label>
                <label class="field-group">
                  <span class="field-label">placement.roleReadinessPolicy</span>
                  <select class="field-select" value={doc.placement?.roleReadinessPolicy ?? 'auto'} onChange={(e) => updateDoc({ ...doc, placement: { ...(doc.placement ?? {}), roleReadinessPolicy: (e.currentTarget as HTMLSelectElement).value } })}>
                    {['auto', 'required', 'off'].map((s) => <option key={s} value={s}>{s}</option>)}
                  </select>
                </label>
                <label class="field-group">
                  <span class="field-label">compatibility.minKdkVersion</span>
                  <input class="field-input mono" value={doc.compatibility?.minKdkVersion ?? ''} onInput={(e) => updateDoc({ ...doc, compatibility: { minKdkVersion: (e.currentTarget as HTMLInputElement).value } })} />
                </label>
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: '6px', marginTop: '6px', fontSize: '12.5px' }}>
                <input type="checkbox" checked={doc.permissionRequirements?.requireHumanApprovalForWrites === true} onChange={(e) => updateDoc({ ...doc, permissionRequirements: { ...(doc.permissionRequirements ?? { maxTier: 'read' }), requireHumanApprovalForWrites: (e.currentTarget as HTMLInputElement).checked } })} />
                requireHumanApprovalForWrites
              </label>
            </details>

            <details class="inline-card" style={{ marginBottom: '10px' }}>
              <summary style={{ cursor: 'pointer', fontWeight: 600 }}>{zh ? '输入与输出 Schema' : 'Input & Output Schema'}</summary>
              <div style={{ marginTop: '8px' }}>
                <SchemaFieldsEditor
                  title="inputSchema.fields"
                  fields={doc.inputSchema?.fields ?? {}}
                  zh={zh}
                  onChange={(fields) => updateDoc({ ...doc, inputSchema: { fields } })}
                />
                <SchemaFieldsEditor
                  title="outputSchema.fields"
                  fields={doc.outputSchema?.fields ?? {}}
                  zh={zh}
                  onChange={(fields) => updateDoc({ ...doc, outputSchema: { fields } })}
                />
              </div>
            </details>

            <WorkflowDag nodes={doc.nodes} edges={doc.edges} selectedNodeId={selectedNode?.id ?? null} onSelectNode={setSelectedStageId} />

            <div class="dag-studio-grid" style={{ marginTop: '10px' }}>
              <div class="field-stack">
                <div class="inline-card">
                  <div class="field-label" style={{ marginBottom: '6px' }}>{zh ? '添加阶段（全部 9 种类型）' : 'Add stage'}</div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '5px' }}>
                    {WORKFLOW_STAGE_KINDS.map((k) => (
                      <button
                        key={k}
                        type="button"
                        class="pill-btn"
                        onClick={() => {
                          const next = appendStage(doc, k);
                          updateDoc(next);
                          setSelectedStageId(next.nodes[next.nodes.length - 1]?.id ?? null);
                        }}
                      >
                        + {k}
                      </button>
                    ))}
                  </div>
                </div>
                <div class="field-stack">
                  {doc.nodes.map((n, idx) => {
                    const on = selectedNode?.id === n.id;
                    return (
                      <div key={n.id} class={`node-health-row${on ? ' selected' : ''}`} style={{ padding: '8px', border: on ? '1px solid var(--accent, #2563eb)' : undefined }}>
                        <button type="button" class="pill-btn" style={{ border: 'none' }} onClick={() => setSelectedStageId(n.id)}>
                          <span class="mono" style={{ fontWeight: 600 }}>{n.id}</span>
                          <span class="status-chip" style={{ marginLeft: '6px' }}>{n.kind}</span>
                        </button>
                        <div style={{ display: 'flex', gap: '3px' }}>
                          <button type="button" class="pill-btn" disabled={idx === 0} onClick={() => updateDoc(moveStage(doc, idx, -1))}>↑</button>
                          <button type="button" class="pill-btn" disabled={idx === doc.nodes.length - 1} onClick={() => updateDoc(moveStage(doc, idx, 1))}>↓</button>
                          <button type="button" class="pill-btn" onClick={() => { const next = duplicateStage(doc, n.id); updateDoc(next); setSelectedStageId(next.nodes[idx + 1]?.id ?? n.id); }}>{zh ? '复制' : 'Copy'}</button>
                          <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} onClick={() => { const next = deleteStage(doc, n.id); updateDoc(next); setSelectedStageId(next.nodes[0]?.id ?? null); }}>{zh ? '删' : 'Del'}</button>
                        </div>
                      </div>
                    );
                  })}
                </div>
                <details class="inline-card">
                  <summary style={{ cursor: 'pointer', fontSize: '12.5px' }}>{zh ? '条件边 edges（JSON 数组）' : 'Edges JSON'}</summary>
                  <EdgesJsonBox doc={doc} onChange={(edges) => updateDoc({ ...doc, edges })} />
                </details>
              </div>

              <div class="inline-card">
                {!selectedNode ? (
                  <div style={{ color: 'var(--text-muted)', fontSize: '13px' }}>{zh ? '点击左侧画布节点或阶段行以编辑属性' : 'Select a stage to edit'}</div>
                ) : (
                  <StageInspector
                    key={selectedNode.id}
                    node={selectedNode}
                    allNodes={doc.nodes}
                    inputFieldNames={Object.keys(doc.inputSchema?.fields ?? {})}
                    executorOptions={executorOptions}
                    teams={teams}
                    zh={zh}
                    onPatch={(patch) => updateDoc({ ...doc, nodes: doc.nodes.map((n) => (n.id === selectedNode.id ? { ...n, ...patch } : n)) })}
                    onReplace={(upNode) => updateDoc({ ...doc, nodes: doc.nodes.map((n) => (n.id === selectedNode.id ? upNode : n)) })}
                    onRename={(newId) => {
                      const next = renameWorkflowStage(doc, selectedNode.id, newId);
                      if (next !== doc) {
                        updateDoc(next);
                        setSelectedStageId(newId.trim());
                      }
                    }}
                    onDeps={(deps) => updateDoc(setStageDependsOn(doc, selectedNode.id, deps))}
                  />
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function EdgesJsonBox({ doc, onChange }: { doc: WorkflowDefinitionDoc; onChange: (edges: Array<{ from: string; to: string; condition?: string }>) => void }) {
  const [text, setText] = useState(() => JSON.stringify(doc.edges ?? [], null, 2));
  return (
    <JsonField
      label="edges"
      text={text}
      onText={setText}
      rows={6}
      onParsed={(v) => {
        if (Array.isArray(v)) onChange(v as Array<{ from: string; to: string; condition?: string }>);
      }}
    />
  );
}
