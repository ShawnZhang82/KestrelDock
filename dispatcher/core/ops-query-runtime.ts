/**
 * Default `OpsQueryRuntimeHook` implementation (P44 Task 11): backs the
 * read-only `ops_*` chat tools with the deterministic OpsToolRuntime, the
 * state store, read-only operation runbooks, and the local lifecycle manager.
 * Every method returns compact, truthfully-normalized data — never fabricated
 * fields — and oversized payloads are capped downstream by
 * `executeOpsQueryToolCall`.
 */
import path from 'node:path';
import type { DiagnosticBundleV1 } from './diagnostics.js';
import { loadOpsAutonomyConfig } from './ops-autonomy-config.js';
import { executeReadOnlyOperationRunbook } from './operation-runbooks.js';
import { OPS_ACTION_KINDS, type OpsQueryRuntimeHook, type OpsToolRuntime } from './ops-types.js';
import type { StateStore } from './state-store.js';

export interface OpsQueryRuntimeHookDeps {
  /** Per-task fleet-ops runtime (local-direct vs Hub-client routing). */
  runtime: OpsToolRuntime;
  stateStore: StateStore;
  userDataDir: string;
  /** Local node federation id (scope marker for local-only answers). */
  localNodeId: string;
  getDiagnosticBundle: (options?: { maxBytes?: number }) => Promise<DiagnosticBundleV1>;
  /** Bounded local lifecycle status + plan summary (no huge raw arrays). */
  runLocalLifecycleSummary: () => Promise<Record<string, unknown>>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function strOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function numOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function buildOpsQueryRuntimeHook(deps: OpsQueryRuntimeHookDeps): OpsQueryRuntimeHook {
  return {
    async fleetOverview(args: { refresh?: boolean }): Promise<Record<string, unknown>> {
      const snapshot = await deps.runtime.getFleetSnapshot({ refresh: args.refresh === true });
      const snap = asRecord(snapshot) ?? {};
      if (snap['ok'] === false || typeof snap['error'] === 'string') {
        return {
          error: typeof snap['error'] === 'string' ? snap['error'] : 'fleet_snapshot_unavailable',
          ...(typeof snap['scope'] === 'string' ? { scope: snap['scope'] } : {}),
        };
      }
      const nodes = (Array.isArray(snap['nodes']) ? snap['nodes'] : [])
        .map((entry) => asRecord(entry))
        .filter((entry): entry is Record<string, unknown> => entry !== null)
        .map((entry) => ({
          id: strOrNull(entry['id']),
          online: entry['online'] === true,
          version: strOrNull(entry['version']),
          pressure_level: strOrNull(entry['pressure_level']),
          circuit_state: strOrNull(entry['circuit_state']),
          managed: entry['managed'] === true,
          purpose: strOrNull(entry['purpose']),
          latency_ms: numOrNull(entry['latency_ms']),
        }));
      const topLevelOffline = Array.isArray(snap['offline_node_ids'])
        ? snap['offline_node_ids'].filter((id): id is string => typeof id === 'string')
        : null;
      const offlineNodeIds =
        topLevelOffline ?? nodes.filter((node) => !node.online).map((node) => node.id).filter((id): id is string => id !== null);
      return {
        scope: strOrNull(snap['scope']) ?? 'hub_fleet',
        view: strOrNull(snap['view']),
        hub_node_id: strOrNull(snap['hub_node_id']),
        hub_version: strOrNull(snap['hub_version']),
        hub_healthy: typeof snap['hub_healthy'] === 'boolean' ? snap['hub_healthy'] : null,
        checked_at: strOrNull(snap['checked_at']),
        counts: asRecord(snap['counts']) ?? {},
        online_node_ids: nodes.filter((node) => node.online).map((node) => node.id).filter((id): id is string => id !== null),
        offline_node_ids: offlineNodeIds,
        nodes,
      };
    },

    async nodeDiagnostics(args: { node_id: string }): Promise<Record<string, unknown>> {
      const raw = await deps.runtime.getNodeDiagnostics({ node_id: args.node_id });
      const diag = asRecord(raw) ?? {};
      const picked: Record<string, unknown> = { node_id: args.node_id };
      for (const key of [
        'online',
        'version',
        'git_commit',
        'pressure_level',
        'latency_ms',
        'circuit_state',
        'managed',
        'purpose',
        'deploy_enabled',
        'offline_seconds',
        'consecutive_probe_failures',
        'error',
        'worker_health_summary',
      ] as const) {
        if (diag[key] !== undefined) picked[key] = diag[key];
      }
      return picked;
    },

    async localDiagnosticRunbook(args: { runbook_id: string; max_bytes?: number }): Promise<Record<string, unknown>> {
      // Cap at 16 KiB so the full runbook envelope fits inside the 24 KiB
      // tool-result budget without truncation, even if the caller allows more.
      const result = await executeReadOnlyOperationRunbook(
        { getDiagnosticBundle: deps.getDiagnosticBundle },
        args.runbook_id,
        { maxBytes: Math.min(args.max_bytes ?? 16384, 16384) },
      );
      return result as unknown as Record<string, unknown>;
    },

    async storageOverview(): Promise<Record<string, unknown>> {
      const summary = await deps.runLocalLifecycleSummary();
      return { scope: 'local_node', node_id: deps.localNodeId, ...summary };
    },

    async incidentList(args: { status?: string; limit?: number }): Promise<Record<string, unknown>> {
      const limit = args.limit ?? 20;
      const query: Record<string, unknown> = { limit };
      if (typeof args.status === 'string') query['status'] = args.status;
      const { items } = deps.stateStore.listOperationsIncidents(
        query as Parameters<StateStore['listOperationsIncidents']>[0],
      );
      return {
        count: items.length,
        items: items.map(({ id, incident }) => ({
          id,
          incident_key: incident.incidentKey,
          title_code: incident.titleCode,
          category: incident.category,
          severity: incident.severity,
          status: incident.status,
          node_id: incident.nodeId,
          resource: incident.resource,
          occurrence_count: incident.occurrenceCount,
          first_seen_at: incident.firstSeenAt,
          last_seen_at: incident.lastSeenAt,
        })),
      };
    },

    async autonomyStatus(): Promise<Record<string, unknown>> {
      const loaded = loadOpsAutonomyConfig(path.join(deps.userDataDir, 'ops-autonomy.yaml'));
      const circuits: Record<string, unknown> = {};
      for (const kind of OPS_ACTION_KINDS) {
        circuits[kind] = deps.stateStore.opsGetCircuit(kind);
      }
      return {
        source: loaded.source,
        config: loaded.config as unknown as Record<string, unknown>,
        circuits,
        recent_ledger: deps.stateStore.opsListRecentLedger(10).map((row) => ({
          ledgerId: row.ledgerId,
          actionKind: row.actionKind,
          targetNodeId: row.targetNodeId,
          decision: row.decision,
          status: row.status,
          finishedAt: row.finishedAt,
        })),
      };
    },
  };
}
