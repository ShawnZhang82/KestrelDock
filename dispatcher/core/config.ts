import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { detectDeviceProfile } from './device-identity.js';
import {
  loadUserBackendsFile,
  mergeBackendsAndBindings,
  normalizeBackendForRuntime,
} from './backend-store.js';
import type {
  BackendConfig,
  CapabilityBinding,
  CloudRolePolicy,
  StructuredOutputMode,
} from './types.js';

const BackendCapabilitiesSchema = z.object({
  continuous_batching: z.union([z.boolean(), z.literal('slot_based')]).default(true),
  prefix_cache: z.enum(['paged_ssd', 'apc_vram', 'slot_ram', 'none']).default('none'),
  dynamic_lora: z.boolean().default(false),
  native_grammar: z.boolean().default(false),
});

const BackendConfigSchema = z.object({
  driver: z.enum([
    'omlx_openai',
    'vllm_openai',
    'sglang_openai',
    'llamacpp_openai',
    'openai_compat',
  ]),
  base_url: z.string().url(),
  health_check: z.string().default('/v1/models'),
  api_key: z.string().default('local'),
  api_key_env: z.string().optional(),
  is_local: z.boolean().default(true),
  capabilities: BackendCapabilitiesSchema.prefault({}),
});

const AdapterSpecSchema = z
  .object({
    id: z.string().min(1),
    checkpoint: z.string().optional(),
    path: z.string().optional(),
    sha256: z.string().optional(),
  })
  .nullable();

const CapabilityBindingSchema = z.object({
  backend: z.string().min(1),
  model_id: z.string().min(1),
  quant: z.string().optional(),
  adapter: AdapterSpecSchema.default(null),
  reasoning_mode: z.enum(['off', 'low', 'medium', 'high']).default('off'),
  thinking_budget: z.number().int().positive().optional(),
  max_context_tokens: z.number().int().positive().default(32768),
  max_output_tokens: z.number().int().positive().default(2048),
  supports_vision: z.boolean().optional(),
});

const ConcurrencySchema = z.object({
  max_queue_size: z.number().int().min(1).max(256).default(32),
  active_model_workers: z.number().int().min(1).max(64).default(2),
  active_tool_workers: z.number().int().min(1).max(64).default(4),
  degrade_on_warn_to: z.number().int().min(1).max(64).default(1),
  degrade_on_critical_to: z.number().int().min(1).max(64).default(1),
});

const LifecycleSchema = z.object({
  enabled: z.boolean().default(true),
  dry_run: z.boolean().default(true),
  scan_interval_hours: z.number().int().min(1).max(720).default(24),
  quarantine_days: z.number().int().min(1).max(90).default(7),
  worker_logs: z.object({
    max_file_mb: z.number().min(0.1).max(1024).default(5),
    rotate_count: z.number().int().min(0).max(32).default(3),
    retention_days: z.number().int().min(1).max(3650).default(7),
  }).prefault({}),
  events: z.object({
    max_file_mb: z.number().min(0.1).max(1024).default(5),
    rotate_count: z.number().int().min(0).max(32).default(3),
    retention_days: z.number().int().min(1).max(3650).default(30),
    compress: z.boolean().default(true),
  }).prefault({}),
  metrics: z.object({
    retention_days: z.number().int().min(1).max(3650).default(30),
    max_samples: z.number().int().min(100).max(1_000_000).default(100_000),
    gauge_sample_interval_seconds: z.number().int().min(1).max(3600).default(60),
  }).prefault({}),
  conversations: z.object({
    retention_days: z.number().int().min(1).max(3650).default(90),
  }).prefault({}),
  task_records: z.object({
    retention_days: z.number().int().min(1).max(3650).default(180),
  }).prefault({}),
  task_artifacts: z.object({
    retention_days: z.number().int().min(1).max(3650).default(30),
  }).prefault({}),
  outputs: z.object({
    retention_days: z.number().int().min(1).max(3650).default(30),
  }).prefault({}),
  protection: z.object({
    running: z.boolean().default(true),
    pending_approval: z.boolean().default(true),
    pinned_artifacts: z.boolean().default(true),
    active_projects: z.boolean().default(true),
    failed_tasks_days: z.number().int().min(0).max(3650).default(14),
  }).prefault({}),
  disk: z.object({
    warning_percent: z.number().min(1).max(100).default(70),
    cleanup_percent: z.number().min(1).max(100).default(85),
    emergency_percent: z.number().min(1).max(100).default(92),
  }).prefault({}),
  alerts: z.object({
    enabled: z.boolean().default(true),
    hysteresis_percent: z.number().min(0).max(25).default(5),
    sustained_samples: z.number().int().min(1).max(10).default(2),
    sample_cooldown_seconds: z.number().int().min(1).max(86400).default(300),
    growth_anomaly_multiplier: z.number().min(1).max(20).default(3),
    minimum_growth_bytes_per_day: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(1073741824),
    dedupe_window_minutes: z.number().int().min(1).max(1440).default(60),
  }).prefault({}),
}).prefault({});

export type LifecycleConfig = z.infer<typeof LifecycleSchema>;

const SystemBaseSchema = z.object({
  version: z.literal(3),
  paths: z.object({
    user_data_dir: z.string().default('~/.kestreldock'),
    runs_dir: z.string().default('~/.kestreldock/runs'),
    outputs_dir: z.string().default('~/.kestreldock/outputs'),
    conversations_dir: z.string().default('~/.kestreldock/conversations'),
    projects_dir: z.string().default('~/.kestreldock/projects'),
    workspaces_dir: z.string().default('~/.kestreldock/workspaces'),
    roles_registry: z.string().default('./roles/registry.yaml'),
    sqlite_db: z.string().default('~/.kestreldock/runs/state.sqlite'),
  }),
  lifecycle: LifecycleSchema,
  dispatcher: z.object({
    default_profile: z.string().default('auto'),
    default_queue_timeout_seconds: z.number().int().positive().default(600),
    max_wait_seconds: z.number().int().min(1).max(60).default(25),
    poll_hint_ms: z.number().int().min(200).max(10000).default(1500),
    max_starvation_ms: z.number().int().min(1000).default(30000),
    retry_base_delay_ms: z.number().int().min(10).max(60000).default(1500),
    graceful_kill_timeout_ms: z.number().int().min(500).default(3000),
    artifact_default_chunk_bytes: z.number().int().min(1024).default(32768),
    artifact_max_chunk_bytes: z.number().int().min(4096).default(131072),
    structured_output_mode: z
      .enum(['extract_markdown', 'direct_json'])
      .default('extract_markdown'),
  }),
  tool_command_profiles: z
    .record(
      z.string().min(1),
      z.object({
        allow_auto_detect: z.boolean().default(true),
        commands: z.record(z.string().min(1), z.array(z.string().min(1)).min(1)).default({}),
      }),
    )
    .default({}),
  security: z
    .object({
      trust_mode: z.enum(['personal', 'team']).default('personal'),
      allow_master_operator: z.boolean().default(true),
      enforce_tenant_isolation: z.boolean().default(false),
      allowed_workspaces: z.array(z.string().min(1)).default([]),
      shell_extra_allow_patterns: z.array(z.string().min(1)).default([]),
      shell_extra_deny_patterns: z.array(z.string().min(1)).default([]),
      mcp_tool_groups: z.array(z.string().min(1)).optional(),
      mcp_verbose_default: z.boolean().default(false),
      lightweight_tool_runner: z.boolean().default(true),
    })
    .prefault({}),
  modules: z
    .object({
      local_models: z.boolean().default(true),
      autonomous_agents: z.boolean().default(true),
      workflow_engine: z.boolean().default(true),
      federation: z.boolean().default(true),
    })
    .prefault({}),
  concurrency: ConcurrencySchema,
});

const ProfileSchema = z.object({
  profile: z.string().min(1),
  platform: z.object({
    os: z.enum(['macos', 'linux', 'windows', 'generic']).default('generic'),
    sandbox_provider: z
      .enum(['macos_seatbelt', 'linux_bwrap', 'windows_restricted', 'docker', 'none'])
      .default('none'),
    workspace_provider: z
      .enum(['git_worktree_apfs', 'git_worktree_reflink', 'git_worktree_generic'])
      .default('git_worktree_generic'),
    resource_monitor: z
      .enum(['macos_unified_mem', 'nvidia_nvml', 'generic_os'])
      .default('generic_os'),
  }),
  concurrency: ConcurrencySchema.partial().optional(),
  backends: z.record(z.string(), BackendConfigSchema),
  capability_bindings: z.record(z.string(), CapabilityBindingSchema),
});

export type TrustMode = 'personal' | 'team';

export interface LoadedConfig {
  projectRoot: string;
  profileName: string;
  profileConfigHash: string;
  paths: {
    userDataDir: string;
    runsDir: string;
    outputsDir: string;
    conversationsDir: string;
    projectsDir: string;
    projectsFile: string;
    workspacesDir: string;
    rolesRegistry: string;
    userRolesDir: string;
    userSkillsDir: string;
    mcpServersFile: string;
    workersFile: string;
    backendsFile?: string;
    nodesFile: string;
    gatewayFile: string;
    customToolsDir: string;
    sqliteDb: string;
  };
  lifecycle: LifecycleConfig;
  security: {
    trustMode?: TrustMode;
    allowMasterOperator?: boolean;
    enforceTenantIsolation?: boolean;
    allowedWorkspaces: string[];
    shellExtraAllowPatterns?: string[];
    shellExtraDenyPatterns?: string[];
    mcpToolGroups?: string[];
    mcpVerboseDefault?: boolean;
    lightweightToolRunner?: boolean;
  };
  modules?: {
    localModels: boolean;
    autonomousAgents: boolean;
    workflowEngine: boolean;
    federation: boolean;
  };
  dispatcher: {
    defaultProfile: string;
    defaultQueueTimeoutSeconds: number;
    maxWaitSeconds: number;
    pollHintMs: number;
    maxStarvationMs: number;
    retryBaseDelayMs: number;
    gracefulKillTimeoutMs: number;
    artifactDefaultChunkBytes: number;
    artifactMaxChunkBytes: number;
    structuredOutputMode: StructuredOutputMode;
  };
  toolCommandProfiles: Record<
    string,
    {
      allow_auto_detect: boolean;
      commands: Record<string, string[]>;
    }
  >;
  platform: z.infer<typeof ProfileSchema>['platform'];
  concurrency: z.infer<typeof ConcurrencySchema>;
  backends: Record<string, BackendConfig>;
  capabilityBindings: Record<string, CapabilityBinding>;
  baseProfileBackends?: Record<string, BackendConfig>;
  baseProfileCapabilityBindings?: Record<string, CapabilityBinding>;
  cloudRolePolicy?: CloudRolePolicy;
}

export interface LoadConfigOptions {
  projectRoot?: string;
  profileName?: string;
  profilePath?: string;
}

function isKestrelDockRoot(dir: string): boolean {
  return (
    fs.existsSync(path.join(dir, 'dispatcher', 'config', 'system.base.yaml')) &&
    fs.existsSync(path.join(dir, 'roles', 'registry.yaml'))
  );
}

/**
 * Resolves the KestrelDock installation root so global CLI (`kestreldock`) and
 * MCP servers work cleanly regardless of the caller's current working directory.
 */
export function resolveProjectRoot(startDir?: string): string {
  const candidates: string[] = [];
  if (startDir) candidates.push(path.resolve(startDir));
  if (process.env['KESTRELDOCK_HOME']) {
    candidates.push(path.resolve(process.env['KESTRELDOCK_HOME']));
  }
  candidates.push(path.resolve(process.cwd()));

  // Package install root derived from this module's location (supports dist/ and src/)
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  candidates.push(
    path.resolve(thisDir, '..', '..'),
    path.resolve(thisDir, '..', '..', '..'),
  );

  for (const base of candidates) {
    let current = base;
    for (let i = 0; i < 6; i++) {
      if (isKestrelDockRoot(current)) {
        return current;
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  return path.resolve(startDir ?? process.cwd());
}

function resolveConfiguredPath(projectRoot: string, rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.resolve(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(projectRoot, trimmed);
}

export function loadConfig(options: LoadConfigOptions = {}): LoadedConfig {
  const projectRoot = resolveProjectRoot(options.projectRoot);
  const basePath = path.join(projectRoot, 'dispatcher', 'config', 'system.base.yaml');
  if (!fs.existsSync(basePath)) {
    throw new Error(`Missing system.base.yaml at ${basePath}`);
  }

  const baseRaw = fs.readFileSync(basePath, 'utf8');
  const base = SystemBaseSchema.parse(parseYaml(baseRaw));

  const rawRequestedProfile =
    options.profileName ??
    process.env['KESTRELDOCK_PROFILE'] ??
    base.dispatcher.default_profile;
  const requestedProfile =
    rawRequestedProfile === 'auto' || !rawRequestedProfile
      ? detectDeviceProfile()
      : rawRequestedProfile;

  let profileFilePath: string;
  if (options.profilePath) {
    profileFilePath = path.resolve(projectRoot, options.profilePath);
  } else {
    const localOverride = path.join(
      projectRoot,
      'dispatcher',
      'config',
      'profiles',
      `${requestedProfile}.local.yaml`,
    );
    const standardPath = path.join(
      projectRoot,
      'dispatcher',
      'config',
      'profiles',
      `${requestedProfile}.yaml`,
    );
    profileFilePath = fs.existsSync(localOverride) ? localOverride : standardPath;
  }

  if (!fs.existsSync(profileFilePath)) {
    throw new Error(`Profile YAML not found: ${profileFilePath}`);
  }

  const profileRaw = fs.readFileSync(profileFilePath, 'utf8');
  const profile = ProfileSchema.parse(parseYaml(profileRaw));

  // Verify every capability binding references an existing backend
  const capabilityBindings: Record<string, CapabilityBinding> = {};
  for (const [capName, binding] of Object.entries(profile.capability_bindings)) {
    if (!profile.backends[binding.backend]) {
      throw new Error(
        `Capability '${capName}' references unknown backend '${binding.backend}' in profile '${profile.profile}'`,
      );
    }
    capabilityBindings[capName] = {
      capability: capName,
      backend: binding.backend,
      model_id: binding.model_id,
      quant: binding.quant,
      adapter: binding.adapter,
      reasoning_mode: binding.reasoning_mode,
      thinking_budget: binding.thinking_budget,
      max_context_tokens: binding.max_context_tokens,
      max_output_tokens: binding.max_output_tokens,
      ...(binding.supports_vision !== undefined ? { supports_vision: binding.supports_vision } : {}),
    };
  }

  const mergedConcurrency = {
    ...base.concurrency,
    ...(profile.concurrency ?? {}),
  };

  const envDataDir = (process.env['KESTRELDOCK_DATA_DIR'] ?? process.env['KDK_HOME'])?.trim();
  const userDataDir = envDataDir
    ? resolveConfiguredPath(projectRoot, envDataDir)
    : resolveConfiguredPath(projectRoot, base.paths.user_data_dir);

  const backendsFile = path.resolve(
    process.env['KESTRELDOCK_BACKENDS_FILE'] ??
      path.join(userDataDir, 'backends.yaml'),
  );
  const baseProfileBackends: Record<string, BackendConfig> = {};
  for (const [bName, bCfg] of Object.entries(profile.backends)) {
    baseProfileBackends[bName] = normalizeBackendForRuntime(bCfg);
  }
  const userBackends = loadUserBackendsFile(backendsFile);
  const mergedBackends = mergeBackendsAndBindings({
    baseProfileBackends,
    baseProfileBindings: capabilityBindings,
    userFile: userBackends.data,
  });

  const profileConfigHash = createHash('sha256')
    .update(baseRaw)
    .update('\n---\n')
    .update(profileRaw)
    .update(userBackends.exists ? `\n---\n${userBackends.raw}` : '')
    .digest('hex');

  return {
    projectRoot,
    profileName: profile.profile,
    profileConfigHash,
    paths: {
      userDataDir,
      runsDir: envDataDir
        ? path.join(userDataDir, 'runs')
        : resolveConfiguredPath(projectRoot, base.paths.runs_dir),
      outputsDir: envDataDir
        ? path.join(userDataDir, 'outputs')
        : resolveConfiguredPath(projectRoot, base.paths.outputs_dir),
      conversationsDir: envDataDir
        ? path.join(userDataDir, 'conversations')
        : resolveConfiguredPath(projectRoot, base.paths.conversations_dir),
      projectsDir: process.env['KESTRELDOCK_PROJECTS_DIR']
        ? resolveConfiguredPath(projectRoot, process.env['KESTRELDOCK_PROJECTS_DIR'])
        : envDataDir
          ? path.join(userDataDir, 'projects')
          : resolveConfiguredPath(projectRoot, base.paths.projects_dir),
      projectsFile: path.resolve(
        process.env['KESTRELDOCK_PROJECTS_FILE'] ??
          (envDataDir
            ? path.join(userDataDir, 'projects.yaml')
            : path.join(os.homedir(), '.kestreldock', 'projects.yaml')),
      ),
      workspacesDir: envDataDir
        ? path.join(userDataDir, 'workspaces')
        : resolveConfiguredPath(projectRoot, base.paths.workspaces_dir),
      rolesRegistry: resolveConfiguredPath(projectRoot, base.paths.roles_registry),
      userRolesDir: path.resolve(
        process.env['KESTRELDOCK_USER_ROLES_DIR'] ??
          (envDataDir
            ? path.join(userDataDir, 'roles')
            : path.join(os.homedir(), '.kestreldock', 'roles')),
      ),
      userSkillsDir: path.resolve(
        process.env['KESTRELDOCK_USER_SKILLS_DIR'] ??
          (envDataDir
            ? path.join(userDataDir, 'skills')
            : path.join(os.homedir(), '.kestreldock', 'skills')),
      ),
      mcpServersFile: path.resolve(
        process.env['KESTRELDOCK_MCP_SERVERS_FILE'] ??
          (envDataDir
            ? path.join(userDataDir, 'mcp_servers.yaml')
            : path.join(os.homedir(), '.kestreldock', 'mcp_servers.yaml')),
      ),
      workersFile: path.resolve(
        process.env['KESTRELDOCK_WORKERS_FILE'] ??
          (envDataDir
            ? path.join(userDataDir, 'workers.yaml')
            : path.join(os.homedir(), '.kestreldock', 'workers.yaml')),
      ),
      backendsFile,
      nodesFile: path.resolve(
        process.env['KESTRELDOCK_NODES_FILE'] ??
          (envDataDir
            ? path.join(userDataDir, 'nodes.yaml')
            : path.join(os.homedir(), '.kestreldock', 'nodes.yaml')),
      ),
      gatewayFile: path.resolve(
        process.env['KESTRELDOCK_GATEWAY_FILE'] ??
          (envDataDir
            ? path.join(userDataDir, 'gateway.yaml')
            : path.join(os.homedir(), '.kestreldock', 'gateway.yaml')),
      ),
      customToolsDir: path.resolve(
        process.env['KESTRELDOCK_TOOLS_DIR'] ??
          (envDataDir
            ? path.join(userDataDir, 'tools')
            : path.join(os.homedir(), '.kestreldock', 'tools')),
      ),
      sqliteDb: envDataDir
        ? path.join(userDataDir, 'runs', 'state.sqlite')
        : resolveConfiguredPath(projectRoot, base.paths.sqlite_db),
    },
    lifecycle: base.lifecycle,
    security: (() => {
      const envTrustMode = process.env['KESTRELDOCK_TRUST_MODE']?.trim().toLowerCase();
      const trustMode: TrustMode =
        envTrustMode === 'team' ? 'team' : envTrustMode === 'personal' ? 'personal' : base.security.trust_mode;
      const envEnforceTenant = process.env['KESTRELDOCK_ENFORCE_TENANT_ISOLATION']?.trim().toLowerCase();
      const enforceTenantIsolation =
        envEnforceTenant === 'true' || envEnforceTenant === '1'
          ? true
          : envEnforceTenant === 'false' || envEnforceTenant === '0'
            ? false
            : trustMode === 'team'
              ? true
              : base.security.enforce_tenant_isolation;
      const envGroupsRaw = process.env['KESTRELDOCK_MCP_TOOL_GROUPS']?.trim();
      const mcpToolGroups = envGroupsRaw
        ? envGroupsRaw.split(/[;,]/).map((s) => s.trim()).filter(Boolean)
        : base.security.mcp_tool_groups;
      const envVerbose = process.env['KESTRELDOCK_MCP_VERBOSE']?.trim().toLowerCase();
      const mcpVerboseDefault =
        envVerbose === 'true' || envVerbose === '1'
          ? true
          : envVerbose === 'false' || envVerbose === '0'
            ? false
            : base.security.mcp_verbose_default;
      const envLightweight = process.env['KESTRELDOCK_LIGHTWEIGHT_TOOL_RUNNER']?.trim().toLowerCase();
      const lightweightToolRunner =
        envLightweight === 'true' || envLightweight === '1'
          ? true
          : envLightweight === 'false' || envLightweight === '0'
            ? false
            : trustMode === 'team'
              ? false
              : base.security.lightweight_tool_runner;
      return {
        trustMode,
        allowMasterOperator: base.security.allow_master_operator,
        enforceTenantIsolation,
        allowedWorkspaces: (() => {
          const envRaw = process.env['KESTRELDOCK_ALLOWED_WORKSPACES'] ?? '';
          const fromEnv = envRaw
            .split(/[;,]/)
            .map((s) => s.trim())
            .filter(Boolean)
            .map((p) => path.resolve(p));
          const fromBase = base.security.allowed_workspaces.map((p) =>
            path.resolve(projectRoot, p),
          );
          return Array.from(new Set([...fromBase, ...fromEnv]));
        })(),
        shellExtraAllowPatterns: base.security.shell_extra_allow_patterns,
        shellExtraDenyPatterns: base.security.shell_extra_deny_patterns,
        mcpToolGroups,
        mcpVerboseDefault,
        lightweightToolRunner,
      };
    })(),
    modules: (() => {
      const parseBoolEnv = (name: string, fallback: boolean): boolean => {
        const raw = process.env[name]?.trim().toLowerCase();
        if (raw === "true" || raw === "1" || raw === "yes" || raw === "on") return true;
        if (raw === "false" || raw === "0" || raw === "no" || raw === "off") return false;
        return fallback;
      };
      return {
        localModels: parseBoolEnv("KESTRELDOCK_MODULE_LOCAL_MODELS", base.modules.local_models),
        autonomousAgents: parseBoolEnv("KESTRELDOCK_MODULE_AUTONOMOUS_AGENTS", base.modules.autonomous_agents),
        workflowEngine: parseBoolEnv("KESTRELDOCK_MODULE_WORKFLOW_ENGINE", base.modules.workflow_engine),
        federation: parseBoolEnv("KESTRELDOCK_MODULE_FEDERATION", base.modules.federation),
      };
    })(),
    dispatcher: {
      defaultProfile: base.dispatcher.default_profile,
      defaultQueueTimeoutSeconds: base.dispatcher.default_queue_timeout_seconds,
      maxWaitSeconds: base.dispatcher.max_wait_seconds,
      pollHintMs: base.dispatcher.poll_hint_ms,
      maxStarvationMs: base.dispatcher.max_starvation_ms,
      retryBaseDelayMs: base.dispatcher.retry_base_delay_ms,
      gracefulKillTimeoutMs: base.dispatcher.graceful_kill_timeout_ms,
      artifactDefaultChunkBytes: base.dispatcher.artifact_default_chunk_bytes,
      artifactMaxChunkBytes: base.dispatcher.artifact_max_chunk_bytes,
      structuredOutputMode: base.dispatcher.structured_output_mode,
    },
    toolCommandProfiles: base.tool_command_profiles,
    platform: profile.platform,
    concurrency: mergedConcurrency,
    backends: mergedBackends.backends,
    capabilityBindings: mergedBackends.capabilityBindings,
    baseProfileBackends,
    baseProfileCapabilityBindings: capabilityBindings,
    cloudRolePolicy: mergedBackends.cloudRolePolicy,
  };
}
