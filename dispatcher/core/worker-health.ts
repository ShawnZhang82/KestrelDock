import type {
  BackendHealth,
  BuiltinAdapterReadinessState,
  ExternalWorkerReadinessState,
  NodeWorkerHealthProfile,
} from './types.js';

export type ObservedNodeHealthState = 'ready' | 'degraded' | 'unavailable' | 'unknown' | 'stale' | 'offline' | 'disabled';
export type NodeHeartbeatState = 'fresh' | 'stale' | 'missed' | 'unknown';

export interface NodeHealthTransition {
  from: ObservedNodeHealthState;
  to: ObservedNodeHealthState;
  changed_at: string;
  reason_code: string;
}

export interface NodeHealthObservation {
  state: ObservedNodeHealthState;
  reason_code: string;
  sampled_at: string | null;
  checked_at: string;
  last_seen_at: string | null;
  heartbeat_state: NodeHeartbeatState;
  transition?: NodeHealthTransition;
}

export interface WorkerHealthRoleInput {
  id: string;
  enabled: boolean;
  adapter: string;
  capability: string | null;
  allowed_workers?: string[];
  default_worker?: string;
}

export interface WorkerHealthExternalWorkerInput {
  id: string;
  enabled: boolean;
  available: boolean;
  network_policy: 'local_only' | 'allow_egress';
  state?: ExternalWorkerReadinessState;
  auth_hint?: string;
}

export interface WorkerHealthBuiltinAdaptersInput {
  pi_worker?: {
    available: boolean;
    fallback_enabled: boolean;
    resolved_path?: string | null;
  };
}

export interface WorkerHealthSchedulerInput {
  activeModel: number;
  effectiveModelLimit: number;
  activeTool: number;
  activeToolLimit: number;
  queuedTotal: number;
  maxQueueSize: number;
}

export interface BuildNodeWorkerHealthOptions {
  backends: BackendHealth[];
  roles: WorkerHealthRoleInput[];
  builtinAdapters?: WorkerHealthBuiltinAdaptersInput;
  externalWorkers?: WorkerHealthExternalWorkerInput[];
  capabilityBindings: Record<string, { backend: string }>;
  scheduler: WorkerHealthSchedulerInput;
  sampledAt?: string;
  pid?: number;
  uptimeSeconds?: number;
}

const nonNegativeInt = (value: number): number =>
  Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;

export function buildNodeWorkerHealthProfile(
  options: BuildNodeWorkerHealthOptions,
): NodeWorkerHealthProfile {
  const sampledAt = options.sampledAt ?? new Date().toISOString();
  const backends = options.backends.map((backend) => ({
    name: backend.backend,
    state: backend.ok ? 'ready' as const : 'unavailable' as const,
    latency_ms: Number.isFinite(backend.latencyMs) ? Math.max(0, backend.latencyMs) : null,
  })).sort((a, b) => a.name.localeCompare(b.name));
  const configured = backends.length;
  const ready = backends.filter((backend) => backend.state === 'ready').length;
  const unavailable = configured - ready;
  const backendState = configured === 0 ? 'not_required' as const
    : unavailable === 0 ? 'ready' as const
    : ready > 0 ? 'degraded' as const : 'unavailable' as const;

  const activeModel = nonNegativeInt(options.scheduler.activeModel);
  const modelLimit = nonNegativeInt(options.scheduler.effectiveModelLimit);
  const activeTool = nonNegativeInt(options.scheduler.activeTool);
  const toolLimit = nonNegativeInt(options.scheduler.activeToolLimit);
  const queued = nonNegativeInt(options.scheduler.queuedTotal);
  const queueLimit = nonNegativeInt(options.scheduler.maxQueueSize);
  const queueAvailable = Math.max(0, queueLimit - queued);
  const modelAvailable = Math.max(0, modelLimit - activeModel);
  const toolAvailable = Math.max(0, toolLimit - activeTool);
  const modelState = configured > 0 && ready === 0 ? 'unavailable' as const
    : modelLimit === 0 ? 'unavailable' as const
    : modelAvailable === 0 ? 'saturated' as const : 'ready' as const;
  const toolState = toolLimit === 0 ? 'unavailable' as const
    : toolAvailable === 0 ? 'saturated' as const : 'ready' as const;
  const queueState = queueLimit === 0 || queueAvailable === 0 ? 'saturated' as const : 'ready' as const;

  const backendByName = new Map(options.backends.map((backend) => [backend.backend, backend]));
  const boundBackendNames = new Set<string>();
  let enabledRolesRequiringBackend = 0;
  for (const role of options.roles) {
    if (!role.enabled || !role.capability) continue;
    enabledRolesRequiringBackend += 1;
    const binding = options.capabilityBindings[role.capability];
    if (binding?.backend) boundBackendNames.add(binding.backend);
  }
  const boundConfigured = boundBackendNames.size;
  let boundReady = 0;
  for (const name of boundBackendNames) {
    if (backendByName.get(name)?.ok === true) boundReady += 1;
  }
  const boundUnavailable = Math.max(0, boundConfigured - boundReady);
  const activeBackendState =
    boundConfigured === 0
      ? (enabledRolesRequiringBackend === 0 ? 'not_required' as const : (ready > 0 ? 'ready' as const : 'unavailable' as const))
      : boundUnavailable === 0
        ? 'ready' as const
        : boundReady > 0
          ? 'degraded' as const
          : 'unavailable' as const;

  const roleReadiness = options.roles.map((role) => {
    const base = {
      role_id: role.id,
      capability: role.capability,
      backend: null as string | null,
      ...(role.allowed_workers && role.allowed_workers.length > 0 ? { allowed_workers: [...role.allowed_workers] } : {}),
      ...(role.default_worker ? { default_worker: role.default_worker } : {}),
    };
    if (!role.enabled) return { ...base, state: 'disabled' as const, reason_code: 'role_disabled' };

    let backend: string | null = null;
    if (role.capability) {
      const binding = options.capabilityBindings[role.capability];
      if (!binding) return { ...base, state: 'unknown' as const, reason_code: 'capability_binding_missing' };
      backend = binding.backend;
      const health = backendByName.get(backend);
      if (!health) return { ...base, backend, state: 'unknown' as const, reason_code: 'backend_health_missing' };
      if (!health.ok) return { ...base, backend, state: 'unavailable' as const, reason_code: 'bound_backend_unavailable' };
    } else if (role.adapter !== 'tool_worker') {
      return { ...base, state: 'unknown' as const, reason_code: 'backend_requirement_undeclared' };
    }

    const slotSaturated = role.adapter === 'tool_worker' ? toolAvailable === 0 : modelAvailable === 0;
    if (slotSaturated && queueState === 'saturated') {
      return { ...base, backend, state: 'busy' as const, reason_code: 'worker_and_queue_saturated' };
    }
    return { ...base, backend, state: 'ready' as const, reason_code: backend ? 'bound_backend_ready' : 'no_model_backend_required' };
  }).sort((a, b) => a.role_id.localeCompare(b.role_id));

  const allSlotsSaturated = modelState !== 'ready' && toolState !== 'ready' && queueState === 'saturated';
  const state: NodeWorkerHealthProfile['state'] = backendState === 'unavailable'
    ? 'unavailable'
    : backendState === 'degraded' || allSlotsSaturated
      ? 'degraded' : 'ready';
  const reasonCode = backendState === 'unavailable' ? 'all_backends_unavailable'
    : backendState === 'degraded' ? 'partial_backend_outage'
    : allSlotsSaturated ? 'worker_and_queue_saturated'
    : configured === 0 ? 'no_backend_required' : 'healthy';

  return {
    schema_version: 1,
    sampled_at: sampledAt,
    state,
    reason_code: reasonCode,
    process: {
      state: 'running',
      pid: Number.isSafeInteger(options.pid) && (options.pid ?? 0) > 0 ? options.pid! : process.pid,
      uptime_seconds: Number.isFinite(options.uptimeSeconds) ? Math.max(0, options.uptimeSeconds!) : process.uptime(),
    },
    backend_summary: {
      state: backendState,
      configured,
      ready,
      unavailable,
      active_state: activeBackendState,
      bound_configured: boundConfigured,
      bound_ready: boundReady,
      bound_unavailable: boundUnavailable,
    },
    backends,
    worker_slots: {
      model: { active: activeModel, limit: modelLimit, available: modelAvailable, state: modelState },
      tool: { active: activeTool, limit: toolLimit, available: toolAvailable, state: toolState },
      queue: { queued, limit: queueLimit, available: queueAvailable, state: queueState },
    },
    role_readiness: roleReadiness,
    ...(options.builtinAdapters?.pi_worker
      ? (() => {
          const pi = options.builtinAdapters.pi_worker!;
          const piState: BuiltinAdapterReadinessState = pi.available
            ? 'ready'
            : pi.fallback_enabled
              ? 'degraded_fallback'
              : 'unavailable';
          return {
            builtin_adapters: {
              pi_worker: {
                state: piState,
                available: pi.available,
                fallback_enabled: pi.fallback_enabled,
                ...(pi.resolved_path !== undefined ? { resolved_path: pi.resolved_path } : {}),
              },
            },
          };
        })()
      : {}),
    ...(options.externalWorkers && options.externalWorkers.length > 0
      ? {
          external_workers: options.externalWorkers
            .map((w) => {
              const effectiveState: ExternalWorkerReadinessState | undefined =
                w.state ?? (!w.enabled ? 'disabled' : w.available ? 'ready' : 'binary_missing');
              const effectiveAvailable = effectiveState ? effectiveState === 'ready' : w.available;
              return {
                id: w.id,
                enabled: w.enabled,
                available: effectiveAvailable,
                network_policy: w.network_policy,
                ...(effectiveState ? { state: effectiveState } : {}),
                ...(w.auth_hint ? { auth_hint: w.auth_hint.slice(0, 200) } : {}),
              };
            })
            .sort((a, b) => a.id.localeCompare(b.id)),
        }
      : {}),
  };
}

export interface EvaluateNodeHealthObservationOptions {
  online: boolean;
  enabled?: boolean;
  telemetryInvalid?: boolean;
  sampledAt?: string | null;
  healthState?: NodeWorkerHealthProfile['state'];
  checkedAt: string;
  previousState?: ObservedNodeHealthState;
  previousLastSeenAt?: string | null;
  nowMs?: number;
}

export function evaluateNodeHealthObservation(
  options: EvaluateNodeHealthObservationOptions,
): NodeHealthObservation {
  const nowMs = options.nowMs ?? Date.now();
  const checkedMs = Date.parse(options.checkedAt);
  const checkedAt = Number.isFinite(checkedMs) ? options.checkedAt : new Date(nowMs).toISOString();
  let state: ObservedNodeHealthState;
  let reasonCode: string;
  let heartbeat: NodeHeartbeatState;
  let lastSeenAt = options.previousLastSeenAt ?? null;

  if (options.enabled === false) {
    state = 'disabled';
    reasonCode = 'node_disabled';
    heartbeat = 'unknown';
  } else if (!options.online) {
    state = 'offline';
    reasonCode = 'node_unreachable';
    heartbeat = 'missed';
  } else {
    const sampledAt = options.sampledAt ?? null;
    if (options.telemetryInvalid) {
      state = 'unknown';
      reasonCode = 'health_telemetry_invalid';
      heartbeat = 'unknown';
    } else if (!sampledAt || !Number.isFinite(Date.parse(sampledAt)) || !options.healthState) {
      state = 'unknown';
      reasonCode = 'health_telemetry_unavailable';
      heartbeat = 'unknown';
    } else {
      const sampleMs = Date.parse(sampledAt);
      const ageMs = nowMs - sampleMs;
      lastSeenAt = sampledAt;
      if (ageMs > 30_000 || ageMs < -5 * 60_000) {
        state = 'stale';
        reasonCode = ageMs > 30_000 ? 'health_telemetry_stale' : 'health_clock_skew';
        heartbeat = 'stale';
      } else {
        state = options.healthState;
        reasonCode = options.healthState === 'ready' ? 'health_ready'
          : options.healthState === 'degraded' ? 'health_degraded' : 'backends_unavailable';
        heartbeat = 'fresh';
      }
    }
  }

  const transition = options.previousState && options.previousState !== state
    ? {
        from: options.previousState,
        to: state,
        changed_at: new Date(nowMs).toISOString(),
        reason_code: reasonCode,
      }
    : undefined;
  return {
    state,
    reason_code: reasonCode,
    sampled_at: options.sampledAt ?? null,
    checked_at: checkedAt,
    last_seen_at: lastSeenAt,
    heartbeat_state: heartbeat,
    ...(transition ? { transition } : {}),
  };
}
