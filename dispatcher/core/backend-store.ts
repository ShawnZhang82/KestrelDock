import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { registerSecretForRedaction } from './secret-hygiene.js';
import type {
  BackendCapabilities,
  BackendConfig,
  BackendHealth,
  CapabilityBinding,
  CloudRolePolicy,
  DataPolicy,
} from './types.js';

const BACKEND_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/;
const ENV_REF_RE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const DEFAULT_CAPABILITIES: BackendCapabilities = {
  continuous_batching: true,
  prefix_cache: 'none',
  dynamic_lora: false,
  native_grammar: false,
};

export const UserBackendCapabilitiesSchema = z.object({
  continuous_batching: z.union([z.boolean(), z.literal('slot_based')]).default(true),
  prefix_cache: z.enum(['paged_ssd', 'apc_vram', 'slot_ram', 'none']).default('none'),
  dynamic_lora: z.boolean().default(false),
  native_grammar: z.boolean().default(false),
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
  is_local: z.boolean().default(false),
  capabilities: UserBackendCapabilitiesSchema.default({}),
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
  max_output_tokens: z.number().int().positive().default(4096),
});

export const UserBackendsFileSchema = z.object({
  version: z.literal(1).default(1),
  allow_cloud_for_builtin_roles: z.boolean().default(false),
  role_policy_overrides: z.record(z.string(), z.enum(['local_only', 'cloud_allowed'])).default({}),
  backends: z.record(z.string(), UserBackendEntrySchema).default({}),
  capability_bindings: z.record(z.string(), UserCapabilityBindingSchema).default({}),
});

export type UserBackendsFile = z.infer<typeof UserBackendsFileSchema>;
export type UserBackendEntry = z.infer<typeof UserBackendEntrySchema>;
export type UserCapabilityBindingEntry = z.infer<typeof UserCapabilityBindingSchema>;

export interface SaveBackendInput {
  driver?: BackendConfig['driver'];
  base_url: string;
  health_check?: string;
  api_key?: string;
  api_key_env?: string;
  clear_api_key?: boolean;
  is_local?: boolean;
  capabilities?: Partial<BackendCapabilities>;
}

export interface SaveBackendConfigInput {
  allow_cloud_for_builtin_roles?: boolean;
  role_policy_overrides?: Record<string, DataPolicy>;
  capability_bindings?: Record<
    string,
    {
      backend: string;
      model_id: string;
      reasoning_mode?: 'off' | 'low' | 'medium' | 'high';
      max_context_tokens?: number;
      max_output_tokens?: number;
    }
  >;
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
  source: 'profile' | 'user' | 'override';
  capabilities: BackendCapabilities;
  health: BackendHealth | null;
}

export interface PublicBackendsSnapshot {
  config_path: string;
  allow_cloud_for_builtin_roles: boolean;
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

export function normalizeBackendForRuntime(
  cfg: Pick<BackendConfig, 'driver' | 'base_url' | 'health_check' | 'api_key' | 'api_key_env' | 'is_local' | 'capabilities'>,
  env: NodeJS.ProcessEnv = process.env,
): BackendConfig {
  return {
    driver: cfg.driver,
    base_url: cfg.base_url.trim(),
    health_check: (cfg.health_check || '/v1/models').trim(),
    api_key: resolveBackendApiKey(cfg, env),
    ...(cfg.api_key_env?.trim() ? { api_key_env: cfg.api_key_env.trim() } : {}),
    is_local: Boolean(cfg.is_local),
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

  const capabilityBindings: Record<string, CapabilityBinding> = {};
  for (const [capName, binding] of Object.entries(params.baseProfileBindings)) {
    capabilityBindings[capName] = { ...binding };
  }
  for (const [capName, binding] of Object.entries(params.userFile.capability_bindings)) {
    if (!backends[binding.backend]) {
      throw new Error(
        `User capability binding '${capName}' references unknown backend '${binding.backend}'`,
      );
    }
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
      max_output_tokens: binding.max_output_tokens ?? base?.max_output_tokens ?? 4096,
    };
  }

  return {
    backends,
    capabilityBindings,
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
      return {
        name,
        driver: cfg.driver,
        base_url: cfg.base_url,
        health_check: cfg.health_check,
        is_local: cfg.is_local,
        has_api_key: Boolean(cfg.api_key),
        api_key_masked: maskApiKey(cfg.api_key),
        api_key_env: envName,
        api_key_env_set: envSet,
        source,
        capabilities: cfg.capabilities,
        health: healthMap?.get(name) ?? null,
      };
    });

    return {
      config_path: this.configPath,
      allow_cloud_for_builtin_roles: merged.cloudRolePolicy.allow_cloud_for_builtin_roles,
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
    let apiKeyToStore = '';
    if (input.clear_api_key) {
      apiKeyToStore = '';
    } else if (typeof input.api_key === 'string' && input.api_key.trim().length > 0) {
      apiKeyToStore = input.api_key.trim();
    } else {
      apiKeyToStore = this.userFile.backends[trimmedName]?.api_key ?? existing?.api_key ?? '';
    }

    const parsedEntry = UserBackendEntrySchema.parse({
      driver: input.driver ?? existing?.driver ?? 'openai_compat',
      base_url: input.base_url.trim(),
      health_check: (input.health_check ?? existing?.health_check ?? '/v1/models').trim(),
      api_key: apiKeyToStore,
      ...(envVarName ? { api_key_env: envVarName } : {}),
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
        .filter(([, b]) => b.backend === trimmedName)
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
          max_output_tokens: entry.max_output_tokens ?? existing?.max_output_tokens ?? 4096,
        });
      }
    }

    const nextOverrides: Record<string, DataPolicy> =
      input.role_policy_overrides !== undefined
        ? { ...input.role_policy_overrides }
        : { ...this.userFile.role_policy_overrides };

    const nextFile: UserBackendsFile = {
      ...this.userFile,
      allow_cloud_for_builtin_roles:
        input.allow_cloud_for_builtin_roles !== undefined
          ? Boolean(input.allow_cloud_for_builtin_roles)
          : this.userFile.allow_cloud_for_builtin_roles,
      role_policy_overrides: nextOverrides,
      capability_bindings: nextBindings,
    };

    saveUserBackendsFile(this.configPath, nextFile);
    this.userFile = nextFile;
    return this.getPublicSnapshot();
  }
}
