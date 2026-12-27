import type { IncidentDetailView, MetricSampleView, NodeSummary, StoredMetricSampleView } from '../../lib/api';

export const NODE_TRUST_ZONES = ['private_lan', 'public_cloud'];
export const UPGRADE_SCOPES = ['nodes', 'hub', 'all'];
export const CAPABILITY_OPERATORS = [
  'exists',
  'equals',
  'not_equals',
  'greater_than_or_equal',
  'less_than_or_equal',
  'contains',
  'includes',
];
export const EVIDENCE_STATES = ['declared', 'probed', 'verified'];
export const INCIDENT_STATUSES = ['open', 'acknowledged', 'resolved'];
export const INCIDENT_CATEGORIES = [
  'task', 'agent', 'workflow', 'worker', 'node', 'backend',
  'artifact', 'policy', 'security', 'system', 'approval', 'review',
];
export const INCIDENT_SEVERITIES = ['debug', 'info', 'warning', 'error', 'critical'];
export const ASSET_KINDS = [
  'request_file', 'result_file', 'event_log', 'worker_log',
  'artifact', 'output_mirror', 'conversation',
];

type Result<T> = { ok: true } & T | { ok: false; error: string };

function pairsToQuery(pairs: Array<[string, string]>): string {
  return pairs.length ? '?' + pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&') : '';
}

export interface NodeFormState {
  id: string;
  title: string;
  url: string;
  enabled: boolean;
  trustZone: string;
  priority: number | '';
  readonlyOnly: boolean;
  allowPrivateHttp: 'keep' | 'yes' | 'no';
  defaultWorkspace: string;
  timeoutSeconds: number | '';
  description: string;
  tagsText: string;
  token: string;
}

export function nodeToFormState(n?: Partial<NodeSummary> | null): NodeFormState {
  return {
    id: n?.id ?? '',
    title: n?.title ?? '',
    url: n?.url ?? '',
    enabled: n?.enabled !== false,
    trustZone: n?.trust_zone === 'public_cloud' ? 'public_cloud' : 'private_lan',
    priority: typeof n?.priority === 'number' ? n.priority : 0,
    readonlyOnly: n?.readonly_only === true,
    allowPrivateHttp:
      n && typeof n.allow_private_http === 'boolean' ? (n.allow_private_http ? 'yes' : 'no') : n ? 'keep' : 'no',
    defaultWorkspace: n?.default_workspace ?? '',
    timeoutSeconds: typeof n?.timeout_seconds === 'number' ? n.timeout_seconds : '',
    description: n?.description ?? '',
    tagsText: (n?.tags ?? []).join(', '),
    token: '',
  };
}

export function buildNodeSaveBody(s: NodeFormState, isEdit: boolean): Result<{ body: Record<string, unknown> }> {
  const id = s.id.trim();
  if (!/^[a-z][a-z0-9_-]{0,47}$/.test(id) || id === 'local' || id === 'auto') {
    return { ok: false, error: "节点 ID 需匹配 [a-z][a-z0-9_-]{0,47} 且不能为 'local' 或 'auto'" };
  }
  const url = s.url.trim();
  if (!/^https?:\/\/\S+$/i.test(url)) return { ok: false, error: '请填写合法的 http(s):// 节点 URL' };
  if (!NODE_TRUST_ZONES.includes(s.trustZone)) return { ok: false, error: `无效的 trust_zone: ${s.trustZone}` };
  const priority = s.priority === '' ? 0 : Number(s.priority);
  if (!Number.isInteger(priority) || priority < -100 || priority > 100) return { ok: false, error: 'priority 需为 -100 到 100 的整数' };
  if (s.timeoutSeconds !== '') {
    const t = Number(s.timeoutSeconds);
    if (!Number.isInteger(t) || t < 5 || t > 3600) return { ok: false, error: 'timeout_seconds 需为 5–3600 的整数（或留空保持原值）' };
  }

  const body: Record<string, unknown> = {
    title: s.title.trim() || id,
    enabled: Boolean(s.enabled),
    url,
    trust_zone: s.trustZone,
    readonly_only: Boolean(s.readonlyOnly),
    priority,
    tags: s.tagsText.split(',').map((x) => x.trim()).filter(Boolean),
  };
  void isEdit;
  if (s.token.trim()) body['token'] = s.token.trim();
  if (s.allowPrivateHttp === 'yes') body['allow_private_http'] = true;
  else if (s.allowPrivateHttp === 'no') body['allow_private_http'] = false;
  if (s.defaultWorkspace.trim()) body['default_workspace'] = s.defaultWorkspace.trim();
  if (s.timeoutSeconds !== '') body['timeout_seconds'] = Number(s.timeoutSeconds);
  if (s.description.trim()) body['description'] = s.description.trim();
  return { ok: true, body };
}

export function buildGatewayServeCommand(gw: {
  node_id?: string | null;
  allowed_workspaces?: string[] | null;
  public_url?: string | null;
}): string {
  return 'kdk serve --port 8790 --node-id ' + (gw.node_id || 'local') +
    ' --allow-workspace "' + (gw.allowed_workspaces ?? []).join(',') + '"' +
    (gw.public_url ? ' --public-url ' + gw.public_url : '');
}

export function buildPairBody(readOnly: boolean, ttlSeconds?: number | ''): Result<{ body: Record<string, unknown> }> {
  const body: Record<string, unknown> = { read_only: Boolean(readOnly) };
  if (ttlSeconds !== undefined && ttlSeconds !== '') {
    const n = Number(ttlSeconds);
    if (!Number.isInteger(n) || n < 5 || n > 86400) return { ok: false, error: 'ttl_seconds 需为 5–86400 的整数' };
    body['ttl_seconds'] = n;
  }
  return { ok: true, body };
}

export function buildClientCreateBody(name: string, readOnly: boolean): { name: string; read_only: boolean } {
  return { name: name.trim() || 'gemini-web', read_only: Boolean(readOnly) };
}

export function buildUpgradeBody(f: {
  scope: string;
  targetTag?: string;
  targetNodes?: string[];
  force?: boolean;
  dryRun: boolean;
  confirm?: boolean;
  restartHubServices?: boolean;
  continueOnNodeFailure?: boolean;
}): Result<{ body: Record<string, unknown> }> {
  if (!UPGRADE_SCOPES.includes(f.scope)) return { ok: false, error: `无效的升级范围 scope: ${f.scope}（仅支持 nodes / hub / all）` };
  const body: Record<string, unknown> = {
    scope: f.scope,
    dry_run: Boolean(f.dryRun),
    force: Boolean(f.force),
  };
  if (f.targetTag?.trim()) body['target_tag'] = f.targetTag.trim();
  const tn = (f.targetNodes ?? []).map((x) => x.trim()).filter(Boolean);
  if (tn.length) body['target_nodes'] = Array.from(new Set(tn));
  if (f.dryRun) return { ok: true, body };
  if (f.confirm !== true) return { ok: false, error: '真实升级需先在确认对话框中确认' };
  body['confirm'] = true;
  body['restart_hub_services'] = f.restartHubServices !== false;
  body['continue_on_node_failure'] = f.continueOnNodeFailure === true;
  return { ok: true, body };
}

type ValueType = 'string' | 'number' | 'boolean' | 'string_list';
const ID_SEG = '[a-z0-9][a-z0-9_-]{0,63}';
const KEY_META_PATTERNS: Array<{ pattern: RegExp; valueType: ValueType; unit: string }> = [
  { pattern: /^platform\.os$/, valueType: 'string', unit: 'none' },
  { pattern: /^platform\.release$/, valueType: 'string', unit: 'none' },
  { pattern: /^platform\.architecture$/, valueType: 'string', unit: 'none' },
  { pattern: /^node\.locality$/, valueType: 'string', unit: 'none' },
  { pattern: /^node\.trust_zone$/, valueType: 'string', unit: 'none' },
  { pattern: /^cpu\.model$/, valueType: 'string', unit: 'none' },
  { pattern: /^cpu\.logical_cores$/, valueType: 'number', unit: 'cores' },
  { pattern: /^cpu\.load_average_(?:1m|5m|15m)(?:_per_core)?$/, valueType: 'number', unit: 'load_average' },
  { pattern: /^memory\.total_bytes$/, valueType: 'number', unit: 'bytes' },
  { pattern: /^memory\.(?:available|free|used)_bytes$/, valueType: 'number', unit: 'bytes' },
  { pattern: /^memory\.used_percent$/, valueType: 'number', unit: 'percent' },
  { pattern: /^gpu\.present$/, valueType: 'boolean', unit: 'none' },
  { pattern: new RegExp(`^gpu\\.vendor\\.${ID_SEG}\\.supported$`), valueType: 'boolean', unit: 'none' },
  { pattern: new RegExp(`^gpu\\.device\\.${ID_SEG}\\.(?:vendor|name)$`), valueType: 'string', unit: 'none' },
  { pattern: new RegExp(`^gpu\\.device\\.${ID_SEG}\\.memory_total_bytes$`), valueType: 'number', unit: 'bytes' },
  { pattern: new RegExp(`^gpu\\.device\\.${ID_SEG}\\.memory_available_bytes$`), valueType: 'number', unit: 'bytes' },
  { pattern: new RegExp(`^gpu\\.device\\.${ID_SEG}\\.utilization_percent$`), valueType: 'number', unit: 'percent' },
  { pattern: /^accelerator\.apis\.available$/, valueType: 'string_list', unit: 'none' },
  { pattern: new RegExp(`^accelerator\\.api\\.${ID_SEG}\\.available$`), valueType: 'boolean', unit: 'none' },
  { pattern: new RegExp(`^accelerator\\.api\\.${ID_SEG}\\.version$`), valueType: 'string', unit: 'none' },
  { pattern: new RegExp(`^runtime\\.${ID_SEG}\\.version$`), valueType: 'string', unit: 'none' },
  { pattern: new RegExp(`^runtime\\.${ID_SEG}\\.available$`), valueType: 'boolean', unit: 'none' },
  { pattern: /^backend\.summary\.active_health$/, valueType: 'string', unit: 'none' },
  { pattern: /^backend\.summary\.ready_count$/, valueType: 'number', unit: 'count' },
  { pattern: new RegExp(`^backend\\.${ID_SEG}\\.declared$`), valueType: 'boolean', unit: 'none' },
  { pattern: new RegExp(`^backend\\.${ID_SEG}\\.health$`), valueType: 'string', unit: 'none' },
  { pattern: new RegExp(`^backend\\.${ID_SEG}\\.latency_ms$`), valueType: 'number', unit: 'milliseconds' },
  { pattern: new RegExp(`^model\\.${ID_SEG}\\.declared$`), valueType: 'boolean', unit: 'none' },
  { pattern: new RegExp(`^model\\.${ID_SEG}\\.available$`), valueType: 'boolean', unit: 'none' },
  { pattern: new RegExp(`^worker\\.adapter\\.${ID_SEG}\\.available$`), valueType: 'boolean', unit: 'none' },
  { pattern: new RegExp(`^worker\\.adapter\\.${ID_SEG}\\.state$`), valueType: 'string', unit: 'none' },
  { pattern: new RegExp(`^worker\\.external\\.${ID_SEG}\\.available$`), valueType: 'boolean', unit: 'none' },
  { pattern: new RegExp(`^worker\\.external\\.${ID_SEG}\\.state$`), valueType: 'string', unit: 'none' },
  { pattern: new RegExp(`^worker\\.external\\.${ID_SEG}\\.network_policy$`), valueType: 'string', unit: 'none' },
  { pattern: new RegExp(`^worker\\.external\\.${ID_SEG}\\.inference_mode$`), valueType: 'string', unit: 'none' },
  { pattern: new RegExp(`^worker\\.external\\.${ID_SEG}\\.execution_verification$`), valueType: 'string', unit: 'none' },
  { pattern: new RegExp(`^worker\\.role\\.${ID_SEG}\\.enabled$`), valueType: 'boolean', unit: 'none' },
  { pattern: new RegExp(`^worker\\.role\\.${ID_SEG}\\.readiness$`), valueType: 'string', unit: 'none' },
  { pattern: new RegExp(`^worker\\.role\\.${ID_SEG}\\.allowed_workers$`), valueType: 'string_list', unit: 'none' },
  { pattern: new RegExp(`^worker\\.role\\.${ID_SEG}\\.default_worker$`), valueType: 'string', unit: 'none' },
  { pattern: new RegExp(`^worker\\.role\\.${ID_SEG}\\.ready_workers$`), valueType: 'string_list', unit: 'none' },
  { pattern: /^worker\.slots\.(?:model|tool)\.(?:active|limit)$/, valueType: 'number', unit: 'count' },
  { pattern: /^worker\.queue\.(?:depth|limit)$/, valueType: 'number', unit: 'count' },
  { pattern: new RegExp(`^tool\\.${ID_SEG}\\.available$`), valueType: 'boolean', unit: 'none' },
  { pattern: new RegExp(`^tool\\.${ID_SEG}\\.version$`), valueType: 'string', unit: 'none' },
  { pattern: new RegExp(`^tool\\.${ID_SEG}\\.capabilities$`), valueType: 'string_list', unit: 'none' },
  { pattern: new RegExp(`^binary\\.${ID_SEG}\\.available$`), valueType: 'boolean', unit: 'none' },
  { pattern: new RegExp(`^binary\\.${ID_SEG}\\.version$`), valueType: 'string', unit: 'none' },
  { pattern: new RegExp(`^tool\\.custom\\.${ID_SEG}\\.available$`), valueType: 'boolean', unit: 'none' },
  { pattern: new RegExp(`^tool\\.custom\\.${ID_SEG}\\.sha256$`), valueType: 'string', unit: 'none' },
  { pattern: new RegExp(`^runtime\\.python_env\\.${ID_SEG}\\.ready$`), valueType: 'boolean', unit: 'none' },
  { pattern: /^font\.cjk\.available$/, valueType: 'boolean', unit: 'none' },
  { pattern: /^network\.egress\.internet$/, valueType: 'boolean', unit: 'none' },
  { pattern: /^storage\.total_bytes$/, valueType: 'number', unit: 'bytes' },
  { pattern: /^storage\.available_bytes$/, valueType: 'number', unit: 'bytes' },
  { pattern: /^storage\.used_percent$/, valueType: 'number', unit: 'percent' },
  { pattern: /^storage\.pressure_level$/, valueType: 'string', unit: 'none' },
  { pattern: /^network\.policy$/, valueType: 'string', unit: 'none' },
  { pattern: /^network\.private_access$/, valueType: 'boolean', unit: 'none' },
  { pattern: /^network\.reachable$/, valueType: 'boolean', unit: 'none' },
  { pattern: /^system\.temperature_celsius$/, valueType: 'number', unit: 'celsius' },
  { pattern: /^system\.pressure_level$/, valueType: 'string', unit: 'none' },
];

export function resolveCapabilityKeyMeta(key: string): { valueType: ValueType; unit: string } | null {
  for (const entry of KEY_META_PATTERNS) {
    if (entry.pattern.test(key)) return { valueType: entry.valueType, unit: entry.unit };
  }
  return null;
}

export function buildCapabilityMatchBody(f: {
  key: string;
  operator: string;
  valueText?: string;
  minimumEvidenceState?: string;
  limit?: number | '';
  weight?: number | '';
}): Result<{ body: { requirement_set: Record<string, unknown>; limit: number } }> {
  const key = f.key.trim();
  const meta = resolveCapabilityKeyMeta(key);
  if (!meta) return { ok: false, error: `未知的能力键名 '${key}'（如 node.trust_zone、gpu.present、worker.slots.model.limit）` };
  if (!CAPABILITY_OPERATORS.includes(f.operator)) {
    return { ok: false, error: `无效 operator '${f.operator}'（请使用 equals / not_equals / greater_than_or_equal 等完整枚举）` };
  }
  const evState = f.minimumEvidenceState?.trim() || 'declared';
  if (!EVIDENCE_STATES.includes(evState)) return { ok: false, error: `无效 minimumEvidenceState: ${evState}` };
  let limit = 25;
  if (f.limit !== undefined && f.limit !== '') {
    const l = Number(f.limit);
    if (!Number.isSafeInteger(l) || l < 1 || l > 25) return { ok: false, error: 'limit 需为 1–25 的整数' };
    limit = l;
  }

  const cond: Record<string, unknown> = {
    key,
    operator: f.operator,
    unit: meta.unit,
    minimumEvidenceState: evState,
  };

  if (f.operator !== 'exists') {
    const raw = (f.valueText ?? '').trim();
    if (!raw) return { ok: false, error: `运算符 ${f.operator} 需要填写期望值` };
    if (f.operator === 'includes') {
      if (meta.valueType !== 'string_list') return { ok: false, error: 'includes 运算符仅适用于 string_list 类型的能力键' };
      cond['value'] = raw;
    } else if (f.operator === 'contains') {
      if (meta.valueType !== 'string') return { ok: false, error: 'contains 运算符仅适用于 string 类型的能力键' };
      cond['value'] = raw;
    } else if (f.operator === 'greater_than_or_equal' || f.operator === 'less_than_or_equal') {
      if (meta.valueType !== 'number') return { ok: false, error: `${f.operator} 仅适用于 number 类型的能力键` };
      const n = Number(raw);
      if (!Number.isFinite(n)) return { ok: false, error: '期望值需为有限数字' };
      cond['value'] = n;
    } else {
      if (meta.valueType === 'string') cond['value'] = raw;
      else if (meta.valueType === 'number') {
        const n = Number(raw);
        if (!Number.isFinite(n)) return { ok: false, error: `能力键 '${key}' 的期望值需为数字` };
        cond['value'] = n;
      } else if (meta.valueType === 'boolean') {
        if (raw !== 'true' && raw !== 'false') return { ok: false, error: `能力键 '${key}' 为布尔类型，期望值只能填 true 或 false` };
        cond['value'] = raw === 'true';
      } else {
        const arr = raw.split(',').map((s) => s.trim()).filter(Boolean);
        if (!arr.length) return { ok: false, error: '列表期望值不能为空' };
        cond['value'] = arr;
      }
    }
  }

  const hard: Array<Record<string, unknown>> = [];
  const soft: Array<Record<string, unknown>> = [];
  if (f.weight !== undefined && f.weight !== '') {
    const w = Number(f.weight);
    if (!Number.isSafeInteger(w) || w < 1 || w > 100) return { ok: false, error: '软偏好 weight 需为 1–100 的整数' };
    cond['weight'] = w;
    soft.push(cond);
  } else {
    hard.push(cond);
  }

  return { ok: true, body: { requirement_set: { schemaVersion: 1, hardRequirements: hard, softPreferences: soft }, limit } };
}

export function buildIncidentsQuery(f: {
  status?: string;
  category?: string;
  severity?: string;
  resourceId?: string;
  afterId?: number | string;
  limit?: number | '';
}): Result<{ query: string }> {
  const pairs: Array<[string, string]> = [];
  const st = (f.status ?? '').trim();
  if (st && st !== 'all') {
    if (!INCIDENT_STATUSES.includes(st)) return { ok: false, error: `无效的 incident status: ${st}` };
    pairs.push(['status', st]);
  }
  const cat = (f.category ?? '').trim();
  if (cat && cat !== 'all') {
    if (!INCIDENT_CATEGORIES.includes(cat)) return { ok: false, error: `无效的 incident category: ${cat}` };
    pairs.push(['category', cat]);
  }
  const sev = (f.severity ?? '').trim();
  if (sev && sev !== 'all') {
    if (!INCIDENT_SEVERITIES.includes(sev)) return { ok: false, error: `无效的 incident severity: ${sev}` };
    pairs.push(['severity', sev]);
  }
  if (f.resourceId?.trim()) pairs.push(['resource_id', f.resourceId.trim()]);
  if (f.afterId !== undefined && f.afterId !== '') {
    const aid = Number(f.afterId);
    if (!Number.isSafeInteger(aid) || aid < 0) return { ok: false, error: 'after_id 需为非负整数' };
    if (aid > 0) pairs.push(['after_id', String(aid)]);
  }
  let limit = 100;
  if (f.limit !== undefined && f.limit !== '') {
    const l = Number(f.limit);
    if (!Number.isInteger(l) || l < 1 || l > 500) return { ok: false, error: 'limit 需为 1–500 的整数' };
    limit = l;
  }
  pairs.push(['limit', String(limit)]);
  return { ok: true, query: pairsToQuery(pairs) };
}

export function unwrapIncidentPayload(raw: unknown): { id: number; incident: Record<string, unknown> } {
  const outer = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const nestedRaw = outer['incident'];
  const nested = nestedRaw !== null && typeof nestedRaw === 'object' && !Array.isArray(nestedRaw)
    ? (nestedRaw as Record<string, unknown>)
    : null;
  if (nested) {
    return { id: Number(outer['id'] ?? nested['id'] ?? 0), incident: nested };
  }
  return { id: Number(outer['id'] ?? 0), incident: outer };
}

export function normalizeIncidentsPage(payload: unknown): { items: IncidentDetailView[]; nextAfterId: number; hasMore: boolean } {
  const root = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>) : {};
  const rawItems = Array.isArray(root['items']) ? root['items'] : [];
  const items: IncidentDetailView[] = rawItems.map((entry) => {
    const { id, incident: inc } = unwrapIncidentPayload(entry);
    const ev = Array.isArray(inc['evidence']) ? (inc['evidence'] as IncidentDetailView['evidence']) : [];
    return {
      id: Number(inc['id'] ?? id),
      titleCode: String(inc['titleCode'] ?? ''),
      category: String(inc['category'] ?? ''),
      severity: String(inc['severity'] ?? ''),
      status: String(inc['status'] ?? ''),
      resource: inc['resource'] as IncidentDetailView['resource'],
      ...(inc['nodeId'] !== undefined ? { nodeId: String(inc['nodeId']) } : {}),
      ...(inc['runId'] !== undefined ? { runId: String(inc['runId']) } : {}),
      ...(inc['traceId'] !== undefined ? { traceId: String(inc['traceId']) } : {}),
      ...(inc['correlationId'] !== undefined ? { correlationId: String(inc['correlationId']) } : {}),
      ...(inc['firstSeenAt'] !== undefined ? { firstSeenAt: String(inc['firstSeenAt']) } : {}),
      ...(inc['lastSeenAt'] !== undefined ? { lastSeenAt: String(inc['lastSeenAt']) } : {}),
      ...(inc['occurrenceCount'] !== undefined ? { occurrenceCount: Number(inc['occurrenceCount']) } : {}),
      ...(inc['acknowledgedAt'] !== undefined ? { acknowledgedAt: String(inc['acknowledgedAt']) } : {}),
      ...(inc['resolvedAt'] !== undefined ? { resolvedAt: String(inc['resolvedAt']) } : {}),
      ...(inc['resolvedBy'] !== undefined ? { resolvedBy: String(inc['resolvedBy']) } : {}),
      ...(inc['resolutionCode'] !== undefined ? { resolutionCode: String(inc['resolutionCode']) } : {}),
      evidence: Array.isArray(ev) ? ev : [],
    };
  });
  const nextAfterId = typeof root['nextAfterId'] === 'number'
    ? root['nextAfterId']
    : (items.length ? items[items.length - 1]!.id : 0);
  return { items, nextAfterId, hasMore: root['hasMore'] === true };
}

export function unwrapMetricSample(row: StoredMetricSampleView | MetricSampleView): MetricSampleView | null {
  if (!row || typeof row !== 'object') return null;
  const nested = (row as StoredMetricSampleView).sample;
  if (nested && typeof nested === 'object') return nested;
  const flat = row as MetricSampleView;
  if (typeof flat.name === 'string' && flat.subject) return flat;
  return null;
}

export function metricFreshness(sample: MetricSampleView, nowMs: number): 'fresh' | 'stale' | 'unknown' {
  const ts = Date.parse(sample.sampledAt);
  if (!Number.isFinite(ts) || !Number.isFinite(sample.freshnessTtlMs) || !(Number(sample.freshnessTtlMs) > 0)) {
    return 'unknown';
  }
  return nowMs - ts <= Number(sample.freshnessTtlMs) ? 'fresh' : 'stale';
}

export function formatMetricValue(sample: Pick<MetricSampleView, 'value' | 'unit'>): string {
  const value = Number(sample.value);
  if (!Number.isFinite(value)) return '—';
  if (sample.unit === 'bytes') {
    const abs = Math.abs(value);
    if (abs >= 1073741824) return (value / 1073741824).toFixed(2) + ' GiB';
    if (abs >= 1048576) return (value / 1048576).toFixed(2) + ' MiB';
    if (abs >= 1024) return (value / 1024).toFixed(1) + ' KiB';
    return `${value} B`;
  }
  if (sample.unit === 'percent') return value.toFixed(1) + '%';
  return value.toLocaleString() + (sample.unit && sample.unit !== 'none' ? ' ' + sample.unit : '');
}

export function buildSparklinePoints(values: number[], width = 720, height = 190, pad = 24): string {
  const clean = values.filter((v) => Number.isFinite(v));
  if (clean.length === 0) return '';
  let min = Math.min(...clean);
  let max = Math.max(...clean);
  if (min === max) { min -= 1; max += 1; }
  const n = clean.length;
  const innerW = Math.max(1, width - 2 * pad);
  const innerH = Math.max(1, height - 2 * pad);
  return clean.map((v, i) => {
    const x = n === 1 ? pad + innerW / 2 : pad + (i * innerW) / (n - 1);
    const y = pad + ((max - v) / (max - min)) * innerH;
    const cx = Math.min(width - pad, Math.max(pad, x));
    const cy = Math.min(height - pad, Math.max(pad, y));
    return `${cx.toFixed(1)},${cy.toFixed(1)}`;
  }).join(' ');
}

export function groupMetricSeries(
  rows: unknown[],
  selectedName?: string,
): Array<{ subjectKey: string; samples: MetricSampleView[] }> {
  const bySubject = new Map<string, MetricSampleView[]>();
  for (const r of rows) {
    const s = unwrapMetricSample(r as StoredMetricSampleView);
    if (!s) continue;
    if (selectedName && selectedName !== 'all' && s.name !== selectedName) continue;
    const key = `${s.subject?.kind ?? '?'}:${s.subject?.id ?? '?'}`;
    const arr = bySubject.get(key) ?? [];
    arr.push(s);
    bySubject.set(key, arr);
  }
  const out: Array<{ subjectKey: string; samples: MetricSampleView[] }> = [];
  for (const [subjectKey, samples] of bySubject.entries()) {
    samples.sort((a, b) => Date.parse(a.sampledAt) - Date.parse(b.sampledAt));
    out.push({ subjectKey, samples: samples.slice(-40) });
  }
  return out.sort((a, b) => a.subjectKey.localeCompare(b.subjectKey));
}

export function buildMetricsQuery(f: {
  name?: string;
  subjectKind?: string;
  subjectId?: string;
  since?: string;
  until?: string;
  limit?: number | '';
  afterId?: number | '';
}): Result<{ query: string }> {
  const pairs: Array<[string, string]> = [];
  if (f.name?.trim()) pairs.push(['name', f.name.trim()]);
  if (f.subjectKind?.trim()) pairs.push(['subject_kind', f.subjectKind.trim()]);
  if (f.subjectId?.trim()) pairs.push(['subject_id', f.subjectId.trim()]);
  for (const [k, v] of [['since', f.since], ['until', f.until]] as const) {
    if (v?.trim()) {
      const ms = Date.parse(v.trim());
      if (!Number.isFinite(ms)) return { ok: false, error: `${k} 需为可解析的日期时间` };
      pairs.push([k, new Date(ms).toISOString()]);
    }
  }
  if (f.afterId !== undefined && f.afterId !== '') {
    const a = Number(f.afterId);
    if (!Number.isSafeInteger(a) || a < 0) return { ok: false, error: 'after_id 需为非负整数' };
    pairs.push(['after_id', String(a)]);
  }
  if (f.limit !== undefined && f.limit !== '') {
    const l = Number(f.limit);
    if (!Number.isInteger(l) || l < 1 || l > 5000) return { ok: false, error: 'limit 需为 1–5000 的整数' };
    pairs.push(['limit', String(l)]);
  }
  return { ok: true, query: pairsToQuery(pairs) };
}

export function buildStorageGrowthQuery(days?: number | '', horizonDays?: number | ''): Result<{ query: string }> {
  const pairs: Array<[string, string]> = [];
  if (days !== undefined && days !== '') {
    if (!Number.isInteger(Number(days)) || Number(days) < 1 || Number(days) > 365) return { ok: false, error: 'days 需为 1–365 的整数' };
    pairs.push(['days', String(days)]);
  }
  if (horizonDays !== undefined && horizonDays !== '') {
    if (!Number.isInteger(Number(horizonDays)) || Number(horizonDays) < 1 || Number(horizonDays) > 365) return { ok: false, error: 'horizonDays 需为 1–365 的整数' };
    pairs.push(['horizonDays', String(horizonDays)]);
  }
  return { ok: true, query: pairsToQuery(pairs) };
}

export function buildAssetsQuery(f: {
  kind?: string;
  runId?: string;
  limit?: number | '';
  offset?: number | '';
}): Result<{ query: string }> {
  const kind = (f.kind ?? '').trim();
  if (kind && !ASSET_KINDS.includes(kind)) return { ok: false, error: `无效资产类型 kind: ${kind}` };
  let limit = 250;
  if (f.limit !== undefined && f.limit !== '') {
    const l = Number(f.limit);
    if (!Number.isInteger(l) || l < 1 || l > 1000) return { ok: false, error: 'limit 需为 1–1000 的整数' };
    limit = l;
  }
  let offset = 0;
  if (f.offset !== undefined && f.offset !== '') {
    const o = Number(f.offset);
    if (!Number.isInteger(o) || o < 0) return { ok: false, error: 'offset 需为非负整数' };
    offset = o;
  }
  const pairs: Array<[string, string]> = [];
  if (kind) pairs.push(['kind', kind]);
  if (f.runId?.trim()) pairs.push(['runId', f.runId.trim()]);
  pairs.push(['limit', String(limit)], ['offset', String(offset)]);
  return { ok: true, query: pairsToQuery(pairs) };
}

export function buildDuplicatesQuery(f: { limit?: number | ''; runId?: string }): Result<{ query: string }> {
  let limit = 100;
  if (f.limit !== undefined && f.limit !== '') {
    const l = Number(f.limit);
    if (!Number.isInteger(l) || l < 1 || l > 500) return { ok: false, error: '重复审计 limit 需为 1–500 的整数' };
    limit = l;
  }
  const pairs: Array<[string, string]> = [];
  if (f.runId?.trim()) pairs.push(['runId', f.runId.trim()]);
  pairs.push(['limit', String(limit)]);
  return { ok: true, query: pairsToQuery(pairs) };
}

export function readFleetSummaryCounts(summary: Record<string, unknown>): { total: string; online: string; offline: string; openCircuits: string } {
  const val = (primary: string, fallback: string): string => {
    const v = summary[primary] ?? summary[fallback];
    return v !== undefined && v !== null ? String(v) : '—';
  };
  return {
    total: val('total_nodes', 'total'),
    online: val('online_nodes', 'online'),
    offline: val('offline_nodes', 'offline'),
    openCircuits: summary['open_circuits'] !== undefined && summary['open_circuits'] !== null ? String(summary['open_circuits']) : '—',
  };
}
