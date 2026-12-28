import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';

const FIVE_GIB = 5 * 1024 ** 3; // 5368709120

const HygieneTempCleanupActionSchema = z
  .object({
    auto: z.boolean().default(true),
    min_age_hours: z.number().int().min(24).default(24),
    max_items_per_run: z.number().int().min(1).max(50).default(30),
    max_bytes_per_run: z.number().int().positive().max(FIVE_GIB).default(FIVE_GIB),
  })
  .strict();

const RetentionQuarantineApplyActionSchema = z
  .object({
    auto: z.boolean().default(true),
    max_bytes_per_run: z.number().int().positive().max(FIVE_GIB).default(FIVE_GIB),
  })
  .strict();

const RestartManagedNodeServiceActionSchema = z
  .object({
    auto: z.boolean().default(true),
    min_consecutive_probe_failures: z.number().int().min(3).default(3),
    min_offline_seconds: z.number().int().min(180).default(180),
    cooldown_minutes: z.number().int().min(30).default(30),
    max_per_node_per_day: z.number().int().min(1).max(2).default(1),
  })
  .strict();

const HubCacheWarmActionSchema = z
  .object({
    auto: z.boolean().default(true),
  })
  .strict();

// Hard-floor actions: the schema itself refuses `auto: true`, so a config file
// cannot silently whitelist them — policy still returns require_approval.
const HardFloorActionSchema = z
  .object({
    auto: z.literal(false),
  })
  .strict();

const CircuitBreakerSchema = z
  .object({
    max_consecutive_failures: z.number().int().min(1).max(5).default(2),
    window_minutes: z.number().int().min(1).max(1440).default(60),
    open_minutes: z.number().int().min(5).max(1440).default(60),
  })
  .strict();

export const OpsAutonomyConfigSchema = z
  .object({
    version: z.literal(1).default(1),
    enabled: z.boolean().default(true),
    default_policy: z.literal('require_approval').default('require_approval'),
    actions: z
      .object({
        hygiene_temp_cleanup: HygieneTempCleanupActionSchema.prefault({}),
        retention_quarantine_apply: RetentionQuarantineApplyActionSchema.prefault({}),
        restart_managed_node_service: RestartManagedNodeServiceActionSchema.prefault({}),
        hub_cache_warm: HubCacheWarmActionSchema.prefault({}),
        set_role_concurrency_limit: HardFloorActionSchema.prefault({ auto: false }),
        release_rollout: HardFloorActionSchema.prefault({ auto: false }),
        hub_service_restart: HardFloorActionSchema.prefault({ auto: false }),
      })
      .strict()
      .prefault({}),
    circuit_breaker: CircuitBreakerSchema.prefault({}),
  })
  .strict();

export type OpsAutonomyConfig = z.infer<typeof OpsAutonomyConfigSchema>;

export type OpsAutonomyConfigSource = 'defaults' | 'file' | 'invalid_fail_closed';

export interface LoadedOpsAutonomyConfig {
  config: OpsAutonomyConfig;
  source: OpsAutonomyConfigSource;
}

export function defaultOpsAutonomyConfig(): OpsAutonomyConfig {
  return OpsAutonomyConfigSchema.parse({
    version: 1,
    enabled: true,
    default_policy: 'require_approval',
    actions: {
      hygiene_temp_cleanup: {
        auto: true,
        min_age_hours: 24,
        max_items_per_run: 30,
        max_bytes_per_run: FIVE_GIB,
      },
      retention_quarantine_apply: {
        auto: true,
        max_bytes_per_run: FIVE_GIB,
      },
      restart_managed_node_service: {
        auto: true,
        min_consecutive_probe_failures: 3,
        min_offline_seconds: 180,
        cooldown_minutes: 30,
        max_per_node_per_day: 1,
      },
      hub_cache_warm: { auto: true },
      set_role_concurrency_limit: { auto: false },
      release_rollout: { auto: false },
      hub_service_restart: { auto: false },
    },
    circuit_breaker: {
      max_consecutive_failures: 2,
      window_minutes: 60,
      open_minutes: 60,
    },
  });
}

function failClosedConfig(): OpsAutonomyConfig {
  const base = defaultOpsAutonomyConfig();
  return {
    ...base,
    enabled: true,
    actions: {
      ...base.actions,
      hygiene_temp_cleanup: { ...base.actions.hygiene_temp_cleanup, auto: false },
      retention_quarantine_apply: { ...base.actions.retention_quarantine_apply, auto: false },
      restart_managed_node_service: { ...base.actions.restart_managed_node_service, auto: false },
      hub_cache_warm: { auto: false },
    },
  };
}

export function loadOpsAutonomyConfig(filePath: string): LoadedOpsAutonomyConfig {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { config: defaultOpsAutonomyConfig(), source: 'defaults' };
    }
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (err) {
    console.warn(
      `[kestreldock] ops autonomy config at ${filePath} is not valid YAML; ` +
        'failing closed (all actions require approval).',
      err,
    );
    return { config: failClosedConfig(), source: 'invalid_fail_closed' };
  }

  const result = OpsAutonomyConfigSchema.safeParse(parsed ?? {});
  if (!result.success) {
    console.warn(
      `[kestreldock] ops autonomy config at ${filePath} failed schema validation; ` +
        'failing closed (all actions require approval).',
      result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
    );
    return { config: failClosedConfig(), source: 'invalid_fail_closed' };
  }

  return { config: result.data, source: 'file' };
}

export function saveOpsAutonomyConfig(filePath: string, config: unknown): OpsAutonomyConfig {
  const parsed = OpsAutonomyConfigSchema.parse(config);

  const parent = path.dirname(filePath);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });

  const tempPath = path.join(
    parent,
    `.${path.basename(filePath)}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`,
  );
  fs.writeFileSync(tempPath, stringifyYaml(parsed), { mode: 0o600 });
  try {
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    fs.rmSync(tempPath, { force: true });
    throw err;
  }
  // Be certain about the final mode even when replacing a pre-existing file
  // that carried broader permissions.
  fs.chmodSync(filePath, 0o600);

  return parsed;
}
