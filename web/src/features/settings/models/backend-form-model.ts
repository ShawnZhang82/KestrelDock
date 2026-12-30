import type {
  BackendSummary,
  CapabilityBindingView,
  CapabilityFallbackView,
  ModelHealthSnapshotView,
} from '../../../lib/api';

export const BACKEND_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/;
export const KEY_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
export const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const DEFAULT_BACKEND_DRIVERS: string[] = [
  'openai_compat',
  'llamacpp_openai',
  'omlx_openai',
  'vllm_openai',
  'sglang_openai',
];

export interface BackendPreset {
  name: string;
  label: string;
  driver: string;
  base_url: string;
  health_check: string;
  api_key_env: string;
  is_local: boolean;
}

export const BACKEND_PRESETS: BackendPreset[] = [
  { name: 'nvidia_nim', label: 'NVIDIA NIM', driver: 'openai_compat', base_url: 'https://integrate.api.nvidia.com/v1', health_check: '/v1/models', api_key_env: 'NVIDIA_API_KEY', is_local: false },
  { name: 'groq', label: 'Groq', driver: 'openai_compat', base_url: 'https://api.groq.com/openai/v1', health_check: '/v1/models', api_key_env: 'GROQ_API_KEY', is_local: false },
  { name: 'openai', label: 'OpenAI', driver: 'openai_compat', base_url: 'https://api.openai.com/v1', health_check: '/v1/models', api_key_env: 'OPENAI_API_KEY', is_local: false },
  { name: 'deepseek', label: 'DeepSeek', driver: 'openai_compat', base_url: 'https://api.deepseek.com/v1', health_check: '/v1/models', api_key_env: 'DEEPSEEK_API_KEY', is_local: false },
  { name: 'gemini_cloud', label: 'Gemini', driver: 'openai_compat', base_url: 'https://generativelanguage.googleapis.com/v1beta/openai', health_check: '/v1/models', api_key_env: 'GEMINI_API_KEY', is_local: false },
  { name: 'openrouter', label: 'OpenRouter', driver: 'openai_compat', base_url: 'https://openrouter.ai/api/v1', health_check: '/v1/models', api_key_env: 'OPENROUTER_API_KEY', is_local: false },
  { name: 'local_openai', label: 'Local / oMLX', driver: 'openai_compat', base_url: 'http://127.0.0.1:8080/v1', health_check: '/v1/models', api_key_env: '', is_local: true },
];

export const KNOWN_CAPABILITY_SLOTS: string[] = [
  'coding_fast',
  'coding_deep',
  'general_research',
  'vision_inspect',
];

export type ReasoningModeValue = 'off' | 'low' | 'medium' | 'high';
const REASONING_MODES: ReasoningModeValue[] = ['off', 'low', 'medium', 'high'];

function normalizeReasoningMode(v: unknown): ReasoningModeValue {
  return typeof v === 'string' && (REASONING_MODES as string[]).includes(v) ? (v as ReasoningModeValue) : 'off';
}

export interface BackendApiKeyFormRow {
  id: string;
  label: string;
  enabled: boolean;
  apiKey: string;
  apiKeyEnv: string;
  clearApiKey: boolean;
  existingMask: string;
}

export interface BackendFormState {
  name: string;
  driver: string;
  baseUrl: string;
  healthCheck: string;
  isLocal: boolean;
  apiKey: string;
  apiKeyEnv: string;
  clearApiKey: boolean;
  existingKeyMask: string;
  keyStrategy: 'round_robin' | 'failover';
  apiKeys: BackendApiKeyFormRow[];
  sendChatTemplateKwargs: boolean;
  sendResponseFormat: boolean;
  probeEnabled: boolean;
  probeIntervalSeconds: number | '';
  probeSkipRecentlyUsedSec: number | '';
  probeCheckToolCalling: boolean;
  probeTimeoutMs: number | '';
}

export function backendToFormState(
  existing?: Partial<BackendSummary> | null,
  preset?: Partial<BackendPreset> | null,
): BackendFormState {
  const probe = existing?.probe ?? {};
  const base: BackendFormState = {
    name: '',
    driver: 'openai_compat',
    baseUrl: '',
    healthCheck: '/v1/models',
    isLocal: false,
    apiKey: '',
    apiKeyEnv: '',
    clearApiKey: false,
    existingKeyMask: '',
    keyStrategy: 'round_robin',
    apiKeys: [],
    sendChatTemplateKwargs: false,
    sendResponseFormat: true,
    probeEnabled: false,
    probeIntervalSeconds: 600,
    probeSkipRecentlyUsedSec: 300,
    probeCheckToolCalling: true,
    probeTimeoutMs: 10000,
  };
  if (preset) {
    base.name = preset.name ?? '';
    base.driver = preset.driver ?? 'openai_compat';
    base.baseUrl = preset.base_url ?? '';
    base.healthCheck = preset.health_check || '/v1/models';
    base.isLocal = preset.is_local ?? false;
    base.apiKeyEnv = preset.api_key_env ?? '';
    base.sendChatTemplateKwargs = base.isLocal;
  }
  if (existing) {
    base.name = existing.name ?? base.name;
    base.driver = existing.driver ?? base.driver;
    base.baseUrl = existing.base_url ?? '';
    base.healthCheck = existing.health_check ?? '/v1/models';
    base.isLocal = existing.is_local === true;
    base.apiKeyEnv = existing.api_key_env ?? '';
    base.existingKeyMask = existing.api_key_masked ?? '';
    base.keyStrategy = existing.key_strategy === 'failover' ? 'failover' : 'round_robin';
    base.apiKeys = (existing.api_keys ?? []).map((k) => ({
      id: k.id,
      label: k.label ?? k.id,
      enabled: k.enabled !== false,
      apiKey: '',
      apiKeyEnv: k.api_key_env ?? '',
      clearApiKey: false,
      existingMask: k.api_key_masked ?? '',
    }));
    if (existing.compat) {
      base.sendChatTemplateKwargs = existing.compat.send_chat_template_kwargs === true;
      base.sendResponseFormat = existing.compat.send_response_format !== false;
    } else {
      base.sendChatTemplateKwargs = base.isLocal;
    }
    base.probeEnabled = probe.enabled === true;
    base.probeIntervalSeconds = typeof probe.interval_seconds === 'number' ? probe.interval_seconds : 600;
    base.probeSkipRecentlyUsedSec = typeof probe.skip_if_recently_used_sec === 'number' ? probe.skip_if_recently_used_sec : 300;
    base.probeCheckToolCalling = probe.check_tool_calling !== false;
    base.probeTimeoutMs = typeof probe.timeout_ms === 'number' ? probe.timeout_ms : 10000;
  }
  return base;
}

function toIntOr(raw: number | '', fallback: number, min: number): number {
  if (raw === '' || raw === null || raw === undefined || !Number.isFinite(Number(raw))) return fallback;
  return Math.max(min, Math.round(Number(raw)));
}

export function validateBackendFormState(s: BackendFormState): string | null {
  if (!BACKEND_NAME_RE.test(s.name.trim())) {
    return '后端名称需以字母开头，仅含字母/数字/_/-，且不超过 48 个字符';
  }
  if (!s.baseUrl.trim()) return '请填写 base_url';
  const envName = s.apiKeyEnv.trim();
  if (envName && !ENV_VAR_NAME_RE.test(envName)) return `无效的 api_key_env 环境变量名: ${envName}`;
  const seen = new Set<string>();
  for (const row of s.apiKeys) {
    const kid = row.id.trim();
    if (!KEY_ID_RE.test(kid)) return `无效的 Key ID '${kid}'（字母/数字开头，可含 . _ -，最多 48 字符）`;
    if (seen.has(kid)) return `Key ID '${kid}' 重复`;
    seen.add(kid);
    const ke = row.apiKeyEnv.trim();
    if (ke && !ENV_VAR_NAME_RE.test(ke)) return `Key '${kid}' 的 api_key_env 环境变量名无效: ${ke}`;
  }
  const interval = s.probeIntervalSeconds === '' ? 600 : Number(s.probeIntervalSeconds);
  const skip = s.probeSkipRecentlyUsedSec === '' ? 300 : Number(s.probeSkipRecentlyUsedSec);
  const timeout = s.probeTimeoutMs === '' ? 10000 : Number(s.probeTimeoutMs);
  if (!Number.isFinite(interval) || interval < 1) return 'probe interval_seconds 必须 ≥ 1';
  if (!Number.isFinite(skip) || skip < 0) return 'probe skip_if_recently_used_sec 必须 ≥ 0';
  if (!Number.isFinite(timeout) || timeout < 100) return 'probe timeout_ms 必须 ≥ 100';
  return null;
}

export function buildBackendSavePayload(s: BackendFormState): Record<string, unknown> {
  const body: Record<string, unknown> = {
    name: s.name.trim(),
    driver: s.driver,
    base_url: s.baseUrl.trim(),
    health_check: s.healthCheck.trim() || '/v1/models',
    is_local: Boolean(s.isLocal),
    api_key_env: s.apiKeyEnv.trim(),
    key_strategy: s.keyStrategy === 'failover' ? 'failover' : 'round_robin',
    api_keys: s.apiKeys.map((r) => {
      const id = r.id.trim();
      const row: Record<string, unknown> = {
        id,
        label: r.label.trim() || id,
        enabled: Boolean(r.enabled),
        api_key_env: r.apiKeyEnv.trim(),
      };
      if (r.clearApiKey) {
        row.clear_api_key = true;
      } else if (r.apiKey.trim()) {
        row.api_key = r.apiKey.trim();
      }
      return row;
    }),
    compat: {
      send_chat_template_kwargs: Boolean(s.sendChatTemplateKwargs),
      send_response_format: Boolean(s.sendResponseFormat),
    },
    probe: {
      enabled: Boolean(s.probeEnabled),
      interval_seconds: toIntOr(s.probeIntervalSeconds, 600, 1),
      skip_if_recently_used_sec: toIntOr(s.probeSkipRecentlyUsedSec, 300, 0),
      check_tool_calling: Boolean(s.probeCheckToolCalling),
      timeout_ms: toIntOr(s.probeTimeoutMs, 10000, 100),
    },
  };
  if (s.clearApiKey) {
    body.clear_api_key = true;
  } else if (s.apiKey.trim()) {
    body.api_key = s.apiKey.trim();
  }
  return body;
}

export interface CapabilityBindingDraft {
  backend: string;
  model_id: string;
  reasoning_mode: ReasoningModeValue;
  fallbacksText: string;
  max_context_tokens?: number;
  max_output_tokens?: number;
  thinking_budget?: number;
  prevFallbacks?: CapabilityFallbackView[];
}

export function capabilitySlots(
  capabilityBindings?: Record<string, CapabilityBindingView>,
  extra?: string[],
): string[] {
  const rest = new Set<string>();
  for (const k of Object.keys(capabilityBindings ?? {})) {
    if (!KNOWN_CAPABILITY_SLOTS.includes(k)) rest.add(k);
  }
  for (const k of extra ?? []) {
    if (k && !KNOWN_CAPABILITY_SLOTS.includes(k)) rest.add(k);
  }
  return [...KNOWN_CAPABILITY_SLOTS, ...Array.from(rest).sort()];
}

function formatFallbackLine(fb: CapabilityFallbackView): string {
  return `${fb.backend} :: ${fb.model_id}`;
}

export function bindingsToDraftMap(
  bindings?: Record<string, CapabilityBindingView>,
  extraSlots?: string[],
): Record<string, CapabilityBindingDraft> {
  const out: Record<string, CapabilityBindingDraft> = {};
  for (const cap of capabilitySlots(bindings, extraSlots)) {
    const b = bindings?.[cap];
    if (!b) {
      out[cap] = { backend: '', model_id: '', reasoning_mode: 'off', fallbacksText: '' };
      continue;
    }
    const draft: CapabilityBindingDraft = {
      backend: b.backend ?? '',
      model_id: b.model_id ?? '',
      reasoning_mode: normalizeReasoningMode(b.reasoning_mode),
      fallbacksText: (b.fallbacks ?? []).map(formatFallbackLine).join('\n'),
    };
    if (typeof b.max_context_tokens === 'number') draft.max_context_tokens = b.max_context_tokens;
    if (typeof b.max_output_tokens === 'number') draft.max_output_tokens = b.max_output_tokens;
    if (typeof b.thinking_budget === 'number') draft.thinking_budget = b.thinking_budget;
    if (Array.isArray(b.fallbacks) && b.fallbacks.length > 0) draft.prevFallbacks = b.fallbacks;
    out[cap] = draft;
  }
  return out;
}

export function parseFallbacksText(
  text: string,
  prevFallbacks?: CapabilityFallbackView[],
): CapabilityFallbackView[] {
  const out: CapabilityFallbackView[] = [];
  const seen = new Set<string>();
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const sep = line.indexOf('::');
    if (sep < 0) continue;
    const backend = line.slice(0, sep).trim();
    const model_id = line.slice(sep + 2).trim();
    if (!backend || !model_id) continue;
    const key = `${backend}::${model_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const prev = (prevFallbacks ?? []).find((p) => p.backend === backend && p.model_id === model_id);
    const entry: CapabilityFallbackView = { backend, model_id };
    if (prev?.reasoning_mode) entry.reasoning_mode = prev.reasoning_mode;
    if (typeof prev?.thinking_budget === 'number') entry.thinking_budget = prev.thinking_budget;
    if (typeof prev?.max_context_tokens === 'number') entry.max_context_tokens = prev.max_context_tokens;
    if (typeof prev?.max_output_tokens === 'number') entry.max_output_tokens = prev.max_output_tokens;
    out.push(entry);
    if (out.length >= 16) break;
  }
  return out;
}

function toOptionalPositiveInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : undefined;
}

export function buildBindingsSavePayload(
  drafts: Record<string, CapabilityBindingDraft>,
  allowCloudForBuiltinRoles: boolean,
  reasoningBudget?: 'small' | 'medium' | 'large',
): {
  allow_cloud_for_builtin_roles: boolean;
  reasoning_budget?: 'small' | 'medium' | 'large';
  capability_bindings: Record<
    string,
    {
      backend: string;
      model_id: string;
      reasoning_mode: ReasoningModeValue;
      max_context_tokens?: number;
      max_output_tokens?: number;
      fallbacks?: CapabilityFallbackView[];
    }
  >;
} {
  const out: Record<string, {
    backend: string;
    model_id: string;
    reasoning_mode: ReasoningModeValue;
    max_context_tokens?: number;
    max_output_tokens?: number;
    fallbacks?: CapabilityFallbackView[];
  }> = {};
  for (const [cap, d] of Object.entries(drafts)) {
    const backend = d.backend.trim();
    const model_id = d.model_id.trim();
    if (!backend || !model_id) continue;
    const entry: (typeof out)[string] = {
      backend,
      model_id,
      reasoning_mode: normalizeReasoningMode(d.reasoning_mode),
      fallbacks: parseFallbacksText(d.fallbacksText, d.prevFallbacks),
    };
    const mct = toOptionalPositiveInt(d.max_context_tokens);
    const mot = toOptionalPositiveInt(d.max_output_tokens);
    if (mct !== undefined) entry.max_context_tokens = mct;
    if (mot !== undefined) entry.max_output_tokens = mot;
    out[cap] = entry;
  }
  return {
    allow_cloud_for_builtin_roles: Boolean(allowCloudForBuiltinRoles),
    ...(reasoningBudget ? { reasoning_budget: reasoningBudget } : {}),
    capability_bindings: out,
  };
}

export function bindModelToCapability(
  currentBindings: Record<string, CapabilityBindingView> | undefined,
  capability: string,
  backend: string,
  modelId: string,
): Record<string, unknown> {
  const cb: Record<string, Record<string, unknown>> = {};
  for (const [cap, b] of Object.entries(currentBindings ?? {})) {
    if (!b || !b.backend || !b.model_id) continue;
    const entry: Record<string, unknown> = { backend: b.backend, model_id: b.model_id };
    const rm = normalizeReasoningMode(b.reasoning_mode);
    if (b.reasoning_mode) entry.reasoning_mode = rm;
    const mct = toOptionalPositiveInt(b.max_context_tokens);
    const mot = toOptionalPositiveInt(b.max_output_tokens);
    if (mct !== undefined) entry.max_context_tokens = mct;
    if (mot !== undefined) entry.max_output_tokens = mot;
    if (Array.isArray(b.fallbacks) && b.fallbacks.length > 0) {
      entry.fallbacks = b.fallbacks;
    }
    cb[cap] = entry;
  }
  const prev = currentBindings?.[capability];
  const target: Record<string, unknown> = { backend: backend.trim(), model_id: modelId.trim() };
  if (prev?.reasoning_mode) target.reasoning_mode = normalizeReasoningMode(prev.reasoning_mode);
  const prevMct = toOptionalPositiveInt(prev?.max_context_tokens);
  const prevMot = toOptionalPositiveInt(prev?.max_output_tokens);
  if (prevMct !== undefined) target.max_context_tokens = prevMct;
  if (prevMot !== undefined) target.max_output_tokens = prevMot;
  if (prev?.fallbacks && prev.fallbacks.length > 0) target.fallbacks = prev.fallbacks;
  cb[capability] = target;
  return { capability_bindings: cb };
}

export interface ModelCatalogRow {
  id: string;
  enabled: boolean;
  priority?: number;
  supportsTools?: boolean | null;
  status?: string;
  latencyMs?: number | null;
  circuitState?: string;
}

export function mergeModelRows(
  backend: Partial<BackendSummary> | undefined,
  poolModels: ModelHealthSnapshotView[] | undefined,
  extraModelIds?: string[],
  filterText?: string,
): ModelCatalogRow[] {
  if (!backend?.name) return [];
  const name = backend.name;
  const configured = new Map((backend.models ?? []).map((m) => [m.id, m]));
  const healthByModel = new Map<string, ModelHealthSnapshotView>();
  for (const m of poolModels ?? []) {
    if (m.backend === name && m.model_id) healthByModel.set(m.model_id, m);
  }
  const ids = new Set<string>();
  for (const id of configured.keys()) if (id) ids.add(id);
  for (const id of backend.health?.models ?? []) if (id) ids.add(id);
  for (const id of extraModelIds ?? []) if (id) ids.add(id);
  for (const id of healthByModel.keys()) ids.add(id);

  const q = (filterText ?? '').trim().toLowerCase();
  const sorted = Array.from(ids).sort((a, b) => a.localeCompare(b));
  const out: ModelCatalogRow[] = [];
  for (const id of sorted) {
    if (q && !id.toLowerCase().includes(q)) continue;
    const cfg = configured.get(id);
    const mh = healthByModel.get(id);
    const enabled = cfg ? cfg.enabled !== false : mh ? mh.enabled !== false : true;
    const supportsTools =
      mh && typeof mh.supports_tools === 'boolean' ? mh.supports_tools : (cfg?.supports_tools ?? null);
    const row: ModelCatalogRow = { id, enabled, supportsTools };
    if (typeof cfg?.priority === 'number') row.priority = cfg.priority;
    if (mh?.status) row.status = mh.status;
    if (mh && mh.latency_ms !== undefined) row.latencyMs = mh.latency_ms;
    if (mh?.circuit_state) row.circuitState = mh.circuit_state;
    out.push(row);
  }
  return out;
}

export function findBlankedBoundSlots(
  previousBindings: Record<string, CapabilityBindingView> | undefined,
  drafts: Record<string, CapabilityBindingDraft>,
): string[] {
  const out: string[] = [];
  for (const [cap, prev] of Object.entries(previousBindings ?? {})) {
    if (!prev || !prev.backend?.trim() || !prev.model_id?.trim()) continue;
    const d = drafts[cap];
    if (!d || !d.backend.trim() || !d.model_id.trim()) out.push(cap);
  }
  return out.sort();
}

export function syncDraftForCapability(
  drafts: Record<string, CapabilityBindingDraft>,
  capability: string,
  serverBindings: Record<string, CapabilityBindingView>,
): Record<string, CapabilityBindingDraft> {
  const b = serverBindings[capability];
  if (!b) {
    return { ...drafts, [capability]: { backend: '', model_id: '', reasoning_mode: 'off', fallbacksText: '' } };
  }
  const mapped = bindingsToDraftMap({ [capability]: b }, [capability]);
  return { ...drafts, [capability]: mapped[capability]! };
}

export function buildQuickDefaultModelBindings(
  currentBindings: Record<string, CapabilityBindingView> | undefined,
  backendName: string,
  modelId: string,
  options: {
    overwriteExisting?: boolean;
    allowCloudForBuiltinRoles?: boolean;
  } = {},
): {
  payload: ReturnType<typeof buildBindingsSavePayload>;
  updatedSlots: string[];
  preservedSlots: string[];
} {
  const cleanBackend = backendName.trim();
  const cleanModel = modelId.trim();
  const drafts = bindingsToDraftMap(currentBindings);
  const coreSlots = capabilitySlots(currentBindings);
  const updatedSlots: string[] = [];
  const preservedSlots: string[] = [];

  for (const slot of coreSlots) {
    const existing = drafts[slot];
    const hasExisting = Boolean(existing?.backend?.trim() && existing?.model_id?.trim());
    if (options.overwriteExisting || !hasExisting) {
      drafts[slot] = {
        ...(existing ?? { reasoning_mode: 'off', fallbacksText: '' }),
        backend: cleanBackend,
        model_id: cleanModel,
      };
      updatedSlots.push(slot);
    } else {
      preservedSlots.push(slot);
    }
  }

  // If every slot was already bound and user didn't check overwrite, still update general_research so quick-set is actionable
  if (updatedSlots.length === 0 && cleanBackend && cleanModel) {
    const fallbackSlot = 'general_research';
    const existing = drafts[fallbackSlot];
    drafts[fallbackSlot] = {
      ...(existing ?? { reasoning_mode: 'off', fallbacksText: '' }),
      backend: cleanBackend,
      model_id: cleanModel,
    };
    updatedSlots.push(fallbackSlot);
    const idx = preservedSlots.indexOf(fallbackSlot);
    if (idx >= 0) preservedSlots.splice(idx, 1);
  }

  return {
    payload: buildBindingsSavePayload(drafts, Boolean(options.allowCloudForBuiltinRoles)),
    updatedSlots,
    preservedSlots,
  };
}

export interface ModelReadinessState {
  ready: boolean;
  configuredBackendsCount: number;
  boundSlotsCount: number;
  reason?: 'no_backend' | 'no_binding';
}

export function computeModelReadiness(
  backends: readonly BackendSummary[] | undefined,
  capabilityBindings: Record<string, CapabilityBindingView> | undefined,
): ModelReadinessState {
  const list = backends ?? [];
  const usableBackends = list.filter((b) => {
    if (b.is_local !== false) return Boolean(b.base_url?.trim());
    const hasSingleKey = Boolean(b.api_key_masked || b.api_key_env);
    const hasPoolKey = (b.api_keys ?? []).some((k) => k.enabled !== false && (k.api_key_masked || k.api_key_env));
    return Boolean(b.base_url?.trim()) && (hasSingleKey || hasPoolKey);
  });
  const boundSlots = Object.values(capabilityBindings ?? {}).filter((b) => Boolean(b?.backend?.trim() && b?.model_id?.trim()));
  if (usableBackends.length === 0) {
    return { ready: false, configuredBackendsCount: 0, boundSlotsCount: boundSlots.length, reason: 'no_backend' };
  }
  if (boundSlots.length === 0) {
    return { ready: false, configuredBackendsCount: usableBackends.length, boundSlotsCount: 0, reason: 'no_binding' };
  }
  return { ready: true, configuredBackendsCount: usableBackends.length, boundSlotsCount: boundSlots.length };
}
