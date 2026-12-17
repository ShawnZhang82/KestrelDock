import type { LoadedConfig } from './config.js';
import type { ProjectManager } from './project-manager.js';
import type { StateStore } from './state-store.js';
import type { NodeFederationManager } from './node-federation.js';
import type { NodeStorageCapacity, NodeWorkerHealthProfile } from './types.js';
import { evaluateNodeHealthObservation, type NodeHealthObservation } from './worker-health.js';
import { LifecycleManager, type LifecyclePlan } from './lifecycle-manager.js';
import {
  clearLifecyclePolicy,
  readLifecyclePolicy,
  setLifecyclePolicy,
  type LifecyclePolicy,
} from './lifecycle-policy.js';

export interface LifecycleStorageSchedulingSummary {
  state: 'eligible' | 'limited' | 'blocked' | 'unknown';
  reasonCode: string;
  reason: string;
}

const localHealthObservationCache = new Map<string, NodeHealthObservation>();

function observeLocalHealth(nodeId: string, profile: NodeWorkerHealthProfile | null): NodeHealthObservation {
  const previous = localHealthObservationCache.get(nodeId);
  const observation = evaluateNodeHealthObservation({
    online: true,
    sampledAt: profile?.sampled_at,
    healthState: profile?.state,
    checkedAt: new Date().toISOString(),
    previousState: previous?.state,
    previousLastSeenAt: previous?.last_seen_at,
  });
  localHealthObservationCache.set(nodeId, observation);
  if (localHealthObservationCache.size > 100) {
    const oldestKey = localHealthObservationCache.keys().next().value;
    if (oldestKey) localHealthObservationCache.delete(oldestKey);
  }
  return observation;
}

export interface LifecycleFleetNodeStatus {
  nodeId: string;
  title: string;
  enabled: boolean;
  online: boolean;
  latencyMs?: number;
  status?: unknown;
  policy?: unknown;
  storageCapacity: NodeStorageCapacity | null;
  workerHealth: NodeWorkerHealthProfile | null;
  health: NodeHealthObservation;
  scheduling: LifecycleStorageSchedulingSummary;
  error?: string;
}

export interface LifecycleFleetStatus {
  localNodeId: string;
  local: Awaited<ReturnType<LifecycleManager['status']>>;
  localStorageCapacity: NodeStorageCapacity | null;
  localScheduling: LifecycleStorageSchedulingSummary;
  localWorkerHealth: NodeWorkerHealthProfile | null;
  localHealth: NodeHealthObservation;
  nodes: LifecycleFleetNodeStatus[];
}

function summarizeStorageScheduling(
  capacity: NodeStorageCapacity | null,
  enabled: boolean,
  online: boolean,
  nowMs = Date.now(),
): LifecycleStorageSchedulingSummary {
  if (!enabled) {
    return { state: 'blocked', reasonCode: 'node_disabled', reason: 'Node is disabled' };
  }
  if (!online) {
    return { state: 'blocked', reasonCode: 'node_offline', reason: 'Node is offline' };
  }
  if (!capacity || capacity.state !== 'ok'
    || !Number.isFinite(capacity.total_bytes) || (capacity.total_bytes ?? 0) <= 0
    || !Number.isFinite(capacity.available_bytes) || (capacity.available_bytes ?? -1) < 0
    || !Number.isFinite(capacity.used_percent) || (capacity.used_percent ?? -1) < 0
    || (capacity.used_percent ?? 101) > 100
    || !capacity.sampled_at || !Number.isFinite(Date.parse(capacity.sampled_at))) {
    return {
      state: 'unknown',
      reasonCode: 'storage_capacity_unknown',
      reason: 'No valid filesystem capacity telemetry; tasks with storage estimates require a fresh sample',
    };
  }
  const ageMs = nowMs - Date.parse(capacity.sampled_at);
  if (ageMs > 60_000 || ageMs < -5 * 60 * 1000) {
    return {
      state: 'unknown',
      reasonCode: 'storage_capacity_stale',
      reason: 'Filesystem sample is stale or has excessive clock skew',
    };
  }
  if (capacity.pressure_level === 'emergency') {
    return {
      state: 'blocked',
      reasonCode: 'disk_emergency',
      reason: 'Emergency disk pressure excludes this node from automatic placement',
    };
  }
  if (capacity.pressure_level === 'cleanup') {
    return {
      state: 'limited',
      reasonCode: 'disk_cleanup',
      reason: 'Cleanup pressure: placement remains possible but receives a scheduling penalty',
    };
  }
  if (capacity.pressure_level === 'warning') {
    return {
      state: 'limited',
      reasonCode: 'disk_warning',
      reason: 'Disk warning: placement remains possible but receives a scheduling penalty',
    };
  }
  if (capacity.pressure_level !== 'normal') {
    return {
      state: 'unknown',
      reasonCode: 'disk_pressure_unknown',
      reason: 'Disk pressure level is unavailable',
    };
  }
  return {
    state: 'eligible',
    reasonCode: 'capacity_ok',
    reason: 'Fresh capacity sample; storage-estimated tasks are checked against their declared requirement',
  };
}

export interface LifecycleFleetNodePlan {
  nodeId: string;
  title: string;
  online: boolean;
  plan?: unknown;
  error?: string;
}

export interface LifecycleFleetPlan {
  localNodeId: string;
  local: LifecyclePlan;
  nodes: LifecycleFleetNodePlan[];
}

export interface LifecycleFleetManagerOptions {
  config: Pick<LoadedConfig, 'paths' | 'lifecycle'>;
  stateStore: Pick<StateStore, 'getTask'>;
  projectManager?: Pick<ProjectManager, 'listProjects' | 'isLocalProject'>;
  nodeFederation: Pick<
    NodeFederationManager,
    'localNodeId' | 'listNodes' | 'probeNode' | 'callRemoteMcpTool'
  >;
  getLocalWorkerHealth?: () => Promise<NodeWorkerHealthProfile>;
}

export class LifecycleFleetManager {
  private readonly options: LifecycleFleetManagerOptions;
  private readonly localManager: LifecycleManager;

  constructor(options: LifecycleFleetManagerOptions) {
    this.options = options;
    this.localManager = new LifecycleManager({
      config: options.config,
      stateStore: options.stateStore,
      projectManager: options.projectManager,
    });
  }

  async status(): Promise<LifecycleFleetStatus> {
    const [local, remotes, localWorkerHealth] = await Promise.all([
      this.localManager.status(),
      Promise.all(this.options.nodeFederation.listNodes().map(async (node): Promise<LifecycleFleetNodeStatus> => {
        if (!node.enabled) {
          return {
            nodeId: node.id,
            title: node.title,
            enabled: false,
            online: false,
            storageCapacity: null,
            workerHealth: null,
            health: evaluateNodeHealthObservation({
              online: false,
              enabled: false,
              checkedAt: new Date().toISOString(),
            }),
            scheduling: summarizeStorageScheduling(null, false, false),
            error: 'Node is disabled in local node registry',
          };
        }

        const probe = await this.options.nodeFederation.probeNode(node.id, {
          forceRefresh: true,
          timeoutMs: 5000,
        });
        if (!probe.online) {
          return {
            nodeId: node.id,
            title: node.title,
            enabled: true,
            online: false,
            latencyMs: probe.latencyMs,
            storageCapacity: probe.info?.storage_capacity ?? null,
            workerHealth: probe.info?.worker_health ?? null,
            health: probe.health ?? evaluateNodeHealthObservation({
              online: false,
              checkedAt: probe.checkedAt,
            }),
            scheduling: summarizeStorageScheduling(null, true, false),
            error: probe.error ?? 'Node is offline',
          };
        }

        try {
          const [status, policy] = await Promise.all([
            this.options.nodeFederation.callRemoteMcpTool(
              node.id,
              'retention_status',
              {},
              { timeoutMs: 10000 },
            ),
            this.options.nodeFederation.callRemoteMcpTool(
              node.id,
              'retention_get_policy',
              {},
              { timeoutMs: 10000 },
            ).catch(() => null),
          ]);
          const storageCapacity = probe.info?.storage_capacity ?? null;
          return {
            nodeId: node.id,
            title: node.title,
            enabled: true,
            online: true,
            latencyMs: probe.latencyMs,
            status,
            policy,
            storageCapacity,
            workerHealth: probe.info?.worker_health ?? null,
            health: probe.health ?? evaluateNodeHealthObservation({
              online: true,
              sampledAt: probe.info?.worker_health?.sampled_at,
              healthState: probe.info?.worker_health?.state,
              checkedAt: probe.checkedAt,
            }),
            scheduling: summarizeStorageScheduling(storageCapacity, true, true),
          };
        } catch (error) {
          const storageCapacity = probe.info?.storage_capacity ?? null;
          return {
            nodeId: node.id,
            title: node.title,
            enabled: true,
            online: true,
            latencyMs: probe.latencyMs,
            storageCapacity,
            workerHealth: probe.info?.worker_health ?? null,
            health: probe.health ?? evaluateNodeHealthObservation({
              online: true,
              sampledAt: probe.info?.worker_health?.sampled_at,
              healthState: probe.info?.worker_health?.state,
              checkedAt: probe.checkedAt,
            }),
            scheduling: summarizeStorageScheduling(storageCapacity, true, true),
            error: 'Node is online but lifecycle tools are unavailable: ' + String(error),
          };
        }
      })),
      this.options.getLocalWorkerHealth?.() ?? Promise.resolve(null),
    ]);

    const localStorageCapacity: NodeStorageCapacity | null = local.filesystem
      ? {
          state: 'ok',
          total_bytes: local.filesystem.totalBytes,
          available_bytes: local.filesystem.availableBytes,
          used_percent: local.filesystem.usedPercent,
          pressure_level: local.filesystem.level,
          sampled_at: local.filesystem.sampledAt,
        }
      : null;
    return {
      localNodeId: this.options.nodeFederation.localNodeId,
      local,
      localStorageCapacity,
      localScheduling: summarizeStorageScheduling(localStorageCapacity, true, true),
      localWorkerHealth,
      localHealth: observeLocalHealth(this.options.nodeFederation.localNodeId, localWorkerHealth),
      nodes: remotes,
    };
  }

  async plan(): Promise<LifecycleFleetPlan> {
    const [local, nodes] = await Promise.all([
      this.localManager.plan(),
      Promise.all(this.options.nodeFederation.listNodes().map(async (node): Promise<LifecycleFleetNodePlan> => {
        if (!node.enabled) {
          return {
            nodeId: node.id,
            title: node.title,
            online: false,
            error: 'Node is disabled in local node registry',
          };
        }

        const probe = await this.options.nodeFederation.probeNode(node.id, {
          forceRefresh: true,
          timeoutMs: 5000,
        });
        if (!probe.online) {
          return {
            nodeId: node.id,
            title: node.title,
            online: false,
            error: probe.error ?? 'Node is offline',
          };
        }

        try {
          const plan = await this.options.nodeFederation.callRemoteMcpTool(
            node.id,
            'retention_plan',
            {},
            { timeoutMs: 15000 },
          );
          return {
            nodeId: node.id,
            title: node.title,
            online: true,
            plan,
          };
        } catch (error) {
          return {
            nodeId: node.id,
            title: node.title,
            online: true,
            error: 'Node is online but lifecycle plan is unavailable: ' + String(error),
          };
        }
      })),
    ]);

    return {
      localNodeId: this.options.nodeFederation.localNodeId,
      local,
      nodes,
    };
  }

  async getPolicy(nodeId: string): Promise<unknown> {
    if (nodeId === this.options.nodeFederation.localNodeId || nodeId === 'local') {
      return readLifecyclePolicy(this.options.config.paths.userDataDir);
    }
    const node = this.options.nodeFederation.listNodes().find((item) => item.id === nodeId);
    if (!node) throw new Error('Unknown compute node: ' + nodeId);
    return this.options.nodeFederation.callRemoteMcpTool(
      nodeId,
      'retention_get_policy',
      {},
      { timeoutMs: 10000 },
    );
  }

  async setPolicy(nodeId: string, policy: unknown): Promise<unknown> {
    if (nodeId === this.options.nodeFederation.localNodeId || nodeId === 'local') {
      return setLifecyclePolicy(
        this.options.config.paths.userDataDir,
        policy,
        this.options.nodeFederation.localNodeId,
      );
    }
    const node = this.options.nodeFederation.listNodes().find((item) => item.id === nodeId);
    if (!node) throw new Error('Unknown compute node: ' + nodeId);
    if (!node.enabled) throw new Error('Cannot update policy on disabled node: ' + nodeId);
    return this.options.nodeFederation.callRemoteMcpTool(
      nodeId,
      'retention_set_policy',
      { policy },
      { timeoutMs: 10000 },
    );
  }

  async clearPolicy(nodeId: string): Promise<unknown> {
    if (nodeId === this.options.nodeFederation.localNodeId || nodeId === 'local') {
      return clearLifecyclePolicy(this.options.config.paths.userDataDir);
    }
    const node = this.options.nodeFederation.listNodes().find((item) => item.id === nodeId);
    if (!node) throw new Error('Unknown compute node: ' + nodeId);
    if (!node.enabled) throw new Error('Cannot clear policy on disabled node: ' + nodeId);
    return this.options.nodeFederation.callRemoteMcpTool(
      nodeId,
      'retention_clear_policy',
      {},
      { timeoutMs: 10000 },
    );
  }
}
