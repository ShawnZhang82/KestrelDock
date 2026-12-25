import { PiWorkerAdapter } from '../../adapters/pi-worker.js';
import type { LoadedConfig } from '../config.js';
import { detectDeviceInfo } from '../device-identity.js';
import { buildDiagnosticBundle, type DiagnosticBundleV1 } from '../diagnostics.js';
import { LifecycleManager } from '../lifecycle-manager.js';
import type { McpClientPool, McpServerStatusView } from '../mcp-client-pool.js';
import {
  getMetricDefinitionList,
  nodeResourceProfileToSamples,
  validateMetricSample,
  validateMetricSampleQuery,
} from '../metrics.js';
import {
  NODE_CAPABILITY_PROBE_VERSION,
  type NodeCapabilitySnapshotV1,
} from '../node-capabilities.js';
import { matchNodeCapabilityCandidates as buildNodeCapabilityMatchResult } from '../node-capability-matching.js';
import { probeLocalRuntimeDependencies } from '../node-capability-probes.js';
import {
  buildNodeCapabilitySnapshotQueryResult,
  DEFAULT_FEDERATED_CAPABILITY_NODE_LIMIT,
  FEDERATED_CAPABILITY_PROBE_CONCURRENCY,
  MAX_FEDERATED_CAPABILITY_NODE_LIMIT,
  type FederatedNodeCapabilitySnapshotListV1,
  type NodeCapabilitySnapshotQueryV1,
} from '../node-capability-query.js';
import { validateNodeCapabilityRequirementSetV1 } from '../node-capability-requirements.js';
import { buildNodeCapabilitySnapshotFromSources } from '../node-capability-sources.js';
import {
  encodeFederatedRunId,
  parseFederatedRunId,
  type NodeFederationManager,
  type NodeProbeResult,
} from '../node-federation.js';
import type { ProjectManager } from '../project-manager.js';
import type { RoleRegistry } from '../registry.js';
import { collectNodeResourceProfile } from '../resource-profile.js';
import {
  captureProcessMemorySnapshot,
  type ProcessMemorySnapshot,
} from '../runtime-hygiene.js';
import type { TaskScheduler } from '../scheduler.js';
import type { StateStore } from '../state-store.js';
import type { ToolReadinessProber } from '../tool-readiness-prober.js';
import type {
  BackendHealth,
  BackendRouterHook,
  InferenceBackend,
  NodeDeviceInfo,
  NodeResourceProfile,
  NodeWorkerHealthProfile,
  TaskAuditContext,
  WorkerAdapter,
  WorkerAdapterName,
} from '../types.js';
import { KESTRELDOCK_VERSION } from '../version.js';
import { buildNodeWorkerHealthProfile } from '../worker-health.js';
import {
  getRoleAllowedWorkers,
  getRoleDefaultWorkerRef,
  type ExternalWorkerStatusView,
  type WorkerRegistry,
} from '../worker-registry.js';

export interface ObservabilityServiceDeps {
  config: LoadedConfig;
  stateStore: StateStore;
  getRegistry: () => RoleRegistry;
  getBackends: () => Map<string, InferenceBackend>;
  backendRouter?: BackendRouterHook;
  adapters: Map<WorkerAdapterName, WorkerAdapter>;
  mcpPool: McpClientPool;
  workerRegistry: WorkerRegistry;
  toolReadinessProber: ToolReadinessProber;
  nodeFederation: NodeFederationManager;
  projectManager: ProjectManager;
  scheduler: TaskScheduler;
  getRecoveredRunIds: () => string[];
  backendHealthStates?: Map<string, boolean>;
}

export class ObservabilityService {
  private readonly config: LoadedConfig;
  private readonly stateStore: StateStore;
  private readonly getRegistry: () => RoleRegistry;
  private readonly getBackends: () => Map<string, InferenceBackend>;
  private readonly backendRouter?: BackendRouterHook;
  private readonly adapters: Map<WorkerAdapterName, WorkerAdapter>;
  private readonly mcpPool: McpClientPool;
  private readonly workerRegistry: WorkerRegistry;
  private readonly toolReadinessProber: ToolReadinessProber;
  private readonly nodeFederation: NodeFederationManager;
  private readonly projectManager: ProjectManager;
  private readonly scheduler: TaskScheduler;
  private readonly getRecoveredRunIds: () => string[];
  private readonly backendHealthStates: Map<string, boolean>;

  constructor(deps: ObservabilityServiceDeps) {
    this.config = deps.config;
    this.stateStore = deps.stateStore;
    this.getRegistry = deps.getRegistry;
    this.getBackends = deps.getBackends;
    this.backendRouter = deps.backendRouter;
    this.adapters = deps.adapters;
    this.mcpPool = deps.mcpPool;
    this.workerRegistry = deps.workerRegistry;
    this.toolReadinessProber = deps.toolReadinessProber;
    this.nodeFederation = deps.nodeFederation;
    this.projectManager = deps.projectManager;
    this.scheduler = deps.scheduler;
    this.getRecoveredRunIds = deps.getRecoveredRunIds;
    this.backendHealthStates = deps.backendHealthStates ?? new Map<string, boolean>();
  }

  /** Metric definitions are global schema; sample values are intentionally local-node scoped here. */
  public getMetricDefinitions() {
    return { scope: 'metric_schema', definitions: getMetricDefinitionList() };
  }

  /** Query local metric samples with bounded ID-cursor pagination. */
  public listMetricSamples(input: unknown) {
    const query = validateMetricSampleQuery(input);
    const rows = this.stateStore.listMetricSamples({
      name: query.name,
      subjectKind: query.subjectKind,
      subjectId: query.subjectId,
      since: query.since,
      until: query.until,
      afterId: query.afterId,
      limit: query.limit + 1,
    });
    const hasMore = rows.length > query.limit;
    const samples = hasMore ? rows.slice(0, query.limit) : rows;
    return {
      scope: 'local_node' as const,
      node_id: this.nodeFederation.localNodeId,
      samples,
      next_after_id: samples.at(-1)?.id ?? query.afterId,
      has_more: hasMore,
    };
  }

  /** Federated metric query with a topology- and filter-bound per-node vector cursor. */
  public async listFederatedMetricSamples(input: unknown, cursor?: string) {
    const query = validateMetricSampleQuery(input);
    const localNodeId = this.nodeFederation.localNodeId;
    const configuredNodes = this.nodeFederation.listNodes();
    const enabledNodes = configuredNodes.filter((node) => node.enabled).sort((a, b) => a.id.localeCompare(b.id));
    const disabledNodes = configuredNodes.filter((node) => !node.enabled).map((node) => node.id).sort();
    const nodeIds = [localNodeId, ...enabledNodes.map((node) => node.id)].sort();
    const afterByNode: Record<string, number> = Object.fromEntries(nodeIds.map((id) => [id, 0]));

    if (cursor) {
      try {
        if (cursor.length > 8192) throw new Error('cursor too large');
        const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
          version?: number; node_ids?: unknown; after_by_node?: unknown; query?: unknown;
        };
        if (decoded.version !== 1 || !Array.isArray(decoded.node_ids) || !decoded.after_by_node
          || typeof decoded.after_by_node !== 'object' || Array.isArray(decoded.after_by_node)) throw new Error('invalid shape');
        const cursorNodeIds = decoded.node_ids;
        if (cursorNodeIds.length !== nodeIds.length || cursorNodeIds.some((id, index) => typeof id !== 'string' || id !== nodeIds[index])) throw new Error('topology changed');
        if (JSON.stringify(decoded.query) !== JSON.stringify(query)) throw new Error('query changed');
        const offsets = decoded.after_by_node as Record<string, unknown>;
        if (Object.keys(offsets).length !== nodeIds.length || Object.keys(offsets).sort().some((id, index) => id !== [...nodeIds].sort()[index])) throw new Error('offset keys changed');
        for (const id of nodeIds) {
          const offset = offsets[id];
          if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) throw new Error('invalid offset');
          afterByNode[id] = offset;
        }
      } catch {
        throw new Error('Invalid or stale federated metric cursor; restart the query');
      }
    } else {
      for (const id of nodeIds) afterByNode[id] = query.afterId;
    }

    type SampleEntry = { id: number; event_key: string; node_id: string; sample: NonNullable<ReturnType<typeof validateMetricSample>> };
    const pages = new Map<string, SampleEntry[]>();
    const localRows = this.stateStore.listMetricSamples({
      name: query.name, subjectKind: query.subjectKind, subjectId: query.subjectId,
      since: query.since, until: query.until, afterId: afterByNode[localNodeId] ?? 0,
      limit: query.limit + 1,
    });
    const localHasMore = localRows.length > query.limit;
    pages.set(localNodeId, localRows.slice(0, query.limit).map((row) => ({
      id: row.id, event_key: `${localNodeId}:${row.id}`, node_id: localNodeId, sample: row.sample,
    })));

    const failures: Array<{ node_id: string; status: 'offline' | 'invalid_telemetry' | 'query_failed'; message: string }> = [];
    const queriedNodes: string[] = [localNodeId];
    const disabledNodeIds = disabledNodes;
    let hasMoreFromSource = localHasMore;

    if (enabledNodes.length > 0) {
      let probes = [] as Awaited<ReturnType<typeof this.nodeFederation.probeAllNodes>>;
      let probeFailed = false;
      try { probes = await this.nodeFederation.probeAllNodes({ forceRefresh: true, enabledOnly: true }); }
      catch { probeFailed = true; }
      const probeMap = new Map(probes.map((item) => [item.node.id, item]));
      const remoteResults = await Promise.all(enabledNodes.map(async (node) => {
        if (probeFailed) return { kind: 'failure' as const, nodeId: node.id, failure: { node_id: node.id, status: 'offline' as const, message: 'Node health probe failed' } };
        const probe = probeMap.get(node.id);
        if (!probe || !probe.online) return { kind: 'failure' as const, nodeId: node.id, failure: { node_id: node.id, status: 'offline' as const, message: 'Node is unavailable' } };
        if (probe.healthTelemetryInvalid === true) return { kind: 'failure' as const, nodeId: node.id, failure: { node_id: node.id, status: 'invalid_telemetry' as const, message: 'Node health telemetry is invalid' } };
        try {
          const remote = await this.nodeFederation.callRemoteMcpTool<{
            scope?: string; node_id?: string;
            samples?: Array<{ id: number; sample: unknown }>;
            has_more?: boolean; next_after_id?: number;
          }>(node.id, 'list_metric_samples', {
            name: query.name, subject_kind: query.subjectKind, subject_id: query.subjectId,
            since: query.since, until: query.until, after_id: afterByNode[node.id] ?? 0, limit: query.limit,
          });
          if (remote.scope !== 'local_node' || typeof probe.info?.node_id !== 'string' || !probe.info.node_id
            || remote.node_id !== probe.info.node_id || !Array.isArray(remote.samples)
            || remote.samples.length > query.limit || typeof remote.has_more !== 'boolean') throw new Error('invalid response');
          const page: SampleEntry[] = [];
          let priorId = afterByNode[node.id] ?? 0;
          for (const row of remote.samples) {
            if (!Number.isSafeInteger(row.id) || row.id <= priorId) throw new Error('invalid sample cursor');
            const sample = validateMetricSample(row.sample);
            if (!sample || (query.name && sample.name !== query.name)
              || (query.subjectKind && sample.subject.kind !== query.subjectKind)
              || (query.subjectId && sample.subject.id !== query.subjectId)
              || (query.since && Date.parse(sample.sampledAt) < Date.parse(query.since))
              || (query.until && Date.parse(sample.sampledAt) > Date.parse(query.until))) throw new Error('invalid sample');
            page.push({ id: row.id, event_key: `${node.id}:${row.id}`, node_id: node.id, sample });
            priorId = row.id;
          }
          const expectedNextAfterId = page.at(-1)?.id ?? (afterByNode[node.id] ?? 0);
          if (!Number.isSafeInteger(remote.next_after_id) || remote.next_after_id !== expectedNextAfterId) throw new Error('invalid next cursor');
          return { kind: 'success' as const, nodeId: node.id, page, hasMore: remote.has_more };
        } catch {
          return { kind: 'failure' as const, nodeId: node.id, failure: { node_id: node.id, status: 'query_failed' as const, message: 'Remote metric query failed or is unsupported' } };
        }
      }));
      for (const result of remoteResults) {
        if (result.kind === 'failure') {
          failures.push(result.failure);
          continue;
        }
        pages.set(result.nodeId, result.page);
        queriedNodes.push(result.nodeId);
        hasMoreFromSource ||= result.hasMore;
      }
    }

    // Each source page stays in ascending local-ID order. K-way merge by sample
    // time preserves a consumable prefix for every vector-cursor component.
    const positions = new Map<string, number>(nodeIds.map((id) => [id, 0]));
    const merged: SampleEntry[] = [];
    const fetchedCount = Array.from(pages.values()).reduce((sum, page) => sum + page.length, 0);
    while (merged.length < query.limit) {
      let next: SampleEntry | undefined;
      for (const id of nodeIds) {
        const candidate = pages.get(id)?.[positions.get(id) ?? 0];
        if (!candidate) continue;
        if (!next || candidate.sample.sampledAt.localeCompare(next.sample.sampledAt) > 0
          || (candidate.sample.sampledAt === next.sample.sampledAt && (candidate.node_id.localeCompare(next.node_id) < 0
            || (candidate.node_id === next.node_id && candidate.id < next.id)))) next = candidate;
      }
      if (!next) break;
      merged.push(next);
      positions.set(next.node_id, (positions.get(next.node_id) ?? 0) + 1);
    }

    const nextOffsets = { ...afterByNode };
    for (const entry of merged) nextOffsets[entry.node_id] = Math.max(nextOffsets[entry.node_id] ?? 0, entry.id);
    const hasUnconsumed = fetchedCount > merged.length;
    const hasMore = hasUnconsumed || hasMoreFromSource || failures.length > 0;
    const nextCursor = hasMore
      ? Buffer.from(JSON.stringify({ version: 1, node_ids: nodeIds, after_by_node: nextOffsets, query })).toString('base64url')
      : null;
    return {
      scope: 'federated' as const,
      samples: merged,
      next_cursor: nextCursor,
      has_more: hasMore,
      coverage: {
        complete: failures.length === 0 && disabledNodeIds.length === 0,
        local_node_id: localNodeId,
        queried_nodes: queriedNodes,
        failures,
        disabled_nodes: disabledNodeIds,
      },
    };
  }

  /** Latest bounded metric observations for the local node dashboard. */
  public listLatestMetricSamples(input: unknown = {}) {
    const query = validateMetricSampleQuery(input);
    const samples = this.stateStore.listLatestMetricSamples({
      name: query.name, subjectKind: query.subjectKind, subjectId: query.subjectId,
      since: query.since, until: query.until, limit: query.limit,
    });
    return {
      scope: 'local_node' as const,
      node_id: this.nodeFederation.localNodeId,
      sampled_at: samples[0]?.sample.sampledAt ?? null,
      samples,
    };
  }

  public async getTraceTimeline(
    traceId: string,
    limit = 100,
    afterId = 0,
    cursor?: string,
    includeFederated = true,
    auditContext?: Partial<TaskAuditContext>,
  ) {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(Number.isFinite(limit) ? limit : 100)));
    const safeAfterId = Math.max(0, Math.floor(Number.isFinite(afterId) ? afterId : 0));
    const localNodeId = this.nodeFederation.localNodeId;
    const configuredNodes = includeFederated ? this.nodeFederation.listNodes() : [];
    const enabledNodes = configuredNodes.filter((node) => node.enabled).sort((a, b) => a.id.localeCompare(b.id));
    const disabledNodes = configuredNodes.filter((node) => !node.enabled).map((node) => node.id).sort();
    const nodeIds = [localNodeId, ...enabledNodes.map((node) => node.id)].sort();
    const afterByNode: Record<string, number> = Object.fromEntries(nodeIds.map((id) => [id, 0]));

    if (cursor) {
      if (!includeFederated) throw new Error('Federated trace cursor is not valid in local-only mode');
      try {
        if (cursor.length > 8192) throw new Error('cursor too large');
        const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
          version?: number; node_ids?: unknown; after_by_node?: unknown;
        };
        if (decoded.version !== 1 || !Array.isArray(decoded.node_ids) || !decoded.after_by_node || typeof decoded.after_by_node !== 'object') {
          throw new Error('invalid cursor shape');
        }
        const cursorNodeIds = decoded.node_ids.filter((value): value is string => typeof value === 'string').sort();
        if (cursorNodeIds.length !== nodeIds.length || cursorNodeIds.some((id, index) => id !== nodeIds[index])) {
          throw new Error('node topology changed');
        }
        const offsets = decoded.after_by_node as Record<string, unknown>;
        if (Object.keys(offsets).sort().some((id, index) => id !== nodeIds[index]) || Object.keys(offsets).length !== nodeIds.length) {
          throw new Error('invalid cursor offsets');
        }
        for (const id of nodeIds) {
          const value = offsets[id];
          if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('invalid cursor offset');
          afterByNode[id] = value;
        }
      } catch {
        throw new Error('Invalid or stale trace cursor; restart the timeline query');
      }
    } else {
      afterByNode[localNodeId] = safeAfterId;
    }

    const localRunRows = this.stateStore.getTraceRuns(traceId, 501);
    const localRunsTruncated = localRunRows.length > 500;
    const localRunIds = new Set(localRunRows.slice(0, 500).map((run) => run.runId));
    const localRuns = localRunRows.slice(0, 500).map((run) => {
      const parentNodeId = run.parentRunId
        ? (localRunIds.has(run.parentRunId) ? localNodeId : run.originNodeId && run.originNodeId !== localNodeId ? run.originNodeId : null)
        : null;
      const parentRunId = run.parentRunId && parentNodeId && parentNodeId !== localNodeId
        ? encodeFederatedRunId(parentNodeId, run.parentRunId)
        : run.parentRunId;
      return {
        run_id: run.runId, node_id: localNodeId, parent_run_id: parentRunId, parent_node_id: parentNodeId,
        origin_node_id: run.originNodeId,
        kind: run.workflowNodeId ? 'workflow_node' : run.agentId ? 'agent' : run.workflowId ? 'workflow' : run.parentRunId ? 'child_task' : 'root',
        role: run.role, status: run.status, created_at: run.createdAt, started_at: run.startedAt,
        finished_at: run.finishedAt, workflow_id: run.workflowId, workflow_node_id: run.workflowNodeId, agent_id: run.agentId,
      };
    });

    const localRows = this.stateStore.getTraceEvents(traceId, safeLimit + 1, afterByNode[localNodeId] ?? 0);
    const localHasMore = localRows.length > safeLimit;
    type TimelineEvent = { id: number; event_key: string; node_id: string; run_id: string; ts: string; eventType: string; payload: Record<string, unknown> };
    const eventPages = new Map<string, TimelineEvent[]>();
    eventPages.set(localNodeId, localRows.slice(0, safeLimit).map((event) => ({
      id: event.id, event_key: `${localNodeId}:${event.id}`, node_id: localNodeId, run_id: event.runId,
      ts: event.ts, eventType: event.eventType, payload: event.payload,
    })).sort((a, b) => a.id - b.id));
    let hasMoreFromSource = localHasMore;
    let remoteRunsTruncated = false;
    const failures: Array<{ node_id: string; status: 'offline' | 'invalid_telemetry' | 'query_failed'; message: string }> = [];
    const queriedNodes: string[] = [];
    const remoteRuns: Array<Record<string, unknown>> = [];

    if (includeFederated && enabledNodes.length > 0) {
      let probes: NodeProbeResult[] = [];
      try {
        probes = await this.nodeFederation.probeAllNodes({ forceRefresh: true, enabledOnly: true });
      } catch {
        for (const node of enabledNodes) failures.push({ node_id: node.id, status: 'offline', message: 'Node health probe failed' });
      }
      const probeById = new Map(probes.map((probe) => [probe.node.id, probe]));
      const remoteResults = await Promise.all(enabledNodes.map(async (node) => {
        const probe = probeById.get(node.id);
        if (!probe || !probe.online) {
          return { kind: 'failure' as const, nodeId: node.id, failure: { node_id: node.id, status: 'offline' as const, message: 'Node is unavailable' } };
        }
        if (probe.healthTelemetryInvalid === true) {
          return { kind: 'failure' as const, nodeId: node.id, failure: { node_id: node.id, status: 'invalid_telemetry' as const, message: 'Node health telemetry is invalid' } };
        }
        try {
          const remote = await this.nodeFederation.callRemoteMcpTool<{
            events: Array<{ id: number; run_id: string; ts: string; eventType: string; payload: Record<string, unknown> }>;
            runs: Array<Record<string, unknown>>; has_more?: boolean; runs_truncated?: boolean;
          }>(node.id, 'get_trace_timeline', {
            trace_id: traceId, limit: safeLimit, after_id: afterByNode[node.id] ?? 0, include_federated: false,
          }, { auditContext });
          if (!Array.isArray(remote.events) || !Array.isArray(remote.runs)) throw new Error('Invalid remote timeline response');
          return { nodeId: node.id, remote };
        } catch {
          return { nodeId: node.id, failure: { node_id: node.id, status: 'query_failed' as const, message: 'Remote trace query failed or is unsupported' } };
        }
      }));

      for (const result of remoteResults) {
        if ('failure' in result && result.failure) {
          failures.push(result.failure);
          continue;
        }
        if (!('remote' in result) || !result.remote || !Array.isArray(result.remote.events) || !Array.isArray(result.remote.runs)) {
          failures.push({ node_id: result.nodeId, status: 'query_failed', message: 'Remote trace response is invalid' });
          continue;
        }
        queriedNodes.push(result.nodeId);
        const remote = result.remote;
        hasMoreFromSource ||= remote.has_more === true;
        remoteRunsTruncated ||= remote.runs_truncated === true;
        const remoteRunIds = new Set(remote.runs.map((run) => typeof run['run_id'] === 'string' ? run['run_id'] as string : ''));
        for (const run of remote.runs) {
          const rawRunId = typeof run['run_id'] === 'string' ? run['run_id'] : '';
          if (!rawRunId) continue;
          const rawParentId = typeof run['parent_run_id'] === 'string' ? run['parent_run_id'] : null;
          const originNodeId = typeof run['origin_node_id'] === 'string' ? run['origin_node_id'] : null;
          const parsedParent = rawParentId ? parseFederatedRunId(rawParentId) : null;
          const parentNodeId = !rawParentId ? null : parsedParent?.nodeId
            ?? (remoteRunIds.has(rawParentId) ? result.nodeId : originNodeId && originNodeId !== result.nodeId ? originNodeId : null);
          const parentRunId = !rawParentId ? null : parsedParent ? rawParentId
            : parentNodeId === localNodeId ? rawParentId
              : parentNodeId ? encodeFederatedRunId(parentNodeId, rawParentId) : rawParentId;
          remoteRuns.push({ ...run, run_id: encodeFederatedRunId(result.nodeId, rawRunId), node_id: result.nodeId,
            parent_run_id: parentRunId, parent_node_id: parentNodeId });
        }
        const page = remote.events
          .filter((event) => Number.isSafeInteger(event.id) && typeof event.run_id === 'string' && typeof event.ts === 'string')
          .map((event) => ({ ...event, event_key: `${result.nodeId}:${event.id}`, node_id: result.nodeId,
            run_id: encodeFederatedRunId(result.nodeId, event.run_id) }))
          .sort((a, b) => a.id - b.id);
        eventPages.set(result.nodeId, page);
      }
    }

    // K-way merge the node-local ID-ordered pages. This preserves a prefix per
    // node, so advancing each vector-cursor offset cannot skip a prefetched row.
    const pagePositions = new Map<string, number>(nodeIds.map((id) => [id, 0]));
    const events: TimelineEvent[] = [];
    const fetchedEventCount = Array.from(eventPages.values()).reduce((sum, page) => sum + page.length, 0);
    while (events.length < safeLimit) {
      let next: TimelineEvent | undefined;
      for (const nodeId of nodeIds) {
        const candidate = eventPages.get(nodeId)?.[pagePositions.get(nodeId) ?? 0];
        if (!candidate) continue;
        if (!next || candidate.ts.localeCompare(next.ts) < 0
          || (candidate.ts === next.ts && (candidate.node_id.localeCompare(next.node_id) < 0
            || (candidate.node_id === next.node_id && candidate.id < next.id)))) next = candidate;
      }
      if (!next) break;
      events.push(next);
      pagePositions.set(next.node_id, (pagePositions.get(next.node_id) ?? 0) + 1);
    }
    const nextOffsets = { ...afterByNode };
    for (const event of events) nextOffsets[event.node_id] = Math.max(nextOffsets[event.node_id] ?? 0, event.id);
    const hasMore = fetchedEventCount > events.length || hasMoreFromSource || failures.length > 0;
    const nextCursor = hasMore && includeFederated
      ? Buffer.from(JSON.stringify({ version: 1, node_ids: nodeIds, after_by_node: nextOffsets })).toString('base64url')
      : null;

    const allRuns = [...localRuns, ...remoteRuns];
    const allRunIds = new Set(allRuns.map((run) => run['run_id'] as string));
    const rootRunIds = allRuns.filter((run) => {
      const parent = typeof run['parent_run_id'] === 'string' ? run['parent_run_id'] : null;
      return !parent || !allRunIds.has(parent);
    }).map((run) => run['run_id'] as string);

    return {
      trace_id: traceId,
      events,
      runs: allRuns,
      root_run_ids: rootRunIds,
      runs_truncated: localRunsTruncated || remoteRunsTruncated,
      next_after_id: nextOffsets[localNodeId] ?? safeAfterId,
      next_cursor: nextCursor,
      has_more: hasMore,
      coverage: {
        complete: failures.length === 0 && disabledNodes.length === 0,
        local_node_id: localNodeId,
        queried_nodes: queriedNodes,
        failures,
        disabled_nodes: disabledNodes,
      },
    };
  }

  public getTraceEvents(
    traceId: string, limit = 100, afterId = 0,
  ): { trace_id: string; events: Array<{ id: number; run_id: string; ts: string; eventType: string; payload: Record<string, unknown> }>; next_after_id: number; has_more: boolean } {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(Number.isFinite(limit) ? limit : 100)));
    const safeAfterId = Math.max(0, Math.floor(Number.isFinite(afterId) ? afterId : 0));
    const rows = this.stateStore.getTraceEvents(traceId, safeLimit + 1, safeAfterId);
    const hasMore = rows.length > safeLimit;
    const events = (hasMore ? rows.slice(0, safeLimit) : rows).map((event) => ({
      id: event.id, run_id: event.runId, ts: event.ts, eventType: event.eventType, payload: event.payload,
    }));
    return { trace_id: traceId, events, next_after_id: events.at(-1)?.id ?? safeAfterId, has_more: hasMore };
  }

  public async getTaskEvents(
    runId: string,
    limit = 100,
    afterId = 0,
    auditContext?: Partial<TaskAuditContext>,
  ): Promise<{
    run_id: string;
    node_id: string;
    audit_context: TaskAuditContext | null;
    events: Array<{ id: number; ts: string; eventType: string; payload: Record<string, unknown> }>;
    next_after_id: number;
    has_more: boolean;
  } | null> {
    const fed = parseFederatedRunId(runId);
    if (fed) {
      const remotePage = await this.nodeFederation.callRemoteMcpTool<{
        run_id: string;
        audit_context: TaskAuditContext | null;
        events: Array<{ id: number; ts: string; eventType: string; payload: Record<string, unknown> }>;
        next_after_id: number;
        has_more: boolean;
      }>(fed.nodeId, 'get_task_events', {
        run_id: fed.remoteRunId,
        limit,
        after_id: afterId,
      }, { auditContext });
      return {
        ...remotePage,
        run_id: encodeFederatedRunId(fed.nodeId, remotePage.run_id),
        node_id: fed.nodeId,
        events: remotePage.events.map((event) => ({
          ...event,
          payload: this.backfillTaskEventMetadata(
            event.payload,
            fed.remoteRunId,
            fed.nodeId,
            remotePage.audit_context?.correlationId ?? null,
          ),
        })),
      };
    }
    const task = this.stateStore.getTask(runId);
    if (!task) return null;
    const safeLimit = Math.max(1, Math.min(500, Math.floor(Number.isFinite(limit) ? limit : 100)));
    const safeAfterId = Math.max(0, Math.floor(Number.isFinite(afterId) ? afterId : 0));
    const events = this.stateStore.getEvents(runId, safeLimit + 1, safeAfterId);
    const hasMore = events.length > safeLimit;
    const page = hasMore ? events.slice(0, safeLimit) : events;
    const localNodeId = this.nodeFederation.localNodeId;
    const trustedCorrelationId = task.auditContext?.correlationId ?? null;
    return {
      run_id: runId,
      node_id: localNodeId,
      audit_context: task.auditContext ?? null,
      events: page.map((event) => ({
        ...event,
        payload: this.backfillTaskEventMetadata(
          event.payload,
          runId,
          localNodeId,
          trustedCorrelationId,
        ),
      })),
      next_after_id: page.at(-1)?.id ?? safeAfterId,
      has_more: hasMore,
    };
  }

  /**
   * Backfills trusted structural metadata onto a task event payload so legacy
   * events (written before StateStore enrichment) read back with the same
   * schema as new ones. The trusted node id always overrides any self-reported
   * payload value; other fields keep existing values when already present.
   * `source` is a producer-classification hint, not node identity: current writes
   * are stamped through StateStore's trusted source option, while historical
   * whitelisted labels remain for backward compatibility. `node_id` is authoritative.
   */
  private backfillTaskEventMetadata(
    payload: Record<string, unknown>,
    runId: string,
    nodeId: string,
    correlationId: string | null,
  ): Record<string, unknown> {
    const schemaVersion =
      typeof payload['schema_version'] === 'number' ? payload['schema_version'] : 1;
    const resolvedRunId =
      typeof payload['run_id'] === 'string' ? payload['run_id'] : runId;
    const trustedCorrelationId =
      correlationId
      ?? (typeof payload['correlation_id'] === 'string' ? payload['correlation_id'] : null)
      ?? (typeof payload['correlationId'] === 'string' ? payload['correlationId'] : null);
    const agentId =
      typeof payload['agent_id'] === 'string' ? payload['agent_id']
      : typeof payload['agentId'] === 'string' ? payload['agentId']
      : null;
    const source = payload['source'] === 'worker' || payload['source'] === 'agent' || payload['source'] === 'hub'
      ? payload['source']
      : 'hub';
    return {
      ...payload,
      source,
      schema_version: schemaVersion,
      run_id: resolvedRunId,
      node_id: nodeId,
      correlation_id: trustedCorrelationId,
      agent_id: agentId,
    };
  }

  private recordBackendHealthTransitions(backends: BackendHealth[]): void {
    for (const backend of backends) {
      const backendId = backend.backend;
      let previous = this.backendHealthStates.get(backendId);
      if (previous === undefined) {
        const latest = this.stateStore.getLatestOperationsEventByResource('backend', backendId);
        if (latest?.event.eventType === 'backend.unavailable') previous = false;
        else if (latest?.event.eventType === 'backend.recovered') previous = true;
      }
      if (previous === backend.ok) {
        this.backendHealthStates.set(backendId, backend.ok);
        continue;
      }
      if (previous === undefined && backend.ok) {
        this.backendHealthStates.set(backendId, true);
        continue;
      }
      this.backendHealthStates.set(backendId, backend.ok);
      try {
        this.stateStore.recordOperationsEvent({
          sourceEventType: backend.ok ? 'backend_recovered' : 'backend_unavailable',
          nodeId: this.nodeFederation.localNodeId,
          resource: { kind: 'backend', id: backendId },
          details: { backendCode: backend.driver },
        });
      } catch {
        // Keep the previous observation so a later health read can retry event persistence.
        if (previous === undefined) this.backendHealthStates.delete(backendId);
        else this.backendHealthStates.set(backendId, previous);
      }
    }
  }

  public async getDiagnosticBundle(options: { maxBytes?: number } = {}): Promise<DiagnosticBundleV1> {
    const status = await this.getStatus();
    const incidents = [
      ...this.stateStore.listOperationsIncidents({ status: 'open', limit: 100 }).items,
      ...this.stateStore.listOperationsIncidents({ status: 'acknowledged', limit: 100 }).items,
    ].map(({ incident }) => ({
      id: incident.id, incidentKey: incident.incidentKey, titleCode: incident.titleCode,
      category: incident.category, severity: incident.severity, status: incident.status,
      resource: incident.resource, ...(incident.runId ? { runId: incident.runId } : {}),
      nodeId: incident.nodeId, ...(incident.traceId ? { traceId: incident.traceId } : {}),
      ...(incident.correlationId ? { correlationId: incident.correlationId } : {}),
      firstSeenAt: incident.firstSeenAt, lastSeenAt: incident.lastSeenAt,
      occurrenceCount: incident.occurrenceCount,
    }));
    const recentEvents = this.stateStore.listLatestOperationsEvents(100).map(({ event }) => ({
      eventKey: event.eventKey, eventType: event.eventType, summaryCode: event.summaryCode,
      category: event.category, severity: event.severity, occurredAt: event.occurredAt,
      resource: event.resource, ...(event.runId ? { runId: event.runId } : {}),
      nodeId: event.nodeId, ...(event.traceId ? { traceId: event.traceId } : {}),
      ...(event.correlationId ? { correlationId: event.correlationId } : {}),
    }));
    const metrics = this.stateStore.listLatestMetricSamples({ limit: 100 }).map(({ sample }) => ({
      name: sample.name, kind: sample.kind, value: sample.value, unit: sample.unit,
      subjectKind: sample.subject.kind, sampledAt: sample.sampledAt, source: sample.source,
      confidence: sample.confidence, attribution: sample.attribution,
      ...(sample.freshnessTtlMs !== undefined ? { freshnessTtlMs: sample.freshnessTtlMs } : {}),
    }));
    const nodes = this.nodeFederation.listNodes().filter((node) => node.id === this.nodeFederation.localNodeId).map((node) => ({
      id: node.id, enabled: node.enabled, priority: node.priority,
      trustZone: node.trust_zone, readonlyOnly: node.readonly_only,
    }));
    return buildDiagnosticBundle({
      generatedAt: new Date().toISOString(),
      nodeId: this.nodeFederation.localNodeId,
      sections: {
        health: {
          platform: {
            os: status.resource_profile.platform.os,
            release: status.resource_profile.platform.release,
            architecture: status.resource_profile.platform.architecture,
          },
          resources: {
            state: status.resource_profile.state,
            sampledAt: status.resource_profile.sampled_at,
            freshnessTtlMs: status.resource_profile.freshness_ttl_ms,
            cpu: {
              logicalCores: status.resource_profile.cpu.logical_cores,
              loadAverage1m: status.resource_profile.cpu.load_average_1m,
              loadAverage5m: status.resource_profile.cpu.load_average_5m,
              loadAverage15m: status.resource_profile.cpu.load_average_15m,
            },
            memory: {
              totalBytes: status.resource_profile.memory.total_bytes,
              freeBytes: status.resource_profile.memory.free_bytes,
              usedBytes: status.resource_profile.memory.used_bytes,
              usedPercent: status.resource_profile.memory.used_percent,
            },
            disk: status.resource_profile.disk ? {
              state: status.resource_profile.disk.state,
              totalBytes: status.resource_profile.disk.total_bytes,
              availableBytes: status.resource_profile.disk.available_bytes,
              usedPercent: status.resource_profile.disk.used_percent,
              pressureLevel: status.resource_profile.disk.pressure_level,
              sampledAt: status.resource_profile.disk.sampled_at,
            } : null,
            gpu: {
              state: status.resource_profile.gpu.state,
              backendReady: status.resource_profile.gpu.backend_ready,
              runtimeMetricsState: status.resource_profile.gpu.runtime_metrics_state,
            },
            confidence: status.resource_profile.confidence,
          },
          workerHealth: {
            state: status.worker_health.state,
          },
        },
        scheduler: {
          queuedTotal: status.scheduler.queuedTotal,
          queuedModel: status.scheduler.queuedModel,
          queuedTool: status.scheduler.queuedTool,
          activeModel: status.scheduler.activeModel,
          activeTool: status.scheduler.activeTool,
          maxQueueSize: status.scheduler.maxQueueSize,
          effectiveModelLimit: status.scheduler.effectiveModelLimit,
          activeToolLimit: status.scheduler.activeToolLimit,
          pressureLevel: status.scheduler.pressureLevel,
        },
        taskCounts: status.taskCounts,
        backends: status.backends.map((backend) => ({
          name: backend.backend, driver: backend.driver, available: backend.ok,
          latencyMs: backend.latencyMs, modelCount: backend.models.length,
        })),
        nodes,
        incidents,
        recentEvents,
        metrics,
      },
    }, options);
  }

  public async getStatus(options: { recordObservations?: boolean; probeToolReadiness?: boolean } = {}): Promise<{
    profile: string;
    platform: LoadedConfig['platform'];
    device: NodeDeviceInfo;
    process_memory: ProcessMemorySnapshot;
    resource_profile: import('../types.js').NodeResourceProfile;
    worker_health: NodeWorkerHealthProfile;
    scheduler: ReturnType<TaskScheduler['getStats']>;
    taskCounts: Record<string, number>;
    backends: BackendHealth[];
    mcpServers: McpServerStatusView[];
    workerRuntimes: {
      pi: {
        binary: string;
        available: boolean;
        resolvedPath: string | null;
        fallbackEnabled: boolean;
      };
      external: ExternalWorkerStatusView[];
    };
    recoveredOnStartup: string[];
    groups: Array<{
      id: string;
      title: string;
      description: string;
      enabled: boolean;
      source: string;
      roleCount: number;
    }>;
    roles: Array<{
      id: string;
      group: string;
      name: string;
      description: string;
      enabled: boolean;
      groupEnabled: boolean;
      source: string;
      adapter: string;
      capability: string | null;
    }>;
  }> {
    await this.scheduler.refreshResourcePressure(options.recordObservations !== false);
    const backends = await Promise.all(
      Array.from(this.getBackends().values()).map((b) => b.healthCheck()),
    );
    if (options.recordObservations !== false) this.recordBackendHealthTransitions(backends);
    const allRoles = this.getRegistry().listAll();
    const piAdapter = this.adapters.get('pi_worker');
    const piStatus =
      piAdapter instanceof PiWorkerAdapter
        ? piAdapter.getRuntimeStatus()
        : {
            binary: process.env['KESTRELDOCK_PI_BIN'] ?? 'pi',
            available: false,
            resolvedPath: null,
            fallbackEnabled: true,
          };
    const device = detectDeviceInfo();
    const schedulerStats = this.scheduler.getStats();
    const filesystemSample = await new LifecycleManager({
      config: this.config,
      stateStore: this.stateStore,
      projectManager: this.projectManager,
    }).readFilesystemCapacity();
    const storageCapacity = filesystemSample ? {
      state: 'ok' as const,
      total_bytes: filesystemSample.totalBytes,
      available_bytes: filesystemSample.availableBytes,
      used_percent: filesystemSample.usedPercent,
      pressure_level: filesystemSample.level,
      sampled_at: filesystemSample.sampledAt,
    } : null;
    const resourceProfile = collectNodeResourceProfile({
      device,
      scheduler: {
        activeModel: schedulerStats.activeModel,
        activeTool: schedulerStats.activeTool,
        queuedTotal: schedulerStats.queuedTotal,
        queuedModel: schedulerStats.queuedModel,
        queuedTool: schedulerStats.queuedTool,
        effectiveModelLimit: schedulerStats.effectiveModelLimit,
        activeToolLimit: schedulerStats.activeToolLimit,
        maxQueueSize: schedulerStats.maxQueueSize,
      },
      storageCapacity,
      backendReady: backends.length === 0 || backends.some((backend) => backend.ok),
    });
    // Status callers may explicitly request observation-only reads (no event or metric writes).
    if (options.recordObservations !== false) {
      try {
        this.stateStore.appendMetricSamples(
          nodeResourceProfileToSamples(resourceProfile, this.nodeFederation.localNodeId),
        );
      } catch {
        // The status response remains useful even when telemetry storage is unavailable.
      }
    }
    await this.workerRegistry.refreshWorkerAuth();
    const shouldProbeTool = options.probeToolReadiness ?? (options.recordObservations !== false);
    const statusToolReadiness = shouldProbeTool
      ? await this.toolReadinessProber.probe().catch(() => null)
      : this.toolReadinessProber.getCachedSnapshot();
    const workerHealth = buildNodeWorkerHealthProfile({
      backends,
      roles: allRoles.map((role) => ({
        id: role.id,
        enabled: role.enabled && role.groupEnabled,
        adapter: role.adapter,
        capability: role.capability,
        data_policy: role.data_policy,
        tools: role.tools,
        allowed_workers: getRoleAllowedWorkers(role),
        default_worker: getRoleDefaultWorkerRef(role),
      })),
      builtinAdapters: {
        pi_worker: {
          available: piStatus.available,
          fallback_enabled: piStatus.fallbackEnabled,
          resolved_path: piStatus.resolvedPath,
        },
      },
      externalWorkers: this.workerRegistry.listWorkers().map((w) => ({
        id: w.id,
        enabled: w.enabled,
        available: w.available,
        network_policy: w.network_policy ?? 'allow_egress',
        state: w.state,
        use_node_backend_proxy: w.use_node_backend_proxy,
        protocol: w.protocol,
        acp_default_model: w.acp_default_model,
        inference_mode: w.inference_mode,
        backend: w.backend,
        model_id: w.model_id,
        execution_verified_at: w.execution_verified_at,
        execution_verification_source: w.execution_verification_source,
        execution_verification_state: w.execution_verification_state,
        ...(w.auth_hint ? { auth_hint: w.auth_hint } : {}),
      })),
      capabilityBindings: Object.fromEntries(
        Object.entries(this.config.capabilityBindings).map(([capability, binding]) => [
          capability,
          {
            backend: binding.backend,
            model_id: binding.model_id,
            is_local: this.getBackends().get(binding.backend)?.isLocal,
            supports_tools: this.backendRouter?.getModelHealthSnapshots(binding.backend)
              .find((model) => model.model_id === binding.model_id)?.supports_tools,
          },
        ]),
      ),
      scheduler: {
        activeModel: schedulerStats.activeModel,
        effectiveModelLimit: schedulerStats.effectiveModelLimit,
        activeTool: schedulerStats.activeTool,
        activeToolLimit: schedulerStats.activeToolLimit,
        queuedTotal: schedulerStats.queuedTotal,
        maxQueueSize: schedulerStats.maxQueueSize,
      },
      toolReadiness: statusToolReadiness,
      modelSnapshots: this.backendRouter?.getModelHealthSnapshots(),
      sampledAt: new Date().toISOString(),
    });
    return {
      profile: this.config.profileName,
      platform: this.config.platform,
      device,
      process_memory: captureProcessMemorySnapshot(),
      resource_profile: resourceProfile,
      worker_health: workerHealth,
      scheduler: schedulerStats,
      taskCounts: this.stateStore.countByStatus(),
      backends,
      mcpServers: this.mcpPool.listServers(),
      workerRuntimes: {
        pi: piStatus,
        external: this.workerRegistry.listWorkers(),
      },
      recoveredOnStartup: this.getRecoveredRunIds(),
      groups: this.getRegistry().listGroups().map((g) => ({
        id: g.id,
        title: g.title,
        description: g.description,
        enabled: g.enabled,
        source: g.source,
        roleCount: allRoles.filter((r) => r.group === g.id).length,
      })),
      roles: allRoles.map((r) => ({
        id: r.id,
        group: r.group,
        name: r.name,
        description: r.description,
        enabled: r.enabled && r.groupEnabled,
        groupEnabled: r.groupEnabled,
        source: r.source,
        adapter: r.adapter,
        capability: r.capability,
      })),
    };
  }

  /** Build the local versioned capability snapshot from the same source views used by getStatus. */
  public async getNodeCapabilitySnapshot(status?: {
    resource_profile: NodeResourceProfile;
    worker_health: NodeWorkerHealthProfile;
    backends: BackendHealth[];
    mcpServers: McpServerStatusView[];
  }): Promise<NodeCapabilitySnapshotV1> {
    const current = status ?? await this.getStatus({ recordObservations: false });
    const nodeId = this.nodeFederation.localNodeId;
    const configuredLocalNode = this.nodeFederation.getNode(nodeId);
    const collectedAt = new Date().toISOString();
    return buildNodeCapabilitySnapshotFromSources({
      sourceMode: 'local',
      nodeId,
      trustZone: configuredLocalNode?.trust_zone ?? 'private_lan',
      producerVersion: KESTRELDOCK_VERSION,
      probeVersion: NODE_CAPABILITY_PROBE_VERSION,
      collectedAt,
      resourceProfile: current.resource_profile,
      workerHealth: current.worker_health,
      backendHealth: current.backends,
      mcpServers: current.mcpServers,
      extraFacts: probeLocalRuntimeDependencies({
        customToolsDir: this.config.paths.customToolsDir,
        collectedAt,
      }),
    });
  }

  /** Query the local node or one configured federation peer without exposing its URL/token. */
  public async queryNodeCapabilitySnapshot(nodeId?: string): Promise<NodeCapabilitySnapshotQueryV1> {
    const checkedAt = new Date().toISOString();
    const localNodeId = this.nodeFederation.localNodeId;
    if (nodeId === undefined || nodeId === '' || nodeId === localNodeId) {
      const snapshot = await this.getNodeCapabilitySnapshot();
      return buildNodeCapabilitySnapshotQueryResult({
        sourceNodeId: localNodeId, sourceMode: 'local', compatibility: 'native_v1',
        checkedAt, snapshot,
      });
    }

    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(nodeId)) return buildNodeCapabilitySnapshotQueryResult({
      sourceNodeId: 'unknown', sourceMode: 'federated', compatibility: 'unavailable',
      checkedAt, reasonCode: 'node_id_invalid',
    });

    const configuredNode = this.nodeFederation.getNode(nodeId);
    if (!configuredNode) return buildNodeCapabilitySnapshotQueryResult({
      sourceNodeId: nodeId, sourceMode: 'federated', compatibility: 'unavailable',
      checkedAt, reasonCode: 'node_not_found',
    });
    if (!configuredNode.enabled) return buildNodeCapabilitySnapshotQueryResult({
      sourceNodeId: nodeId, sourceMode: 'federated', compatibility: 'unavailable',
      checkedAt, reasonCode: 'node_disabled',
    });

    const probe = await this.nodeFederation.probeNode(nodeId, { timeoutMs: 3_000 });
    if (!probe.online || !probe.info) return buildNodeCapabilitySnapshotQueryResult({
      sourceNodeId: nodeId, sourceMode: 'federated', compatibility: 'unavailable',
      checkedAt, reasonCode: 'node_unreachable',
    });
    if (probe.info.node_id !== nodeId) return buildNodeCapabilitySnapshotQueryResult({
      sourceNodeId: nodeId, sourceMode: 'federated', compatibility: 'unavailable',
      checkedAt, reasonCode: 'node_identity_mismatch',
    });

    if (probe.info.capability_snapshot) return buildNodeCapabilitySnapshotQueryResult({
      sourceNodeId: nodeId, sourceMode: 'federated', compatibility: 'native_v1',
      checkedAt, snapshot: probe.info.capability_snapshot,
    });

    try {
      const peerVersion = typeof probe.info.version === 'string'
        && /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(probe.info.version)
        ? probe.info.version : '0.0.0';
      const snapshot = buildNodeCapabilitySnapshotFromSources({
        sourceMode: 'federated',
        nodeId,
        trustZone: configuredNode.trust_zone,
        producerVersion: peerVersion,
        probeVersion: '0.0.0',
        collectedAt: checkedAt,
        federationInfo: probe.info,
      });
      return buildNodeCapabilitySnapshotQueryResult({
        sourceNodeId: nodeId,
        sourceMode: 'federated',
        compatibility: probe.capabilitySnapshotInvalid ? 'invalid_snapshot_legacy_fallback' : 'legacy_federation_info',
        checkedAt,
        snapshot,
        ...(probe.capabilitySnapshotInvalid ? { reasonCode: 'peer_snapshot_invalid_legacy_fallback' } : {}),
      });
    } catch {
      return buildNodeCapabilitySnapshotQueryResult({
        sourceNodeId: nodeId, sourceMode: 'federated', compatibility: 'unavailable',
        checkedAt, reasonCode: 'legacy_peer_data_invalid',
      });
    }
  }

  /** Bounded list of enabled federation peers. Probe concurrency and fan-out are capped. */
  public async listFederatedNodeCapabilitySnapshots(
    limit = DEFAULT_FEDERATED_CAPABILITY_NODE_LIMIT,
  ): Promise<FederatedNodeCapabilitySnapshotListV1> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_FEDERATED_CAPABILITY_NODE_LIMIT) {
      throw new RangeError('Invalid federated capability node limit');
    }
    const checkedAt = new Date().toISOString();
    const nodes = this.nodeFederation.listNodes()
      .filter((node) => node.enabled && node.id !== this.nodeFederation.localNodeId);
    const selected = nodes.slice(0, limit);
    const items: NodeCapabilitySnapshotQueryV1[] = [];
    for (let offset = 0; offset < selected.length; offset += FEDERATED_CAPABILITY_PROBE_CONCURRENCY) {
      const batch = selected.slice(offset, offset + FEDERATED_CAPABILITY_PROBE_CONCURRENCY);
      const results = await Promise.all(batch.map((node) => this.queryNodeCapabilitySnapshot(node.id)));
      items.push(...results);
    }
    return {
      schemaVersion: 1,
      checkedAt,
      totalEnabledNodes: nodes.length,
      returnedNodes: items.length,
      truncated: nodes.length > selected.length,
      items,
    };
  }

  /**
   * Read-only placement preview over the local node and a bounded set of configured peers.
   * This returns an explainable recommendation only; it never dispatches work or grants access.
   */
  public async previewNodeCapabilityMatch(requirementValue: unknown, limit = DEFAULT_FEDERATED_CAPABILITY_NODE_LIMIT) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_FEDERATED_CAPABILITY_NODE_LIMIT) {
      throw new RangeError('Invalid capability match candidate limit');
    }
    if (!validateNodeCapabilityRequirementSetV1(requirementValue)) {
      return {
        ...buildNodeCapabilityMatchResult([], requirementValue),
        sourceCoverage: {
          checkedAt: new Date().toISOString(), totalCandidates: 0, availableSnapshots: 0,
          unavailableNodeIds: [], totalEnabledFederationPeers: 0, returnedFederationPeers: 0, federationTruncated: false,
        },
      };
    }

    const checkedAt = new Date().toISOString();
    const localNodeId = this.nodeFederation.localNodeId;
    const candidates: Array<{ nodeId: string; snapshot?: unknown; unavailableReasonCode?: string }> = [];
    try {
      const local = await this.queryNodeCapabilitySnapshot();
      candidates.push(local.snapshot
        ? { nodeId: localNodeId, snapshot: local.snapshot }
        : { nodeId: localNodeId, unavailableReasonCode: local.reasonCode ?? 'local_snapshot_unavailable' });
    } catch {
      candidates.push({ nodeId: localNodeId, unavailableReasonCode: 'local_snapshot_unavailable' });
    }

    const peers = await this.listFederatedNodeCapabilitySnapshots(limit);
    for (const peer of peers.items) {
      const safeReason = typeof peer.reasonCode === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(peer.reasonCode)
        ? peer.reasonCode : 'snapshot_unavailable';
      candidates.push(peer.snapshot
        ? { nodeId: peer.sourceNodeId, snapshot: peer.snapshot }
        : { nodeId: peer.sourceNodeId, unavailableReasonCode: safeReason });
    }

    const result = buildNodeCapabilityMatchResult(candidates, requirementValue);
    return {
      ...result,
      sourceCoverage: {
        checkedAt,
        totalCandidates: candidates.length,
        availableSnapshots: candidates.filter((item) => item.snapshot !== undefined).length,
        unavailableNodeIds: candidates.filter((item) => item.snapshot === undefined).map((item) => item.nodeId),
        totalEnabledFederationPeers: peers.totalEnabledNodes,
        returnedFederationPeers: peers.returnedNodes,
        federationTruncated: peers.truncated,
      },
    };
  }
}
