import type { LoadedConfig } from './config.js';
import type { ProjectManager } from './project-manager.js';
import type { StateStore } from './state-store.js';
import type { NodeFederationManager } from './node-federation.js';
import { LifecycleManager, type LifecyclePlan } from './lifecycle-manager.js';
import {
  clearLifecyclePolicy,
  readLifecyclePolicy,
  setLifecyclePolicy,
  type LifecyclePolicy,
} from './lifecycle-policy.js';

export interface LifecycleFleetNodeStatus {
  nodeId: string;
  title: string;
  enabled: boolean;
  online: boolean;
  latencyMs?: number;
  status?: unknown;
  policy?: unknown;
  error?: string;
}

export interface LifecycleFleetStatus {
  localNodeId: string;
  local: Awaited<ReturnType<LifecycleManager['status']>>;
  nodes: LifecycleFleetNodeStatus[];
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
    const [local, remotes] = await Promise.all([
      this.localManager.status(),
      Promise.all(this.options.nodeFederation.listNodes().map(async (node): Promise<LifecycleFleetNodeStatus> => {
        if (!node.enabled) {
          return {
            nodeId: node.id,
            title: node.title,
            enabled: false,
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
            enabled: true,
            online: false,
            latencyMs: probe.latencyMs,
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
          return {
            nodeId: node.id,
            title: node.title,
            enabled: true,
            online: true,
            latencyMs: probe.latencyMs,
            status,
            policy,
          };
        } catch (error) {
          return {
            nodeId: node.id,
            title: node.title,
            enabled: true,
            online: true,
            latencyMs: probe.latencyMs,
            error: 'Node is online but lifecycle tools are unavailable: ' + String(error),
          };
        }
      })),
    ]);

    return {
      localNodeId: this.options.nodeFederation.localNodeId,
      local,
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
