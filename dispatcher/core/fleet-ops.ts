/**
 * P17.5 Hub Star-Topology Context & P19 Track A Fleet Operations helpers.
 *
 * Keeps Hub as the normal fleet control plane over authenticated federation links,
 * preserves explicit node-context semantics (node selection never alters authorization),
 * and keeps development-only nodes (e.g. mac-m5) excluded from default fleet sync.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { EditionProfile } from './edition-profile.js';
import type { NodeCapabilitySnapshotV1 } from './node-capabilities.js';
import type { NodeCircuitBreakerSnapshot, NodeProbeResult } from './node-federation.js';
import type { ProcessMemorySnapshot } from './runtime-hygiene.js';
import type {
  ComputeNodeConfig,
  NodeReadinessLayersV1,
  NodeResourceProfile,
  NodeWorkerHealthProfile,
  PressureLevel,
} from './types.js';
import { KESTRELDOCK_VERSION } from './version.js';

export interface HubFleetNodeSummary {
  id: string;
  label: string;
  kind: 'local' | 'remote';
  online: boolean;
  edition: string | null;
  version: string | null;
  pressure_level: PressureLevel | 'unknown';
  latency_ms: number | null;
  trust_zone: string;
  readonly_only: boolean;
  circuit_state: NodeCircuitBreakerSnapshot['state'];
  error: string | null;
  /** P29.1/P29.4: Explicit three-tier readiness summary (Node / Tool / Worker). */
  readiness_layers?: NodeReadinessLayersV1 | null;
}

export interface HubFleetContextView {
  selected_node_id: string;
  local_node_id: string;
  authorization_note: 'node_selection_does_not_change_authorization';
  checked_at: string;
  nodes: HubFleetNodeSummary[];
  fleet_summary: {
    total_nodes: number;
    online_nodes: number;
    offline_nodes: number;
    open_circuits: number;
  };
  selected_detail: {
    scope: 'fleet' | 'local' | 'remote';
    node_id: string;
    online: boolean;
    edition: string | null;
    version: string | null;
    pressure_level: PressureLevel | 'unknown';
    latency_ms: number | null;
    process_memory?: ProcessMemorySnapshot | null;
    resource_profile?: NodeResourceProfile | null;
    worker_health?: NodeWorkerHealthProfile | null;
    capability_snapshot?: NodeCapabilitySnapshotV1 | null;
    circuit?: NodeCircuitBreakerSnapshot | null;
    error?: string | null;
  };
}

export interface FleetSyncTargetPlan {
  node_id: string;
  title: string;
  url: string;
  action: 'sync' | 'skip';
  reason_code: string;
  reason: string;
}

export interface FleetSyncPlan {
  generated_at: string;
  hub_node_id: string;
  hub_version: string;
  ref: string;
  include_dev: boolean;
  targets: FleetSyncTargetPlan[];
  skipped: FleetSyncTargetPlan[];
}

export interface FleetHealthVerificationReport {
  ok: boolean;
  checked_at: string;
  hub_node_id: string;
  hub_version: string;
  healthy_count: number;
  unhealthy_count: number;
  version_mismatches: Array<{ node_id: string; expected: string; actual: string | null }>;
  nodes: HubFleetNodeSummary[];
}

interface DeploymentProfileEntry {
  node_id?: string;
  purpose?: string;
  deploy_enabled?: boolean;
}

function readDeploymentProfilesMap(profilesFilePath: string): Map<string, DeploymentProfileEntry> {
  const map = new Map<string, DeploymentProfileEntry>();
  if (!fs.existsSync(profilesFilePath)) return map;
  try {
    const raw = parseYaml(fs.readFileSync(profilesFilePath, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object') return map;
    const obj = raw as Record<string, unknown>;
    const profiles = obj['profiles'];
    if (profiles && typeof profiles === 'object' && !Array.isArray(profiles)) {
      for (const [key, val] of Object.entries(profiles as Record<string, unknown>)) {
        if (val && typeof val === 'object' && !Array.isArray(val)) {
          const entry = val as DeploymentProfileEntry;
          map.set(entry.node_id ?? key, entry);
        }
      }
    }
  } catch {
    // Ignore malformed optional deployment profiles file when building advisory plan
  }
  return map;
}

export function buildHubFleetContextView(input: {
  selectedNodeId: string;
  localNodeId: string;
  localEdition: EditionProfile;
  localPressure: PressureLevel;
  localProcessMemory: ProcessMemorySnapshot;
  localResourceProfile: NodeResourceProfile;
  localWorkerHealth: NodeWorkerHealthProfile;
  localCapabilitySnapshot: NodeCapabilitySnapshotV1 | null;
  remoteProbes: NodeProbeResult[];
}): HubFleetContextView | null {
  const checkedAt = new Date().toISOString();
  const localSummary: HubFleetNodeSummary = {
    id: input.localNodeId,
    label: `${input.localNodeId} (Hub)`,
    kind: 'local',
    online: true,
    edition: input.localEdition.edition,
    version: KESTRELDOCK_VERSION,
    pressure_level: input.localPressure,
    latency_ms: 0,
    trust_zone: 'private_lan',
    readonly_only: false,
    circuit_state: 'closed',
    error: null,
  };

  const remoteSummaries: HubFleetNodeSummary[] = input.remoteProbes.map((p) => ({
    id: p.node.id,
    label: p.node.title || p.node.id,
    kind: 'remote',
    online: p.online,
    edition: p.info?.edition_profile?.edition ?? null,
    version: p.info?.version ?? null,
    pressure_level: p.info?.pressure_level ?? 'unknown',
    latency_ms: Number.isFinite(p.latencyMs) ? p.latencyMs : null,
    trust_zone: p.node.trust_zone,
    readonly_only: p.node.readonly_only,
    circuit_state: p.circuit?.state ?? 'closed',
    error: p.error ?? null,
  }));

  const nodes = [localSummary, ...remoteSummaries];
  const fleetSummary = {
    total_nodes: nodes.length,
    online_nodes: nodes.filter((n) => n.online).length,
    offline_nodes: nodes.filter((n) => !n.online).length,
    open_circuits: nodes.filter((n) => n.circuit_state === 'open').length,
  };

  const normalized = input.selectedNodeId.trim();
  if (!normalized || normalized === 'all') {
    return {
      selected_node_id: 'all',
      local_node_id: input.localNodeId,
      authorization_note: 'node_selection_does_not_change_authorization',
      checked_at: checkedAt,
      nodes,
      fleet_summary: fleetSummary,
      selected_detail: {
        scope: 'fleet',
        node_id: 'all',
        online: fleetSummary.online_nodes > 0,
        edition: input.localEdition.edition,
        version: KESTRELDOCK_VERSION,
        pressure_level: input.localPressure,
        latency_ms: 0,
        process_memory: input.localProcessMemory,
      },
    };
  }

  if (normalized === 'local' || normalized === input.localNodeId) {
    return {
      selected_node_id: input.localNodeId,
      local_node_id: input.localNodeId,
      authorization_note: 'node_selection_does_not_change_authorization',
      checked_at: checkedAt,
      nodes,
      fleet_summary: fleetSummary,
      selected_detail: {
        scope: 'local',
        node_id: input.localNodeId,
        online: true,
        edition: input.localEdition.edition,
        version: KESTRELDOCK_VERSION,
        pressure_level: input.localPressure,
        latency_ms: 0,
        process_memory: input.localProcessMemory,
        resource_profile: input.localResourceProfile,
        worker_health: input.localWorkerHealth,
        capability_snapshot: input.localCapabilitySnapshot,
        circuit: {
          nodeId: input.localNodeId,
          state: 'closed',
          consecutiveFailures: 0,
          openUntil: null,
          lastError: null,
        },
      },
    };
  }

  const probe = input.remoteProbes.find((p) => p.node.id === normalized);
  if (!probe) return null;

  return {
    selected_node_id: probe.node.id,
    local_node_id: input.localNodeId,
    authorization_note: 'node_selection_does_not_change_authorization',
    checked_at: checkedAt,
    nodes,
    fleet_summary: fleetSummary,
    selected_detail: {
      scope: 'remote',
      node_id: probe.node.id,
      online: probe.online,
      edition: probe.info?.edition_profile?.edition ?? null,
      version: probe.info?.version ?? null,
      pressure_level: probe.info?.pressure_level ?? 'unknown',
      latency_ms: Number.isFinite(probe.latencyMs) ? probe.latencyMs : null,
      resource_profile: probe.info?.resource_profile ?? null,
      worker_health: probe.info?.worker_health ?? null,
      capability_snapshot: probe.info?.capability_snapshot ?? null,
      circuit: probe.circuit ?? null,
      error: probe.error ?? null,
    },
  };
}

export function buildFleetSyncPlan(input: {
  hubNodeId: string;
  nodes: ComputeNodeConfig[];
  nodesFilePath: string;
  targetNodeId?: string;
  includeDev?: boolean;
  ref?: string;
}): FleetSyncPlan {
  const includeDev = input.includeDev === true;
  const profilesFile = path.join(path.dirname(input.nodesFilePath), 'deployment-profiles.yaml');
  const profiles = readDeploymentProfilesMap(profilesFile);
  const targets: FleetSyncTargetPlan[] = [];
  const skipped: FleetSyncTargetPlan[] = [];

  for (const node of input.nodes) {
    if (input.targetNodeId && node.id !== input.targetNodeId) continue;
    const profile = profiles.get(node.id);
    const isDevNode =
      node.id === 'mac-m5'
      || profile?.purpose === 'development'
      || profile?.deploy_enabled === false
      || node.tags.includes('development');

    if (!node.enabled) {
      skipped.push({
        node_id: node.id,
        title: node.title,
        url: node.url,
        action: 'skip',
        reason_code: 'node_disabled',
        reason: `Node '${node.id}' is disabled in nodes.yaml.`,
      });
      continue;
    }

    if (isDevNode && !includeDev) {
      skipped.push({
        node_id: node.id,
        title: node.title,
        url: node.url,
        action: 'skip',
        reason_code: 'development_node_opt_in_required',
        reason: `Node '${node.id}' is marked development-only (pass --include-dev to opt in explicitly).`,
      });
      continue;
    }

    targets.push({
      node_id: node.id,
      title: node.title,
      url: node.url,
      action: 'sync',
      reason_code: 'eligible_for_rollout',
      reason: `Eligible enabled fleet node '${node.id}'.`,
    });
  }

  return {
    generated_at: new Date().toISOString(),
    hub_node_id: input.hubNodeId,
    hub_version: KESTRELDOCK_VERSION,
    ref: input.ref ?? 'HEAD',
    include_dev: includeDev,
    targets,
    skipped,
  };
}

export function buildFleetHealthVerification(input: {
  hubNodeId: string;
  localEdition: EditionProfile;
  localPressure: PressureLevel;
  localWorkerHealth?: NodeWorkerHealthProfile | null;
  remoteProbes: NodeProbeResult[];
}): FleetHealthVerificationReport {
  const checkedAt = new Date().toISOString();
  const buildOfflineLayers = (reason: string): NodeReadinessLayersV1 => ({
    node: { state: 'offline', reason_code: reason, checked_at: checkedAt },
    tool: { state: 'unknown', reason_code: 'node_unreachable', sandbox_provider: null, verified_at: null, source: 'none', latency_ms: null },
    worker: { state: 'unavailable', reason_code: 'node_unreachable', verified_count: 0, unverified_count: 0, unavailable_count: 0, verified_at: null, source: 'none' },
  });
  const localSummary: HubFleetNodeSummary = {
    id: input.hubNodeId,
    label: `${input.hubNodeId} (Hub)`,
    kind: 'local',
    online: true,
    edition: input.localEdition.edition,
    version: KESTRELDOCK_VERSION,
    pressure_level: input.localPressure,
    latency_ms: 0,
    trust_zone: 'private_lan',
    readonly_only: false,
    circuit_state: 'closed',
    error: null,
    readiness_layers: input.localWorkerHealth?.readiness_layers ?? null,
  };

  const remoteSummaries: HubFleetNodeSummary[] = input.remoteProbes.map((p) => ({
    id: p.node.id,
    label: p.node.title || p.node.id,
    kind: 'remote',
    online: p.online,
    edition: p.info?.edition_profile?.edition ?? null,
    version: p.info?.version ?? null,
    pressure_level: p.info?.pressure_level ?? 'unknown',
    latency_ms: Number.isFinite(p.latencyMs) ? p.latencyMs : null,
    trust_zone: p.node.trust_zone,
    readonly_only: p.node.readonly_only,
    circuit_state: p.circuit?.state ?? 'closed',
    error: p.error ?? null,
    readiness_layers: !p.online
      ? buildOfflineLayers('node_unreachable')
      : (p.info?.worker_health?.readiness_layers ?? null),
  }));

  const nodes = [localSummary, ...remoteSummaries];
  const versionMismatches = remoteSummaries
    .filter((n) => n.online && n.version !== KESTRELDOCK_VERSION)
    .map((n) => ({
      node_id: n.id,
      expected: KESTRELDOCK_VERSION,
      actual: n.version,
    }));

  const healthyCount = nodes.filter((n) => n.online && n.circuit_state !== 'open').length;
  const unhealthyCount = nodes.length - healthyCount;

  return {
    ok: unhealthyCount === 0,
    checked_at: checkedAt,
    hub_node_id: input.hubNodeId,
    hub_version: KESTRELDOCK_VERSION,
    healthy_count: healthyCount,
    unhealthy_count: unhealthyCount,
    version_mismatches: versionMismatches,
    nodes,
  };
}
