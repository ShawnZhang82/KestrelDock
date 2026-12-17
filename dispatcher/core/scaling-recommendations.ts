import type { NodeProbeResult } from './node-federation.js';
import type { NodeWorkerHealthProfile } from './types.js';

export type ScalingRecommendationCategory =
  | 'worker_capacity'
  | 'resource_pressure'
  | 'role_concurrency'
  | 'backend_health'
  | 'capability_gap';
export type ScalingRecommendationSeverity = 'high' | 'medium' | 'low';
export type ScalingEvidenceQuality = 'sufficient' | 'insufficient' | 'partial';

export interface ScalingRoleQueueSample {
  roleKey: string;
  priority: number;
  active: number;
  queued: number;
  concurrencyLimit: number | null;
}

export interface ScalingRoleReadinessSample {
  roleId: string;
  state: string;
  reasonCode: string;
}

export interface ScalingNodeSnapshot {
  nodeId: string;
  enabled: boolean;
  online: boolean;
  observedAt: string;
  healthState: string;
  healthSampledAt: string | null;
  pressureLevel: string;
  queuedTotal: number;
  queuedModel: number;
  queuedTool: number;
  maxQueueSize: number;
  activeModel: number;
  modelLimit: number;
  activeTool: number;
  toolLimit: number;
  memoryUsedPercent: number | null;
  loadPerCore: number | null;
  roleQueues: ScalingRoleQueueSample[];
  roleReadiness: ScalingRoleReadinessSample[];
  enabledRoles: string[];
}

export interface ScalingRecommendation {
  id: string;
  category: ScalingRecommendationCategory;
  severity: ScalingRecommendationSeverity;
  title: string;
  summary: string;
  node_id: string | null;
  evidence: Record<string, string | number | boolean | null>;
  expected_impact: string;
  recommended_action: string;
  manual_only: true;
}

export interface ScalingRecommendationsResponse {
  schema_version: 1;
  generated_at: string;
  policy: {
    advisory_only: true;
    manual_provisioning_required: true;
    minimum_samples: number;
    minimum_window_ms: number;
    sample_interval_ms: number;
    history_ttl_ms: number;
    max_samples_per_node: number;
  };
  coverage: {
    nodes: Array<{
      node_id: string;
      sample_count: number;
      window_ms: number;
      fresh_samples: number;
      quality: ScalingEvidenceQuality;
    }>;
  };
  recommendations: ScalingRecommendation[];
}

export interface ScalingLocalStatusInput {
  scheduler: {
    pressureLevel: string;
    queuedTotal: number;
    queuedModel: number;
    queuedTool: number;
    maxQueueSize: number;
    activeModel: number;
    effectiveModelLimit: number;
    activeTool: number;
    activeToolLimit: number;
    roleQueues?: Array<{
      roleKey: string;
      priority: number;
      active: number;
      queued: number;
      concurrencyLimit: number | null;
    }>;
  };
  resource_profile: {
    sampled_at?: string;
    cpu?: { load_average_1m_per_core?: number | null };
    memory?: { used_percent?: number | null };
  };
  worker_health: NodeWorkerHealthProfile;
  roles: Array<{ id: string; enabled: boolean; capability: string | null }>;
}

export interface ScalingRecommendationManagerOptions {
  minimumSamples?: number;
  minimumWindowMs?: number;
  sampleIntervalMs?: number;
  historyTtlMs?: number;
  maxSamplesPerNode?: number;
}

const finiteNonNegative = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
const optionalPercent = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
const optionalLoad = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

export class ScalingRecommendationManager {
  private readonly history = new Map<string, ScalingNodeSnapshot[]>();
  private readonly minimumSamples: number;
  private readonly minimumWindowMs: number;
  private readonly sampleIntervalMs: number;
  private readonly historyTtlMs: number;
  private readonly maxSamplesPerNode: number;

  constructor(options: ScalingRecommendationManagerOptions = {}) {
    this.minimumSamples = options.minimumSamples ?? 3;
    this.minimumWindowMs = options.minimumWindowMs ?? 120_000;
    this.sampleIntervalMs = options.sampleIntervalMs ?? 30_000;
    this.historyTtlMs = options.historyTtlMs ?? 30 * 60_000;
    this.maxSamplesPerNode = options.maxSamplesPerNode ?? 24;
    if (!Number.isSafeInteger(this.minimumSamples) || this.minimumSamples < 2) throw new RangeError('minimumSamples must be an integer >= 2');
    for (const [key, value] of Object.entries({ minimumWindowMs: this.minimumWindowMs, sampleIntervalMs: this.sampleIntervalMs, historyTtlMs: this.historyTtlMs })) {
      if (!Number.isFinite(value) || value < 0) throw new RangeError(`${key} must be finite and non-negative`);
    }
    if (!Number.isSafeInteger(this.maxSamplesPerNode) || this.maxSamplesPerNode < this.minimumSamples) throw new RangeError('maxSamplesPerNode must be an integer >= minimumSamples');
  }

  observeFleet(input: {
    localNodeId: string;
    local: ScalingLocalStatusInput;
    remotes: NodeProbeResult[];
    configuredNodeIds?: string[];
    nowMs?: number;
  }): ScalingRecommendationsResponse {
    const nowMs = input.nowMs ?? Date.now();
    if (input.configuredNodeIds) {
      const allowed = new Set([input.localNodeId, ...input.configuredNodeIds]);
      for (const nodeId of this.history.keys()) {
        if (!allowed.has(nodeId)) this.history.delete(nodeId);
      }
    }
    const observedAt = new Date(nowMs).toISOString();
    const local = input.local;
    const samples: ScalingNodeSnapshot[] = [{
      nodeId: input.localNodeId,
      enabled: true,
      online: true,
      observedAt,
      healthState: local.worker_health.state,
      healthSampledAt: local.worker_health.sampled_at ?? local.resource_profile.sampled_at ?? null,
      pressureLevel: local.scheduler.pressureLevel,
      queuedTotal: finiteNonNegative(local.scheduler.queuedTotal),
      queuedModel: finiteNonNegative(local.scheduler.queuedModel),
      queuedTool: finiteNonNegative(local.scheduler.queuedTool),
      maxQueueSize: finiteNonNegative(local.scheduler.maxQueueSize),
      activeModel: finiteNonNegative(local.scheduler.activeModel),
      modelLimit: finiteNonNegative(local.scheduler.effectiveModelLimit),
      activeTool: finiteNonNegative(local.scheduler.activeTool),
      toolLimit: finiteNonNegative(local.scheduler.activeToolLimit),
      memoryUsedPercent: optionalPercent(local.resource_profile.memory?.used_percent),
      loadPerCore: optionalLoad(local.resource_profile.cpu?.load_average_1m_per_core),
      roleQueues: (local.scheduler.roleQueues ?? []).map((item) => ({
        roleKey: item.roleKey,
        priority: Number.isFinite(item.priority) ? item.priority : 0,
        active: finiteNonNegative(item.active),
        queued: finiteNonNegative(item.queued),
        concurrencyLimit: item.concurrencyLimit,
      })),
      roleReadiness: local.worker_health.role_readiness.map((item) => ({ roleId: item.role_id, state: item.state, reasonCode: item.reason_code })),
      enabledRoles: local.roles.filter((role) => role.enabled).map((role) => role.id),
    }];

    for (const probe of input.remotes) {
      if (!probe.node.enabled) continue;
      const info = probe.info;
      const profile = info?.resource_profile;
      const workerHealth = info?.worker_health;
      samples.push({
        nodeId: probe.node.id,
        enabled: probe.node.enabled,
        online: probe.online,
        observedAt: Number.isFinite(Date.parse(probe.checkedAt)) ? probe.checkedAt : observedAt,
        healthState: probe.health?.state ?? (probe.online ? 'unknown' : 'offline'),
        healthSampledAt: workerHealth?.sampled_at ?? profile?.sampled_at ?? null,
        pressureLevel: info?.pressure_level ?? 'unknown',
        queuedTotal: finiteNonNegative(info?.queued_jobs),
        queuedModel: 0,
        queuedTool: 0,
        maxQueueSize: finiteNonNegative(info?.max_queue_size),
        activeModel: finiteNonNegative(info?.active_model_workers),
        modelLimit: finiteNonNegative(info?.effective_model_limit),
        activeTool: finiteNonNegative(info?.active_tool_workers),
        toolLimit: finiteNonNegative(info?.max_tool_workers),
        memoryUsedPercent: optionalPercent(profile?.memory.used_percent),
        loadPerCore: optionalLoad(profile?.cpu.load_average_1m_per_core),
        roleQueues: [],
        roleReadiness: (workerHealth?.role_readiness ?? []).map((item) => ({ roleId: item.role_id, state: item.state, reasonCode: item.reason_code })),
        enabledRoles: info?.enabled_roles ?? [],
      });
    }

    for (const sample of samples) this.recordSample(sample, nowMs);
    return this.buildResponse(input.localNodeId, local.roles, nowMs);
  }

  private recordSample(sample: ScalingNodeSnapshot, nowMs: number): void {
    const list = this.history.get(sample.nodeId) ?? [];
    const cutoff = nowMs - this.historyTtlMs;
    const retained = list.filter((entry) => Date.parse(entry.observedAt) >= cutoff);
    const last = retained[retained.length - 1];
    if (!last || nowMs - Date.parse(last.observedAt) >= this.sampleIntervalMs) {
      retained.push(sample);
    }
    if (retained.length > this.maxSamplesPerNode) retained.splice(0, retained.length - this.maxSamplesPerNode);
    this.history.set(sample.nodeId, retained);
    for (const [nodeId, entries] of this.history) {
      if (entries.length === 0 || Date.parse(entries[entries.length - 1]!.observedAt) < cutoff) this.history.delete(nodeId);
    }
  }

  private buildResponse(localNodeId: string, roles: ScalingLocalStatusInput['roles'], nowMs: number): ScalingRecommendationsResponse {
    const coverage: ScalingRecommendationsResponse['coverage']['nodes'] = [];
    const histories = new Map<string, ScalingNodeSnapshot[]>();
    for (const [nodeId, samples] of this.history) {
      if (samples.length === 0) continue;
      const windowMs = Math.max(0, Date.parse(samples[samples.length - 1]!.observedAt) - Date.parse(samples[0]!.observedAt));
      const readySamples = samples.filter((sample) => sample.online && ['ready', 'degraded', 'unavailable'].includes(sample.healthState)).length;
      const sufficient = samples.length >= this.minimumSamples && windowMs >= this.minimumWindowMs;
      const quality: ScalingEvidenceQuality = sufficient
        ? readySamples === samples.length ? 'sufficient' : 'partial'
        : 'insufficient';
      coverage.push({ node_id: nodeId, sample_count: samples.length, window_ms: windowMs, fresh_samples: readySamples, quality });
      histories.set(nodeId, samples);
    }
    coverage.sort((a, b) => a.node_id.localeCompare(b.node_id));

    const recommendations: ScalingRecommendation[] = [];
    for (const [nodeId, samples] of histories) {
      const coverageEntry = coverage.find((entry) => entry.node_id === nodeId);
      if (!coverageEntry || coverageEntry.quality === 'insufficient' || coverageEntry.fresh_samples < this.minimumSamples) continue;
      const valid = samples.filter((sample) => sample.online && ['ready', 'degraded', 'unavailable'].includes(sample.healthState));
      if (valid.length < this.minimumSamples) continue;
      const congested = valid.filter((sample) => this.isQueueCongested(sample));
      const requiredCount = Math.ceil(valid.length * 2 / 3);
      const unavailable = valid.filter((sample) => sample.healthState === 'unavailable');
      const backendUnavailable = unavailable.length >= Math.ceil(valid.length * 2 / 3);
      if (congested.length >= requiredCount && !backendUnavailable) {
        const pressureSamples = congested.filter((sample) => this.isResourcePressured(sample));
        const sustainedPressure = pressureSamples.length >= Math.ceil(congested.length * 2 / 3);
        if (sustainedPressure) {
          recommendations.push({
            id: `resource_pressure:${nodeId}`,
            category: 'resource_pressure',
            severity: 'high',
            title: 'Sustained queue pressure with constrained resources',
            summary: `Queue backlog persisted in ${congested.length}/${valid.length} observations while resource pressure was high. Adding worker slots to this node may worsen contention.`,
            node_id: nodeId,
            evidence: {
              samples: valid.length,
              congested_samples: congested.length,
              resource_pressure_samples: pressureSamples.length,
              average_queued: Math.round(valid.reduce((sum, sample) => sum + sample.queuedTotal, 0) / valid.length * 10) / 10,
            },
            expected_impact: 'Relieving resource contention or shifting compatible work may improve throughput without overloading this node further.',
            recommended_action: 'Review memory/CPU pressure and backend health; consider routing eligible roles to another healthy node. Keep node provisioning and worker-limit changes manual.',
            manual_only: true,
          });
        } else {
          recommendations.push({
            id: `worker_capacity:${nodeId}`,
            category: 'worker_capacity',
            severity: 'medium',
            title: 'Sustained queue backlog',
            summary: `Queue backlog persisted in ${congested.length}/${valid.length} observations while resource pressure was not high.`,
            node_id: nodeId,
            evidence: {
              samples: valid.length,
              congested_samples: congested.length,
              average_queued: Math.round(valid.reduce((sum, sample) => sum + sample.queuedTotal, 0) / valid.length * 10) / 10,
              model_slot_limit: valid[valid.length - 1]!.modelLimit,
              tool_slot_limit: valid[valid.length - 1]!.toolLimit,
            },
            expected_impact: 'A compatible additional worker or a carefully reviewed worker-slot increase may reduce queue wait time.',
            recommended_action: 'Review available hardware headroom, backend capacity and role requirements before manually increasing worker slots or adding a compatible node.',
            manual_only: true,
          });
        }
      }

      const roleKeys = new Set(valid.flatMap((sample) => sample.roleQueues.map((role) => role.roleKey)));
      for (const roleKey of roleKeys) {
        const roleSamples = valid.map((sample) => ({
          sample,
          role: sample.roleQueues.find((role) => role.roleKey === roleKey),
        })).filter((entry): entry is { sample: ScalingNodeSnapshot; role: ScalingRoleQueueSample } => !!entry.role);
        if (roleSamples.length < this.minimumSamples) continue;
        const capped = roleSamples.filter(({ sample, role }) =>
          role.concurrencyLimit !== null && role.active >= role.concurrencyLimit
          && role.queued > 0 && !this.isResourcePressured(sample));
        if (capped.length >= Math.ceil(roleSamples.length * 2 / 3)) {
          recommendations.push({
            id: `role_concurrency:${nodeId}:${roleKey}`,
            category: 'role_concurrency',
            severity: 'medium',
            title: 'Role concurrency cap is a sustained queue bottleneck',
            summary: `Role '${roleKey}' reached its configured active-task limit while work remained queued in ${capped.length}/${roleSamples.length} observations.`,
            node_id: nodeId,
            evidence: { role: roleKey, samples: roleSamples.length, capped_samples: capped.length, concurrency_limit: capped[capped.length - 1]!.role.concurrencyLimit, queued_now: capped[capped.length - 1]!.role.queued },
            expected_impact: 'A reviewed increase to the role concurrency cap could allow more tasks of this role to use available node slots.',
            recommended_action: 'Review the role memory/backend footprint and node-level headroom before manually adjusting `max_concurrent_tasks`.',
            manual_only: true,
          });
        }
      }

      if (backendUnavailable) {
        recommendations.push({
          id: `backend_health:${nodeId}`,
          category: 'backend_health',
          severity: 'high',
          title: 'Worker backends are persistently unavailable',
          summary: `The worker health snapshot was unavailable in ${unavailable.length}/${valid.length} observations; adding compute nodes alone may not fix the backend dependency.`,
          node_id: nodeId,
          evidence: { samples: valid.length, unavailable_samples: unavailable.length },
          expected_impact: 'Restoring the bound model/backend dependency may return affected roles to service without additional compute provisioning.',
          recommended_action: 'Inspect the configured inference backend and role capability bindings before scaling the fleet.',
          manual_only: true,
        });
      }
    }

    // Capability gaps require explicit, fresh evidence from every enabled node.
    const latestByNode = Array.from(histories.entries()).map(([nodeId, samples]) => ({ nodeId, sample: samples[samples.length - 1]! }));
    const latestKnown = latestByNode.filter(({ sample }) => sample.enabled && sample.online
      && ['ready', 'degraded', 'unavailable'].includes(sample.healthState));
    const unknownOnline = latestByNode.some(({ sample }) => sample.enabled && sample.online
      && !['ready', 'degraded', 'unavailable'].includes(sample.healthState));
    if (latestKnown.length > 0 && !unknownOnline) {
      for (const role of roles.filter((item) => item.enabled && item.capability)) {
        const backendFailure = latestKnown.some(({ sample }) => {
          const readiness = sample.roleReadiness.find((entry) => entry.roleId === role.id);
          return sample.healthState === 'unavailable' || readiness?.reasonCode === 'bound_backend_unavailable';
        });
        if (backendFailure) continue;
        const readyNodes = latestKnown.filter(({ nodeId, sample }) => {
          const readiness = sample.roleReadiness.find((entry) => entry.roleId === role.id);
          return nodeId === localNodeId ? readiness?.state === 'ready' : sample.enabledRoles.includes(role.id) && readiness?.state === 'ready';
        });
        if (readyNodes.length > 0) continue;
        const explicitlyUnavailable = latestKnown.every(({ nodeId, sample }) => {
          const readiness = sample.roleReadiness.find((entry) => entry.roleId === role.id);
          return nodeId === localNodeId
            ? readiness !== undefined && readiness.state !== 'ready'
            : !sample.enabledRoles.includes(role.id) || (readiness !== undefined && readiness.state !== 'ready');
        });
        if (!explicitlyUnavailable) continue;
        recommendations.push({
          id: `capability_gap:${role.id}`,
          category: 'capability_gap',
          severity: 'high',
          title: 'No known healthy node is ready for an enabled role',
          summary: `No currently enabled node has fresh health evidence that role '${role.id}' is ready for its configured capability.`,
          node_id: null,
          evidence: { role: role.id, capability: role.capability!, known_nodes: latestKnown.length, ready_nodes: readyNodes.length },
          expected_impact: 'Adding or configuring a compatible backend/compute node may make this role schedulable.',
          recommended_action: 'Verify the role capability binding and backend first; then manually add or configure a node that advertises and passes health checks for this role.',
          manual_only: true,
        });
      }
    }

    const rank: Record<ScalingRecommendationSeverity, number> = { high: 0, medium: 1, low: 2 };
    recommendations.sort((a, b) => rank[a.severity] - rank[b.severity] || a.id.localeCompare(b.id));
    return {
      schema_version: 1,
      generated_at: new Date(nowMs).toISOString(),
      policy: {
        advisory_only: true,
        manual_provisioning_required: true,
        minimum_samples: this.minimumSamples,
        minimum_window_ms: this.minimumWindowMs,
        sample_interval_ms: this.sampleIntervalMs,
        history_ttl_ms: this.historyTtlMs,
        max_samples_per_node: this.maxSamplesPerNode,
      },
      coverage: { nodes: coverage },
      recommendations,
    };
  }

  private isResourcePressured(sample: ScalingNodeSnapshot): boolean {
    return ['warn', 'warning', 'critical'].includes(sample.pressureLevel)
      || (sample.memoryUsedPercent !== null && sample.memoryUsedPercent >= 90)
      || (sample.loadPerCore !== null && sample.loadPerCore >= 2);
  }

  private isQueueCongested(sample: ScalingNodeSnapshot): boolean {
    if (sample.queuedTotal <= 0) return false;
    const queueHalfFull = sample.maxQueueSize > 0 && sample.queuedTotal >= sample.maxQueueSize * 0.5;
    const modelSaturated = sample.queuedModel > 0 && sample.modelLimit > 0 && sample.activeModel >= sample.modelLimit;
    const toolSaturated = sample.queuedTool > 0 && sample.toolLimit > 0 && sample.activeTool >= sample.toolLimit;
    return queueHalfFull || modelSaturated || toolSaturated;
  }
}
