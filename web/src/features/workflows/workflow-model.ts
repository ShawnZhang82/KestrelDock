import type { AgentSummary, RoleGroupSummary, WorkflowCatalogSummary, WorkflowDefinitionDoc, WorkflowNodeDef } from '../../lib/api';

export function isSystemDefaultWorkflow(
  w: Pick<WorkflowCatalogSummary, 'owner'> | null | undefined,
): boolean {
  const owner = (w?.owner ?? '').trim().toLowerCase();
  return owner === 'kestreldock' || owner === 'platform';
}

export function formatWorkflowTimestamp(value?: string | null): string {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export const WORKFLOW_STAGE_KINDS = [
  'agent',
  'worker_tool',
  'compete',
  'team',
  'condition',
  'quality_gate',
  'approval',
  'artifact',
  'subworkflow',
] as const;
export type WorkflowStageKind = (typeof WORKFLOW_STAGE_KINDS)[number];

export const WORKFLOW_FIELD_TYPES = ['string', 'number', 'boolean', 'object', 'array', 'artifact_ref'] as const;

export function bumpPatchSemver(version: string): string {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!m) return '0.1.0';
  return `${Number(m[1])}.${Number(m[2])}.${Number(m[3]) + 1}`;
}

export function nextDraftVersionFor(versions: Array<{ version?: string; state?: string }>, baseVersion: string): string {
  const existing = new Set(versions.map((v) => v.version).filter((v): v is string => typeof v === 'string'));
  let candidate = bumpPatchSemver(baseVersion || '0.1.0');
  let guard = 0;
  while (existing.has(candidate) && guard < 1000) {
    candidate = bumpPatchSemver(candidate);
    guard++;
  }
  return candidate;
}

export function makeEmptyWorkflowDoc(workflowId = 'custom.pipeline_demo', version = '0.1.0'): WorkflowDefinitionDoc {
  void version;
  return {
    schemaVersion: 1,
    workflowId,
    name: workflowId,
    owner: 'local',
    description: '',
    tags: [],
    inputSchema: { fields: { target: { type: 'string', required: false } } },
    outputSchema: { fields: { summary: { type: 'string', required: false } } },
    permissionRequirements: { maxTier: 'execute', allowedTools: ['shell_exec', 'fs_read'] },
    compatibility: { minKdkVersion: '0.11.0' },
    placement: { scope: 'fleet_portable', strategy: 'per_stage' },
    maxParallel: 1,
    failurePolicy: 'stop',
    nodes: [
      {
        id: 'inspect_workspace',
        kind: 'worker_tool',
        dependsOn: [],
        toolName: 'shell_exec',
        toolArgs: { command: 'pwd' },
      },
    ],
    edges: [],
  };
}

export function createDefaultStage(
  kind: WorkflowStageKind,
  existingIds: string[],
  defaultRoleId = 'general/researcher',
): WorkflowNodeDef {
  let id = `stage_${kind}`;
  let counter = 2;
  while (existingIds.includes(id)) {
    id = `stage_${kind}_${counter}`;
    counter++;
  }
  const common: WorkflowNodeDef = { id, kind, dependsOn: [], description: '', timeoutSeconds: 300 };
  switch (kind) {
    case 'agent':
      return { ...common, roleId: defaultRoleId, taskPrompt: '请完成指定任务。' };
    case 'worker_tool':
      return { ...common, toolName: 'shell_exec', toolArgs: { command: 'pwd' } };
    case 'team':
      return { ...common, teamConfig: { teamId: '' }, taskPrompt: '请完成团队任务。' };
    case 'compete':
      return {
        ...common,
        competeConfig: {
          candidates: [
            { id: 'c1', roleId: defaultRoleId },
            { id: 'c2', roleId: defaultRoleId },
          ],
          selectionStrategy: 'first_verified',
        },
      };
    case 'condition':
      return { ...common, conditionExpression: 'true' };
    case 'quality_gate':
      return { ...common, qualityGateValidatorIds: [], qualityGatePolicy: {} };
    case 'approval':
      return { ...common, approverPolicy: 'any' };
    case 'artifact':
      return { ...common, artifactName: 'output.md' };
    case 'subworkflow':
      return { ...common, subworkflowId: 'custom.sub', approvedSubworkflow: false };
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replaceToken(text: string, oldId: string, newId: string): string {
  const re = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(oldId)}(?![A-Za-z0-9_-])`, 'g');
  return text.replace(re, newId);
}

export function renameWorkflowStage(def: WorkflowDefinitionDoc, oldId: string, newId: string): WorkflowDefinitionDoc {
  const clean = newId.trim();
  if (!clean || clean === oldId) return def;
  if (def.nodes.some((n) => n.id === clean)) return def;
  return {
    ...def,
    nodes: def.nodes.map((n) => {
      const isTarget = n.id === oldId;
      const dependsOn = (n.dependsOn ?? []).map((d) => (d === oldId ? clean : d));
      const inputMappings = n.inputMappings
        ? Object.fromEntries(Object.entries(n.inputMappings).map(([k, v]) => [k, typeof v === 'string' ? replaceToken(v, oldId, clean) : v]))
        : undefined;
      return {
        ...n,
        id: isTarget ? clean : n.id,
        dependsOn,
        ...(inputMappings ? { inputMappings } : {}),
        ...(typeof n.taskPrompt === 'string' ? { taskPrompt: replaceToken(n.taskPrompt, oldId, clean) } : {}),
      };
    }),
    ...(Array.isArray(def.edges)
      ? { edges: def.edges.map((e) => ({ ...e, from: e.from === oldId ? clean : e.from, to: e.to === oldId ? clean : e.to })) }
      : {}),
  };
}

export function setStageDependsOn(def: WorkflowDefinitionDoc, stageId: string, dependsOn: string[]): WorkflowDefinitionDoc {
  const validIds = new Set(def.nodes.map((n) => n.id));
  const cleanDeps = Array.from(new Set(dependsOn.filter((d) => d !== stageId && validIds.has(d))));
  const curEdges = Array.isArray(def.edges)
    ? def.edges
    : def.nodes.flatMap((n) => (n.dependsOn ?? []).map((d) => ({ from: d, to: n.id })));
  const typedEdges: Array<{ from: string; to: string; condition?: string }> = curEdges.map((e) => ({ ...e }));
  const kept = typedEdges.filter((e) => e.to !== stageId || Boolean(e.condition));
  const nextEdges = [...kept];
  for (const d of cleanDeps) {
    if (!nextEdges.some((e) => e.from === d && e.to === stageId)) nextEdges.push({ from: d, to: stageId });
  }
  return {
    ...def,
    nodes: def.nodes.map((n) => (n.id === stageId ? { ...n, dependsOn: cleanDeps } : n)),
    edges: nextEdges,
  };
}

const COMMON_STAGE_KEYS = [
  'id',
  'description',
  'dependsOn',
  'timeoutSeconds',
  'failurePolicy',
  'requiredPermissionTier',
  'inputMappings',
  'outputFields',
  'runtimeDependencies',
  'taskPrompt',
] as const;

export function updateStageKind(def: WorkflowDefinitionDoc, stageId: string, kind: WorkflowStageKind): WorkflowDefinitionDoc {
  const target = def.nodes.find((n) => n.id === stageId);
  if (!target || target.kind === kind) return def;
  const defaults = createDefaultStage(kind, def.nodes.filter((n) => n.id !== stageId).map((n) => n.id));
  const common: Record<string, unknown> = {};
  const src = target as unknown as Record<string, unknown>;
  for (const k of COMMON_STAGE_KEYS) {
    if (src[k] !== undefined) common[k] = src[k];
  }
  const nextNode = { ...defaults, ...common, id: stageId, kind } as WorkflowNodeDef;
  return { ...def, nodes: def.nodes.map((n) => (n.id === stageId ? nextNode : n)) };
}

export function moveStage(def: WorkflowDefinitionDoc, index: number, delta: number): WorkflowDefinitionDoc {
  const target = index + delta;
  if (index < 0 || index >= def.nodes.length || target < 0 || target >= def.nodes.length) return def;
  const nodes = [...def.nodes];
  const tmp = nodes[index]!;
  nodes[index] = nodes[target]!;
  nodes[target] = tmp;
  return { ...def, nodes };
}

export function duplicateStage(def: WorkflowDefinitionDoc, stageId: string): WorkflowDefinitionDoc {
  const idx = def.nodes.findIndex((n) => n.id === stageId);
  if (idx < 0) return def;
  const existing = new Set(def.nodes.map((n) => n.id));
  let candidate = `${stageId}_copy`;
  let c = 2;
  while (existing.has(candidate)) {
    candidate = `${stageId}_copy${c}`;
    c++;
  }
  const copy = JSON.parse(JSON.stringify(def.nodes[idx])) as WorkflowNodeDef;
  const next = [...def.nodes];
  next.splice(idx + 1, 0, { ...copy, id: candidate });
  return { ...def, nodes: next };
}

export function deleteStage(def: WorkflowDefinitionDoc, stageId: string): WorkflowDefinitionDoc {
  return {
    ...def,
    nodes: def.nodes
      .filter((n) => n.id !== stageId)
      .map((n) => ({ ...n, dependsOn: (n.dependsOn ?? []).filter((d) => d !== stageId) })),
    ...(Array.isArray(def.edges) ? { edges: def.edges.filter((e) => e.from !== stageId && e.to !== stageId) } : {}),
  };
}

export function appendStage(def: WorkflowDefinitionDoc, kind: WorkflowStageKind, defaultRoleId?: string): WorkflowDefinitionDoc {
  const node = createDefaultStage(kind, def.nodes.map((n) => n.id), defaultRoleId);
  return { ...def, nodes: [...def.nodes, node] };
}

export function buildRunInputsFromForm(
  values: Record<string, unknown>,
  fields?: Record<string, { type?: string; required?: boolean }>,
): { ok: boolean; inputs: Record<string, unknown>; error?: string } {
  const inputs: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(fields ?? {})) {
    const raw = values[key];
    const missing = raw === undefined || raw === null || raw === '';
    if (spec.required && missing) return { ok: false, inputs: {}, error: `必填参数 '${key}' 未填写` };
    if (missing) continue;
    if (spec.type === 'number') {
      const num = Number(raw);
      if (Number.isNaN(num)) return { ok: false, inputs: {}, error: `参数 '${key}' 不是有效数字` };
      inputs[key] = num;
    } else if (spec.type === 'boolean') {
      inputs[key] = raw === true || raw === 'true';
    } else if (spec.type === 'object' || spec.type === 'array') {
      if (typeof raw === 'string') {
        try {
          inputs[key] = JSON.parse(raw);
        } catch (err) {
          return { ok: false, inputs: {}, error: `参数 '${key}' JSON 格式错误: ${err instanceof Error ? err.message : String(err)}` };
        }
      } else {
        inputs[key] = raw;
      }
    } else {
      inputs[key] = String(raw);
    }
  }
  return { ok: true, inputs };
}

export function parseJsonText<T = unknown>(text: string): { ok: true; value: T | undefined } | { ok: false; error: string } {
  if (!text.trim()) return { ok: true, value: undefined };
  try {
    return { ok: true, value: JSON.parse(text) as T };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function buildWorkflowExecutorOptions(
  agents: AgentSummary[],
  roleGroups: RoleGroupSummary[],
): { subagents: Array<{ value: string; label: string }>; roles: Array<{ value: string; label: string }> } {
  const subagents = agents
    .filter((a) => a.chat_exposure === 'subagent')
    .map((a) => ({ value: a.id, label: `${a.id}${a.description ? ` · ${a.description}` : ''}` }))
    .sort((a, b) => a.value.localeCompare(b.value));
  const roleSeen = new Set<string>();
  const roles: Array<{ value: string; label: string }> = [];
  for (const g of roleGroups) {
    for (const r of g.roles ?? []) {
      const id = r.id.includes('/') ? r.id : `${g.id}/${r.name}`;
      if (roleSeen.has(id)) continue;
      roleSeen.add(id);
      roles.push({ value: id, label: `${id}${r.description ? ` · ${r.description}` : ''}` });
    }
  }
  roles.sort((a, b) => a.value.localeCompare(b.value));
  return { subagents, roles };
}

export function getNodeExecutorSelection(node: WorkflowNodeDef): { mode: 'subagent' | 'role' | 'requirements'; value: string } {
  if (typeof node.agentId === 'string' && node.agentId.trim()) return { mode: 'subagent', value: node.agentId };
  if (typeof node.roleId === 'string' && node.roleId.trim()) return { mode: 'role', value: node.roleId };
  return { mode: 'requirements', value: '' };
}

export function applyNodeExecutorSelection(
  node: WorkflowNodeDef,
  mode: 'subagent' | 'role' | 'requirements',
  value: string,
): WorkflowNodeDef {
  const next = { ...node };
  delete next.agentId;
  delete next.roleId;
  delete next.agentRequirements;
  if (mode === 'subagent') {
    if (value.trim()) next.agentId = value.trim();
  } else if (mode === 'role') {
    if (value.trim()) next.roleId = value.trim();
  } else {
    next.agentRequirements = {};
  }
  return next;
}

export function formatExecutorSelectValue(mode: 'subagent' | 'role' | 'requirements', value: string): string {
  if (mode === 'subagent') return `sub:${value}`;
  if (mode === 'role') return `role:${value}`;
  return 'requirements';
}

export function parseExecutorSelectValue(v: string): { mode: 'subagent' | 'role' | 'requirements' | 'legacy'; value: string } {
  if (v.startsWith('sub:')) return { mode: 'subagent', value: v.slice(4) };
  if (v.startsWith('role:')) return { mode: 'role', value: v.slice(5) };
  if (v.startsWith('legacy:')) return { mode: 'legacy', value: v.slice(7) };
  return { mode: 'requirements', value: '' };
}

export function resolveDraftSaveMode(
  versions: Array<{ version?: string; state?: string }>,
  version: string,
): { action: 'update' | 'create' | 'validated_only' | 'blocked' } {
  const existing = versions.find((v) => v.version === version);
  if (!existing) return { action: 'create' };
  if (existing.state === 'draft') return { action: 'update' };
  if (existing.state === 'validated') return { action: 'validated_only' };
  return { action: 'blocked' };
}

export function buildBundleImportBody(
  bundle: unknown,
  optionsOrConfirm?: boolean | {
    install_tools?: boolean;
    conflict_policy?: 'fail' | 'rename_id' | 'bump_version' | 'skip';
    override_workflow_id?: string;
    dry_run?: boolean;
  },
): Record<string, unknown> {
  const body: Record<string, unknown> = { bundle, install_tools: true };
  if (typeof optionsOrConfirm === 'boolean') {
    body['install_tools'] = optionsOrConfirm;
  } else if (optionsOrConfirm && typeof optionsOrConfirm === 'object') {
    if (typeof optionsOrConfirm.install_tools === 'boolean') body['install_tools'] = optionsOrConfirm.install_tools;
    if (optionsOrConfirm.conflict_policy) body['conflict_policy'] = optionsOrConfirm.conflict_policy;
    if (optionsOrConfirm.override_workflow_id && optionsOrConfirm.override_workflow_id.trim()) {
      body['override_workflow_id'] = optionsOrConfirm.override_workflow_id.trim();
    }
    if (typeof optionsOrConfirm.dry_run === 'boolean') body['dry_run'] = optionsOrConfirm.dry_run;
  }
  return body;
}

export function extractStageStatusMap(stages?: Record<string, { nodeId?: string; status?: string } | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, st] of Object.entries(stages ?? {})) {
    out[(st && typeof st.nodeId === 'string' && st.nodeId) || k] = st?.status || 'pending';
  }
  return out;
}

export function workflowDefinitionFromVersionRes(res: unknown): WorkflowDefinitionDoc | null {
  if (!res || typeof res !== 'object') return null;
  const root = res as Record<string, unknown>;
  const inner = root['version'] && typeof root['version'] === 'object' ? (root['version'] as Record<string, unknown>) : undefined;
  const candidate = inner && inner['definition'] ? inner['definition'] : root['definition'];
  if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
    return candidate as WorkflowDefinitionDoc;
  }
  return null;
}

export function renameSchemaField(
  fields: Record<string, { type?: string; required?: boolean; description?: string }>,
  oldName: string,
  newName: string,
): Record<string, { type?: string; required?: boolean; description?: string }> {
  const clean = newName.trim();
  if (!clean || clean === oldName || clean in fields) return fields;
  const out: Record<string, { type?: string; required?: boolean; description?: string }> = {};
  for (const [k, v] of Object.entries(fields)) out[k === oldName ? clean : k] = v;
  return out;
}

export function stageEntries(
  run: { stages?: Record<string, { nodeId?: string; status: string } | undefined> } | null | undefined,
  nodeOrder?: string[],
): Array<{ stageId: string; nodeId: string; status: string; data: Record<string, unknown> }> {
  const list = Object.entries(run?.stages ?? {}).map(([key, st]) => {
    const data = { ...(st ?? { status: 'pending' }) } as Record<string, unknown>;
    const id = typeof data['nodeId'] === 'string' && data['nodeId'] ? data['nodeId'] : key;
    return { stageId: id, nodeId: id, status: String(data['status'] ?? 'pending'), data };
  });
  if (nodeOrder && nodeOrder.length > 0) {
    const rank = new Map(nodeOrder.map((id, idx) => [id, idx]));
    list.sort((a, b) => (rank.get(a.stageId) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.stageId) ?? Number.MAX_SAFE_INTEGER));
  }
  return list;
}

export function buildStageApprovalPayload(input: {
  status: 'approved' | 'rejected';
  note: string;
  decisionsText: string;
  inputOverridesText: string;
  redoStages: string[];
}): {
  ok: true;
  status: 'approved' | 'rejected';
  note: string;
  decisions?: Record<string, unknown>;
  inputOverrides?: Record<string, unknown>;
  redoStages?: string[];
} | { ok: false; error: string } {
  const dec = parseJsonText(input.decisionsText);
  if (!dec.ok) return { ok: false, error: `decisions JSON 错误: ${dec.error}` };
  if (dec.value !== undefined && (!dec.value || typeof dec.value !== 'object' || Array.isArray(dec.value))) {
    return { ok: false, error: 'decisions 必须是 JSON 对象（{}）' };
  }
  const ov = parseJsonText(input.inputOverridesText);
  if (!ov.ok) return { ok: false, error: `input_overrides JSON 错误: ${ov.error}` };
  if (ov.value !== undefined && (!ov.value || typeof ov.value !== 'object' || Array.isArray(ov.value))) {
    return { ok: false, error: 'input_overrides 必须是 JSON 对象（{}）' };
  }
  const redo = Array.from(new Set(input.redoStages.map((s) => s.trim()).filter(Boolean)));
  return {
    ok: true,
    status: input.status,
    note: input.note,
    ...(dec.value ? { decisions: dec.value as Record<string, unknown> } : {}),
    ...(ov.value ? { inputOverrides: ov.value as Record<string, unknown> } : {}),
    ...(redo.length > 0 ? { redoStages: redo } : {}),
  };
}

export function studioJsonParse(text: string): { ok: true; doc: WorkflowDefinitionDoc } | { ok: false; error: string } {
  const parsed = parseJsonText<Record<string, unknown>>(text);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  if (!parsed.value || typeof parsed.value !== 'object' || !Array.isArray(parsed.value['nodes'])) {
    return { ok: false, error: 'JSON 必须包含 nodes 数组的工作流定义对象' };
  }
  const base = makeEmptyWorkflowDoc();
  const raw = parsed.value;
  const nodes = (raw['nodes'] as Array<Record<string, unknown>>).map((n) => ({
    dependsOn: [],
    ...n,
  })) as unknown as WorkflowNodeDef[];
  return {
    ok: true,
    doc: {
      ...base,
      ...raw,
      inputSchema: { fields: {}, ...((raw['inputSchema'] as Record<string, unknown>) ?? {}) },
      nodes,
    } as WorkflowDefinitionDoc,
  };
}

export function studioJsonSerialize(doc: WorkflowDefinitionDoc): string {
  return JSON.stringify(doc, null, 2);
}

export function collectRecordTables(data: unknown): Array<{ title: string; rows: Array<Record<string, string>> }> {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return [];
  const out: Array<{ title: string; rows: Array<Record<string, string>> }> = [];
  for (const [key, val] of Object.entries(data as Record<string, unknown>)) {
    if (!Array.isArray(val) || val.length === 0 || typeof val[0] !== 'object' || val[0] === null) continue;
    const cols: string[] = [];
    for (const item of val.slice(0, 10)) {
      if (!item || typeof item !== 'object') continue;
      for (const k of Object.keys(item as Record<string, unknown>)) if (!cols.includes(k)) cols.push(k);
      if (cols.length >= 8) break;
    }
    const useCols = cols.slice(0, 6);
    const rows = val.slice(0, 50).map((item) => {
      const row: Record<string, string> = {};
      const rec = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      for (const c of useCols) {
        const v = rec[c];
        if (v === null || v === undefined) row[c] = '';
        else if (typeof v === 'object') {
          const s = JSON.stringify(v);
          row[c] = s.length > 120 ? `${s.slice(0, 120)}…` : s;
        } else row[c] = String(v);
      }
      return row;
    });
    out.push({ title: key, rows });
  }
  return out;
}
