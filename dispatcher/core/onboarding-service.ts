import type { KestrelDockDispatcher } from './dispatcher.js';
import { isBuiltinSystemAssistantId } from './agent-display.js';
import { MCP_SERVER_PRESETS } from './mcp-client-pool.js';
import type { BackendConfig, BackendHealth, RoleMcpToolBinding } from './types.js';

export interface OnboardingProviderPreset {
  id: string;
  label: string;
  isLocal: boolean;
  driver: BackendConfig['driver'];
  baseUrl: string;
  healthCheck: string;
  apiKeyEnv: string;
  recommendedModels: string[];
  descriptionZh: string;
  descriptionEn: string;
}

export const ONBOARDING_PROVIDER_PRESETS: readonly OnboardingProviderPreset[] = Object.freeze([
  {
    id: 'deepseek',
    label: 'DeepSeek',
    isLocal: false,
    driver: 'openai_compat',
    baseUrl: 'https://api.deepseek.com/v1',
    healthCheck: '/v1/models',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    recommendedModels: ['deepseek-chat', 'deepseek-reasoner'],
    descriptionZh: '高性价比中文/代码模型，贴 1 个 Key 即可使用',
    descriptionEn: 'Cost-effective reasoning & coding API',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    isLocal: false,
    driver: 'openai_compat',
    baseUrl: 'https://api.openai.com/v1',
    healthCheck: '/v1/models',
    apiKeyEnv: 'OPENAI_API_KEY',
    recommendedModels: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini'],
    descriptionZh: 'GPT-4o / 4.1 官方兼容接口',
    descriptionEn: 'Official OpenAI API',
  },
  {
    id: 'gemini_cloud',
    label: 'Google Gemini',
    isLocal: false,
    driver: 'openai_compat',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    healthCheck: '/v1/models',
    apiKeyEnv: 'GEMINI_API_KEY',
    recommendedModels: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.0-flash'],
    descriptionZh: 'Gemini OpenAI 兼容接口，长上下文表现出色',
    descriptionEn: 'Gemini OpenAI-compatible endpoint',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    isLocal: false,
    driver: 'openai_compat',
    baseUrl: 'https://openrouter.ai/api/v1',
    healthCheck: '/v1/models',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    recommendedModels: ['openai/gpt-4o-mini', 'deepseek/deepseek-chat', 'google/gemini-2.5-flash'],
    descriptionZh: '一个 Key 聚合 Claude / GPT / Gemini / DeepSeek 等多厂商模型',
    descriptionEn: 'Single key gateway to multiple cloud providers',
  },
  {
    id: 'nvidia_nim',
    label: 'NVIDIA NIM',
    isLocal: false,
    driver: 'openai_compat',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    healthCheck: '/v1/models',
    apiKeyEnv: 'NVIDIA_API_KEY',
    recommendedModels: ['meta/llama-3.3-70b-instruct', 'deepseek-ai/deepseek-r1'],
    descriptionZh: 'NVIDIA 托管推理服务（支持免费开发者额度）',
    descriptionEn: 'NVIDIA hosted inference catalog',
  },
  {
    id: 'groq',
    label: 'Groq',
    isLocal: false,
    driver: 'openai_compat',
    baseUrl: 'https://api.groq.com/openai/v1',
    healthCheck: '/v1/models',
    apiKeyEnv: 'GROQ_API_KEY',
    recommendedModels: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'],
    descriptionZh: '超低延迟云端推理，适合快速问答',
    descriptionEn: 'Ultra-low-latency hosted inference',
  },
  {
    id: 'ollama',
    label: 'Ollama (本地)',
    isLocal: true,
    driver: 'openai_compat',
    baseUrl: 'http://127.0.0.1:11434/v1',
    healthCheck: '/v1/models',
    apiKeyEnv: '',
    recommendedModels: [],
    descriptionZh: '本机 Ollama 默认端口 11434，免 API Key',
    descriptionEn: 'Local Ollama runtime on port 11434',
  },
  {
    id: 'omlx',
    label: 'oMLX (Apple Silicon)',
    isLocal: true,
    driver: 'omlx_openai',
    baseUrl: 'http://127.0.0.1:8800/v1',
    healthCheck: '/v1/models',
    apiKeyEnv: '',
    recommendedModels: [],
    descriptionZh: 'macOS Apple Silicon 本地 MLX 服务（端口 8800）',
    descriptionEn: 'Apple Silicon oMLX server on port 8800',
  },
  {
    id: 'lmstudio',
    label: 'LM Studio (本地)',
    isLocal: true,
    driver: 'openai_compat',
    baseUrl: 'http://127.0.0.1:1234/v1',
    healthCheck: '/v1/models',
    apiKeyEnv: '',
    recommendedModels: [],
    descriptionZh: '本机 LM Studio Local Server（端口 1234）',
    descriptionEn: 'Local LM Studio server on port 1234',
  },
  {
    id: 'llamacpp',
    label: 'llama.cpp (本地)',
    isLocal: true,
    driver: 'llamacpp_openai',
    baseUrl: 'http://127.0.0.1:8080/v1',
    healthCheck: '/v1/models',
    apiKeyEnv: '',
    recommendedModels: [],
    descriptionZh: '本机 llama-server（端口 8080）',
    descriptionEn: 'Local llama.cpp server on port 8080',
  },
  {
    id: 'vllm',
    label: 'vLLM (本地)',
    isLocal: true,
    driver: 'vllm_openai',
    baseUrl: 'http://127.0.0.1:8000/v1',
    healthCheck: '/v1/models',
    apiKeyEnv: '',
    recommendedModels: [],
    descriptionZh: '本机 vLLM OpenAI 兼容服务（端口 8000）',
    descriptionEn: 'Local vLLM server on port 8000',
  },
]);

export const CORE_ONBOARDING_SLOTS = [
  'general_research',
  'coding_fast',
  'coding_deep',
  'vision_inspect',
] as const;

export type OnboardingModelStatus =
  | 'ready'
  | 'no_backend'
  | 'profile_placeholder_unreachable'
  | 'no_binding';

export interface DetectedLocalRuntime {
  presetId: string;
  label: string;
  driver: BackendConfig['driver'];
  baseUrl: string;
  models: string[];
  latencyMs: number;
}

export interface DetectedEnvKey {
  providerId: string;
  label: string;
  envVar: string;
  present: boolean;
}

export interface OnboardingChecklistState {
  modelReady: boolean;
  hasFirstChat: boolean;
  hasProject: boolean;
  hasMcpOrCustomAgent: boolean;
}

export interface OnboardingStatusSnapshot {
  modelReady: boolean;
  modelStatus: OnboardingModelStatus;
  needsSetup: boolean;
  configuredBackendsCount: number;
  usableBackendsCount: number;
  boundCoreSlotsCount: number;
  activeDefaultBackend: string | null;
  activeDefaultModel: string | null;
  detectedLocalRuntimes: DetectedLocalRuntime[];
  detectedEnvKeys: DetectedEnvKey[];
  checklist: OnboardingChecklistState;
  localNodeOnly: boolean;
  presets: readonly OnboardingProviderPreset[];
}

export interface DetectOnboardingOptions {
  scanLocalRuntimes?: boolean;
  probeConfiguredBackends?: boolean;
  localProbeTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

export interface QuickSetupInput {
  provider?: string;
  name?: string;
  driver?: BackendConfig['driver'];
  base_url?: string;
  health_check?: string;
  api_key?: string;
  api_key_env?: string;
  model_id?: string;
  is_local?: boolean;
  overwrite_existing_slots?: boolean;
  skip_test?: boolean;
}

export interface QuickSetupResult {
  ok: boolean;
  backendName?: string;
  modelId?: string;
  isLocal?: boolean;
  latencyMs?: number;
  discoveredModels?: string[];
  boundSlots?: string[];
  error?: string;
  errorCategory?: 'invalid_input' | 'auth_failed' | 'connection_refused' | 'timeout' | 'no_models' | 'unknown';
  hintZh?: string;
  hintEn?: string;
}

const BACKEND_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/;

export function findOnboardingPreset(idOrName?: string | null): OnboardingProviderPreset | undefined {
  const key = (idOrName ?? '').trim().toLowerCase();
  if (!key) return undefined;
  return ONBOARDING_PROVIDER_PRESETS.find((p) => p.id === key);
}

export function classifySetupError(rawError: string, isLocal: boolean): {
  category: NonNullable<QuickSetupResult['errorCategory']>;
  hintZh: string;
  hintEn: string;
} {
  const lower = rawError.toLowerCase();
  if (lower.includes('401') || lower.includes('403') || lower.includes('unauthorized') || lower.includes('invalid_api_key') || lower.includes('api key')) {
    return {
      category: 'auth_failed',
      hintZh: 'API Key 鉴权失败，请检查密钥是否完整复制、未过期且具备对应模型调用权限。',
      hintEn: 'API key authentication failed. Verify the key is complete, active, and has model permissions.',
    };
  }
  if (lower.includes('econnrefused') || lower.includes('connection refused') || lower.includes('connect failed') || lower.includes('fetch failed')) {
    return {
      category: 'connection_refused',
      hintZh: isLocal
        ? '无法连接到本机推理服务，请确认 Ollama / oMLX / LM Studio / llama.cpp 已启动且端口一致。'
        : '无法连接到模型服务地址，请检查 API 地址拼写以及当前机器的网络/代理连通性。',
      hintEn: isLocal
        ? 'Could not reach the local inference server. Make sure Ollama, oMLX, LM Studio, or llama.cpp is running on that port.'
        : 'Could not reach the API endpoint. Check the URL and network connectivity.',
    };
  }
  if (lower.includes('timeout') || lower.includes('abort')) {
    return {
      category: 'timeout',
      hintZh: '连接超时，请检查目标地址可达性或代理配置。',
      hintEn: 'Connection timed out. Check endpoint reachability or proxy settings.',
    };
  }
  return {
    category: 'unknown',
    hintZh: '请核对接口地址与凭据后重试，或点击「打开高级设置」排查详情。',
    hintEn: 'Double-check the endpoint URL and credentials, then retry.',
  };
}

export function pickRecommendedModel(
  preset: OnboardingProviderPreset | undefined,
  discoveredModels: readonly string[],
  explicitModelId?: string,
): string {
  const explicit = (explicitModelId ?? '').trim();
  if (explicit) return explicit;
  const cleaned = discoveredModels.map((m) => m.trim()).filter(Boolean);
  if (preset && preset.recommendedModels.length > 0) {
    for (const rec of preset.recommendedModels) {
      const exact = cleaned.find((m) => m === rec);
      if (exact) return exact;
      const suffix = cleaned.find((m) => m.toLowerCase().endsWith(`/${rec.toLowerCase()}`));
      if (suffix) return suffix;
    }
  }
  if (cleaned.length > 0) return cleaned[0]!;
  if (preset && preset.recommendedModels.length > 0) return preset.recommendedModels[0]!;
  return '';
}

async function probeLocalRuntimeEndpoint(
  preset: OnboardingProviderPreset,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<DetectedLocalRuntime | null> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(150, timeoutMs));
  try {
    const modelsUrl = `${preset.baseUrl.replace(/\/+$/, '')}/models`;
    const res = await fetchImpl(modelsUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const json = (await res.json().catch(() => null)) as { data?: Array<{ id?: string }> } | null;
    const models = Array.isArray(json?.data)
      ? json.data
          .map((item) => (typeof item?.id === 'string' ? item.id.trim() : ''))
          .filter(Boolean)
          .slice(0, 20)
      : [];
    return {
      presetId: preset.id,
      label: preset.label,
      driver: preset.driver,
      baseUrl: preset.baseUrl,
      models,
      latencyMs: Math.max(1, Date.now() - started),
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function scanLocalInferenceRuntimes(options: {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
} = {}): Promise<DetectedLocalRuntime[]> {
  const timeoutMs = options.timeoutMs ?? 450;
  const fetchImpl = options.fetchImpl ?? fetch;
  const localPresets = ONBOARDING_PROVIDER_PRESETS.filter((p) => p.isLocal);
  const results = await Promise.all(
    localPresets.map((preset) => probeLocalRuntimeEndpoint(preset, timeoutMs, fetchImpl)),
  );
  return results.filter((r): r is DetectedLocalRuntime => r !== null);
}

export function detectCloudEnvKeys(env: NodeJS.ProcessEnv = process.env): DetectedEnvKey[] {
  return ONBOARDING_PROVIDER_PRESETS.filter((p) => !p.isLocal && p.apiKeyEnv).map((p) => ({
    providerId: p.id,
    label: p.label,
    envVar: p.apiKeyEnv,
    present: Boolean(env[p.apiKeyEnv]?.trim()),
  }));
}

export async function detectOnboardingState(
  dispatcher: KestrelDockDispatcher,
  options: DetectOnboardingOptions = {},
): Promise<OnboardingStatusSnapshot> {
  const env = options.env ?? process.env;
  const probeConfigured = options.probeConfiguredBackends !== false;
  const scanLocal = options.scanLocalRuntimes !== false;

  const healthMap = new Map<string, BackendHealth>();
  if (probeConfigured && dispatcher.backends.size > 0) {
    const checks = await Promise.all(
      Array.from(dispatcher.backends.values()).map(async (b) => {
        try {
          return await b.healthCheck();
        } catch {
          return {
            backend: b.name,
            driver: b.driver,
            baseUrl: b.baseUrl ?? '',
            ok: false,
            latencyMs: 0,
            models: [],
          } satisfies BackendHealth;
        }
      }),
    );
    for (const check of checks) {
      healthMap.set(check.backend, check);
    }
  }

  const detectedLocalRuntimes = scanLocal
    ? await scanLocalInferenceRuntimes({
        timeoutMs: options.localProbeTimeoutMs ?? 450,
        fetchImpl: options.fetchImpl,
      })
    : [];
  const detectedEnvKeys = detectCloudEnvKeys(env);

  const snapshot = dispatcher.backendStore.getPublicSnapshot(healthMap);
  const backends = snapshot.backends ?? [];
  const bindings = snapshot.capability_bindings ?? {};

  const usableBackendNames = new Set<string>();
  let hasProfilePlaceholderOnly = backends.length > 0;
  for (const bk of backends) {
    if (bk.source !== 'profile') {
      hasProfilePlaceholderOnly = false;
    }
    const liveOk = bk.health?.ok === true;
    if (bk.is_local === false) {
      const hasEnvVal = Boolean(bk.api_key_env && env[bk.api_key_env]?.trim());
      const hasSingleKey = Boolean(bk.api_key_masked || hasEnvVal);
      const hasPoolKey = (bk.api_keys ?? []).some(
        (k) => k.enabled !== false && Boolean(k.api_key_masked || (k.api_key_env && env[k.api_key_env]?.trim())),
      );
      if (Boolean(bk.base_url?.trim()) && (hasSingleKey || hasPoolKey)) {
        usableBackendNames.add(bk.name);
      }
    } else {
      // Fix the "False Ready" trap:
      // A profile-only placeholder local backend (e.g. local_primary -> 127.0.0.1:8080)
      // only counts as ready if it actually responds live (health.ok === true).
      // User-saved custom/override local backends remain usable if live or when probing is skipped.
      if (liveOk || (bk.source !== 'profile' && (!probeConfigured || bk.health?.ok !== false))) {
        usableBackendNames.add(bk.name);
      }
    }
  }

  let boundCoreSlotsCount = 0;
  let activeDefaultBackend: string | null = null;
  let activeDefaultModel: string | null = null;
  for (const slot of CORE_ONBOARDING_SLOTS) {
    const binding = bindings[slot];
    if (binding?.backend && binding.model_id?.trim() && usableBackendNames.has(binding.backend)) {
      boundCoreSlotsCount += 1;
      if (!activeDefaultBackend) {
        activeDefaultBackend = binding.backend;
        activeDefaultModel = binding.model_id.trim();
      }
    }
  }

  let modelStatus: OnboardingModelStatus;
  if (backends.length === 0) {
    modelStatus = 'no_backend';
  } else if (usableBackendNames.size === 0) {
    modelStatus = hasProfilePlaceholderOnly ? 'profile_placeholder_unreachable' : 'no_backend';
  } else if (boundCoreSlotsCount === 0) {
    modelStatus = 'no_binding';
  } else {
    modelStatus = 'ready';
  }
  const modelReady = modelStatus === 'ready';

  let hasFirstChat = false;
  try {
    hasFirstChat = dispatcher.stateStore.listChatThreads(undefined, 1).length > 0;
  } catch {
    hasFirstChat = false;
  }

  let hasProject = false;
  try {
    hasProject = dispatcher.projectManager.listProjects().length > 0;
  } catch {
    hasProject = false;
  }

  let hasMcpOrCustomAgent = false;
  try {
    const hasEnabledMcp = dispatcher.mcpPool.listServers().some((s) => s.enabled !== false);
    const hasCustomAgent = dispatcher.agentRegistry
      .listAgents()
      .some((a) => a.source === 'local_registry' && !isBuiltinSystemAssistantId(a.id));
    hasMcpOrCustomAgent = hasEnabledMcp || hasCustomAgent;
  } catch {
    hasMcpOrCustomAgent = false;
  }

  let localNodeOnly = true;
  try {
    localNodeOnly = dispatcher.nodeFederation.listNodes().length <= 1;
  } catch {
    localNodeOnly = true;
  }

  return {
    modelReady,
    modelStatus,
    needsSetup: !modelReady,
    configuredBackendsCount: backends.length,
    usableBackendsCount: usableBackendNames.size,
    boundCoreSlotsCount,
    activeDefaultBackend,
    activeDefaultModel,
    detectedLocalRuntimes,
    detectedEnvKeys,
    checklist: {
      modelReady,
      hasFirstChat,
      hasProject,
      hasMcpOrCustomAgent,
    },
    localNodeOnly,
    presets: ONBOARDING_PROVIDER_PRESETS,
  };
}

export async function runOnboardingQuickSetup(
  dispatcher: KestrelDockDispatcher,
  input: QuickSetupInput,
): Promise<QuickSetupResult> {
  const preset = findOnboardingPreset(input.provider);
  const isLocal = typeof input.is_local === 'boolean' ? input.is_local : (preset?.isLocal ?? false);
  const driver: BackendConfig['driver'] = input.driver ?? preset?.driver ?? 'openai_compat';
  const baseUrl = (input.base_url ?? preset?.baseUrl ?? '').trim();
  const healthCheck = (input.health_check ?? preset?.healthCheck ?? '/v1/models').trim() || '/v1/models';
  const rawName = (input.name ?? preset?.id ?? (isLocal ? 'local_setup' : 'cloud_setup')).trim();
  const backendName = rawName.replace(/[^a-zA-Z0-9_-]/g, '_');

  if (!BACKEND_NAME_RE.test(backendName)) {
    return {
      ok: false,
      errorCategory: 'invalid_input',
      error: `Invalid backend name '${backendName}'`,
      hintZh: '后端名称需以字母开头，仅含字母、数字、下划线或短横线。',
      hintEn: 'Backend name must start with a letter and contain only letters, digits, _, or -.',
    };
  }
  if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
    return {
      ok: false,
      errorCategory: 'invalid_input',
      error: 'Valid http(s) base_url is required',
      hintZh: '请填写完整的模型接口地址（以 http:// 或 https:// 开头）。',
      hintEn: 'Enter a valid http:// or https:// API base URL.',
    };
  }

  const apiKey = typeof input.api_key === 'string' && input.api_key.trim() ? input.api_key.trim() : undefined;
  const rawApiKeyEnv = typeof input.api_key_env === 'string' ? input.api_key_env.trim() : '';
  if (rawApiKeyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(rawApiKeyEnv)) {
    return {
      ok: false,
      errorCategory: 'invalid_input',
      error: `Invalid api_key_env '${rawApiKeyEnv}'`,
      hintZh: '环境变量名称只能包含字母、数字和下划线，且不能以数字开头。',
      hintEn: 'Environment variable name must match [A-Za-z_][A-Za-z0-9_]*.',
    };
  }
  const apiKeyEnv = rawApiKeyEnv || (!apiKey && !isLocal && preset?.apiKeyEnv ? preset.apiKeyEnv : '');

  if (!isLocal && !apiKey && (!apiKeyEnv || !process.env[apiKeyEnv]?.trim())) {
    return {
      ok: false,
      errorCategory: 'invalid_input',
      error: apiKeyEnv
        ? `API key is required (environment variable $${apiKeyEnv} is not set)`
        : 'API key or api_key_env is required for cloud providers',
      hintZh: apiKeyEnv
        ? `请填写 API Key（当前进程环境变量 $${apiKeyEnv} 未设置）。`
        : '云端模型需要填写 API Key（或选择已配置的环境变量）。',
      hintEn: apiKeyEnv
        ? `Enter an API key ($${apiKeyEnv} is not set in the current environment).`
        : 'Provide an API key or select a configured environment variable.',
    };
  }

  let discoveredModels: string[] = [];
  let latencyMs = 0;

  if (!input.skip_test) {
    try {
      const probe = await dispatcher.testBackendConfig({
        name: backendName,
        driver,
        base_url: baseUrl,
        health_check: healthCheck,
        api_key: apiKey,
        api_key_env: apiKeyEnv,
        is_local: isLocal,
      });
      if (!probe.ok) {
        const errMsg = probe.error || 'Connection test failed';
        const classified = classifySetupError(errMsg, isLocal);
        return {
          ok: false,
          error: errMsg,
          errorCategory: classified.category,
          hintZh: classified.hintZh,
          hintEn: classified.hintEn,
          latencyMs: probe.latencyMs,
        };
      }
      discoveredModels = Array.isArray(probe.models) ? probe.models : [];
      latencyMs = probe.latencyMs ?? 0;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const classified = classifySetupError(errMsg, isLocal);
      return {
        ok: false,
        error: errMsg,
        errorCategory: classified.category,
        hintZh: classified.hintZh,
        hintEn: classified.hintEn,
      };
    }
  }

  const selectedModelId = pickRecommendedModel(preset, discoveredModels, input.model_id);
  if (!selectedModelId) {
    return {
      ok: false,
      errorCategory: 'no_models',
      error: 'Connected successfully, but no model ID was discovered or provided',
      hintZh: '接口已连通但未返回可用模型列表，请手动填写一个模型 ID 后重试（本地服务请先拉取/加载至少 1 个模型）。',
      hintEn: 'Connected, but no models were returned. Load a model or enter a model ID explicitly.',
      discoveredModels,
      latencyMs,
    };
  }

  // Persist backend + bind core capability slots atomically
  try {
    dispatcher.backendStore.saveBackend(backendName, {
      driver,
      base_url: baseUrl,
      health_check: healthCheck,
      ...(apiKey !== undefined ? { api_key: apiKey } : {}),
      api_key_env: apiKeyEnv,
      is_local: isLocal,
    });
  } catch (err) {
    return {
      ok: false,
      errorCategory: 'invalid_input',
      error: err instanceof Error ? err.message : String(err),
      hintZh: '保存模型后端配置失败，请核对后端名称、地址与密钥参数。',
      hintEn: 'Failed to save backend configuration. Check name, URL, and credentials.',
    };
  }

  const snapshotBefore = dispatcher.backendStore.getPublicSnapshot();
  const profileOnlyBackends = new Set(
    (snapshotBefore.backends ?? [])
      .filter((b) => b.source === 'profile' && b.name !== backendName)
      .map((b) => b.name),
  );
  const overwriteAll = input.overwrite_existing_slots !== false;
  const currentBindings = snapshotBefore.capability_bindings ?? {};
  const nextBindings: Record<
    string,
    {
      backend: string;
      model_id: string;
      reasoning_mode?: 'off' | 'low' | 'medium' | 'high';
      max_context_tokens?: number;
      max_output_tokens?: number;
    }
  > = {};
  const boundSlots: string[] = [];

  for (const slot of CORE_ONBOARDING_SLOTS) {
    const existing = currentBindings[slot];
    const isPlaceholder = !existing?.backend || !existing.model_id?.trim() || profileOnlyBackends.has(existing.backend);
    if (overwriteAll || isPlaceholder) {
      nextBindings[slot] = {
        backend: backendName,
        model_id: selectedModelId,
        reasoning_mode: existing?.reasoning_mode ?? (slot === 'coding_deep' ? 'medium' : 'off'),
        ...(existing?.max_context_tokens ? { max_context_tokens: existing.max_context_tokens } : {}),
        ...(existing?.max_output_tokens ? { max_output_tokens: existing.max_output_tokens } : {}),
      };
      boundSlots.push(slot);
    }
  }

  dispatcher.backendStore.saveBindingsAndPolicy({
    ...(isLocal ? {} : { allow_cloud_for_builtin_roles: true }),
    capability_bindings: nextBindings,
  });
  dispatcher.reloadBackends();

  return {
    ok: true,
    backendName,
    modelId: selectedModelId,
    isLocal,
    latencyMs,
    discoveredModels: discoveredModels.slice(0, 50),
    boundSlots,
  };
}

export interface EnableKeylessWebSearchResult {
  ok: boolean;
  serverId?: string;
  roleId?: string;
  agentId?: string;
  alreadyConfigured?: boolean;
  messageZh?: string;
  messageEn?: string;
  error?: string;
}

function mergeMcpServerWildcard(
  existing: readonly RoleMcpToolBinding[] | undefined,
  serverId: string,
): RoleMcpToolBinding[] {
  const byServer = new Map<string, Set<string>>();
  for (const item of existing ?? []) {
    const set = byServer.get(item.server) ?? new Set<string>();
    for (const tool of item.allow) set.add(tool);
    byServer.set(item.server, set);
  }
  const target = byServer.get(serverId) ?? new Set<string>();
  target.add('*');
  byServer.set(serverId, target);
  return Array.from(byServer.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([server, allowSet]) => ({
      server,
      allow: allowSet.has('*') ? ['*'] : Array.from(allowSet).sort(),
    }));
}

/**
 * P61.4: Idempotently installs the built-in keyless DuckDuckGo MCP preset,
 * authorizes it via a user-layer role override on general-assistant's backing role
 * (never mutating shipped built-in role.yaml files), and binds it to general-assistant.
 */
export async function enableKeylessWebSearch(
  dispatcher: KestrelDockDispatcher,
): Promise<EnableKeylessWebSearchResult> {
  const preset = MCP_SERVER_PRESETS.find((p) => p.id === 'duckduckgo');
  if (!preset) {
    return {
      ok: false,
      error: 'Built-in duckduckgo MCP preset is unavailable',
    };
  }

  const existingServer = dispatcher.mcpPool.getServer('duckduckgo');
  const serverAlreadyEnabled = Boolean(existingServer && existingServer.enabled !== false);
  if (!existingServer) {
    await dispatcher.mcpPool.saveServer({
      id: 'duckduckgo',
      ...preset.config,
    });
  } else if (existingServer.enabled === false) {
    await dispatcher.mcpPool.saveServer({
      ...existingServer,
      id: 'duckduckgo',
      enabled: true,
    });
  }

  const generalAgent = dispatcher.agentRegistry.getAgent('general-assistant');
  const roleId = generalAgent?.role ?? 'general/researcher';
  const role = dispatcher.registry.get(roleId);
  if (!role) {
    return {
      ok: false,
      error: `Backing role '${roleId}' for general-assistant is unavailable`,
    };
  }

  const roleHasDuck = role.data_policy === 'cloud_allowed' &&
    role.mcp_tools.some((b) => b.server === 'duckduckgo' && (b.allow.includes('*') || b.allow.includes('search')));

  if (!roleHasDuck) {
    const slash = roleId.indexOf('/');
    if (slash <= 0 || slash === roleId.length - 1) {
      return { ok: false, error: `Invalid canonical role id '${roleId}'` };
    }
    const group = roleId.slice(0, slash);
    const name = roleId.slice(slash + 1);
    const nextRoleMcp = mergeMcpServerWildcard(role.mcp_tools, 'duckduckgo');
    await dispatcher.roleManager.saveRole({
      group,
      name,
      description: role.description,
      enabled: role.enabled,
      adapter: role.adapter,
      ...(role.worker_id ? { worker_id: role.worker_id } : {}),
      ...(role.allowed_workers?.length ? { allowed_workers: [...role.allowed_workers] } : {}),
      ...(role.default_worker ? { default_worker: role.default_worker } : {}),
      capability: role.capability,
      data_policy: 'cloud_allowed',
      pre_pipeline: role.pre_pipeline,
      post_pipeline: role.post_pipeline,
      ...(role.tool_command_profile ? { tool_command_profile: role.tool_command_profile } : {}),
      ...(role.on_failure_adapter ? { on_failure_adapter: role.on_failure_adapter } : {}),
      tools: [...role.tools],
      mcp_tools: nextRoleMcp,
      skills: [...role.skills],
      sandbox_profile: role.sandbox_profile,
      write_access: role.write_access,
      permission_tier: role.permission_tier,
      allow_nested_subagents: role.allow_nested_subagents,
      idempotent: role.idempotent,
      max_retries: role.max_retries,
      queue_priority: role.queue_priority,
      max_concurrent_tasks: role.max_concurrent_tasks ?? null,
      timeout_seconds: role.timeout_seconds,
      max_turns: role.max_turns,
      ...(role.result_schema ? { result_schema: role.result_schema } : {}),
      soulContent: role.soulContent,
    });
    dispatcher.reloadRegistry();
  }

  const refreshedAgent = dispatcher.agentRegistry.getAgent('general-assistant');
  const agentAlreadyBound = Boolean(
    refreshedAgent &&
    refreshedAgent.data_policy === 'cloud_allowed' &&
    (refreshedAgent.mcp_tools ?? []).some((b) => b.server === 'duckduckgo' && (b.allow.includes('*') || b.allow.includes('search'))),
  );

  if (!agentAlreadyBound) {
    const nextAgentMcp = mergeMcpServerWildcard(refreshedAgent?.mcp_tools, 'duckduckgo');
    dispatcher.agentRegistry.upsertAgentOverlay('general-assistant', {
      data_policy: 'cloud_allowed',
      mcp_tools: nextAgentMcp,
    });
  }

  const alreadyConfigured = serverAlreadyEnabled && roleHasDuck && agentAlreadyBound;
  return {
    ok: true,
    serverId: 'duckduckgo',
    roleId,
    agentId: 'general-assistant',
    alreadyConfigured,
    messageZh: alreadyConfigured
      ? '免 Key 联网搜索（DuckDuckGo MCP）已就绪，通用助手可直接联网检索。'
      : '已一键启用免 Key 联网搜索（DuckDuckGo MCP）并授权给通用助手，现在即可直接提问联网查询。',
    messageEn: alreadyConfigured
      ? 'Keyless web search (DuckDuckGo MCP) is already enabled for general-assistant.'
      : 'Keyless web search (DuckDuckGo MCP) is now enabled and authorized for general-assistant.',
  };
}

export interface CreateWorkerAssistantResult {
  ok: boolean;
  agentId?: string;
  workerId?: string;
  roleId?: string;
  alreadyExists?: boolean;
  messageZh?: string;
  messageEn?: string;
  error?: string;
}

/**
 * P62.4: On-demand creation of a user-level daily assistant backed by the vendor-agnostic
 * `general/cli_writer` role and pinned to a specific user-configured external CLI/ACP worker.
 * Stored purely in user-level agents.yaml (editable, disableable, deletable — never mutates built-in roles).
 */
export function createAssistantForExternalWorker(
  dispatcher: KestrelDockDispatcher,
  workerId: string,
): CreateWorkerAssistantResult {
  const cleanId = workerId.trim();
  const worker = dispatcher.workerRegistry.getWorker(cleanId);
  if (!worker) {
    return { ok: false, error: `Unknown external worker '${cleanId}'` };
  }
  if (!worker.enabled) {
    return { ok: false, error: `External worker '${cleanId}' is disabled; enable it first` };
  }
  const roleId = 'general/cli_writer';
  const role = dispatcher.registry.get(roleId);
  if (!role || !role.enabled || !role.groupEnabled) {
    return { ok: false, error: `Built-in vendor-agnostic role '${roleId}' is unavailable or disabled` };
  }

  const baseSlug = `${cleanId}-assistant`.toLowerCase().replace(/[^a-z0-9_-]/g, '-');
  const agentId = baseSlug.slice(0, 48);
  const existing = dispatcher.agentRegistry.getAgent(agentId);
  if (existing && existing.source === 'local_registry' && existing.preferred_worker === cleanId) {
    return {
      ok: true,
      agentId,
      workerId: cleanId,
      roleId: existing.role,
      alreadyExists: true,
      messageZh: `日常助手「${existing.nickname || existing.display_name || agentId}」（${agentId}）已存在，可直接前往对话页使用。`,
      messageEn: `Daily assistant '${agentId}' for worker '${cleanId}' already exists.`,
    };
  }

  const title = (worker.title || worker.id).trim();
  const nickname = `${title} 助手`.slice(0, 32);
  const dataPolicy: 'local_only' | 'cloud_allowed' =
    worker.network_policy === 'local_only' ? 'local_only' : 'cloud_allowed';

  dispatcher.agentRegistry.upsertAgent({
    id: agentId,
    role: roleId,
    owner: 'local',
    enabled: true,
    chat_exposure: 'assistant',
    nickname,
    avatar: '⚙',
    description: `基于外部 Worker ${title}（${cleanId}）的专属日常助手`,
    preferred_worker: cleanId,
    data_policy: dataPolicy,
    network_scope: dataPolicy === 'local_only' ? 'local_only' : 'any',
    memory_namespace: `worker_${cleanId}`.slice(0, 64),
    chat_pinned: true,
  });

  return {
    ok: true,
    agentId,
    workerId: cleanId,
    roleId,
    alreadyExists: false,
    messageZh: `已创建日常助手「${nickname}」（${agentId}），绑定外部 Worker ${cleanId}，现在可在对话侧栏直接使用。`,
    messageEn: `Created daily assistant '${agentId}' backed by external worker '${cleanId}'.`,
  };
}
