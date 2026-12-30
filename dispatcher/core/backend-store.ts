import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { registerSecretForRedaction } from './secret-hygiene.js';
import {
  REASONING_BUDGET_PRESETS,
  resolveEffectiveReasoningMode,
  type ReasoningBudgetPreset,
} from './reasoning-budget.js';
import type {
  BackendApiKeyEntry,
  BackendCapabilities,
  BackendCompatOptions,
  BackendConfig,
  BackendHealth,
  BackendKeyStrategy,
  BackendModelEntry,
  BackendProbeConfig,
  CapabilityBinding,
  CapabilityFallbackTarget,
  CloudRolePolicy,
  DataPolicy,
} from './types.js';

const BACKEND_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/;
const KEY_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
const ENV_REF_RE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const DEFAULT_CAPABILITIES: BackendCapabilities = {
  continuous_batching: true,
  prefix_cache: 'none',
  dynamic_lora: false,
  native_grammar: false,
};

export const DEFAULT_PROBE_CONFIG: BackendProbeConfig = {
  enabled: false,
  interval_seconds: 600,
  skip_if_recently_used_sec: 300,
  check_tool_calling: true,
  timeout_ms: 10000,
};

export const UserBackendCapabilitiesSchema = z.object({
  continuous_batching: z.union([z.boolean(), z.literal('slot_based')]).default(true),
  prefix_cache: z.enum(['paged_ssd', 'apc_vram', 'slot_ram', 'none']).default('none'),
  dynamic_lora: z.boolean().default(false),
  native_grammar: z.boolean().default(false),
});

export const UserBackendApiKeySchema = z.object({
  id: z.string().min(1).max(48).regex(KEY_ID_RE, 'Invalid API key id'),
  label: z.string().max(64).optional(),
  api_key: z.string().default(''),
  api_key_env: z.string().optional(),
  enabled: z.boolean().default(true),
  rpm_limit: z.number().int().positive().max(100000).optional(),
});

export const UserBackendCompatSchema = z.object({
  send_chat_template_kwargs: z.boolean().optional(),
  send_response_format: z.boolean().optional(),
});

export const UserBackendModelSchema = z.object({
  id: z.string().min(1).max(200),
  label: z.string().max(120).optional(),
  enabled: z.boolean().default(true),
  priority: z.number().int().min(0).max(1000).default(100),
  supports_tools: z.boolean().optional(),
  max_context_tokens: z.number().int().positive().optional(),
  max_output_tokens: z.number().int().positive().optional(),
});

export const UserBackendProbeSchema = z.object({
  enabled: z.boolean().default(false),
  interval_seconds: z.number().int().min(30).max(86400).default(600),
  skip_if_recently_used_sec: z.number().int().min(0).max(86400).default(300),
  check_tool_calling: z.boolean().default(true),
  timeout_ms: z.number().int().min(1000).max(60000).default(10000),
});

export const UserBackendEntrySchema = z.object({
  driver: z
    .enum([
      'omlx_openai',
      'vllm_openai',
      'sglang_openai',
      'llamacpp_openai',
      'openai_compat',
    ])
    .default('openai_compat'),
  base_url: z
    .string()
    .url()
    .refine((raw) => {
      try {
        const parsed = new URL(raw);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
      } catch {
        return false;
      }
    }, 'base_url must use http:// or https://'),
  health_check: z
    .string()
    .default('/v1/models')
    .refine(
      (val) => val.startsWith('/') && !val.startsWith('//') && !/\s/.test(val),
      'health_check must be a relative path starting with /',
    ),
  api_key: z.string().default(''),
  api_key_env: z.string().optional(),
  api_keys: z.array(UserBackendApiKeySchema).max(32).optional(),
  key_strategy: z.enum(['round_robin', 'failover']).optional(),
  compat: UserBackendCompatSchema.optional(),
  models: z.array(UserBackendModelSchema).max(200).optional(),
  probe: UserBackendProbeSchema.optional(),
  is_local: z.boolean().default(false),
  capabilities: UserBackendCapabilitiesSchema.prefault({}),
});

export const UserCapabilityFallbackSchema = z.object({
  backend: z.string().min(1),
  model_id: z.string().min(1),
  reasoning_mode: z.enum(['off', 'low', 'medium', 'high']).optional(),
  thinking_budget: z.number().int().positive().optional(),
  max_context_tokens: z.number().int().positive().optional(),
  max_output_tokens: z.number().int().positive().optional(),
});

export const UserCapabilityBindingSchema = z.object({
  backend: z.string().min(1),
  model_id: z.string().min(1),
  quant: z.string().optional(),
  adapter: z
    .object({
      id: z.string().min(1),
      checkpoint: z.string().optional(),
      path: z.string().optional(),
      sha256: z.string().optional(),
    })
    .nullable()
    .default(null),
  reasoning_mode: z.enum(['off', 'low', 'medium', 'high']).default('off'),
  thinking_budget: z.number().int().positive().optional(),
  max_context_tokens: z.number().int().positive().default(32768),
  max_output_tokens: z.number().int().positive().default(8192),
  supports_vision: z.boolean().optional(),
  fallbacks: z.array(UserCapabilityFallbackSchema).max(16).optional(),
});

export const UserBackendsFileSchema = z.object({
  version: z.literal(1).default(1),
  allow_cloud_for_builtin_roles: z.boolean().default(false),
  reasoning_budget: z.enum(REASONING_BUDGET_PRESETS).optional(),
  role_policy_overrides: z.record(z.string(), z.enum(['local_only', 'cloud_allowed'])).default({}),
  backends: z.record(z.string(), UserBackendEntrySchema).default({}),
  capability_bindings: z.record(z.string(), UserCapabilityBindingSchema).default({}),
});

export type UserBackendsFile = z.infer<typeof UserBackendsFileSchema>;
export type UserBackendEntry = z.infer<typeof UserBackendEntrySchema>;
export type UserCapabilityBindingEntry = z.infer<typeof UserCapabilityBindingSchema>;

export interface SaveBackendApiKeyInput {
  id: string;
  label?: string;
  api_key?: string;
  api_key_env?: string;
  clear_api_key?: boolean;
  enabled?: boolean;
  rpm_limit?: number;
}

export interface SaveBackendInput {
  driver?: BackendConfig['driver'];
  base_url: string;
  health_check?: string;
  api_key?: string;
  api_key_env?: string;
  clear_api_key?: boolean;
  api_keys?: SaveBackendApiKeyInput[];
  key_strategy?: BackendKeyStrategy;
  compat?: BackendCompatOptions;
  models?: Array<{
    id: string;
    label?: string;
    enabled?: boolean;
    priority?: number;
    supports_tools?: boolean;
    max_context_tokens?: number;
    max_output_tokens?: number;
  }>;
  probe?: Partial<BackendProbeConfig>;
  is_local?: boolean;
  capabilities?: Partial<BackendCapabilities>;
}

export interface SaveBackendConfigInput {
  allow_cloud_for_builtin_roles?: boolean;
  reasoning_budget?: ReasoningBudgetPreset;
  role_policy_overrides?: Record<string, DataPolicy>;
  capability_bindings?: Record<
    string,
    {
      backend: string;
      model_id: string;
      reasoning_mode?: 'off' | 'low' | 'medium' | 'high';
      max_context_tokens?: number;
      max_output_tokens?: number;
      fallbacks?: CapabilityFallbackTarget[];
    }
  >;
}

export interface PublicBackendApiKeyView {
  id: string;
  label: string;
  enabled: boolean;
  has_api_key: boolean;
  api_key_masked: string;
  api_key_env: string | null;
  api_key_env_set: boolean;
  rpm_limit: number | null;
}

export interface PublicBackendView {
  name: string;
  driver: BackendConfig['driver'];
  base_url: string;
  health_check: string;
  is_local: boolean;
  has_api_key: boolean;
  api_key_masked: string;
  api_key_env: string | null;
  api_key_env_set: boolean;
  api_keys: PublicBackendApiKeyView[];
  key_strategy: BackendKeyStrategy;
  compat: BackendCompatOptions;
  models: BackendModelEntry[];
  probe: BackendProbeConfig;
  source: 'profile' | 'user' | 'override';
  capabilities: BackendCapabilities;
  health: BackendHealth | null;
}

export interface PublicBackendsSnapshot {
  config_path: string;
  allow_cloud_for_builtin_roles: boolean;
  reasoning_budget: ReasoningBudgetPreset;
  role_policy_overrides: Record<string, DataPolicy>;
  backends: PublicBackendView[];
  capability_bindings: Record<string, CapabilityBinding>;
}

export function resolveBackendApiKey(
  cfg: { api_key?: string; api_key_env?: string },
  env: NodeJS.ProcessEnv = process.env,
): string {
  const envName = cfg.api_key_env?.trim();
  if (envName) {
    const fromEnv = env[envName]?.trim();
    if (fromEnv) {
      registerSecretForRedaction(fromEnv);
      return fromEnv;
    }
  }
  const raw = (cfg.api_key ?? '').trim();
  if (!raw) return '';
  const match = ENV_REF_RE.exec(raw);
  if (match?.[1]) {
    const resolved = env[match[1]]?.trim() ?? '';
    if (resolved) registerSecretForRedaction(resolved);
    return resolved;
  }
  registerSecretForRedaction(raw);
  return raw;
}

export function maskApiKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '****';
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`;
}

export function emptyUserBackendsFile(): UserBackendsFile {
  return {
    version: 1,
    allow_cloud_for_builtin_roles: false,
    role_policy_overrides: {},
    backends: {},
    capability_bindings: {},
  };
}

export function loadUserBackendsFile(filePath: string): {
  data: UserBackendsFile;
  raw: string;
  exists: boolean;
} {
  if (!fs.existsSync(filePath)) {
    return { data: emptyUserBackendsFile(), raw: '', exists: false };
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  if (!raw.trim()) {
    return { data: emptyUserBackendsFile(), raw, exists: true };
  }
  const parsed = UserBackendsFileSchema.parse(parseYaml(raw) ?? {});
  return { data: parsed, raw, exists: true };
}

export function saveUserBackendsFile(filePath: string, data: UserBackendsFile): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const validated = UserBackendsFileSchema.parse(data);
  const yamlText = stringifyYaml(validated);
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, yamlText, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Best-effort on platforms where chmod may be unsupported.
  }
}

export function defaultCompatForBackend(
  driver: BackendConfig['driver'],
  isLocal: boolean,
): BackendCompatOptions {
  return {
    send_chat_template_kwargs: isLocal || driver !== 'openai_compat',
    send_response_format: true,
  };
}

export function normalizeBackendForRuntime(
  cfg: Pick<
    BackendConfig,
    | 'driver'
    | 'base_url'
    | 'health_check'
    | 'api_key'
    | 'api_key_env'
    | 'api_keys'
    | 'key_strategy'
    | 'compat'
    | 'models'
    | 'probe'
    | 'is_local'
    | 'capabilities'
  >,
  env: NodeJS.ProcessEnv = process.env,
): BackendConfig {
  const isLocal = Boolean(cfg.is_local);
  const resolvedPool: BackendApiKeyEntry[] | undefined = Array.isArray(cfg.api_keys) && cfg.api_keys.length > 0
    ? cfg.api_keys.map((k) => ({
        id: k.id.trim(),
        ...(k.label?.trim() ? { label: k.label.trim() } : {}),
        api_key: resolveBackendApiKey(k, env),
        ...(k.api_key_env?.trim() ? { api_key_env: k.api_key_env.trim() } : {}),
        enabled: k.enabled !== false,
        ...(typeof k.rpm_limit === 'number' && k.rpm_limit > 0 ? { rpm_limit: k.rpm_limit } : {}),
      }))
    : undefined;
  const primaryApiKey = resolveBackendApiKey(cfg, env)
    || resolvedPool?.find((k) => k.enabled && k.api_key)?.api_key
    || '';
  const defaultCompat = defaultCompatForBackend(cfg.driver, isLocal);
  const compat: BackendCompatOptions = {
    send_chat_template_kwargs:
      cfg.compat?.send_chat_template_kwargs ?? defaultCompat.send_chat_template_kwargs,
    send_response_format:
      cfg.compat?.send_response_format ?? defaultCompat.send_response_format,
  };
  const models: BackendModelEntry[] | undefined = Array.isArray(cfg.models) && cfg.models.length > 0
    ? cfg.models.map((m) => ({
        id: m.id.trim(),
        ...(m.label?.trim() ? { label: m.label.trim() } : {}),
        enabled: m.enabled !== false,
        priority: typeof m.priority === 'number' && Number.isFinite(m.priority) ? Math.round(m.priority) : 100,
        ...(typeof m.supports_tools === 'boolean' ? { supports_tools: m.supports_tools } : {}),
        ...(typeof m.max_context_tokens === 'number' ? { max_context_tokens: m.max_context_tokens } : {}),
        ...(typeof m.max_output_tokens === 'number' ? { max_output_tokens: m.max_output_tokens } : {}),
      }))
    : undefined;
  const probe: BackendProbeConfig | undefined = cfg.probe
    ? {
        ...DEFAULT_PROBE_CONFIG,
        ...cfg.probe,
      }
    : undefined;
  return {
    driver: cfg.driver,
    base_url: cfg.base_url.trim(),
    health_check: (cfg.health_check || '/v1/models').trim(),
    api_key: primaryApiKey,
    ...(cfg.api_key_env?.trim() ? { api_key_env: cfg.api_key_env.trim() } : {}),
    ...(resolvedPool ? { api_keys: resolvedPool } : {}),
    ...(cfg.key_strategy ? { key_strategy: cfg.key_strategy } : {}),
    compat,
    ...(models ? { models } : {}),
    ...(probe ? { probe } : {}),
    is_local: isLocal,
    capabilities: { ...DEFAULT_CAPABILITIES, ...(cfg.capabilities ?? {}) },
  };
}

export function mergeBackendsAndBindings(params: {
  baseProfileBackends: Record<string, BackendConfig>;
  baseProfileBindings: Record<string, CapabilityBinding>;
  userFile: UserBackendsFile;
  env?: NodeJS.ProcessEnv;
}): {
  backends: Record<string, BackendConfig>;
  capabilityBindings: Record<string, CapabilityBinding>;
  reasoningBudget: ReasoningBudgetPreset;
  cloudRolePolicy: CloudRolePolicy;
} {
  const env = params.env ?? process.env;
  const backends: Record<string, BackendConfig> = {};

  for (const [name, cfg] of Object.entries(params.baseProfileBackends)) {
    backends[name] = normalizeBackendForRuntime(cfg, env);
  }
  for (const [name, cfg] of Object.entries(params.userFile.backends)) {
    backends[name] = normalizeBackendForRuntime(cfg, env);
  }

  const reasoningBudget: ReasoningBudgetPreset = params.userFile.reasoning_budget ?? 'large';
  const capabilityBindings: Record<string, CapabilityBinding> = {};
  for (const [capName, binding] of Object.entries(params.baseProfileBindings)) {
    capabilityBindings[capName] = {
      ...binding,
      reasoning_mode: resolveEffectiveReasoningMode(binding.reasoning_mode, reasoningBudget),
    };
  }
  for (const [capName, binding] of Object.entries(params.userFile.capability_bindings)) {
    if (!backends[binding.backend]) {
      throw new Error(
        `User capability binding '${capName}' references unknown backend '${binding.backend}'`,
      );
    }
    const fallbacks = Array.isArray(binding.fallbacks) && binding.fallbacks.length > 0
      ? binding.fallbacks.map((fb) => {
          if (!backends[fb.backend]) {
            throw new Error(
              `User capability binding '${capName}' fallback references unknown backend '${fb.backend}'`,
            );
          }
          return {
            backend: fb.backend,
            model_id: fb.model_id,
            ...(fb.reasoning_mode ? { reasoning_mode: fb.reasoning_mode } : {}),
            ...(fb.thinking_budget ? { thinking_budget: fb.thinking_budget } : {}),
            ...(fb.max_context_tokens ? { max_context_tokens: fb.max_context_tokens } : {}),
            ...(fb.max_output_tokens ? { max_output_tokens: fb.max_output_tokens } : {}),
          };
        })
      : undefined;
    const base = capabilityBindings[capName];
    capabilityBindings[capName] = {
      capability: capName,
      backend: binding.backend,
      model_id: binding.model_id,
      quant: binding.quant ?? base?.quant,
      adapter: binding.adapter ?? null,
      reasoning_mode: binding.reasoning_mode ?? base?.reasoning_mode ?? 'off',
      thinking_budget: binding.thinking_budget ?? base?.thinking_budget,
      max_context_tokens: binding.max_context_tokens ?? base?.max_context_tokens ?? 32768,
      max_output_tokens: binding.max_output_tokens ?? base?.max_output_tokens ?? 8192,
      ...((binding.supports_vision ?? base?.supports_vision) !== undefined
        ? { supports_vision: binding.supports_vision ?? base?.supports_vision }
        : {}),
      ...(fallbacks ? { fallbacks } : {}),
    };
  }

  return {
    backends,
    capabilityBindings,
    reasoningBudget,
    cloudRolePolicy: {
      allow_cloud_for_builtin_roles: params.userFile.allow_cloud_for_builtin_roles,
      role_policy_overrides: { ...params.userFile.role_policy_overrides },
    },
  };
}

export class UserBackendStore {
  public readonly configPath: string;
  private readonly baseProfileBackends: Record<string, BackendConfig>;
  private readonly baseProfileBindings: Record<string, CapabilityBinding>;
  private userFile: UserBackendsFile;

  constructor(params: {
    configPath: string;
    baseProfileBackends: Record<string, BackendConfig>;
    baseProfileBindings: Record<string, CapabilityBinding>;
  }) {
    this.configPath = params.configPath;
    this.baseProfileBackends = { ...params.baseProfileBackends };
    this.baseProfileBindings = { ...params.baseProfileBindings };
    this.userFile = loadUserBackendsFile(this.configPath).data;
  }

  public reloadFromDisk(): UserBackendsFile {
    this.userFile = loadUserBackendsFile(this.configPath).data;
    return this.userFile;
  }

  public getMerged(): {
    backends: Record<string, BackendConfig>;
    capabilityBindings: Record<string, CapabilityBinding>;
    reasoningBudget: ReasoningBudgetPreset;
    cloudRolePolicy: CloudRolePolicy;
  } {
    return mergeBackendsAndBindings({
      baseProfileBackends: this.baseProfileBackends,
      baseProfileBindings: this.baseProfileBindings,
      userFile: this.userFile,
    });
  }

  public getPublicSnapshot(healthMap?: Map<string, BackendHealth>): PublicBackendsSnapshot {
    const merged = this.getMerged();
    const backends: PublicBackendView[] = Object.entries(merged.backends).map(([name, cfg]) => {
      const inProfile = Boolean(this.baseProfileBackends[name]);
      const inUser = Boolean(this.userFile.backends[name]);
      const source: 'profile' | 'user' | 'override' =
        inProfile && inUser ? 'override' : inUser ? 'user' : 'profile';
      const envName = cfg.api_key_env?.trim() || null;
      const envSet = Boolean(envName && process.env[envName]?.trim());
      const publicKeys: PublicBackendApiKeyView[] = (cfg.api_keys ?? []).map((k) => {
        const kEnv = k.api_key_env?.trim() || null;
        return {
          id: k.id,
          label: k.label || k.id,
          enabled: k.enabled !== false,
          has_api_key: Boolean(k.api_key),
          api_key_masked: maskApiKey(k.api_key),
          api_key_env: kEnv,
          api_key_env_set: Boolean(kEnv && process.env[kEnv]?.trim()),
          rpm_limit: typeof k.rpm_limit === 'number' ? k.rpm_limit : null,
        };
      });
      return {
        name,
        driver: cfg.driver,
        base_url: cfg.base_url,
        health_check: cfg.health_check,
        is_local: cfg.is_local,
        has_api_key: Boolean(cfg.api_key) || publicKeys.some((k) => k.enabled && k.has_api_key),
        api_key_masked: maskApiKey(cfg.api_key),
        api_key_env: envName,
        api_key_env_set: envSet,
        api_keys: publicKeys,
        key_strategy: cfg.key_strategy ?? 'round_robin',
        compat: cfg.compat ?? defaultCompatForBackend(cfg.driver, cfg.is_local),
        models: (cfg.models ?? []).map((m) => ({ ...m })),
        probe: cfg.probe ? { ...DEFAULT_PROBE_CONFIG, ...cfg.probe } : { ...DEFAULT_PROBE_CONFIG },
        source,
        capabilities: cfg.capabilities,
        health: healthMap?.get(name) ?? null,
      };
    });

    return {
      config_path: this.configPath,
      allow_cloud_for_builtin_roles: merged.cloudRolePolicy.allow_cloud_for_builtin_roles,
      reasoning_budget: merged.reasoningBudget,
      role_policy_overrides: { ...merged.cloudRolePolicy.role_policy_overrides },
      backends,
      capability_bindings: merged.capabilityBindings,
    };
  }

  public saveBackend(name: string, input: SaveBackendInput): PublicBackendView {
    const trimmedName = name.trim();
    if (!BACKEND_NAME_RE.test(trimmedName)) {
      throw new Error(
        `Invalid backend name '${trimmedName}': must start with a letter and contain only [a-zA-Z0-9_-] (max 48 chars)`,
      );
    }
    const envVarName = input.api_key_env?.trim();
    if (envVarName && !ENV_VAR_NAME_RE.test(envVarName)) {
      throw new Error(
        `Invalid api_key_env '${envVarName}': must be a valid environment variable name`,
      );
    }

    const existing = this.userFile.backends[trimmedName] ?? this.baseProfileBackends[trimmedName];
    const existingUser = this.userFile.backends[trimmedName];
    let apiKeyToStore = '';
    if (input.clear_api_key) {
      apiKeyToStore = '';
    } else if (typeof input.api_key === 'string' && input.api_key.trim().length > 0) {
      apiKeyToStore = input.api_key.trim();
    } else {
      apiKeyToStore = existingUser?.api_key ?? existing?.api_key ?? '';
    }

    let apiKeysToStore: UserBackendEntry['api_keys'] = existingUser?.api_keys;
    if (Array.isArray(input.api_keys)) {
      const existingById = new Map((existingUser?.api_keys ?? []).map((k) => [k.id, k]));
      const seenIds = new Set<string>();
      apiKeysToStore = input.api_keys.map((item) => {
        const keyId = item.id.trim();
        if (!KEY_ID_RE.test(keyId)) {
          throw new Error(`Invalid API key id '${keyId}': must match [a-zA-Z0-9._-] (max 48 chars)`);
        }
        if (seenIds.has(keyId)) {
          throw new Error(`Duplicate API key id '${keyId}' in backend '${trimmedName}'`);
        }
        seenIds.add(keyId);
        const itemEnv = item.api_key_env?.trim();
        if (itemEnv && !ENV_VAR_NAME_RE.test(itemEnv)) {
          throw new Error(`Invalid api_key_env '${itemEnv}' on key '${keyId}'`);
        }
        const prev = existingById.get(keyId);
        let storedSecret = '';
        if (item.clear_api_key) {
          storedSecret = '';
        } else if (typeof item.api_key === 'string' && item.api_key.trim().length > 0) {
          storedSecret = item.api_key.trim();
        } else {
          storedSecret = prev?.api_key ?? '';
        }
        return UserBackendApiKeySchema.parse({
          id: keyId,
          ...(item.label?.trim() ? { label: item.label.trim() } : prev?.label ? { label: prev.label } : {}),
          api_key: storedSecret,
          ...(itemEnv ? { api_key_env: itemEnv } : {}),
          enabled: item.enabled !== undefined ? Boolean(item.enabled) : (prev?.enabled ?? true),
          ...(typeof item.rpm_limit === 'number' && item.rpm_limit > 0 ? { rpm_limit: item.rpm_limit } : {}),
        });
      });
    }

    let modelsToStore: UserBackendEntry['models'] = existingUser?.models;
    if (Array.isArray(input.models)) {
      const seenModels = new Set<string>();
      modelsToStore = input.models
        .filter((m) => m && typeof m.id === 'string' && m.id.trim().length > 0)
        .map((m) => {
          const mid = m.id.trim();
          if (seenModels.has(mid)) {
            throw new Error(`Duplicate model id '${mid}' in backend '${trimmedName}'`);
          }
          seenModels.add(mid);
          return UserBackendModelSchema.parse({
            id: mid,
            ...(m.label?.trim() ? { label: m.label.trim() } : {}),
            enabled: m.enabled !== false,
            priority: typeof m.priority === 'number' ? Math.round(m.priority) : 100,
            ...(typeof m.supports_tools === 'boolean' ? { supports_tools: m.supports_tools } : {}),
            ...(typeof m.max_context_tokens === 'number' ? { max_context_tokens: m.max_context_tokens } : {}),
            ...(typeof m.max_output_tokens === 'number' ? { max_output_tokens: m.max_output_tokens } : {}),
          });
        });
    }

    const probeToStore = input.probe !== undefined
      ? UserBackendProbeSchema.parse({
          ...(existingUser?.probe ?? DEFAULT_PROBE_CONFIG),
          ...input.probe,
        })
      : existingUser?.probe;

    const compatToStore = input.compat !== undefined
      ? UserBackendCompatSchema.parse({
          ...(existingUser?.compat ?? {}),
          ...input.compat,
        })
      : existingUser?.compat;

    const parsedEntry = UserBackendEntrySchema.parse({
      driver: input.driver ?? existing?.driver ?? 'openai_compat',
      base_url: input.base_url.trim(),
      health_check: (input.health_check ?? existing?.health_check ?? '/v1/models').trim(),
      api_key: apiKeyToStore,
      ...(envVarName ? { api_key_env: envVarName } : {}),
      ...(apiKeysToStore && apiKeysToStore.length > 0 ? { api_keys: apiKeysToStore } : {}),
      key_strategy: input.key_strategy ?? existingUser?.key_strategy ?? 'round_robin',
      ...(compatToStore ? { compat: compatToStore } : {}),
      ...(modelsToStore && modelsToStore.length > 0 ? { models: modelsToStore } : {}),
      ...(probeToStore ? { probe: probeToStore } : {}),
      is_local: input.is_local ?? existing?.is_local ?? false,
      capabilities: {
        ...DEFAULT_CAPABILITIES,
        ...(existing?.capabilities ?? {}),
        ...(input.capabilities ?? {}),
      },
    });

    const nextFile: UserBackendsFile = {
      ...this.userFile,
      backends: {
        ...this.userFile.backends,
        [trimmedName]: parsedEntry,
      },
    };
    saveUserBackendsFile(this.configPath, nextFile);
    this.userFile = nextFile;
    return this.getPublicSnapshot().backends.find((b) => b.name === trimmedName)!;
  }

  public deleteBackend(name: string): { removed: boolean; fell_back_to_profile: boolean } {
    const trimmedName = name.trim();
    if (!this.userFile.backends[trimmedName]) {
      return { removed: false, fell_back_to_profile: false };
    }

    const hasProfileFallback = Boolean(this.baseProfileBackends[trimmedName]);
    if (!hasProfileFallback) {
      const merged = this.getMerged();
      const referencing = Object.entries(merged.capabilityBindings)
        .filter(([, b]) => b.backend === trimmedName || (b.fallbacks ?? []).some((fb) => fb.backend === trimmedName))
        .map(([cap]) => cap);
      if (referencing.length > 0) {
        throw new Error(
          `Cannot delete backend '${trimmedName}': still referenced by capability binding(s): ${referencing.join(', ')}. Rebind them first.`,
        );
      }
    }

    const nextBackends = { ...this.userFile.backends };
    delete nextBackends[trimmedName];
    const nextFile: UserBackendsFile = {
      ...this.userFile,
      backends: nextBackends,
    };
    saveUserBackendsFile(this.configPath, nextFile);
    this.userFile = nextFile;
    return { removed: true, fell_back_to_profile: hasProfileFallback };
  }

  public setModelEnabled(
    backendName: string,
    modelId: string,
    enabled: boolean,
    extra: Partial<Omit<BackendModelEntry, 'id' | 'enabled'>> = {},
  ): PublicBackendView {
    const trimmedBackend = backendName.trim();
    const trimmedModel = modelId.trim();
    if (!trimmedModel) throw new Error('model_id is required');
    const merged = this.getMerged().backends[trimmedBackend];
    if (!merged) throw new Error(`Unknown backend '${trimmedBackend}'`);
    const existingEntry = this.userFile.backends[trimmedBackend] ?? UserBackendEntrySchema.parse({
      driver: merged.driver,
      base_url: merged.base_url,
      health_check: merged.health_check,
      api_key: merged.api_key,
      ...(merged.api_key_env ? { api_key_env: merged.api_key_env } : {}),
      is_local: merged.is_local,
      capabilities: merged.capabilities,
    });
    const list = [...(existingEntry.models ?? [])];
    const idx = list.findIndex((m) => m.id === trimmedModel);
    if (idx >= 0) {
      list[idx] = UserBackendModelSchema.parse({
        ...list[idx]!,
        ...extra,
        id: trimmedModel,
        enabled: Boolean(enabled),
      });
    } else {
      list.push(
        UserBackendModelSchema.parse({
          id: trimmedModel,
          enabled: Boolean(enabled),
          priority: extra.priority ?? 100,
          ...(extra.label ? { label: extra.label } : {}),
          ...(typeof extra.supports_tools === 'boolean' ? { supports_tools: extra.supports_tools } : {}),
          ...(typeof extra.max_context_tokens === 'number' ? { max_context_tokens: extra.max_context_tokens } : {}),
          ...(typeof extra.max_output_tokens === 'number' ? { max_output_tokens: extra.max_output_tokens } : {}),
        }),
      );
    }
    const nextFile: UserBackendsFile = {
      ...this.userFile,
      backends: {
        ...this.userFile.backends,
        [trimmedBackend]: {
          ...existingEntry,
          models: list,
        },
      },
    };
    saveUserBackendsFile(this.configPath, nextFile);
    this.userFile = nextFile;
    return this.getPublicSnapshot().backends.find((b) => b.name === trimmedBackend)!;
  }

  public setKeyEnabled(backendName: string, keyId: string, enabled: boolean): PublicBackendView {
    const trimmedBackend = backendName.trim();
    const trimmedKey = keyId.trim();
    const existingEntry = this.userFile.backends[trimmedBackend];
    if (!existingEntry || !Array.isArray(existingEntry.api_keys)) {
      throw new Error(`Backend '${trimmedBackend}' has no multi-key pool configured`);
    }
    const idx = existingEntry.api_keys.findIndex((k) => k.id === trimmedKey);
    if (idx < 0) {
      throw new Error(`API key '${trimmedKey}' not found in backend '${trimmedBackend}'`);
    }
    const nextKeys = existingEntry.api_keys.map((k, i) =>
      i === idx ? { ...k, enabled: Boolean(enabled) } : k,
    );
    const nextFile: UserBackendsFile = {
      ...this.userFile,
      backends: {
        ...this.userFile.backends,
        [trimmedBackend]: {
          ...existingEntry,
          api_keys: nextKeys,
        },
      },
    };
    saveUserBackendsFile(this.configPath, nextFile);
    this.userFile = nextFile;
    return this.getPublicSnapshot().backends.find((b) => b.name === trimmedBackend)!;
  }

  public saveBindingsAndPolicy(input: SaveBackendConfigInput): PublicBackendsSnapshot {
    const mergedBackends = this.getMerged().backends;
    const nextBindings = { ...this.userFile.capability_bindings };

    if (input.capability_bindings) {
      for (const [capName, entry] of Object.entries(input.capability_bindings)) {
        const trimmedCap = capName.trim();
        if (!trimmedCap) continue;
        if (!mergedBackends[entry.backend]) {
          throw new Error(
            `Capability '${trimmedCap}' references unknown backend '${entry.backend}'`,
          );
        }
        let validatedFallbacks: CapabilityFallbackTarget[] | undefined;
        if (Array.isArray(entry.fallbacks)) {
          validatedFallbacks = entry.fallbacks
            .filter((fb) => fb && typeof fb.backend === 'string' && typeof fb.model_id === 'string' && fb.backend.trim() && fb.model_id.trim())
            .map((fb) => {
              const fbBackend = fb.backend.trim();
              if (!mergedBackends[fbBackend]) {
                throw new Error(
                  `Capability '${trimmedCap}' fallback references unknown backend '${fbBackend}'`,
                );
              }
              return UserCapabilityFallbackSchema.parse({
                backend: fbBackend,
                model_id: fb.model_id.trim(),
                ...(fb.reasoning_mode ? { reasoning_mode: fb.reasoning_mode } : {}),
                ...(fb.thinking_budget ? { thinking_budget: fb.thinking_budget } : {}),
                ...(fb.max_context_tokens ? { max_context_tokens: fb.max_context_tokens } : {}),
                ...(fb.max_output_tokens ? { max_output_tokens: fb.max_output_tokens } : {}),
              });
            });
        }
        const existing =
          this.userFile.capability_bindings[trimmedCap] ?? this.baseProfileBindings[trimmedCap];
        nextBindings[trimmedCap] = UserCapabilityBindingSchema.parse({
          backend: entry.backend.trim(),
          model_id: entry.model_id.trim(),
          quant: existing?.quant,
          adapter: existing?.adapter ?? null,
          reasoning_mode: entry.reasoning_mode ?? existing?.reasoning_mode ?? 'off',
          thinking_budget: existing?.thinking_budget,
          max_context_tokens: entry.max_context_tokens ?? existing?.max_context_tokens ?? 32768,
          max_output_tokens: entry.max_output_tokens ?? existing?.max_output_tokens ?? 8192,
          ...(validatedFallbacks !== undefined
            ? (validatedFallbacks.length > 0 ? { fallbacks: validatedFallbacks } : {})
            : (existing?.fallbacks && existing.fallbacks.length > 0 ? { fallbacks: existing.fallbacks } : {})),
        });
      }
    }

    const nextOverrides: Record<string, DataPolicy> =
      input.role_policy_overrides !== undefined
        ? { ...input.role_policy_overrides }
        : { ...this.userFile.role_policy_overrides };

    const nextBudget =
      input.reasoning_budget !== undefined
        ? z.enum(REASONING_BUDGET_PRESETS).parse(input.reasoning_budget)
        : this.userFile.reasoning_budget;

    const nextFile: UserBackendsFile = {
      ...this.userFile,
      allow_cloud_for_builtin_roles:
        input.allow_cloud_for_builtin_roles !== undefined
          ? Boolean(input.allow_cloud_for_builtin_roles)
          : this.userFile.allow_cloud_for_builtin_roles,
      ...(nextBudget !== undefined ? { reasoning_budget: nextBudget } : {}),
      role_policy_overrides: nextOverrides,
      capability_bindings: nextBindings,
    };

    saveUserBackendsFile(this.configPath, nextFile);
    this.userFile = nextFile;
    return this.getPublicSnapshot();
  }

  public getReasoningBudget(): ReasoningBudgetPreset {
    return this.userFile.reasoning_budget ?? 'large';
  }

  public setReasoningBudget(preset: ReasoningBudgetPreset): PublicBackendsSnapshot {
    const validated = z.enum(REASONING_BUDGET_PRESETS).parse(preset);
    const nextFile: UserBackendsFile = {
      ...this.userFile,
      reasoning_budget: validated,
    };
    saveUserBackendsFile(this.configPath, nextFile);
    this.userFile = nextFile;
    return this.getPublicSnapshot();
  }
}
