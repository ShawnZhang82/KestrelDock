import type {
  BackendHealth,
  BuiltinAdapterReadinessState,
  EffectiveExternalWorkerInferenceMode,
  ExternalWorkerProtocol,
  ExternalWorkerReadinessState,
  ModelHealthSnapshot,
  NodeReadinessLayersV1,
  NodeRoleWorkerReadiness,
  NodeWorkerHealthProfile,
  ReadinessVerificationSource,
  ToolReadinessLayerState,
  WorkerInferenceLayerState,
} from './types.js';
import type { ToolReadinessProbeSnapshot } from './tool-readiness-prober.js';
import { resolveExternalWorkerInference } from './worker-inference.js';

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
  data_policy?: 'local_only' | 'cloud_allowed';
  tools?: string[];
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
  use_node_backend_proxy?: boolean;
  inference_mode?: EffectiveExternalWorkerInferenceMode;
  backend?: string | null;
  model_id?: string | null;
  execution_verified_at?: string;
  execution_verification_source?: 'active_probe' | 'passive_traffic';
  execution_verification_state?: 'verified' | 'reachable_unverified' | 'unavailable';
  protocol?: ExternalWorkerProtocol;
  acp_default_model?: string;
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
  capabilityBindings: Record<string, { backend: string; model_id?: string; is_local?: boolean; supports_tools?: boolean | null }>;
  scheduler: WorkerHealthSchedulerInput;
  /** P29.2: Optional deterministic Tool Worker self-test snapshot. */
  toolReadiness?: ToolReadinessProbeSnapshot | null;
  /** P29.3: Optional per-model inference verification snapshots from ResilientBackendRouter. */
  modelSnapshots?: ModelHealthSnapshot[];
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

  const modelSnapshotMap = new Map<string, ModelHealthSnapshot>();
  for (const snap of options.modelSnapshots ?? []) {
    modelSnapshotMap.set(`${snap.backend}::${snap.model_id}`, snap);
  }
  const toolProbe = options.toolReadiness ?? null;
  const toolProbeFailed = Boolean(toolProbe && !toolProbe.ok);
  const toolLayerState: ToolReadinessLayerState = toolProbeFailed
    ? 'unavailable'
    : toolLimit === 0
      ? 'unavailable'
      : toolAvailable === 0 && queueState === 'saturated'
        ? 'busy'
        : toolProbe
          ? (toolProbe.degraded ? 'degraded' : 'verified')
          : 'unknown';
  const toolLayerReason = toolProbeFailed
    ? toolProbe!.reason_code
    : toolLimit === 0
      ? 'tool_slots_disabled'
      : toolAvailable === 0 && queueState === 'saturated'
        ? 'tool_and_queue_saturated'
        : toolProbe
          ? toolProbe.reason_code
          : 'tool_self_test_not_run';

  const externalById = new Map((options.externalWorkers ?? []).map((worker) => [worker.id, worker]));
  const registeredExternalIds = Array.from(externalById.keys()).sort((a, b) => a.localeCompare(b));
  const roleReadiness = options.roles.map((role) => {
    const rawRefs = role.allowed_workers && role.allowed_workers.length > 0
      ? [...role.allowed_workers]
      : [role.default_worker ?? `builtin:${role.adapter}`];
    const refs: string[] = [];
    for (const r of rawRefs) {
      if (r === 'external:*') {
        if (registeredExternalIds.length > 0) {
          for (const extId of registeredExternalIds) {
            if (!refs.includes(extId)) refs.push(extId);
          }
        } else if (!refs.includes('external:*')) {
          refs.push('external:*');
        }
      } else if (!refs.includes(r)) {
        refs.push(r);
      }
    }
    const binding = role.capability ? options.capabilityBindings[role.capability] : undefined;
    const backend = binding?.backend ?? null;
    const builtInNetworkPolicy = binding?.is_local === false ? 'allow_egress' as const : 'local_only' as const;

    const workers: NodeRoleWorkerReadiness[] = refs.map((rawRef) => {
      const workerRef = rawRef === 'builtin:pi' ? 'builtin:pi_worker' : rawRef;
      const isBuiltin = workerRef.startsWith('builtin:');
      const adapterName = isBuiltin ? workerRef.slice('builtin:'.length) : 'cli_worker';
      const workerId = isBuiltin ? null : workerRef;
      const external = workerId ? externalById.get(workerId) : undefined;
      const inference = !isBuiltin && external
        ? resolveExternalWorkerInference(external, binding)
        : null;
      const requiresBackend = isBuiltin
        ? adapterName !== 'tool_worker' && adapterName !== 'hybrid_two_stage'
        : inference?.requires_backend ?? false;
      const workerBackend = isBuiltin ? backend : inference?.backend ?? null;
      const workerModelId = isBuiltin ? binding?.model_id ?? null : inference?.model_id ?? null;
      const backendHealth = workerBackend ? backendByName.get(workerBackend) : undefined;
      const modelSnap = workerBackend && workerModelId
        ? modelSnapshotMap.get(`${workerBackend}::${workerModelId}`)
        : undefined;
      const networkPolicy = isBuiltin || inference?.mode === 'kdk_backend'
        ? builtInNetworkPolicy
        : external?.network_policy ?? null;
      const boundModelFailure = (): string | null => {
        if (!backendHealth?.ok) return null;
        if (workerModelId && backendHealth.models && backendHealth.models.length > 0 && !backendHealth.models.includes(workerModelId)) {
          return 'bound_model_unavailable';
        }
        const supportsTools = inference?.mode === 'local_backend' ? modelSnap?.supports_tools : binding?.supports_tools;
        if ((role.tools?.length ?? 0) > 0 && supportsTools === false) {
          return 'bound_model_tools_unsupported';
        }
        if (modelSnap) {
          if (!modelSnap.enabled || modelSnap.status === 'disabled') {
            return 'bound_model_disabled';
          }
          if (modelSnap.circuit_state === 'open' || modelSnap.verification_state === 'failed') {
            return 'bound_model_inference_failed';
          }
        }
        return null;
      };
      const boundModelVerification = (): 'verified' | 'reachable_unverified' => {
        if (modelSnap && modelSnap.status === 'healthy' && modelSnap.verification_state === 'verified' && modelSnap.circuit_state === 'closed') {
          return 'verified';
        }
        return 'reachable_unverified';
      };
      const item: NodeRoleWorkerReadiness = {
        worker_ref: workerRef,
        adapter: adapterName as NodeRoleWorkerReadiness['adapter'],
        worker_id: workerId,
        state: 'unknown',
        reason_code: 'worker_readiness_unknown',
        backend: workerBackend,
        model_id: workerModelId,
        effective_network_policy: networkPolicy,
        requires_backend: requiresBackend,
      };
      if (!role.enabled) return { ...item, state: 'disabled', reason_code: 'role_disabled', verification_state: 'unavailable' };
      if (role.data_policy === 'local_only' && networkPolicy === 'allow_egress') {
        return { ...item, state: 'unavailable', reason_code: 'role_data_policy_forbids_egress', verification_state: 'unavailable' };
      }
      if (role.capability && !binding && (isBuiltin || inference?.mode === 'kdk_backend')) {
        return { ...item, state: 'unknown', reason_code: 'capability_binding_missing' };
      }

      let verificationState: NodeRoleWorkerReadiness['verification_state'];

      if (!isBuiltin) {
        if (!external) {
          return {
            ...item,
            state: workerRef === 'external:*' ? 'unavailable' : 'unknown',
            reason_code: 'worker_not_registered',
            ...(workerRef === 'external:*' ? { verification_state: 'unavailable' as const } : {}),
          };
        }
        const externalState = external.state ?? (!external.enabled ? 'disabled' : external.available ? 'ready' : 'binary_missing');
        if (!external.enabled || externalState === 'disabled') {
          return { ...item, state: 'disabled', reason_code: 'worker_disabled', verification_state: 'unavailable' };
        }
        if (externalState !== 'ready' || !external.available) {
          return { ...item, state: 'unavailable', reason_code: externalState, verification_state: 'unavailable' };
        }
        if (
          inference?.mode === 'local_backend' &&
          external.protocol === 'acp' &&
          external.acp_default_model &&
          workerModelId &&
          external.acp_default_model !== workerModelId
        ) {
          return { ...item, state: 'unavailable', reason_code: 'worker_model_mismatch', verification_state: 'unavailable' };
        }
        if (requiresBackend && !backendHealth) {
          return { ...item, state: 'unknown', reason_code: 'backend_health_missing' };
        }
        if (requiresBackend && !backendHealth?.ok) {
          return { ...item, state: 'unavailable', reason_code: 'bound_backend_unavailable', verification_state: 'unavailable' };
        }
        const modelFailure = requiresBackend ? boundModelFailure() : null;
        if (modelFailure) return { ...item, state: 'unavailable', reason_code: modelFailure, verification_state: 'unavailable' };
        const executionVerified = external.execution_verification_state === 'verified' && Boolean(external.execution_verified_at);
        verificationState = executionVerified && (!requiresBackend || boundModelVerification() === 'verified')
          ? 'verified'
          : 'reachable_unverified';
      } else if (adapterName === 'tool_worker') {
        if (toolProbeFailed) {
          return { ...item, state: 'unavailable', reason_code: toolProbe!.reason_code, verification_state: 'unavailable' };
        }
        verificationState = toolProbe?.ok ? (toolProbe.degraded ? 'degraded' : 'verified') : 'reachable_unverified';
      } else if (adapterName === 'hybrid_two_stage') {
        if (toolProbeFailed) {
          return { ...item, state: 'unavailable', reason_code: toolProbe!.reason_code, verification_state: 'unavailable' };
        }
        if (!backendHealth?.ok) {
          return {
            ...item,
            state: 'ready',
            reason_code: backendHealth ? 'deterministic_stage_ready_model_unavailable' : 'deterministic_stage_ready_model_unknown',
            verification_state: 'degraded',
          };
        }
        verificationState = boundModelVerification();
      } else {
        if (!role.capability) return { ...item, state: 'unknown', reason_code: 'backend_requirement_undeclared' };
        if (!backendHealth) return { ...item, state: 'unknown', reason_code: 'backend_health_missing' };
        if (!backendHealth.ok) return { ...item, state: 'unavailable', reason_code: 'bound_backend_unavailable', verification_state: 'unavailable' };
        const modelFailure = boundModelFailure();
        if (modelFailure) return { ...item, state: 'unavailable', reason_code: modelFailure, verification_state: 'unavailable' };
        if (adapterName === 'pi_worker') {
          const pi = options.builtinAdapters?.pi_worker;
          if (pi && !pi.available && !pi.fallback_enabled) {
            return { ...item, state: 'unavailable', reason_code: 'pi_binary_missing', verification_state: 'unavailable' };
          }
          if (pi && !pi.available) {
            return { ...item, state: 'ready', reason_code: 'degraded_fallback', verification_state: 'degraded' };
          }
        }
        verificationState = boundModelVerification();
      }

      const slotSaturated = adapterName === 'tool_worker' ? toolAvailable === 0 : modelAvailable === 0;
      if (slotSaturated && queueState === 'saturated') {
        return { ...item, state: 'busy', reason_code: 'worker_and_queue_saturated', ...(verificationState ? { verification_state: verificationState } : {}) };
      }
      return {
        ...item,
        state: 'ready',
        reason_code: requiresBackend ? 'bound_backend_ready' : 'no_model_backend_required',
        ...(verificationState ? { verification_state: verificationState } : {}),
      };
    });

    const expandedAllowedWorkers = refs.filter((r) => r !== 'external:*');
    const effectiveDefaultWorker =
      role.default_worker === 'external:*'
        ? expandedAllowedWorkers[0]
        : role.default_worker;
    const base = {
      role_id: role.id,
      capability: role.capability,
      backend,
      ...(expandedAllowedWorkers.length > 0 ? { allowed_workers: expandedAllowedWorkers } : {}),
      ...(effectiveDefaultWorker ? { default_worker: effectiveDefaultWorker } : {}),
      workers,
    };
    if (!role.enabled) return { ...base, state: 'disabled' as const, reason_code: 'role_disabled' };
    const ready = workers.find((worker) => worker.state === 'ready');
    if (ready) {
      const legacyReason = workers.length === 1 && ready.reason_code === 'bound_backend_ready'
        ? 'bound_backend_ready'
        : workers.length === 1 && ready.reason_code === 'no_model_backend_required' && role.adapter === 'tool_worker'
          ? 'no_model_backend_required'
          : 'worker_ready';
      return { ...base, state: 'ready' as const, reason_code: legacyReason };
    }
    const busy = workers.find((worker) => worker.state === 'busy');
    if (busy) return { ...base, state: 'busy' as const, reason_code: busy.reason_code };
    const unavailable = workers.find((worker) => worker.state === 'unavailable');
    if (unavailable) return { ...base, state: 'unavailable' as const, reason_code: unavailable.reason_code };
    const unknown = workers[0];
    return { ...base, state: 'unknown' as const, reason_code: unknown?.reason_code ?? 'worker_readiness_unknown' };
  }).sort((a, b) => a.role_id.localeCompare(b.role_id));

  const allSlotsSaturated = modelState !== 'ready' && toolState !== 'ready' && queueState === 'saturated';
  const externalCapacityReady = (options.externalWorkers ?? []).some((worker) =>
    worker.enabled && worker.available && (!worker.state || worker.state === 'ready'));
  const executionCapacityReady = toolState === 'ready' || externalCapacityReady || (modelState === 'ready' && ready > 0);
  const state: NodeWorkerHealthProfile['state'] = backendState === 'unavailable'
    ? executionCapacityReady ? 'degraded' : 'unavailable'
    : backendState === 'degraded' || allSlotsSaturated
      ? 'degraded' : 'ready';
  const reasonCode = backendState === 'unavailable'
    ? executionCapacityReady ? 'backend_unavailable_workers_ready' : 'all_backends_unavailable'
    : backendState === 'degraded' ? 'partial_backend_outage'
    : allSlotsSaturated ? 'worker_and_queue_saturated'
    : configured === 0 ? 'no_backend_required' : 'healthy';

  // P29.1: Compute Layer 3 (Worker Ready) summary across bound models & external workers
  const seenModelKeys = new Set<string>();
  let verifiedModels = 0;
  let reachableUnverifiedModels = 0;
  let unavailableModels = 0;
  let latestWorkerVerifiedAt: string | null = null;
  let workerVerificationSource: ReadinessVerificationSource = 'none';

  const considerVerifiedAt = (ts: string | null | undefined, src: ReadinessVerificationSource) => {
    if (!ts) return;
    if (!latestWorkerVerifiedAt || Date.parse(ts) > Date.parse(latestWorkerVerifiedAt)) {
      latestWorkerVerifiedAt = ts;
      workerVerificationSource = src;
    }
  };

  for (const binding of Object.values(options.capabilityBindings)) {
    if (!binding.backend || !binding.model_id) continue;
    const key = `${binding.backend}::${binding.model_id}`;
    if (seenModelKeys.has(key)) continue;
    seenModelKeys.add(key);
    const bh = backendByName.get(binding.backend);
    const snap = modelSnapshotMap.get(key);
    if (!bh?.ok) {
      unavailableModels += 1;
      continue;
    }
    if (snap) {
      if (!snap.enabled || snap.status === 'disabled' || snap.circuit_state === 'open' || snap.verification_state === 'failed') {
        unavailableModels += 1;
      } else if (snap.status === 'healthy' && snap.verification_state === 'verified') {
        verifiedModels += 1;
        considerVerifiedAt(
          snap.verified_at ?? snap.last_success_at ?? snap.last_checked_at,
          snap.verification_source === 'passive_traffic' ? 'passive_traffic' : 'active_probe',
        );
      } else {
        reachableUnverifiedModels += 1;
      }
    } else {
      reachableUnverifiedModels += 1;
    }
  }

  for (const external of options.externalWorkers ?? []) {
    if (external.inference_mode !== 'local_backend' || !external.backend || !external.model_id) continue;
    const key = `${external.backend}::${external.model_id}`;
    if (seenModelKeys.has(key)) continue;
    seenModelKeys.add(key);
    const bh = backendByName.get(external.backend);
    const snap = modelSnapshotMap.get(key);
    if (!bh?.ok) {
      unavailableModels += 1;
    } else if (snap && (!snap.enabled || snap.status === 'disabled' || snap.circuit_state === 'open' || snap.verification_state === 'failed')) {
      unavailableModels += 1;
    } else if (snap?.status === 'healthy' && snap.verification_state === 'verified') {
      verifiedModels += 1;
      considerVerifiedAt(
        snap.verified_at ?? snap.last_success_at ?? snap.last_checked_at,
        snap.verification_source === 'passive_traffic' ? 'passive_traffic' : 'active_probe',
      );
    } else {
      reachableUnverifiedModels += 1;
    }
  }

  // Fallback when no capability bindings have explicit model_id, count configured backends
  if (seenModelKeys.size === 0 && configured > 0) {
    reachableUnverifiedModels = ready;
    unavailableModels = unavailable;
  }

  let verifiedExternalWorkers = 0;
  let unverifiedExternalWorkers = 0;
  for (const external of options.externalWorkers ?? []) {
    const readyExternal = external.enabled && external.available && (!external.state || external.state === 'ready');
    if (!readyExternal) continue;
    if (external.execution_verification_state === 'verified' && external.execution_verified_at) {
      verifiedExternalWorkers += 1;
      considerVerifiedAt(external.execution_verified_at, external.execution_verification_source ?? 'passive_traffic');
    } else {
      unverifiedExternalWorkers += 1;
    }
  }
  const verifiedWorkers = verifiedModels + verifiedExternalWorkers;
  const unverifiedWorkers = reachableUnverifiedModels + unverifiedExternalWorkers;

  let workerLayerState: WorkerInferenceLayerState;
  let workerLayerReason: string;
  if (seenModelKeys.size === 0 && configured === 0 && !externalCapacityReady) {
    workerLayerState = 'not_required';
    workerLayerReason = 'no_model_backend_required';
    workerVerificationSource = 'none';
  } else if (verifiedWorkers > 0) {
    workerLayerState = unavailableModels > 0 || unverifiedWorkers > 0 ? 'degraded' : 'verified';
    workerLayerReason = unavailableModels > 0 || unverifiedWorkers > 0 ? 'worker_partially_verified' : 'worker_inference_verified';
  } else if (unverifiedWorkers > 0) {
    workerLayerState = 'reachable_unverified';
    workerLayerReason = unverifiedExternalWorkers > 0
      ? 'external_worker_execution_unverified'
      : 'backend_endpoint_reachable_unverified';
    if (unverifiedExternalWorkers === 0) workerVerificationSource = 'endpoint_only';
  } else if (externalCapacityReady) {
    workerLayerState = 'degraded';
    workerLayerReason = 'backend_unavailable_external_worker_ready';
  } else {
    workerLayerState = 'unavailable';
    workerLayerReason = 'worker_inference_unavailable';
    workerVerificationSource = 'none';
  }

  const readinessLayers: NodeReadinessLayersV1 = {
    node: {
      state: 'ready',
      reason_code: 'control_plane_ready',
      checked_at: sampledAt,
    },
    tool: {
      state: toolLayerState,
      reason_code: toolLayerReason,
      sandbox_provider: toolProbe?.sandbox_provider ?? null,
      verified_at: toolProbe?.verified_at ?? null,
      source: toolProbe?.source ?? 'none',
      latency_ms: toolProbe?.latency_ms ?? null,
    },
    worker: {
      state: workerLayerState,
      reason_code: workerLayerReason,
      verified_count: verifiedWorkers,
      unverified_count: unverifiedWorkers,
      unavailable_count: unavailableModels,
      verified_at: latestWorkerVerifiedAt,
      source: workerVerificationSource,
    },
  };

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
    readiness_layers: readinessLayers,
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
                use_node_backend_proxy: w.use_node_backend_proxy === true,
                ...(w.inference_mode ? { inference_mode: w.inference_mode } : {}),
                ...(w.backend !== undefined ? { backend: w.backend } : {}),
                ...(w.model_id !== undefined ? { model_id: w.model_id } : {}),
                ...(w.execution_verified_at ? { execution_verified_at: w.execution_verified_at } : {}),
                ...(w.execution_verification_source ? { execution_verification_source: w.execution_verification_source } : {}),
                ...(w.execution_verification_state ? { execution_verification_state: w.execution_verification_state } : {}),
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
