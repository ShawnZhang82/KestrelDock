import type { WorkerSummary } from '../../../lib/api';

export const WORKER_ID_RE = /^[a-z][a-z0-9_-]{0,47}$/;

export type WorkerInferenceModeChoice = '' | 'kdk_backend' | 'local_backend' | 'self_managed_cloud' | 'unclassified_legacy';

export interface WorkerFormState {
  id: string;
  title: string;
  description: string;
  command: string;
  argsText: string;
  enabled: boolean;
  protocol: 'cli' | 'acp';
  promptMode: 'arg' | 'stdin';
  outputMode: 'text' | 'claude_json' | 'codex_jsonl';
  inferenceMode: WorkerInferenceModeChoice;
  backend: string;
  modelId: string;
  useNodeBackendProxy: boolean;
  networkPolicy: 'local_only' | 'allow_egress';
  useOsSandbox: boolean;
  fallbackToBuiltin: boolean;
  fallbackOnError: boolean;
  timeoutSeconds: number | '';
  envText: string;
  acpArgsText: string;
  acpTimeoutMs: number | '';
  envAnyText: string;
  filesAnyText: string;
  statusCommandText: string;
  cacheTtlMs: number | '';
  authHint: string;
}

function kvText(obj: Record<string, string> | undefined): string {
  if (!obj) return '';
  return Object.entries(obj).map(([k, v]) => `${k}=${v}`).join('\n');
}

function strArray(v: unknown): string[] {
  return Array.isArray(v) ? v.map((x) => String(x)) : [];
}

function parseInferenceChoice(v: unknown): WorkerInferenceModeChoice {
  if (v === 'kdk_backend' || v === 'local_backend' || v === 'self_managed_cloud' || v === 'unclassified_legacy') return v;
  return '';
}

export function workerToFormState(
  existing?: Partial<WorkerSummary> | null,
  presetConfig?: Record<string, unknown> | null,
): WorkerFormState {
  const ac = (existing?.auth_check ?? (presetConfig?.['auth_check'] as Record<string, unknown> | undefined)) as Record<string, unknown> | undefined;
  const presetObj = presetConfig ?? {};
  const timeoutVal = existing?.timeout_seconds ?? (typeof presetObj['timeout_seconds'] === 'number' ? presetObj['timeout_seconds'] as number : 300);
  const acpTimeout = typeof ac?.['acp_timeout_ms'] === 'number' ? (ac['acp_timeout_ms'] as number) : '';
  const cacheTtl = typeof ac?.['cache_ttl_ms'] === 'number' ? (ac['cache_ttl_ms'] as number) : '';
  const netPolicy = existing?.network_policy ?? presetObj['network_policy'];
  const promptMode = existing?.prompt_mode ?? presetObj['prompt_mode'];
  const outputMode = existing?.output_mode ?? presetObj['output_mode'];
  const proto = existing?.protocol ?? presetObj['protocol'];
  const args = existing?.args ?? (Array.isArray(presetObj['args']) ? strArray(presetObj['args']) : undefined);

  return {
    id: existing?.id ?? (typeof presetObj['id'] === 'string' ? presetObj['id'] : ''),
    title: existing?.title ?? existing?.name ?? (typeof presetObj['title'] === 'string' ? presetObj['title'] as string : existing?.id ?? ''),
    description: existing?.description ?? (typeof presetObj['description'] === 'string' ? presetObj['description'] as string : ''),
    command: existing?.command ?? (typeof presetObj['command'] === 'string' ? presetObj['command'] as string : ''),
    argsText: formatWorkerArgsText(args ?? []),
    enabled: existing?.enabled ?? (typeof presetObj['enabled'] === 'boolean' ? presetObj['enabled'] as boolean : true),
    protocol: proto === 'acp' ? 'acp' : 'cli',
    promptMode: promptMode === 'stdin' ? 'stdin' : 'arg',
    outputMode: outputMode === 'claude_json' || outputMode === 'codex_jsonl' ? outputMode : 'text',
    inferenceMode: parseInferenceChoice(existing?.inference_mode ?? presetObj['inference_mode']),
    backend: existing?.backend ?? (typeof presetObj['backend'] === 'string' ? presetObj['backend'] as string : '') ?? '',
    modelId: existing?.model_id ?? (typeof presetObj['model_id'] === 'string' ? presetObj['model_id'] as string : '') ?? '',
    useNodeBackendProxy: existing?.use_node_backend_proxy ?? (presetObj['use_node_backend_proxy'] === true),
    networkPolicy: netPolicy === 'local_only' ? 'local_only' : 'allow_egress',
    useOsSandbox: existing?.use_os_sandbox ?? (presetObj['use_os_sandbox'] === true),
    fallbackToBuiltin: existing?.fallback_to_builtin ?? (typeof presetObj['fallback_to_builtin'] === 'boolean' ? presetObj['fallback_to_builtin'] as boolean : true),
    fallbackOnError: existing?.fallback_on_error ?? (presetObj['fallback_on_error'] === true),
    timeoutSeconds: timeoutVal,
    envText: kvText(existing?.env ?? (presetObj['env'] as Record<string, string> | undefined)),
    acpArgsText: strArray(ac?.['acp_args']).join(', '),
    acpTimeoutMs: acpTimeout,
    envAnyText: strArray(ac?.['env_any']).join(', '),
    filesAnyText: strArray(ac?.['files_any']).join(', '),
    statusCommandText: strArray(ac?.['status_command']).join(', '),
    cacheTtlMs: cacheTtl,
    authHint: typeof ac?.['auth_hint'] === 'string' ? (ac['auth_hint'] as string) : '',
  };
}

function roundtripsExact(parsed: string[], original: string[]): boolean {
  return parsed.length === original.length && parsed.every((v, i) => v === original[i]);
}

export function formatWorkerArgsText(args: string[]): string {
  if (args.some((a) => a.includes('\n'))) return JSON.stringify(args);
  if (args.some((a) => a.includes(','))) {
    const joined = args.join('\n');
    if (joined.includes('\n') && roundtripsExact(parseWorkerArgsText(joined), args)) return joined;
    return JSON.stringify(args);
  }
  return args.join(', ');
}

export function parseWorkerArgsText(text: string): string[] {
  const trimmed = text.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) return parsed.map((x) => String(x));
    } catch {
      // fall through to delimiter splitting
    }
  }
  if (text.includes('\n')) return text.split('\n').map((s) => s.trim()).filter(Boolean);
  return text.split(',').map((s) => s.trim()).filter(Boolean);
}

function parseCsvList(text: string): string[] {
  return text.split(',').map((s) => s.trim()).filter(Boolean);
}

function kvToObjOrEmpty(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

export function applyWorkerInferenceModeChange(s: WorkerFormState, mode: WorkerInferenceModeChoice): WorkerFormState {
  if (mode === 'kdk_backend') {
    return { ...s, inferenceMode: mode, useNodeBackendProxy: true, backend: '', modelId: '' };
  }
  if (mode === 'local_backend') {
    return { ...s, inferenceMode: mode, networkPolicy: 'local_only' };
  }
  if (mode === 'self_managed_cloud') {
    return { ...s, inferenceMode: mode, networkPolicy: 'allow_egress', backend: '', modelId: '' };
  }
  return { ...s, inferenceMode: mode };
}

export function validateWorkerFormState(s: WorkerFormState, opts: { isNew: boolean }): string | null {
  if (!WORKER_ID_RE.test(s.id.trim())) {
    return 'Worker ID 需以小写字母开头，仅含 [a-z0-9_-]，且不超过 48 个字符';
  }
  if (!s.command.trim()) return '请填写执行命令 command';
  const t = s.timeoutSeconds === '' ? 300 : Number(s.timeoutSeconds);
  if (!Number.isFinite(t) || t < 10 || t > 3600) return 'timeout_seconds 必须在 10–3600 秒之间';
  if (opts.isNew && (s.inferenceMode === '' || s.inferenceMode === 'unclassified_legacy')) {
    return '新建 Worker 必须选择推理模式 (kdk_backend / local_backend / self_managed_cloud)';
  }
  if (s.inferenceMode === 'local_backend' && (!s.backend.trim() || !s.modelId.trim())) {
    return 'local_backend 模式必须选择本地 Backend 和模型 (model_id)';
  }
  return null;
}

export function buildWorkerSavePayload(s: WorkerFormState): Record<string, unknown> {
  const body: Record<string, unknown> = {
    title: s.title.trim() || s.id.trim(),
    enabled: Boolean(s.enabled),
    description: s.description.trim(),
    command: s.command.trim(),
    args: parseWorkerArgsText(s.argsText),
    protocol: s.protocol === 'acp' ? 'acp' : 'cli',
    prompt_mode: s.promptMode === 'stdin' ? 'stdin' : 'arg',
    output_mode: s.outputMode,
    timeout_seconds: s.timeoutSeconds === '' ? 300 : Math.min(3600, Math.max(10, Math.round(Number(s.timeoutSeconds) || 300))),
    use_node_backend_proxy: Boolean(s.useNodeBackendProxy),
    network_policy: s.networkPolicy === 'local_only' ? 'local_only' : 'allow_egress',
    use_os_sandbox: Boolean(s.useOsSandbox),
    fallback_to_builtin: Boolean(s.fallbackToBuiltin),
    fallback_on_error: Boolean(s.fallbackOnError),
    env: kvToObjOrEmpty(s.envText),
  };

  if (s.inferenceMode === 'local_backend') {
    body.inference_mode = 'local_backend';
    body.backend = s.backend.trim();
    body.model_id = s.modelId.trim();
    body.network_policy = 'local_only';
  } else if (s.inferenceMode === 'kdk_backend') {
    body.inference_mode = 'kdk_backend';
    body.backend = null;
    body.model_id = null;
    body.use_node_backend_proxy = true;
  } else if (s.inferenceMode === 'self_managed_cloud') {
    body.inference_mode = 'self_managed_cloud';
    body.backend = null;
    body.model_id = null;
    body.network_policy = 'allow_egress';
  } else {
    body.backend = s.backend.trim() || null;
    body.model_id = s.modelId.trim() || null;
  }

  const auth: Record<string, unknown> = {};
  const acpArgs = parseCsvList(s.acpArgsText).slice(0, 16);
  if (acpArgs.length > 0) auth['acp_args'] = acpArgs;
  if (s.acpTimeoutMs !== '' && Number.isFinite(Number(s.acpTimeoutMs)) && Number(s.acpTimeoutMs) >= 500) {
    auth['acp_timeout_ms'] = Math.min(15000, Math.round(Number(s.acpTimeoutMs)));
  }
  const envAny = parseCsvList(s.envAnyText).slice(0, 16);
  if (envAny.length > 0) auth['env_any'] = envAny;
  const filesAny = parseCsvList(s.filesAnyText).slice(0, 16);
  if (filesAny.length > 0) auth['files_any'] = filesAny;
  const statusCmd = parseCsvList(s.statusCommandText).slice(0, 16);
  if (statusCmd.length > 0) auth['status_command'] = statusCmd;
  if (s.cacheTtlMs !== '' && Number.isFinite(Number(s.cacheTtlMs)) && Number(s.cacheTtlMs) >= 1000) {
    auth['cache_ttl_ms'] = Math.min(900000, Math.round(Number(s.cacheTtlMs)));
  }
  if (s.authHint.trim()) auth['auth_hint'] = s.authHint.trim().slice(0, 200);
  body['auth_check'] = Object.keys(auth).length > 0 ? auth : null;

  return body;
}

export function collectWorkerBindings(
  workerId: string,
  groups?: Array<{
    id: string;
    default_allowed_workers?: string[] | null;
    roles?: Array<{ id: string; allowed_workers?: string[] | null }>;
  }>,
): { boundGroups: string[]; defaultGroups: string[]; boundRoles: string[] } {
  const boundGroups: string[] = [];
  const defaultGroups: string[] = [];
  const boundRoles: string[] = [];
  for (const g of groups ?? []) {
    const defaults = g.default_allowed_workers ?? [];
    const isDefault = defaults.includes(workerId);
    const inDefaultAllowed = defaults.includes(workerId);
    if (isDefault || inDefaultAllowed) {
      boundGroups.push(g.id);
      if (isDefault) defaultGroups.push(g.id);
    }
    for (const r of g.roles ?? []) {
      if (Array.isArray(r.allowed_workers) && r.allowed_workers.includes(workerId)) {
        boundRoles.push(r.id);
      }
    }
  }
  return { boundGroups: Array.from(new Set(boundGroups)), defaultGroups: Array.from(new Set(defaultGroups)), boundRoles: Array.from(new Set(boundRoles)) };
}

export function buildWorkerBindPayload(
  groups: string[],
  roles: string[],
  setDefault: boolean,
  unbind: boolean,
): { groups: string[]; roles: string[]; set_default: boolean; unbind: boolean } {
  const clean = (arr: string[]) => Array.from(new Set(arr.map((s) => s.trim()).filter(Boolean)));
  return { groups: clean(groups), roles: clean(roles), set_default: Boolean(setDefault), unbind: Boolean(unbind) };
}
