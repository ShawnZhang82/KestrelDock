import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import { Readable } from 'node:stream';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { sanitizeFederatedNodeCapabilitySnapshot } from './node-capabilities.js';
import { buildDefaultNodeId, sanitizeNodeId } from './device-identity.js';
import { interpolateEnvString } from './mcp-client-pool.js';
import { redactSensitiveText, registerSecretForRedaction } from './secret-hygiene.js';
import { createArtifactDownloadToken } from './artifact-download-token.js';
import { createFederationPrincipalAssertion } from './federation-principal.js';
import { createFederationCapabilityEnvelope } from './federation-capability-envelope.js';
import {
  buildFederationMultiHopHeaders,
  NodeQualityLedger,
} from './federation-quality-routing.js';
import type { NodeCapabilityRequirementSetV1 } from './node-capability-requirements.js';
import { getAuditTenantId } from './tenant-scope.js';
import {
  DEFAULT_FEDERATION_PROTOCOL_RANGE,
  isEditionProfile,
  negotiateProtocolVersion,
} from './edition-profile.js';
import { PolicyViolationError } from './policy.js';
import { KESTRELDOCK_VERSION } from './version.js';
import { compileRoleWorkerRequirements, evaluateRoleWorkerCandidate } from './worker-candidates.js';
import type { NodeWorkerRouteCandidateEvidence, RoleWorkerRoutePreference, SelectedRoleWorker } from './worker-candidates.js';
import { evaluateNodeHealthObservation, type NodeHealthObservation } from './worker-health.js';
import type { NewSystemOperationsEventInput } from './operations-events.js';
import type {
  ComputeNodeConfig,
  NodeFederationInfo,
  NodeResourceProfile,
  NodeRoleWorkerReadiness,
  NodeStorageCapacity,
  NodeTrustZone,
  NodeWorkerHealthProfile,
  TaskAuditContext,
  PressureLevel,
  RoleDefinition,
} from './types.js';

export const STORAGE_CAPACITY_MAX_AGE_MS = 60_000;
export const STORAGE_CAPACITY_MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const MAX_NODE_FEDERATION_INFO_BYTES = 512 * 1024;


function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isSafeReasonCode(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9_]{1,100}$/.test(value);
}

function readCount(value: unknown): number | null {
  return Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : null;
}

/** Whitelist worker-health fields from a remote peer; never forward arbitrary peer keys. */
function sanitizeNodeWorkerHealthProfile(value: unknown): NodeWorkerHealthProfile | null {
  if (!isPlainRecord(value) || value['schema_version'] !== 1) return null;
  const sampledAt = value['sampled_at'];
  const state = value['state'];
  const reasonCode = value['reason_code'];
  const processInfo = value['process'];
  const summary = value['backend_summary'];
  const slots = value['worker_slots'];
  const backends = value['backends'];
  const roles = value['role_readiness'];
  if (typeof sampledAt !== 'string' || !Number.isFinite(Date.parse(sampledAt))) return null;
  if (!['ready', 'degraded', 'unavailable'].includes(String(state)) || !isSafeReasonCode(reasonCode)) return null;
  if (!isPlainRecord(processInfo) || processInfo['state'] !== 'running'
    || readCount(processInfo['pid']) === null || Number(processInfo['pid']) < 1
    || typeof processInfo['uptime_seconds'] !== 'number'
    || !Number.isFinite(processInfo['uptime_seconds']) || processInfo['uptime_seconds'] < 0) return null;
  if (!isPlainRecord(summary)
    || !['ready', 'degraded', 'unavailable', 'not_required'].includes(String(summary['state']))) return null;
  const configured = readCount(summary['configured']);
  const ready = readCount(summary['ready']);
  const unavailable = readCount(summary['unavailable']);
  if (configured === null || ready === null || unavailable === null
    || ready + unavailable !== configured || !isPlainRecord(slots)) return null;
  const activeState = ['ready', 'degraded', 'unavailable', 'not_required'].includes(String(summary['active_state']))
    ? (summary['active_state'] as NodeWorkerHealthProfile['backend_summary']['state'])
    : undefined;
  const boundConfigured = readCount(summary['bound_configured']);
  const boundReady = readCount(summary['bound_ready']);
  const boundUnavailable = readCount(summary['bound_unavailable']);
  const hasValidBoundCounts =
    boundConfigured !== null && boundReady !== null && boundUnavailable !== null
    && boundReady + boundUnavailable === boundConfigured;
  if (!Array.isArray(backends) || backends.length > 64 || !Array.isArray(roles) || roles.length > 512) return null;

  const sanitizeSlot = (raw: unknown, queue = false) => {
    if (!isPlainRecord(raw)) return null;
    const active = readCount(queue ? raw['queued'] : raw['active']);
    const limit = readCount(raw['limit']);
    const available = readCount(raw['available']);
    const slotState = raw['state'];
    const validStates = queue ? ['ready', 'saturated'] : ['ready', 'saturated', 'unavailable'];
    if (active === null || limit === null || available === null || !validStates.includes(String(slotState))) return null;
    return queue
      ? { queued: active, limit, available, state: slotState as 'ready' | 'saturated' }
      : { active, limit, available, state: slotState as 'ready' | 'saturated' | 'unavailable' };
  };
  const model = sanitizeSlot(slots['model']) as NodeWorkerHealthProfile['worker_slots']['model'] | null;
  const tool = sanitizeSlot(slots['tool']) as NodeWorkerHealthProfile['worker_slots']['tool'] | null;
  const queue = sanitizeSlot(slots['queue'], true) as NodeWorkerHealthProfile['worker_slots']['queue'] | null;
  if (!model || !tool || !queue) return null;

  const safeBackends: NodeWorkerHealthProfile['backends'] = [];
  for (const raw of backends) {
    if (!isPlainRecord(raw) || typeof raw['name'] !== 'string' || !raw['name'].trim() || raw['name'].length > 128
      || !['ready', 'unavailable'].includes(String(raw['state']))) return null;
    const latency = raw['latency_ms'];
    if (latency !== null && (typeof latency !== 'number' || !Number.isFinite(latency) || latency < 0)) return null;
    safeBackends.push({ name: raw['name'], state: raw['state'] as 'ready' | 'unavailable', latency_ms: latency as number | null });
  }
  const safeRoles: NodeWorkerHealthProfile['role_readiness'] = [];
  for (const raw of roles) {
    if (!isPlainRecord(raw) || typeof raw['role_id'] !== 'string' || !raw['role_id'].trim() || raw['role_id'].length > 256
      || (raw['capability'] !== null && (typeof raw['capability'] !== 'string' || raw['capability'].length > 128))
      || (raw['backend'] !== null && (typeof raw['backend'] !== 'string' || raw['backend'].length > 128))
      || !['ready', 'busy', 'disabled', 'unavailable', 'unknown'].includes(String(raw['state']))
      || !isSafeReasonCode(raw['reason_code'])) return null;
    const safeAllowedWorkers = Array.isArray(raw['allowed_workers'])
      ? raw['allowed_workers']
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0 && item.length <= 128)
          .slice(0, 32)
      : undefined;
    const safeDefaultWorker =
      typeof raw['default_worker'] === 'string' && raw['default_worker'].trim().length > 0 && raw['default_worker'].length <= 128
        ? raw['default_worker']
        : undefined;
    const rawWorkers = raw['workers'];
    if (rawWorkers !== undefined && (!Array.isArray(rawWorkers) || rawWorkers.length > 32)) return null;
    const safeWorkers: NonNullable<NodeWorkerHealthProfile['role_readiness'][number]['workers']> = [];
    for (const worker of rawWorkers ?? []) {
      if (!isPlainRecord(worker)
        || typeof worker['worker_ref'] !== 'string' || !worker['worker_ref'].trim() || worker['worker_ref'].length > 128
        || !['pi_worker', 'cli_worker', 'generic_agent', 'tool_worker', 'hybrid_two_stage'].includes(String(worker['adapter']))
        || (worker['worker_id'] !== null && (typeof worker['worker_id'] !== 'string' || worker['worker_id'].length > 64))
        || !['ready', 'busy', 'disabled', 'unavailable', 'unknown'].includes(String(worker['state']))
        || !isSafeReasonCode(worker['reason_code'])
        || (worker['backend'] !== null && (typeof worker['backend'] !== 'string' || worker['backend'].length > 128))
        || (worker['model_id'] !== null && (typeof worker['model_id'] !== 'string' || worker['model_id'].length > 256))
        || (worker['effective_network_policy'] !== null && worker['effective_network_policy'] !== 'local_only' && worker['effective_network_policy'] !== 'allow_egress')
        || typeof worker['requires_backend'] !== 'boolean') return null;
      const rawVerState = worker['verification_state'];
      const safeVerState =
        rawVerState === 'verified' || rawVerState === 'reachable_unverified' || rawVerState === 'degraded' || rawVerState === 'unavailable'
          ? rawVerState
          : undefined;
      safeWorkers.push({
        worker_ref: worker['worker_ref'],
        adapter: worker['adapter'] as NodeRoleWorkerReadiness['adapter'],
        worker_id: worker['worker_id'] as string | null,
        state: worker['state'] as NodeRoleWorkerReadiness['state'],
        reason_code: worker['reason_code'],
        backend: worker['backend'] as string | null,
        model_id: worker['model_id'] as string | null,
        effective_network_policy: worker['effective_network_policy'] as NodeRoleWorkerReadiness['effective_network_policy'],
        requires_backend: worker['requires_backend'],
        ...(safeVerState ? { verification_state: safeVerState } : {}),
      });
    }
    safeRoles.push({
      role_id: raw['role_id'],
      capability: raw['capability'] as string | null,
      backend: raw['backend'] as string | null,
      state: raw['state'] as NodeWorkerHealthProfile['role_readiness'][number]['state'],
      reason_code: raw['reason_code'],
      ...(safeAllowedWorkers && safeAllowedWorkers.length > 0 ? { allowed_workers: safeAllowedWorkers } : {}),
      ...(safeDefaultWorker ? { default_worker: safeDefaultWorker } : {}),
      ...(rawWorkers !== undefined ? { workers: safeWorkers } : {}),
    });
  }
  const ALLOWED_EXT_STATES = new Set([
    'ready',
    'disabled',
    'binary_missing',
    'env_missing',
    'auth_missing',
    'auth_failed',
    'quota_exceeded',
  ]);
  const ALLOWED_PI_STATES = new Set(['ready', 'degraded_fallback', 'unavailable']);
  let safeBuiltinAdapters: NodeWorkerHealthProfile['builtin_adapters'] | undefined;
  const rawBuiltinAdapters = value['builtin_adapters'];
  if (isPlainRecord(rawBuiltinAdapters)) {
    const rawPi = rawBuiltinAdapters['pi_worker'];
    if (
      isPlainRecord(rawPi) &&
      typeof rawPi['state'] === 'string' &&
      ALLOWED_PI_STATES.has(rawPi['state']) &&
      typeof rawPi['available'] === 'boolean' &&
      typeof rawPi['fallback_enabled'] === 'boolean'
    ) {
      safeBuiltinAdapters = {
        pi_worker: {
          state: rawPi['state'] as NonNullable<NonNullable<NodeWorkerHealthProfile['builtin_adapters']>['pi_worker']>['state'],
          available: rawPi['available'],
          fallback_enabled: rawPi['fallback_enabled'],
        },
      };
    }
  }
  const rawExternalWorkers = value['external_workers'];
  let safeExternalWorkers: NodeWorkerHealthProfile['external_workers'] | undefined;
  if (Array.isArray(rawExternalWorkers)) {
    if (rawExternalWorkers.length > 64) return null;
    const list: NonNullable<NodeWorkerHealthProfile['external_workers']> = [];
    for (const raw of rawExternalWorkers) {
      if (
        !isPlainRecord(raw) ||
        typeof raw['id'] !== 'string' ||
        !raw['id'].trim() ||
        raw['id'].length > 64 ||
        typeof raw['enabled'] !== 'boolean' ||
        typeof raw['available'] !== 'boolean' ||
        (raw['network_policy'] !== 'local_only' && raw['network_policy'] !== 'allow_egress') ||
        (raw['use_node_backend_proxy'] !== undefined && typeof raw['use_node_backend_proxy'] !== 'boolean') ||
        (raw['inference_mode'] !== undefined && !['kdk_backend', 'local_backend', 'self_managed_cloud', 'unclassified_legacy'].includes(String(raw['inference_mode']))) ||
        (raw['backend'] !== undefined && raw['backend'] !== null && (typeof raw['backend'] !== 'string' || !raw['backend'].trim() || raw['backend'].length > 128)) ||
        (raw['model_id'] !== undefined && raw['model_id'] !== null && (typeof raw['model_id'] !== 'string' || !raw['model_id'].trim() || raw['model_id'].length > 256)) ||
        (raw['execution_verified_at'] !== undefined && (typeof raw['execution_verified_at'] !== 'string' || !Number.isFinite(Date.parse(raw['execution_verified_at'])))) ||
        (raw['execution_verification_source'] !== undefined && raw['execution_verification_source'] !== 'active_probe' && raw['execution_verification_source'] !== 'passive_traffic') ||
        (raw['execution_verification_state'] !== undefined && !['verified', 'reachable_unverified', 'unavailable'].includes(String(raw['execution_verification_state'])))
      ) {
        return null;
      }
      if (raw['execution_verification_state'] === 'verified'
        && (typeof raw['execution_verified_at'] !== 'string'
          || (raw['execution_verification_source'] !== 'active_probe' && raw['execution_verification_source'] !== 'passive_traffic'))) {
        return null;
      }
      const rawState = raw['state'];
      const safeState = typeof rawState === 'string' && ALLOWED_EXT_STATES.has(rawState)
        ? (rawState as NonNullable<NonNullable<NodeWorkerHealthProfile['external_workers']>[number]['state']>)
        : undefined;
      const rawHint = raw['auth_hint'];
      const safeHint = typeof rawHint === 'string' && rawHint.trim().length > 0
        ? redactSensitiveText(rawHint.trim()).slice(0, 200)
        : undefined;
      list.push({
        id: raw['id'],
        enabled: raw['enabled'],
        available: raw['available'],
        network_policy: raw['network_policy'],
        use_node_backend_proxy: raw['use_node_backend_proxy'] === true,
        ...(raw['inference_mode'] ? {
          inference_mode: raw['inference_mode'] as NonNullable<NonNullable<NodeWorkerHealthProfile['external_workers']>[number]['inference_mode']>,
        } : {}),
        ...(raw['backend'] !== undefined ? { backend: raw['backend'] as string | null } : {}),
        ...(raw['model_id'] !== undefined ? { model_id: raw['model_id'] as string | null } : {}),
        ...(raw['execution_verified_at'] !== undefined ? { execution_verified_at: raw['execution_verified_at'] as string } : {}),
        ...(raw['execution_verification_source'] ? {
          execution_verification_source: raw['execution_verification_source'] as 'active_probe' | 'passive_traffic',
        } : {}),
        ...(raw['execution_verification_state'] ? {
          execution_verification_state: raw['execution_verification_state'] as 'verified' | 'reachable_unverified' | 'unavailable',
        } : {}),
        ...(safeState ? { state: safeState } : {}),
        ...(safeHint ? { auth_hint: safeHint } : {}),
      });
    }
    safeExternalWorkers = list;
  }
  let safeReadinessLayers: NodeWorkerHealthProfile['readiness_layers'] | undefined;
  const rawLayers = value['readiness_layers'];
  if (rawLayers !== undefined) {
    if (!isPlainRecord(rawLayers)) return null;
    const rawNode = rawLayers['node'];
    const rawTool = rawLayers['tool'];
    const rawWorker = rawLayers['worker'];
    const VALID_SOURCES = new Set(['active_probe', 'passive_traffic', 'endpoint_only', 'none']);
    const isIsoOrNull = (v: unknown): v is string | null =>
      v === null || (typeof v === 'string' && Number.isFinite(Date.parse(v)));
    if (
      !isPlainRecord(rawNode) ||
      !['ready', 'degraded', 'offline', 'incompatible', 'disabled'].includes(String(rawNode['state'])) ||
      !isSafeReasonCode(rawNode['reason_code']) ||
      typeof rawNode['checked_at'] !== 'string' ||
      !Number.isFinite(Date.parse(rawNode['checked_at']))
    ) {
      return null;
    }
    if (
      !isPlainRecord(rawTool) ||
      !['verified', 'degraded', 'unavailable', 'busy', 'unknown'].includes(String(rawTool['state'])) ||
      !isSafeReasonCode(rawTool['reason_code']) ||
      (rawTool['sandbox_provider'] !== null && (typeof rawTool['sandbox_provider'] !== 'string' || rawTool['sandbox_provider'].length > 64)) ||
      !isIsoOrNull(rawTool['verified_at']) ||
      !VALID_SOURCES.has(String(rawTool['source'])) ||
      (rawTool['latency_ms'] !== null && (typeof rawTool['latency_ms'] !== 'number' || !Number.isFinite(rawTool['latency_ms']) || rawTool['latency_ms'] < 0))
    ) {
      return null;
    }
    const verifiedCount = isPlainRecord(rawWorker) ? readCount(rawWorker['verified_count']) : null;
    const unverifiedCount = isPlainRecord(rawWorker) ? readCount(rawWorker['unverified_count']) : null;
    const unavailableCount = isPlainRecord(rawWorker) ? readCount(rawWorker['unavailable_count']) : null;
    if (
      !isPlainRecord(rawWorker) ||
      !['verified', 'reachable_unverified', 'degraded', 'unavailable', 'not_required'].includes(String(rawWorker['state'])) ||
      !isSafeReasonCode(rawWorker['reason_code']) ||
      verifiedCount === null ||
      unverifiedCount === null ||
      unavailableCount === null ||
      !isIsoOrNull(rawWorker['verified_at']) ||
      !VALID_SOURCES.has(String(rawWorker['source']))
    ) {
      return null;
    }
    safeReadinessLayers = {
      node: {
        state: rawNode['state'] as NonNullable<NodeWorkerHealthProfile['readiness_layers']>['node']['state'],
        reason_code: rawNode['reason_code'],
        checked_at: rawNode['checked_at'],
      },
      tool: {
        state: rawTool['state'] as NonNullable<NodeWorkerHealthProfile['readiness_layers']>['tool']['state'],
        reason_code: rawTool['reason_code'],
        sandbox_provider: rawTool['sandbox_provider'] as string | null,
        verified_at: rawTool['verified_at'] as string | null,
        source: rawTool['source'] as NonNullable<NodeWorkerHealthProfile['readiness_layers']>['tool']['source'],
        latency_ms: rawTool['latency_ms'] as number | null,
      },
      worker: {
        state: rawWorker['state'] as NonNullable<NodeWorkerHealthProfile['readiness_layers']>['worker']['state'],
        reason_code: rawWorker['reason_code'],
        verified_count: verifiedCount,
        unverified_count: unverifiedCount,
        unavailable_count: unavailableCount,
        verified_at: rawWorker['verified_at'] as string | null,
        source: rawWorker['source'] as NonNullable<NodeWorkerHealthProfile['readiness_layers']>['worker']['source'],
      },
    };
  }
  return {
    schema_version: 1,
    sampled_at: sampledAt,
    state: state as NodeWorkerHealthProfile['state'],
    reason_code: reasonCode,
    process: { state: 'running', pid: Number(processInfo['pid']), uptime_seconds: Number(processInfo['uptime_seconds']) },
    backend_summary: {
      state: summary['state'] as NodeWorkerHealthProfile['backend_summary']['state'],
      configured, ready, unavailable,
      ...(activeState ? { active_state: activeState } : {}),
      ...(hasValidBoundCounts
        ? { bound_configured: boundConfigured, bound_ready: boundReady, bound_unavailable: boundUnavailable }
        : {}),
    },
    backends: safeBackends,
    worker_slots: { model, tool, queue },
    role_readiness: safeRoles,
    ...(safeBuiltinAdapters ? { builtin_adapters: safeBuiltinAdapters } : {}),
    ...(safeExternalWorkers ? { external_workers: safeExternalWorkers } : {}),
    ...(safeReadinessLayers ? { readiness_layers: safeReadinessLayers } : {}),
  };
}


async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new RangeError('Federation response exceeded size limit');
  }
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new RangeError('Federation response exceeded size limit');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const joined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder('utf-8').decode(joined);
}

const FULL_COMMIT_HEX_RE = /^[a-f0-9]{40}$/i;
const ALLOWED_SWITCH_STATUSES = new Set(['none', 'pending', 'promoted', 'rolled_back']);

function sanitizeNodeDeploymentRuntimeInfo(value: unknown): NodeFederationInfo['deployment_runtime'] | null {
  if (!isPlainRecord(value) || typeof value['managed'] !== 'boolean') return null;
  const INVALID = Symbol('invalid');
  const optStr = (key: string, maxLen = 512): string | null | undefined | typeof INVALID => {
    const raw = value[key];
    if (raw === undefined) return undefined;
    if (raw === null) return null;
    if (typeof raw !== 'string' || raw.length > maxLen) return INVALID;
    return raw;
  };
  const status = value['last_switch_status'];
  if (status !== undefined && (typeof status !== 'string' || !ALLOWED_SWITCH_STATUSES.has(status))) {
    return null;
  }
  const installRoot = optStr('install_root', 512);
  const activeRelease = optStr('active_release', 128);
  const pendingRelease = optStr('pending_release', 128);
  const previousRelease = optStr('previous_release', 128);
  const lastSwitchReason = optStr('last_switch_reason', 256);
  const lastSwitchAt = optStr('last_switch_at', 64);
  if ([installRoot, activeRelease, pendingRelease, previousRelease, lastSwitchReason, lastSwitchAt].includes(INVALID)) {
    return null;
  }
  return {
    managed: value['managed'],
    ...(installRoot !== undefined ? { install_root: installRoot as string | null } : {}),
    ...(activeRelease !== undefined ? { active_release: activeRelease as string | null } : {}),
    ...(pendingRelease !== undefined ? { pending_release: pendingRelease as string | null } : {}),
    ...(previousRelease !== undefined ? { previous_release: previousRelease as string | null } : {}),
    ...(status !== undefined ? { last_switch_status: status as 'none' | 'pending' | 'promoted' | 'rolled_back' } : {}),
    ...(lastSwitchReason !== undefined ? { last_switch_reason: lastSwitchReason as string | null } : {}),
    ...(lastSwitchAt !== undefined ? { last_switch_at: lastSwitchAt as string | null } : {}),
  };
}

function isNodeFederationInfoPayload(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  const numericFields = [
    'active_model_workers', 'effective_model_limit', 'active_tool_workers',
    'max_tool_workers', 'queued_jobs', 'max_queue_size',
  ];
  return typeof value['node_id'] === 'string'
    && typeof value['profile'] === 'string'
    && typeof value['version'] === 'string'
    && (value['git_commit'] === undefined || value['git_commit'] === null || (typeof value['git_commit'] === 'string' && FULL_COMMIT_HEX_RE.test(value['git_commit'])))
    && typeof value['pressure_level'] === 'string'
    && typeof value['backends_ok'] === 'boolean'
    && Array.isArray(value['capabilities'])
    && Array.isArray(value['enabled_roles'])
    && Array.isArray(value['readonly_roles'])
    && typeof value['timestamp'] === 'string'
    && (value['protocol'] === undefined || (
      isPlainRecord(value['protocol'])
      && Number.isInteger(value['protocol']['min'])
      && Number.isInteger(value['protocol']['max'])
      && Number(value['protocol']['min']) >= 1
      && Number(value['protocol']['max']) >= Number(value['protocol']['min'])
    ))
    && (value['edition_profile'] === undefined || isEditionProfile(value['edition_profile']))
    && numericFields.every((field) => typeof value[field] === 'number' && Number.isFinite(value[field]));
}

export interface StorageCapacityEligibility {
  eligible: boolean;
  scoreAdjustment: number;
  reason: string;
}

export interface ResourceSchedulingRequirements {
  minimum_free_memory_bytes?: number;
  minimum_cpu_cores?: number;
  maximum_load_per_core?: number;
  maximum_memory_used_percent?: number;
  requires_gpu?: boolean;
}

export interface ResourceProfileEligibility {
  eligible: boolean;
  scoreAdjustment: number;
  reason: string;
}

export const RESOURCE_PROFILE_MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const RESOURCE_PROFILE_MAX_TTL_MS = 120_000;

/** Fresh profile metrics influence scoring; declared requirements fail closed. */
export function evaluateResourceProfileEligibility(
  profile: NodeResourceProfile | null | undefined,
  requirements: ResourceSchedulingRequirements | null | undefined = null,
  nowMs = Date.now(),
): ResourceProfileEligibility {
  const hasRequirements = Boolean(requirements && Object.keys(requirements).length > 0);
  const sampledAtMs = profile?.sampled_at ? Date.parse(profile.sampled_at) : Number.NaN;
  const ttl = profile && Number.isSafeInteger(profile.freshness_ttl_ms)
    ? Math.min(Math.max(profile.freshness_ttl_ms, 1_000), RESOURCE_PROFILE_MAX_TTL_MS) : 0;
  const ageMs = nowMs - sampledAtMs;
  const fresh = profile?.schema_version === 1
    && Number.isFinite(sampledAtMs)
    && ttl > 0
    && ageMs <= ttl
    && ageMs >= -RESOURCE_PROFILE_MAX_CLOCK_SKEW_MS;

  if (!fresh) {
    return hasRequirements
      ? { eligible: false, scoreAdjustment: 0, reason: 'resource=unknown (fresh profile required)' }
      : { eligible: true, scoreAdjustment: 0, reason: 'resource=unknown (no resource constraint)' };
  }

  const cpuCores = profile.cpu.logical_cores;
  const loadPerCore = profile.cpu.load_average_1m_per_core;
  const freeMemory = profile.memory.free_bytes;
  const memoryUsedPercent = profile.memory.used_percent;
  const missing: string[] = [];

  if (requirements?.minimum_free_memory_bytes !== undefined) {
    if (!Number.isFinite(freeMemory)) missing.push('free-memory');
    else if (freeMemory! < requirements.minimum_free_memory_bytes) {
      return { eligible: false, scoreAdjustment: 0, reason: `resource=insufficient-memory (${freeMemory} < ${requirements.minimum_free_memory_bytes} bytes free)` };
    }
  }
  if (requirements?.minimum_cpu_cores !== undefined) {
    if (!Number.isSafeInteger(cpuCores)) missing.push('cpu-cores');
    else if (cpuCores! < requirements.minimum_cpu_cores) {
      return { eligible: false, scoreAdjustment: 0, reason: `resource=insufficient-cpu-cores (${cpuCores} < ${requirements.minimum_cpu_cores})` };
    }
  }
  if (requirements?.maximum_load_per_core !== undefined) {
    if (!Number.isFinite(loadPerCore)) missing.push('cpu-load');
    else if (loadPerCore! > requirements.maximum_load_per_core) {
      return { eligible: false, scoreAdjustment: 0, reason: `resource=cpu-load-too-high (${loadPerCore} > ${requirements.maximum_load_per_core})` };
    }
  }
  if (requirements?.maximum_memory_used_percent !== undefined) {
    if (!Number.isFinite(memoryUsedPercent)) missing.push('memory-pressure');
    else if (memoryUsedPercent! > requirements.maximum_memory_used_percent) {
      return { eligible: false, scoreAdjustment: 0, reason: `resource=memory-pressure-too-high (${memoryUsedPercent}% > ${requirements.maximum_memory_used_percent}%)` };
    }
  }
  if (requirements?.requires_gpu) {
    if (profile.gpu.state !== 'detected') missing.push('gpu-detection');
    else if (!profile.gpu.backend_ready) {
      return { eligible: false, scoreAdjustment: 0, reason: 'resource=gpu-backend-not-ready' };
    }
  }
  if (missing.length > 0) {
    return { eligible: false, scoreAdjustment: 0, reason: `resource=unknown (${missing.join(', ')} unavailable)` };
  }

  let scoreAdjustment = 0;
  if (Number.isFinite(loadPerCore)) {
    if (loadPerCore! > 2) scoreAdjustment -= 30;
    else if (loadPerCore! > 1) scoreAdjustment -= 15;
    else if (loadPerCore! > 0.75) scoreAdjustment -= 5;
  }
  if (Number.isFinite(memoryUsedPercent)) {
    if (memoryUsedPercent! >= 95) scoreAdjustment -= 30;
    else if (memoryUsedPercent! >= 90) scoreAdjustment -= 20;
    else if (memoryUsedPercent! >= 80) scoreAdjustment -= 10;
  }
  const loadLabel = Number.isFinite(loadPerCore) ? `load/core=${loadPerCore}` : 'load/core=unknown';
  const memoryLabel = Number.isFinite(memoryUsedPercent) ? `memory=${memoryUsedPercent}%` : 'memory=unknown';
  return {
    eligible: true,
    scoreAdjustment,
    reason: `resource=${scoreAdjustment < 0 ? 'pressured' : 'normal'} (${loadLabel}, ${memoryLabel})`,
  };
}

/**
 * Evaluates storage telemetry without treating absent, stale, or malformed
 * values as zero. Legacy peers remain eligible for tasks with no declared
 * storage estimate; they are ineligible when an explicit estimate cannot be
 * verified against a fresh capacity sample.
 */
export function evaluateStorageCapacityEligibility(
  capacity: NodeStorageCapacity | null | undefined,
  requiredAvailableBytes: number | null | undefined = null,
  nowMs = Date.now(),
): StorageCapacityEligibility {
  const requirement = requiredAvailableBytes ?? 0;
  const sampledAtMs = capacity?.sampled_at ? Date.parse(capacity.sampled_at) : Number.NaN;
  const ageMs = nowMs - sampledAtMs;
  const hasFreshCapacity = capacity?.state === 'ok'
    && Number.isFinite(capacity.available_bytes)
    && capacity.available_bytes! >= 0
    && Number.isFinite(capacity.total_bytes)
    && capacity.total_bytes! > 0
    && Number.isFinite(capacity.used_percent)
    && capacity.used_percent! >= 0
    && capacity.used_percent! <= 100
    && Number.isFinite(sampledAtMs)
    && ageMs <= STORAGE_CAPACITY_MAX_AGE_MS
    && ageMs >= -STORAGE_CAPACITY_MAX_CLOCK_SKEW_MS;

  if (!hasFreshCapacity) {
    return requirement > 0
      ? { eligible: false, scoreAdjustment: 0, reason: 'storage=unknown (fresh verified filesystem sample required)' }
      : { eligible: true, scoreAdjustment: 0, reason: 'storage=unknown (no estimate required)' };
  }

  if (capacity.pressure_level === 'emergency') {
    return { eligible: false, scoreAdjustment: 0, reason: 'storage=emergency' };
  }
  if (requirement > capacity.available_bytes!) {
    return {
      eligible: false,
      scoreAdjustment: 0,
      reason: `storage=insufficient (${capacity.available_bytes} < ${requirement} bytes)`,
    };
  }

  const scoreAdjustment = capacity.pressure_level === 'cleanup'
    ? -60
    : capacity.pressure_level === 'warning' ? -20 : 0;
  return {
    eligible: true,
    scoreAdjustment,
    reason: `storage=${capacity.pressure_level ?? 'unknown'} (${capacity.available_bytes} bytes available)`,
  };
}

const NODE_ID_RE = /^[a-z][a-z0-9_-]{0,47}$/;
const FEDERATED_RUN_RE = /^node:([a-z][a-z0-9_-]{0,47})::(.+)$/;

export const NodeDeploymentTransportConfigSchema = z.discriminatedUnion('provider', [
  z.object({
    provider: z.literal('kdk_agent'),
    control_channel_id: z.string().min(1).max(160).regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/),
  }).strict(),
  z.object({
    provider: z.literal('ssh'),
    host: z.string().min(1).max(253).regex(/^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*\.?$/),
    port: z.number().int().min(1).max(65535),
    username: z.string().min(1).max(64).regex(/^[A-Za-z_][A-Za-z0-9._-]*$/),
  }).strict(),
]);

export const NodeOpsSshConfigSchema = z.object({
  enabled: z.boolean().default(true),
  host: z.string().trim().min(1).max(255),
  port: z.number().int().min(1).max(65535).default(22),
  username: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9._-]+$/),
  identity_file: z.string().trim().min(1).max(512),
  known_hosts_file: z.string().trim().min(1).max(512).optional(),
}).strict();

export const ComputeNodeConfigSchema = z.object({
  id: z.string().regex(NODE_ID_RE).optional(),
  title: z.string().min(1),
  enabled: z.boolean().default(true),
  url: z.string().url(),
  token: z.string().optional(),
  readonly_only: z.boolean().default(false),
  allow_remote_shell: z.boolean().default(true),
  ops_ssh: NodeOpsSshConfigSchema.optional(),
  trust_zone: z.enum(['private_lan', 'public_cloud']).default('private_lan'),
  allow_private_http: z.boolean().default(false),
  priority: z.number().int().min(-100).max(100).default(0),
  tags: z.array(z.string().min(1)).default([]),
  default_workspace: z.string().min(1).optional(),
  timeout_seconds: z.number().int().min(5).max(3600).default(300),
  description: z.string().default(''),
  deployment_transport: NodeDeploymentTransportConfigSchema.optional(),
});

const NodesFileSchema = z.object({
  version: z.literal(1).default(1),
  nodes: z.record(z.string(), ComputeNodeConfigSchema).default({}),
});

export function assertValidNodeId(id: string): void {
  if (!NODE_ID_RE.test(id) || id === 'local' || id === 'auto') {
    throw new Error(
      `Invalid node id '${id}': must match [a-z][a-z0-9_-]{0,47} and cannot be 'local' or 'auto'`,
    );
  }
}

export function encodeFederatedRunId(nodeId: string, remoteRunId: string): string {
  return `node:${nodeId}::${remoteRunId}`;
}

export function parseFederatedRunId(
  runId: string,
): { nodeId: string; remoteRunId: string } | null {
  const m = FEDERATED_RUN_RE.exec(runId);
  if (!m?.[1] || !m[2]) return null;
  return { nodeId: m[1], remoteRunId: m[2] };
}

function isIpv4InCidr(ip: string, base: string, prefixLen: number): boolean {
  const toInt = (s: string) =>
    s.split('.').reduce((acc, oct) => ((acc << 8) | (Number(oct) & 0xff)) >>> 0, 0);
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (toInt(ip) & mask) === (toInt(base) & mask);
}

/**
 * SSRF & transport safety guard for outbound federation URLs:
 * - Unconditionally blocks cloud metadata IPs, link-local ranges, and unspecified addresses.
 * - Allows `https://`, Tailscale CGNAT (`http://100.64.0.0/10`), and loopback (`127.0.0.1`/`localhost`).
 * - Blocks plaintext RFC1918 LAN `http://` unless `allowPrivateHttp=true`.
 */
export function assertSafeNodeUrl(rawUrl: string, allowPrivateHttp = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new PolicyViolationError('invalid_node_url', `Invalid node URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new PolicyViolationError(
      'invalid_node_url',
      `Node URL must use http:// or https:// (got ${parsed.protocol})`,
    );
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) {
    throw new PolicyViolationError('invalid_node_url', `Missing hostname in URL: ${rawUrl}`);
  }

  // Unconditionally blocked metadata & link-local addresses
  if (
    host === '0.0.0.0' ||
    host === '::' ||
    host === '169.254.169.254' ||
    host === '100.100.100.200' ||
    host === 'fd00:ec2::254' ||
    host === 'metadata.google.internal' ||
    host.startsWith('fe80:')
  ) {
    throw new PolicyViolationError(
      'ssrf_blocked',
      `Refused blocked cloud metadata / link-local node host: ${host}`,
    );
  }

  const ipVer = net.isIP(host);
  if (ipVer === 4) {
    if (isIpv4InCidr(host, '169.254.0.0', 16) || isIpv4InCidr(host, '0.0.0.0', 8)) {
      throw new PolicyViolationError('ssrf_blocked', `Refused link-local/unspecified IP: ${host}`);
    }
    const isLoopback = isIpv4InCidr(host, '127.0.0.0', 8);
    const isTailscale = isIpv4InCidr(host, '100.64.0.0', 10);
    const isPrivateLan =
      isIpv4InCidr(host, '10.0.0.0', 8) ||
      isIpv4InCidr(host, '172.16.0.0', 12) ||
      isIpv4InCidr(host, '192.168.0.0', 16);

    if (parsed.protocol === 'http:' && !isLoopback && !isTailscale) {
      if (isPrivateLan && !allowPrivateHttp) {
        throw new PolicyViolationError(
          'plaintext_lan_blocked',
          `Plaintext HTTP to private LAN host '${host}' requires allow_private_http=true (or use https:// / Tailscale).`,
        );
      }
      if (!isPrivateLan) {
        throw new PolicyViolationError(
          'plaintext_public_blocked',
          `Plaintext HTTP to public IP '${host}' is forbidden; use https://.`,
        );
      }
    }
  } else if (ipVer === 0) {
    const isLoopbackName = host === 'localhost' || host.endsWith('.localhost');
    const isLocalLanName = host.endsWith('.local') || host.endsWith('.lan');
    if (parsed.protocol === 'http:' && !isLoopbackName) {
      if (isLocalLanName && !allowPrivateHttp) {
        throw new PolicyViolationError(
          'plaintext_lan_blocked',
          `Plaintext HTTP to LAN host '${host}' requires allow_private_http=true.`,
        );
      }
      if (!isLocalLanName) {
        throw new PolicyViolationError(
          'plaintext_public_blocked',
          `Plaintext HTTP to remote host '${host}' is forbidden; use https://.`,
        );
      }
    }
  }

  return parsed;
}

export interface SaveNodeInput {
  id: string;
  title?: string;
  enabled?: boolean;
  url: string;
  token?: string;
  readonly_only?: boolean;
  allow_remote_shell?: boolean;
  ops_ssh?: ComputeNodeConfig['ops_ssh'] | null;
  trust_zone?: NodeTrustZone;
  allow_private_http?: boolean;
  priority?: number;
  tags?: string[];
  default_workspace?: string;
  timeout_seconds?: number;
  description?: string;
  deployment_transport?: ComputeNodeConfig['deployment_transport'];
}

function evaluateRoleWorkerReadiness(
  profile: NodeWorkerHealthProfile | null | undefined,
  role: RoleDefinition,
  preference?: RoleWorkerRoutePreference,
  legacyBackendReady?: boolean,
  minWorkerVerification?: 'verified' | 'any',
) {
  return evaluateRoleWorkerCandidate({ profile, role, preference, legacyBackendReady, minWorkerVerification });
}

export const LOCAL_MODEL_WORKER_SCORE_BONUS = 20;
export const VERIFIED_WORKER_SCORE_BONUS = 25;

function localModelWorkerBonus(
  profile: NodeWorkerHealthProfile | null | undefined,
  selectedWorker: SelectedRoleWorker | undefined,
): number {
  if (!selectedWorker) return 0;
  const worker = profile?.role_readiness
    .flatMap((role) => role.workers ?? [])
    .find((candidate) => candidate.worker_ref === selectedWorker.workerRef);
  return worker?.requires_backend && worker.effective_network_policy === 'local_only'
    ? LOCAL_MODEL_WORKER_SCORE_BONUS
    : 0;
}

function workerVerificationBonus(
  profile: NodeWorkerHealthProfile | null | undefined,
  selectedWorker: SelectedRoleWorker | undefined,
  isTool: boolean,
): number {
  if (selectedWorker?.verificationState === 'verified') {
    return VERIFIED_WORKER_SCORE_BONUS;
  }
  if (isTool && profile?.readiness_layers?.tool.state === 'verified') {
    return VERIFIED_WORKER_SCORE_BONUS;
  }
  if (!isTool && profile?.readiness_layers?.worker.state === 'verified') {
    return VERIFIED_WORKER_SCORE_BONUS;
  }
  return 0;
}

function routeEvidenceState(sampledAt: string | undefined): NodeWorkerRouteCandidateEvidence['evidenceState'] {
  if (!sampledAt) return 'missing';
  const timestamp = Date.parse(sampledAt);
  if (!Number.isFinite(timestamp)) return 'invalid';
  return Math.abs(Date.now() - timestamp) <= 30_000 ? 'fresh' : 'stale';
}

export interface NodeCircuitBreakerSnapshot {
  nodeId: string;
  state: 'closed' | 'open' | 'half_open';
  consecutiveFailures: number;
  openUntil: string | null;
  lastError: string | null;
}

export interface NodeProbeResult {
  node: ComputeNodeConfig;
  online: boolean;
  latencyMs: number;
  info?: NodeFederationInfo;
  error?: string;
  checkedAt: string;
  health?: NodeHealthObservation;
  healthTelemetryInvalid?: boolean;
  capabilitySnapshotInvalid?: boolean;
  circuit?: NodeCircuitBreakerSnapshot;
}

export interface NodeVirtualLoadDelta {
  activeModel?: number;
  activeTool?: number;
  queued?: number;
}

interface CachedProbe {
  result: NodeProbeResult;
  expiresAt: number;
}

export class NodeFederationManager {
  public readonly configPath: string;
  public readonly localNodeId: string;
  /** P54.2 + P56.6: Persistent rolling execution quality ledger + per-node cooldown circuit breaker. */
  public readonly qualityLedger: NodeQualityLedger;
  private readonly probeCache = new Map<string, CachedProbe>();
  private readonly inFlightProbes = new Map<string, Promise<NodeProbeResult>>();
  private readonly healthObservations = new Map<string, NodeHealthObservation>();
  private operationsEventSink?: (event: NewSystemOperationsEventInput) => void;
  private readonly probeTtlMs: number;
  private readonly circuitFailureThreshold: number;
  private readonly circuitBaseCooldownMs: number;
  private readonly circuitMaxCooldownMs: number;
  private readonly circuits = new Map<string, {
    consecutiveFailures: number;
    openUntilMs: number;
    lastError: string | null;
  }>();

  constructor(
    configPath: string,
    options: {
      localNodeId?: string;
      probeTtlMs?: number;
      circuitFailureThreshold?: number;
      circuitBaseCooldownMs?: number;
      circuitMaxCooldownMs?: number;
    } = {},
  ) {
    this.configPath = path.resolve(configPath);
    this.localNodeId = options.localNodeId
      ? sanitizeNodeId(options.localNodeId)
      : buildDefaultNodeId();
    this.qualityLedger = new NodeQualityLedger({
      storagePath: path.join(path.dirname(this.configPath), 'node-quality-ledger.json'),
    });
    this.probeTtlMs = options.probeTtlMs ?? 5000;
    this.circuitFailureThreshold = Math.max(1, options.circuitFailureThreshold ?? 3);
    this.circuitBaseCooldownMs = Math.max(250, options.circuitBaseCooldownMs ?? 5_000);
    this.circuitMaxCooldownMs = Math.max(this.circuitBaseCooldownMs, options.circuitMaxCooldownMs ?? 60_000);
  }

  public getNodeCircuitState(nodeId: string, nowMs = Date.now()): NodeCircuitBreakerSnapshot {
    const entry = this.circuits.get(nodeId);
    if (!entry || entry.consecutiveFailures === 0) {
      return {
        nodeId,
        state: 'closed',
        consecutiveFailures: 0,
        openUntil: null,
        lastError: null,
      };
    }
    const isOpen = entry.consecutiveFailures >= this.circuitFailureThreshold && nowMs < entry.openUntilMs;
    const state: NodeCircuitBreakerSnapshot['state'] =
      isOpen
        ? 'open'
        : entry.consecutiveFailures >= this.circuitFailureThreshold
          ? 'half_open'
          : 'closed';
    return {
      nodeId,
      state,
      consecutiveFailures: entry.consecutiveFailures,
      openUntil: entry.openUntilMs > 0 ? new Date(entry.openUntilMs).toISOString() : null,
      lastError: entry.lastError,
    };
  }

  public recordNodeSuccess(nodeId: string): void {
    this.circuits.delete(nodeId);
  }

  public recordNodeFailure(nodeId: string, errorMessage: string, nowMs = Date.now()): NodeCircuitBreakerSnapshot {
    const prev = this.circuits.get(nodeId);
    const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
    let openUntilMs = 0;
    if (consecutiveFailures >= this.circuitFailureThreshold) {
      const exponent = Math.min(6, consecutiveFailures - this.circuitFailureThreshold);
      const cooldownMs = Math.min(this.circuitMaxCooldownMs, this.circuitBaseCooldownMs * (2 ** exponent));
      openUntilMs = nowMs + cooldownMs;
    }
    this.circuits.set(nodeId, {
      consecutiveFailures,
      openUntilMs,
      lastError: errorMessage.slice(0, 200),
    });
    return this.getNodeCircuitState(nodeId, nowMs);
  }

  public resetNodeCircuit(nodeId: string): NodeCircuitBreakerSnapshot {
    this.circuits.delete(nodeId);
    this.probeCache.delete(nodeId);
    return this.getNodeCircuitState(nodeId);
  }

  public setOperationsEventSink(sink?: (event: NewSystemOperationsEventInput) => void): void {
    this.operationsEventSink = sink;
  }

  private emitOperationsEvent(input: Omit<NewSystemOperationsEventInput, 'nodeId'>): void {
    if (!this.operationsEventSink) return;
    try {
      this.operationsEventSink({ ...input, nodeId: this.localNodeId });
    } catch {
      // Observability must never change node configuration or probe outcomes.
    }
  }

  private loadFileSync(): Map<string, ComputeNodeConfig> {
    const map = new Map<string, ComputeNodeConfig>();
    if (!fs.existsSync(this.configPath)) return map;
    const raw = fs.readFileSync(this.configPath, 'utf8');
    const parsed = NodesFileSchema.parse(parseYaml(raw) ?? {});
    for (const [id, entry] of Object.entries(parsed.nodes)) {
      assertValidNodeId(id);
      map.set(id, {
        id,
        title: entry.title,
        enabled: entry.enabled,
        url: entry.url.replace(/\/+$/, ''),
        token: entry.token,
        readonly_only: entry.readonly_only,
        allow_remote_shell: entry.allow_remote_shell,
        ...(entry.ops_ssh ? { ops_ssh: entry.ops_ssh } : {}),
        trust_zone: entry.trust_zone,
        allow_private_http: entry.allow_private_http,
        priority: entry.priority,
        tags: entry.tags,
        default_workspace: entry.default_workspace,
        timeout_seconds: entry.timeout_seconds,
        description: entry.description,
        deployment_transport: entry.deployment_transport,
      });
    }
    return map;
  }

  private async saveFile(nodes: Map<string, ComputeNodeConfig>): Promise<void> {
    await fsp.mkdir(path.dirname(this.configPath), { recursive: true });
    const serialized: Record<string, Record<string, unknown>> = {};
    for (const id of Array.from(nodes.keys()).sort((a, b) => a.localeCompare(b))) {
      const n = nodes.get(id)!;
      const item: Record<string, unknown> = {
        title: n.title,
        enabled: n.enabled,
        url: n.url,
        readonly_only: n.readonly_only,
        trust_zone: n.trust_zone,
        allow_private_http: n.allow_private_http,
        priority: n.priority,
        tags: n.tags,
        timeout_seconds: n.timeout_seconds,
        description: n.description ?? '',
      };
      if (n.allow_remote_shell === false) item['allow_remote_shell'] = false;
      if (n.ops_ssh) item['ops_ssh'] = n.ops_ssh;
      if (n.deployment_transport) item['deployment_transport'] = n.deployment_transport;
      if (n.token) item['token'] = n.token;
      if (n.default_workspace) item['default_workspace'] = n.default_workspace;
      serialized[id] = item;
    }
    await fsp.writeFile(
      this.configPath,
      stringifyYaml({ version: 1, nodes: serialized }),
      { encoding: 'utf8', mode: 0o600 },
    );
  }

  public listNodes(): ComputeNodeConfig[] {
    return Array.from(this.loadFileSync().values()).sort(
      (a, b) => b.priority - a.priority || a.id.localeCompare(b.id),
    );
  }

  public getNode(id: string): ComputeNodeConfig | undefined {
    return this.loadFileSync().get(id);
  }

  /**
   * Resolves a KDK Agent deployment endpoint exclusively from the Hub-owned
   * node registry. The caller-supplied channel/node pair is only an assertion:
   * both must match the persisted deployment binding before any endpoint or
   * credential is returned.
   *
   * Returns null for disabled, read-only, non-Agent, mismatched, or
   * unauthenticated nodes. Environment references are resolved locally and
   * the resolved bearer token is registered for log redaction.
   */
  public resolveKdkAgentDeploymentEndpoint(
    controlChannelId: string,
    nodeId: string,
  ): { url: string; bearerToken: string } | null {
    const node = this.getNode(nodeId);
    if (!node || !node.enabled || node.readonly_only) return null;

    const binding = node.deployment_transport;
    if (
      !binding ||
      binding.provider !== 'kdk_agent' ||
      binding.control_channel_id !== controlChannelId
    ) {
      return null;
    }

    if (!node.token) return null;

    let bearerToken: string;
    try {
      bearerToken = interpolateEnvString(node.token).trim();
    } catch {
      return null;
    }
    if (!bearerToken) return null;

    registerSecretForRedaction(bearerToken);
    return {
      url: this.buildOpsDeploymentEndpointUrl(node).toString(),
      bearerToken,
    };
  }

  /**
   * Secret-free diagnostic check for a KDK Agent deployment endpoint binding.
   * Distinguishes missing node, disabled/readonly state, missing/mismatched
   * transport binding, and missing/unresolvable credentials without exposing
   * any bearer secret.
   */
  public diagnoseKdkAgentDeploymentEndpoint(
    controlChannelId: string,
    nodeId: string,
  ):
    | { ok: true; url: string }
    | {
        ok: false;
        reasonCode:
          | 'node_not_found'
          | 'node_disabled'
          | 'node_readonly'
          | 'missing_transport_binding'
          | 'transport_binding_mismatch'
          | 'missing_credentials'
          | 'invalid_endpoint';
      } {
    const node = this.getNode(nodeId);
    if (!node) return { ok: false, reasonCode: 'node_not_found' };
    if (!node.enabled) return { ok: false, reasonCode: 'node_disabled' };
    if (node.readonly_only) return { ok: false, reasonCode: 'node_readonly' };

    const binding = node.deployment_transport;
    if (!binding) return { ok: false, reasonCode: 'missing_transport_binding' };
    if (binding.provider !== 'kdk_agent' || binding.control_channel_id !== controlChannelId) {
      return { ok: false, reasonCode: 'transport_binding_mismatch' };
    }
    if (!node.token) return { ok: false, reasonCode: 'missing_credentials' };

    let url: string;
    try {
      url = this.buildOpsDeploymentEndpointUrl(node).toString();
    } catch {
      return { ok: false, reasonCode: 'invalid_endpoint' };
    }

    const resolved = this.resolveKdkAgentDeploymentEndpoint(controlChannelId, nodeId);
    if (!resolved) return { ok: false, reasonCode: 'missing_credentials' };
    return { ok: true, url };
  }

  public async saveNode(input: SaveNodeInput): Promise<ComputeNodeConfig> {
    assertValidNodeId(input.id);
    const nodes = this.loadFileSync();
    const existing = nodes.get(input.id);
    const previousEnabled = existing?.enabled;

    const allowPrivateHttp = input.allow_private_http ?? existing?.allow_private_http ?? false;
    const normalizedUrl = input.url.trim().replace(/\/+$/, '');
    assertSafeNodeUrl(normalizedUrl, allowPrivateHttp);

    const parsed = ComputeNodeConfigSchema.parse({
      id: input.id,
      title: (input.title ?? existing?.title ?? input.id).trim(),
      enabled: input.enabled ?? existing?.enabled ?? true,
      url: normalizedUrl,
      token: input.token !== undefined ? input.token.trim() || undefined : existing?.token,
      readonly_only: input.readonly_only ?? existing?.readonly_only ?? false,
      allow_remote_shell: input.allow_remote_shell ?? existing?.allow_remote_shell ?? true,
      ops_ssh: input.ops_ssh === null ? undefined : (input.ops_ssh ?? existing?.ops_ssh),
      trust_zone: input.trust_zone ?? existing?.trust_zone ?? 'private_lan',
      allow_private_http: allowPrivateHttp,
      priority: input.priority ?? existing?.priority ?? 0,
      tags: input.tags ?? existing?.tags ?? [],
      default_workspace:
        input.default_workspace !== undefined
          ? input.default_workspace.trim() || undefined
          : existing?.default_workspace,
      timeout_seconds: input.timeout_seconds ?? existing?.timeout_seconds ?? 300,
      description: (input.description ?? existing?.description ?? '').trim(),
      deployment_transport: input.deployment_transport !== undefined
        ? input.deployment_transport
        : existing?.deployment_transport,
    });

    const saved: ComputeNodeConfig = {
      id: input.id,
      title: parsed.title,
      enabled: parsed.enabled,
      url: parsed.url.replace(/\/+$/, ''),
      token: parsed.token,
      readonly_only: parsed.readonly_only,
      allow_remote_shell: parsed.allow_remote_shell,
      ...(parsed.ops_ssh ? { ops_ssh: parsed.ops_ssh } : {}),
      trust_zone: parsed.trust_zone,
      allow_private_http: parsed.allow_private_http,
      priority: parsed.priority,
      tags: parsed.tags,
      default_workspace: parsed.default_workspace,
      timeout_seconds: parsed.timeout_seconds,
      description: parsed.description,
      deployment_transport: parsed.deployment_transport,
    };

    nodes.set(input.id, saved);
    this.probeCache.delete(input.id);
    await this.saveFile(nodes);
    if (existing && previousEnabled !== saved.enabled) {
      this.emitOperationsEvent({
        sourceEventType: saved.enabled ? 'node_enabled' : 'node_disabled',
        resource: { kind: 'node', id: input.id },
        details: { reasonCode: saved.enabled ? 'administratively_enabled' : 'administratively_disabled' },
      });
    }
    return saved;
  }

  public async setNodeEnabled(id: string, enabled: boolean): Promise<ComputeNodeConfig> {
    assertValidNodeId(id);
    const nodes = this.loadFileSync();
    const existing = nodes.get(id);
    if (!existing) throw new Error(`Unknown compute node '${id}'`);
    const previousEnabled = existing.enabled;
    existing.enabled = enabled;
    nodes.set(id, existing);
    this.probeCache.delete(id);
    await this.saveFile(nodes);
    if (previousEnabled !== enabled) {
      this.emitOperationsEvent({
        sourceEventType: enabled ? 'node_enabled' : 'node_disabled',
        resource: { kind: 'node', id },
        details: { reasonCode: enabled ? 'administratively_enabled' : 'administratively_disabled' },
      });
    }
    return existing;
  }

  public async deleteNode(id: string): Promise<{ removed: boolean }> {
    assertValidNodeId(id);
    const nodes = this.loadFileSync();
    if (!nodes.has(id)) return { removed: false };
    nodes.delete(id);
    this.probeCache.delete(id);
    await this.saveFile(nodes);
    return { removed: true };
  }

  public assertRoleAllowedOnNode(role: RoleDefinition, node: ComputeNodeConfig): void {
    if (!node.enabled) {
      throw new PolicyViolationError(
        'node_disabled',
        `Compute node '${node.id}' is currently disabled.`,
      );
    }
    if (role.data_policy === 'local_only' && node.trust_zone !== 'private_lan') {
      throw new PolicyViolationError(
        'data_policy_violation',
        `Role '${role.id}' enforces data_policy='local_only' and cannot be dispatched to node '${node.id}' (trust_zone='${node.trust_zone}').`,
      );
    }
    if (
      node.readonly_only &&
      (role.write_access === 'isolated_worktree' ||
        (role.write_access === 'workspace_direct' && role.adapter !== 'tool_worker'))
    ) {
      throw new PolicyViolationError(
        'readonly_node_violation',
        `Compute node '${node.id}' is configured as readonly_only and cannot run write role '${role.id}'.`,
      );
    }
  }

  private resolveAuthHeaders(
    node: ComputeNodeConfig,
    hop = 1,
    incomingVia?: ReadonlyArray<string> | string | null,
    incomingHop?: number | null,
  ): Record<string, string> {
    const multiHop = incomingVia || (typeof incomingHop === 'number' && incomingHop > 0)
      ? buildFederationMultiHopHeaders({
          localNodeId: this.localNodeId,
          incomingVia: incomingVia ?? null,
          incomingHop: incomingHop ?? null,
        })
      : { via: this.localNodeId, hop };
    const headers: Record<string, string> = {
      'X-KestrelDock-Via': multiHop.via,
      'X-KestrelDock-Hop': String(multiHop.hop),
    };
    if (node.token) {
      const resolved = interpolateEnvString(node.token);
      registerSecretForRedaction(resolved);
      headers['Authorization'] = `Bearer ${resolved}`;
    }
    return headers;
  }

  private buildMcpEndpointUrl(node: ComputeNodeConfig): URL {
    const base = assertSafeNodeUrl(node.url, node.allow_private_http);
    const suffix = node.readonly_only ? '/mcp/ro' : '/mcp';
    const cleanPath = base.pathname.replace(/\/+$/, '');
    if (cleanPath.endsWith('/mcp') || cleanPath.endsWith('/mcp/ro')) {
      return base;
    }
    return new URL(`${base.origin}${cleanPath}${suffix}`);
  }

  private buildInfoEndpointUrl(node: ComputeNodeConfig): URL {
    const base = assertSafeNodeUrl(node.url, node.allow_private_http);
    const cleanPath = base.pathname.replace(/\/mcp(\/ro)?\/?$/, '').replace(/\/+$/, '');
    return new URL(`${base.origin}${cleanPath}/federation/info`);
  }

  private buildArtifactEndpointUrl(node: ComputeNodeConfig): URL {
    const base = assertSafeNodeUrl(node.url, node.allow_private_http);
    const cleanPath = base.pathname.replace(/\/mcp(\/ro)?\/?$/, '').replace(/\/+$/, '');
    return new URL(base.origin + cleanPath + '/federation/artifacts');
  }

  private buildOpsRestartEndpointUrl(node: ComputeNodeConfig): URL {
    const base = assertSafeNodeUrl(node.url, node.allow_private_http);
    const cleanPath = base.pathname.replace(/\/mcp(\/ro)?\/?$/, '').replace(/\/+$/, '');
    return new URL(base.origin + cleanPath + '/ops/restart');
  }

  private buildOpsDeploymentEndpointUrl(node: ComputeNodeConfig): URL {
    const restartUrl = this.buildOpsRestartEndpointUrl(node);
    restartUrl.pathname = restartUrl.pathname.slice(0, -'/ops/restart'.length) + '/ops/deployment';
    return restartUrl;
  }

  /**
   * Requests a graceful self-restart on a federated compute node via `POST /ops/restart`.
   * The remote gateway returns 202 Accepted and exits with code 42 so its outer supervisor
   * (Windows watchdog launcher, systemd, or launchd) respawns it without elevated privileges.
   */
  public async restartNode(
    id: string,
    options: {
      reason?: string;
      delayMs?: number;
      timeoutMs?: number;
      waitForOnline?: boolean;
      waitTimeoutMs?: number;
      pollIntervalMs?: number;
    } = {},
  ): Promise<{
    node_id: string;
    accepted: boolean;
    already_scheduled: boolean;
    remote_pid: number | null;
    new_pid: number | null;
    pid_changed: boolean | null;
    exit_code: number;
    delay_ms: number;
    waited: boolean;
    online_after_restart: boolean | null;
    latency_ms: number;
    message: string;
  }> {
    assertValidNodeId(id);
    const node = this.getNode(id);
    if (!node) throw new Error(`Unknown compute node '${id}'`);
    if (node.readonly_only) {
      throw new Error(`Cannot restart read-only compute node '${id}'`);
    }

    const startedAt = Date.now();
    const url = this.buildOpsRestartEndpointUrl(node);
    const headers: Record<string, string> = {
      ...this.resolveAuthHeaders(node, 1),
      'Content-Type': 'application/json',
    };

    const payload: Record<string, unknown> = {};
    if (options.reason && options.reason.trim()) payload['reason'] = options.reason.trim();
    if (typeof options.delayMs === 'number' && Number.isFinite(options.delayMs)) {
      payload['delay_ms'] = Math.round(options.delayMs);
    }

    const requestTimeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : 10_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    let parsed: Record<string, unknown> = {};
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        redirect: 'manual',
        signal: controller.signal,
      });
      const text = await readBoundedResponseText(res, 32 * 1024).catch(() => '');
      if (!res.ok) {
        if (res.status === 404) {
          throw new Error(
            `Node '${id}' returned HTTP 404 for /ops/restart (remote KestrelDock version may not support remote graceful restart yet).`,
          );
        }
        if (res.status === 403) {
          throw new Error(
            `Node '${id}' rejected restart (HTTP 403): platform operator write token required. ${text.slice(0, 200)}`.trim(),
          );
        }
        throw new Error(`Node '${id}' restart failed (HTTP ${res.status}): ${text.slice(0, 200)}`.trim());
      }
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
    } catch (err) {
      if (controller.signal.aborted || (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError' || /aborted|timed out/i.test(err.message)))) {
        throw new PolicyViolationError(
          'restart_node_unreachable',
          `目标节点 '${id}' 的重启接口在 ${Math.round(requestTimeoutMs / 1000)} 秒内无响应（${url.origin}），请求超时中止。HTTP 自愈重启要求目标节点自身的 HTTP 服务仍可达；若机器休眠/关机或 Tailscale 掉线，请先恢复电源与网络后重试。`,
        );
      }
      if (err instanceof TypeError || (err instanceof Error && /fetch failed|ECONNREFUSED|EHOSTUNREACH|ENOTFOUND|ETIMEDOUT|socket hang up/i.test(err.message))) {
        throw new PolicyViolationError(
          'restart_node_unreachable',
          `无法连接到目标节点 '${id}' 的重启接口（${url.origin}）：网络连接失败（${err instanceof Error ? err.message : String(err)}）。HTTP 自愈重启要求目标节点 HTTP 服务可达；请先确认目标电源/网络/Tailscale 在线。`,
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }

    this.probeCache.delete(id);
    const remotePid = typeof parsed['pid'] === 'number' ? parsed['pid'] : null;
    const exitCode = typeof parsed['exit_code'] === 'number' ? parsed['exit_code'] : 42;
    const delayMs = typeof parsed['delay_ms'] === 'number' ? parsed['delay_ms'] : (options.delayMs ?? 500);
    const alreadyScheduled = parsed['already_scheduled'] === true;
    const waitForOnline = options.waitForOnline !== false;

    if (!waitForOnline) {
      return {
        node_id: id,
        accepted: true,
        already_scheduled: alreadyScheduled,
        remote_pid: remotePid,
        new_pid: null,
        pid_changed: null,
        exit_code: exitCode,
        delay_ms: delayMs,
        waited: false,
        online_after_restart: null,
        latency_ms: Date.now() - startedAt,
        message: `Restart accepted by '${id}' (exit_code=${exitCode}, delay_ms=${delayMs}).`,
      };
    }

    const waitTimeoutMs = Math.max(2000, options.waitTimeoutMs ?? 30_000);
    const pollIntervalMs = Math.max(200, options.pollIntervalMs ?? 1000);
    const initialSleepMs = Math.min(waitTimeoutMs, Math.max(delayMs + 800, 1200));
    await new Promise((r) => setTimeout(r, initialSleepMs));

    const deadline = Date.now() + Math.max(0, waitTimeoutMs - initialSleepMs);
    let sawOffline = false;
    let onlineAfterRestart = false;
    let newPid: number | null = null;

    while (Date.now() <= deadline) {
      const probe = await this.probeNode(id, {
        forceRefresh: true,
        timeoutMs: Math.min(3000, Math.max(1000, deadline - Date.now() + 500)),
      });
      if (probe.online && probe.info) {
        const candidatePid =
          typeof probe.info.worker_health?.process?.pid === 'number'
            ? probe.info.worker_health.process.pid
            : null;
        if (remotePid === null || candidatePid === null || candidatePid !== remotePid || sawOffline) {
          onlineAfterRestart = true;
          newPid = candidatePid;
          break;
        }
      } else {
        sawOffline = true;
      }
      if (Date.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, Math.max(50, deadline - Date.now()))));
    }

    const pidChanged =
      remotePid !== null && newPid !== null ? newPid !== remotePid : null;
    return {
      node_id: id,
      accepted: true,
      already_scheduled: alreadyScheduled,
      remote_pid: remotePid,
      new_pid: newPid,
      pid_changed: pidChanged,
      exit_code: exitCode,
      delay_ms: delayMs,
      waited: true,
      online_after_restart: onlineAfterRestart,
      latency_ms: Date.now() - startedAt,
      message: onlineAfterRestart
        ? `Node '${id}' restarted and is back ONLINE${remotePid !== null && newPid !== null ? ` (pid ${remotePid} -> ${newPid})` : ''}.`
        : `Node '${id}' accepted restart, but did not return online within ${Math.round(waitTimeoutMs / 1000)}s.`,
    };
  }

  /**
   * Opens a binary Artifact stream from a registered Worker using the node's
   * existing federation credential. The request token is separately HMAC
   * signed with that credential and bound to this node/run/file/checksum.
   */
  public async statRemoteTaskFile(params: {
    nodeId: string;
    remoteRunId: string;
    kind: 'workspace' | 'artifact';
    path?: string;
    name?: string;
  }): Promise<{ ok: boolean; sizeBytes?: number }> {
    const node = this.getNode(params.nodeId);
    if (!node || !node.enabled) {
      return { ok: false };
    }
    const base = assertSafeNodeUrl(node.url, node.allow_private_http);
    const cleanPath = base.pathname.replace(/\/mcp(\/ro)?\/?$/, '').replace(/\/+$/, '');
    const url = new URL(`${base.origin}${cleanPath}/federation/task-file`);
    url.searchParams.set('run_id', params.remoteRunId);
    url.searchParams.set('kind', params.kind);
    url.searchParams.set('stat', '1');
    if (params.path !== undefined) url.searchParams.set('path', params.path);
    if (params.name !== undefined) url.searchParams.set('name', params.name);
    const response = await fetch(url, {
      method: 'HEAD',
      headers: this.resolveAuthHeaders(node, 1),
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return { ok: false };
    const cl = response.headers.get('content-length');
    const parsed = cl ? Number.parseInt(cl, 10) : NaN;
    return {
      ok: true,
      ...(Number.isFinite(parsed) && parsed >= 0 ? { sizeBytes: parsed } : {}),
    };
  }

  public async fetchRemoteTaskFile(params: {
    nodeId: string;
    remoteRunId: string;
    kind: 'workspace' | 'artifact';
    path?: string;
    name?: string;
    inline?: boolean;
    ifNoneMatch?: string;
  }): Promise<{ status: number; body: Buffer; headers: Record<string, string>; notModified?: boolean; sha256?: string }> {
    const MAX_BYTES = 50 * 1024 * 1024;
    const node = this.getNode(params.nodeId);
    if (!node || !node.enabled) {
      throw new PolicyViolationError('node_disabled', `Federated node is unavailable or disabled: ${params.nodeId}`);
    }
    const base = assertSafeNodeUrl(node.url, node.allow_private_http);
    const cleanPath = base.pathname.replace(/\/mcp(\/ro)?\/?$/, '').replace(/\/+$/, '');
    const url = new URL(`${base.origin}${cleanPath}/federation/task-file`);
    url.searchParams.set('run_id', params.remoteRunId);
    url.searchParams.set('kind', params.kind);
    if (params.path !== undefined) url.searchParams.set('path', params.path);
    if (params.name !== undefined) url.searchParams.set('name', params.name);
    if (params.inline) url.searchParams.set('inline', '1');
    const reqHeaders = this.resolveAuthHeaders(node, 1);
    if (params.ifNoneMatch) reqHeaders['If-None-Match'] = params.ifNoneMatch;
    const response = await fetch(url, {
      method: 'GET',
      headers: reqHeaders,
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 304) {
      await response.body?.cancel().catch(() => {});
      const sha256 = response.headers.get('x-kestreldock-sha256') ?? undefined;
      return {
        status: 304,
        body: Buffer.alloc(0),
        headers: {
          ...(response.headers.get('etag') ? { etag: response.headers.get('etag')! } : {}),
          ...(sha256 ? { 'x-kestreldock-sha256': sha256 } : {}),
        },
        notModified: true,
        ...(sha256 ? { sha256 } : {}),
      };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Remote task file unavailable (HTTP ${response.status})`);
    }
    const clRaw = response.headers.get('content-length');
    const declaredLen = clRaw ? Number.parseInt(clRaw, 10) : NaN;
    if (Number.isFinite(declaredLen) && declaredLen > MAX_BYTES) {
      await response.body?.cancel().catch(() => {});
      throw new Error('Remote task file exceeds 50 MB download limit');
    }
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    if (response.body) {
      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          totalBytes += value.byteLength;
          if (totalBytes > MAX_BYTES) {
            await reader.cancel().catch(() => {});
            throw new Error('Remote task file exceeds 50 MB download limit');
          }
          chunks.push(Buffer.from(value));
        }
      } finally {
        reader.releaseLock();
      }
    }
    const buf = Buffer.concat(chunks, totalBytes);
    const headers: Record<string, string> = {};
    for (const k of ['content-type', 'content-disposition', 'content-security-policy', 'x-content-type-options', 'cache-control', 'etag', 'x-kestreldock-sha256']) {
      const v = response.headers.get(k);
      if (v) headers[k] = v;
    }
    const sha256 = headers['x-kestreldock-sha256'];
    return { status: response.status, body: buf, headers, ...(sha256 ? { sha256 } : {}) };
  }

  /**
   * P54.1: Subscribe to a peer's authenticated SSE task event stream (`GET /federation/tasks/:runId/stream`).
   */
  public async subscribeRemoteTaskStream(params: {
    nodeId: string;
    remoteRunId: string;
    afterId?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    onFrame: (frame: { event: string; data: unknown }) => void;
  }): Promise<{ completed: boolean; finalStatus?: string }> {
    const node = this.getNode(params.nodeId);
    if (!node || !node.enabled) {
      throw new PolicyViolationError('node_disabled', `Federated node is unavailable or disabled: ${params.nodeId}`);
    }
    const base = assertSafeNodeUrl(node.url, node.allow_private_http);
    const cleanPath = base.pathname.replace(/\/mcp(\/ro)?\/?$/, '').replace(/\/+$/, '');
    const url = new URL(`${base.origin}${cleanPath}/federation/tasks/${encodeURIComponent(params.remoteRunId)}/stream`);
    if (typeof params.afterId === 'number' && params.afterId > 0) {
      url.searchParams.set('after_id', String(Math.floor(params.afterId)));
    }
    const MAX_SSE_BUFFER_CHARS = 2 * 1024 * 1024;
    const effectiveTimeoutMs = Math.max(2_000, params.timeoutMs ?? 60_000);
    url.searchParams.set('max_seconds', String(Math.min(1800, Math.max(5, Math.ceil(effectiveTimeoutMs / 1000)))));
    const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs);
    const signal = params.signal ? AbortSignal.any([params.signal, timeoutSignal]) : timeoutSignal;
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        ...this.resolveAuthHeaders(node, 1),
        Accept: 'text/event-stream',
      },
      redirect: 'manual',
      signal,
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Remote task stream unavailable (HTTP ${response.status})`);
    }
    const decoder = new TextDecoder('utf-8');
    const reader = response.body.getReader();
    let buffer = '';
    let completed = false;
    let finalStatus: string | undefined;
    const dispatchRawBlock = (rawBlock: string) => {
      let eventName = 'message';
      const dataLines: string[] = [];
      for (const line of rawBlock.split(/\r\n|\r|\n/)) {
        if (line.startsWith('event:')) {
          const rawEvent = line.slice(6).trim();
          eventName = /^[A-Za-z0-9_-]{1,64}$/.test(rawEvent) ? rawEvent : 'message';
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trim());
        }
      }
      if (dataLines.length === 0) return;
      const rawData = dataLines.join('\n');
      let parsed: unknown = rawData;
      try { parsed = JSON.parse(rawData); } catch { /* keep raw */ }
      params.onFrame({ event: eventName, data: parsed });
      if (eventName === 'done') {
        completed = true;
        if (parsed && typeof parsed === 'object' && typeof (parsed as Record<string, unknown>)['status'] === 'string') {
          finalStatus = String((parsed as Record<string, unknown>)['status']);
        }
      }
    };
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        // BUG-121: Normalize CRLF after appending so '\r' at end of chunk N + '\n' at start of chunk N+1 stays intact.
        buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');
        if (buffer.length > MAX_SSE_BUFFER_CHARS) {
          await reader.cancel().catch(() => {});
          throw new Error('Remote task stream exceeded maximum frame buffer size (2 MiB)');
        }
        let sepIdx = buffer.indexOf('\n\n');
        while (sepIdx >= 0) {
          const rawBlock = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);
          dispatchRawBlock(rawBlock);
          sepIdx = buffer.indexOf('\n\n');
        }
      }
      // Flush trailing UTF-8 bytes and process any final non-empty frame on EOF.
      const tail = (buffer + decoder.decode()).replace(/\r\n/g, '\n').trim();
      if (tail) {
        for (const rawBlock of tail.split('\n\n')) {
          if (rawBlock.trim()) dispatchRawBlock(rawBlock);
        }
      }
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    } finally {
      reader.releaseLock();
    }
    return { completed, ...(finalStatus ? { finalStatus } : {}) };
  }

  public async openRemoteArtifactStream(params: {
    nodeId: string;
    runId: string;
    artifactName: string;
    sha256: string;
  }): Promise<{ stream: Readable; sizeBytes: number; mimeType: string; sha256: string; close(): void }> {
    const node = this.getNode(params.nodeId);
    if (!node || !node.enabled) throw new Error('Federated node is unavailable or disabled: ' + params.nodeId);
    if (!node.token) throw new Error('Federated node has no configured authentication credential: ' + params.nodeId);
    const handshake = await this.probeNode(params.nodeId);
    if (!handshake.online || !handshake.info
      || negotiateProtocolVersion(DEFAULT_FEDERATION_PROTOCOL_RANGE, handshake.info.protocol ?? DEFAULT_FEDERATION_PROTOCOL_RANGE) === null) {
      throw new PolicyViolationError(
        'federation_protocol_incompatible',
        'Federated node has no compatible authenticated Artifact transfer protocol.',
      );
    }
    const bearer = interpolateEnvString(node.token);
    registerSecretForRedaction(bearer);
    const requestToken = createArtifactDownloadToken({
      nodeId: node.id,
      runId: params.runId,
      artifactName: params.artifactName,
      sha256: params.sha256,
    }, bearer);

    const controller = new AbortController();
    const timeoutMs = Math.min(Math.max(node.timeout_seconds * 1000, 10_000), 15 * 60 * 1000);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    let response: Response;
    try {
      const url = this.buildArtifactEndpointUrl(node);
      response = await fetch(url, {
        method: 'GET',
        headers: {
          ...this.resolveAuthHeaders(node, 1),
          'X-KestrelDock-Artifact-Token': requestToken,
        },
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      throw error;
    }
    if (!response.ok || !response.body) {
      const detail = await response.text().catch(() => '');
      clearTimeout(timer);
      throw new Error('Remote artifact request failed (HTTP ' + response.status + '): ' + detail.slice(0, 200));
    }

    const actualSha = response.headers.get('x-kestreldock-sha256')?.toLowerCase();
    if (actualSha !== params.sha256.toLowerCase()) {
      controller.abort();
      clearTimeout(timer);
      throw new Error('Remote artifact checksum header does not match the signed request.');
    }
    const sizeHeader = response.headers.get('content-length');
    const sizeBytes = sizeHeader && /^\d+$/.test(sizeHeader) ? Number(sizeHeader) : -1;
    const mimeType = response.headers.get('content-type') ?? 'application/octet-stream';
    const stream = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>);
    const close = () => {
      clearTimeout(timer);
      controller.abort();
      stream.destroy();
    };
    stream.once('end', () => clearTimeout(timer));
    stream.once('close', () => clearTimeout(timer));
    stream.once('error', () => clearTimeout(timer));
    return { stream, sizeBytes, mimeType, sha256: actualSha, close };
  }

  private observeNodeHealth(
    id: string,
    options: { online: boolean; checkedAt: string; info?: NodeFederationInfo; healthTelemetryInvalid?: boolean },
  ): NodeHealthObservation {
    const previous = this.healthObservations.get(id);
    const workerHealth = options.info?.worker_health;
    const observation = evaluateNodeHealthObservation({
      online: options.online,
      sampledAt: workerHealth?.sampled_at ?? null,
      healthState: workerHealth?.state,
      telemetryInvalid: options.healthTelemetryInvalid,
      checkedAt: options.checkedAt,
      previousState: previous?.state,
      previousLastSeenAt: previous?.last_seen_at,
      nowMs: Date.now(),
    });
    this.healthObservations.set(id, observation);
    const previousState = previous?.state;
    let sourceEventType: string | undefined;
    if (observation.state === 'offline' && previousState !== 'offline') sourceEventType = 'node_unreachable';
    else if (observation.state === 'degraded' && previousState !== 'degraded') sourceEventType = 'node_degraded';
    else if (observation.state === 'unavailable' && previousState !== 'unavailable') sourceEventType = 'node_degraded';
    else if (observation.state === 'stale' && previousState !== 'stale') {
      sourceEventType = 'node_telemetry_stale';
    } else if (observation.state === 'unknown' && previousState !== undefined && previousState !== 'unknown') {
      sourceEventType = 'node_telemetry_stale';
    } else if (observation.state === 'ready' && previousState
      && ['offline', 'degraded', 'stale', 'unavailable'].includes(previousState)) {
      sourceEventType = 'node_recovered';
    }
    if (sourceEventType) {
      const reasonCode = sourceEventType === 'node_unreachable' ? 'probe_offline'
        : sourceEventType === 'node_degraded' ? 'worker_degraded'
        : sourceEventType === 'node_telemetry_stale' ? (observation.state === 'unknown' ? 'telemetry_unknown' : 'telemetry_stale')
        : 'health_ready';
      this.emitOperationsEvent({
        sourceEventType,
        occurredAt: options.checkedAt,
        resource: { kind: 'node', id },
        details: { reasonCode },
      });
    }
    return observation;
  }

  public async probeNode(
    id: string,
    options: { forceRefresh?: boolean; timeoutMs?: number } = {},
  ): Promise<NodeProbeResult> {
    const node = this.getNode(id);
    if (!node) throw new Error(`Unknown compute node '${id}'`);

    const circuitNow = this.getNodeCircuitState(id);
    if (!options.forceRefresh && circuitNow.state === 'open') {
      const checkedAt = new Date().toISOString();
      return {
        node,
        online: false,
        latencyMs: 0,
        error: `circuit_open: ${circuitNow.lastError ?? 'repeated probe failures'}`,
        checkedAt,
        health: this.observeNodeHealth(id, { online: false, checkedAt }),
        circuit: circuitNow,
      };
    }

    const cached = this.probeCache.get(id);
    if (!options.forceRefresh && cached && Date.now() < cached.expiresAt) {
      return cached.result;
    }

    if (!options.forceRefresh) {
      const existing = this.inFlightProbes.get(id);
      if (existing) {
        return existing;
      }
    }

    const runProbe = async (): Promise<NodeProbeResult> => {
    const start = Date.now();
    const checkedAt = new Date().toISOString();
    try {
      const url = this.buildInfoEndpointUrl(node);
      const headers = this.resolveAuthHeaders(node, 1);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 5000);
      try {
        const res = await fetch(url, {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal: controller.signal,
        });
        const latencyMs = Date.now() - start;
        if (!res.ok) {
          const text = await readBoundedResponseText(res, 16 * 1024).catch(() => '');
          const errText = `HTTP ${res.status}: ${text.slice(0, 200)}`;
          const circuit = this.recordNodeFailure(id, errText);
          const result: NodeProbeResult = {
            node,
            online: false,
            latencyMs,
            error: errText,
            checkedAt,
            health: this.observeNodeHealth(id, { online: false, checkedAt }),
            circuit,
          };
          this.probeCache.set(id, { result, expiresAt: Date.now() + 2000 });
          return result;
        }
        let rawInfo: unknown;
        try {
          const responseText = await readBoundedResponseText(res, MAX_NODE_FEDERATION_INFO_BYTES);
          rawInfo = JSON.parse(responseText);
        } catch {
          const result: NodeProbeResult = {
            node,
            online: true,
            latencyMs,
            error: 'Node returned invalid federation-info JSON',
            checkedAt,
            healthTelemetryInvalid: true,
            health: this.observeNodeHealth(id, { online: true, checkedAt, healthTelemetryInvalid: true }),
          };
          this.probeCache.set(id, { result, expiresAt: Date.now() + this.probeTtlMs });
          return result;
        }
        if (!isNodeFederationInfoPayload(rawInfo)) {
          const result: NodeProbeResult = {
            node,
            online: true,
            latencyMs,
            error: 'Node returned an invalid federation-info payload',
            checkedAt,
            healthTelemetryInvalid: true,
            health: this.observeNodeHealth(id, { online: true, checkedAt, healthTelemetryInvalid: true }),
          };
          this.probeCache.set(id, { result, expiresAt: Date.now() + this.probeTtlMs });
          return result;
        }
        const rawProfile = rawInfo['worker_health'];
        const sanitizedProfile = rawProfile === undefined
          ? undefined : sanitizeNodeWorkerHealthProfile(rawProfile) ?? undefined;
        const healthTelemetryInvalid = rawProfile !== undefined && sanitizedProfile === undefined;
        const rawCapabilitySnapshot = rawInfo['capability_snapshot'];
        const sanitizedCapabilitySnapshot = rawCapabilitySnapshot === undefined
          ? undefined : sanitizeFederatedNodeCapabilitySnapshot(rawCapabilitySnapshot, node.id, node.trust_zone) ?? undefined;
        const capabilitySnapshotInvalid = rawCapabilitySnapshot !== undefined && sanitizedCapabilitySnapshot === undefined;
        const rawDeploymentRuntime = rawInfo['deployment_runtime'];
        const sanitizedDeploymentRuntime = rawDeploymentRuntime === undefined
          ? undefined : sanitizeNodeDeploymentRuntimeInfo(rawDeploymentRuntime) ?? undefined;
        const rawGitCommit = rawInfo['git_commit'];
        const normalizedGitCommit =
          typeof rawGitCommit === 'string' && FULL_COMMIT_HEX_RE.test(rawGitCommit)
            ? rawGitCommit.toLowerCase()
            : rawGitCommit === null
              ? null
              : undefined;
        const safeInfo = { ...rawInfo };
        delete safeInfo['worker_health'];
        delete safeInfo['capability_snapshot'];
        delete safeInfo['deployment_runtime'];
        delete safeInfo['git_commit'];
        if (sanitizedProfile) safeInfo['worker_health'] = sanitizedProfile;
        if (sanitizedCapabilitySnapshot) safeInfo['capability_snapshot'] = sanitizedCapabilitySnapshot;
        if (sanitizedDeploymentRuntime) safeInfo['deployment_runtime'] = sanitizedDeploymentRuntime;
        if (normalizedGitCommit !== undefined) safeInfo['git_commit'] = normalizedGitCommit;
        const info = safeInfo as unknown as NodeFederationInfo;
        this.recordNodeSuccess(id);
        const result: NodeProbeResult = {
          node,
          online: true,
          latencyMs,
          info,
          checkedAt,
          ...(healthTelemetryInvalid ? { healthTelemetryInvalid: true } : {}),
          ...(capabilitySnapshotInvalid ? { capabilitySnapshotInvalid: true } : {}),
          health: this.observeNodeHealth(id, { online: true, checkedAt, info, healthTelemetryInvalid }),
          circuit: this.getNodeCircuitState(id),
        };
        this.probeCache.set(id, { result, expiresAt: Date.now() + this.probeTtlMs });
        return result;
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      const errText = err instanceof Error ? err.message : String(err);
      const circuit = this.recordNodeFailure(id, errText);
      const result: NodeProbeResult = {
        node,
        online: false,
        latencyMs: Date.now() - start,
        error: errText,
        checkedAt,
        health: this.observeNodeHealth(id, { online: false, checkedAt }),
        circuit,
      };
      this.probeCache.set(id, { result, expiresAt: Date.now() + 2000 });
      return result;
    }
    };

    const probePromise = runProbe().finally(() => {
      if (this.inFlightProbes.get(id) === probePromise) {
        this.inFlightProbes.delete(id);
      }
    });
    this.inFlightProbes.set(id, probePromise);
    return probePromise;
  }

  public async probeAllNodes(
    options: { forceRefresh?: boolean; enabledOnly?: boolean } = {},
  ): Promise<NodeProbeResult[]> {
    const nodes = this.listNodes().filter((n) => (options.enabledOnly ? n.enabled : true));
    return Promise.all(
      nodes.map((n) => this.probeNode(n.id, { forceRefresh: options.forceRefresh })),
    );
  }

  /**
   * Calls a standard KestrelDock MCP tool on a federated compute node over Streamable HTTP.
   */
  public async callRemoteMcpTool<T = Record<string, unknown>>(
    nodeId: string,
    toolName: string,
    args: Record<string, unknown>,
    options: { timeoutMs?: number; auditContext?: Partial<TaskAuditContext>; inheritedCapabilityRequirements?: NodeCapabilityRequirementSetV1 } = {},
  ): Promise<T> {
    const node = this.getNode(nodeId);
    if (!node) throw new Error(`Unknown compute node '${nodeId}'`);
    if (!node.enabled) {
      throw new PolicyViolationError('node_disabled', `Compute node '${nodeId}' is disabled`);
    }

    let handshake = await this.probeNode(nodeId);
    if ((!handshake.online || !handshake.info) && handshake.circuit?.state !== 'open') {
      handshake = await this.probeNode(nodeId, { forceRefresh: true, timeoutMs: 5000 });
    }
    if (!handshake.online || !handshake.info) {
      const detail = handshake.error ? ` (${handshake.error})` : '';
      throw new Error(`Federated node did not provide a valid authenticated protocol handshake: ${nodeId}${detail}`);
    }
    const peerProtocol = handshake.info.protocol ?? DEFAULT_FEDERATION_PROTOCOL_RANGE;
    if (negotiateProtocolVersion(DEFAULT_FEDERATION_PROTOCOL_RANGE, peerProtocol) === null) {
      throw new PolicyViolationError(
        'federation_protocol_incompatible',
        'Federated node does not support a compatible protocol version: ' + nodeId,
      );
    }

    const endpoint = this.buildMcpEndpointUrl(node);
    const auditContext = options.auditContext;
    const headers = this.resolveAuthHeaders(
      node,
      1,
      auditContext?.federationVia ?? null,
      auditContext?.federationHop ?? null,
    );
    if (options.inheritedCapabilityRequirements !== undefined
      && (!auditContext?.initiatorId || !node.token)) {
      throw new Error('Federated capability requirements require an authenticated delegated principal.');
    }
    if (auditContext?.initiatorId && node.token) {
      const workerCredential = interpolateEnvString(node.token);
      const auditTenantId = getAuditTenantId(auditContext);
      headers['X-KestrelDock-Principal-Assertion'] = createFederationPrincipalAssertion({
        origin_node_id: this.localNodeId,
        principal_id: auditContext.initiatorId,
        tenant_id: auditTenantId,
        ...(auditContext.platformOperator === true && auditTenantId === null
          ? { platform_operator: true }
          : {}),
      }, workerCredential);
      if (options.inheritedCapabilityRequirements !== undefined) {
        headers['X-KestrelDock-Capability-Envelope'] = createFederationCapabilityEnvelope({
          origin_node_id: this.localNodeId,
          principal_id: 'node:' + this.localNodeId,
          tenant_id: getAuditTenantId(auditContext),
          tool_name: 'dispatch_task',
          arguments: args,
          requirements: options.inheritedCapabilityRequirements,
        }, workerCredential);
      }
    }
    if (auditContext?.traceId) headers['X-KestrelDock-Trace-ID'] = auditContext.traceId;
    if (auditContext?.correlationId) {
      headers['X-KestrelDock-Correlation-ID'] = auditContext.correlationId;
    }
    if (auditContext?.parentRunId) {
      headers['X-KestrelDock-Parent-Run-ID'] = auditContext.parentRunId;
    }
    if (auditContext?.originNodeId) {
      headers['X-KestrelDock-Origin-Node-ID'] = auditContext.originNodeId;
    }
    if (auditContext?.workflowId) headers['X-KestrelDock-Workflow-ID'] = auditContext.workflowId;
    if (auditContext?.workflowNodeId) headers['X-KestrelDock-Workflow-Node-ID'] = auditContext.workflowNodeId;
    if (auditContext?.agentId) headers['X-KestrelDock-Agent-ID'] = auditContext.agentId;

    const transport = new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers },
    });
    const client = new Client(
      { name: `kestreldock-federation:${this.localNodeId}`, version: KESTRELDOCK_VERSION },
      { capabilities: {} },
    );

    const timeoutMs = options.timeoutMs ?? node.timeout_seconds * 1000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const callStartedMs = Date.now();
    const trackQuality = toolName === 'dispatch_task';
    const roleHint = typeof args['role'] === 'string' ? args['role'] : null;

    try {
      await client.connect(transport);
      const raw = (await client.callTool(
        { name: toolName, arguments: args },
        undefined,
        { signal: controller.signal, timeout: timeoutMs },
      )) as {
        isError?: boolean;
        content?: Array<{ type: string; text?: string }>;
      };

      const text = (raw.content ?? [])
        .filter((c) => c.type === 'text' && typeof c.text === 'string')
        .map((c) => c.text!)
        .join('\n')
        .trim();

      let parsed: unknown = text;
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        // Keep raw text if not JSON
      }

      if (raw.isError) {
        const errObj =
          parsed && typeof parsed === 'object' && 'error' in parsed
            ? (parsed as { error?: { code?: string; message?: string } }).error
            : undefined;
        if (errObj?.code) {
          throw new PolicyViolationError(
            errObj.code,
            `Remote node '${nodeId}' rejected ${toolName}: ${errObj.message ?? text}`,
          );
        }
        throw new Error(
          `Remote node '${nodeId}' error on ${toolName}: ${typeof parsed === 'string' ? parsed : JSON.stringify(parsed)}`,
        );
      }

      if (trackQuality) {
        const resStatus = parsed && typeof parsed === 'object' && 'status' in parsed
          ? String((parsed as Record<string, unknown>)['status'] ?? '')
          : '';
        // Only score synchronous terminal results here; async queued/running dispatches are scored on terminal completion.
        if (resStatus === 'succeeded' || !resStatus) {
          this.qualityLedger.recordOutcome(nodeId, true, { roleId: roleHint, latencyMs: Date.now() - callStartedMs });
        } else if (resStatus === 'failed' || resStatus === 'timed_out') {
          this.qualityLedger.recordOutcome(nodeId, false, { roleId: roleHint, latencyMs: Date.now() - callStartedMs });
        }
      }
      return parsed as T;
    } catch (err) {
      if (trackQuality && !(err instanceof PolicyViolationError)) {
        this.qualityLedger.recordOutcome(nodeId, false, { roleId: roleHint, latencyMs: Date.now() - callStartedMs });
      }
      throw err;
    } finally {
      clearTimeout(timer);
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
    }
  }

  /**
   * Selects the best compute node (`'local'` or a remote node ID) for a given role
   * using live pressure, available worker headroom, priority, and trust-zone policy.
   */
  public async selectBestNodeForRole(params: {
    role: RoleDefinition;
    localStats: {
      pressureLevel: PressureLevel;
      activeModelWorkers: number;
      effectiveModelLimit: number;
      activeToolWorkers: number;
      maxToolWorkers: number;
      queuedJobs: number;
      backendsOk: boolean;
      storageCapacity?: NodeStorageCapacity | null;
      resourceProfile?: NodeResourceProfile | null;
      workerHealth?: NodeWorkerHealthProfile | null;
    };
    requiredAvailableBytes?: number | null;
    resourceRequirements?: ResourceSchedulingRequirements | null;
    virtualLoadByNode?: ReadonlyMap<string, NodeVirtualLoadDelta>;
    workerPreference?: RoleWorkerRoutePreference;
    /** P29.4: Optional strict gate requiring verified inference/tool readiness. */
    minWorkerVerification?: 'verified' | 'any';
    /** P54.3: Optional set/list of node IDs to exclude during failover re-selection. */
    excludeNodeIds?: ReadonlySet<string> | ReadonlyArray<string>;
  }): Promise<{
    target: 'local' | string | null;
    reason: string;
    reasonCode: string;
    selectedWorker?: SelectedRoleWorker;
    requirements: NodeCapabilityRequirementSetV1;
    candidates: NodeWorkerRouteCandidateEvidence[];
  }> {
    const { role, localStats } = params;
    const isTool = role.adapter === 'tool_worker';
    const requirements = compileRoleWorkerRequirements(role, params.workerPreference);
    const candidateEvidence: NodeWorkerRouteCandidateEvidence[] = [];
    const requiredAvailableBytes = params.requiredAvailableBytes ?? null;
    const resourceRequirements = params.resourceRequirements ?? null;
    if (requiredAvailableBytes !== null
      && (!Number.isSafeInteger(requiredAvailableBytes) || requiredAvailableBytes < 0)) {
      throw new Error('requiredAvailableBytes must be a non-negative safe integer');
    }

    const localVirtual = params.virtualLoadByNode?.get('local');
    const effectiveLocalActiveModel = localStats.activeModelWorkers + (localVirtual?.activeModel ?? 0);
    const effectiveLocalActiveTool = localStats.activeToolWorkers + (localVirtual?.activeTool ?? 0);
    const effectiveLocalQueued = localStats.queuedJobs + (localVirtual?.queued ?? 0);
    const localHeadroom = isTool
      ? localStats.maxToolWorkers - effectiveLocalActiveTool
      : localStats.effectiveModelLimit - effectiveLocalActiveModel;
    const localStorage = evaluateStorageCapacityEligibility(
      localStats.storageCapacity,
      requiredAvailableBytes,
    );
    const localResource = evaluateResourceProfileEligibility(
      localStats.resourceProfile,
      resourceRequirements,
    );
    const localRoleReadiness = evaluateRoleWorkerReadiness(
      localStats.workerHealth,
      role,
      params.workerPreference,
      localStats.backendsOk,
      params.minWorkerVerification,
    );
    const localToolLayerUnavailable =
      isTool && localStats.workerHealth?.readiness_layers?.tool.state === 'unavailable';
    const localEvidenceState = routeEvidenceState(localStats.workerHealth?.sampled_at);
    const localWorkerEvidenceStale = localStats.workerHealth != null && localEvidenceState === 'stale';
    const localBackendReady = !localToolLayerUnavailable && (localRoleReadiness.state === 'ready'
      || (localRoleReadiness.state === 'unknown' && (isTool || localStats.backendsOk)));
    const localCanRun = localBackendReady && !localWorkerEvidenceStale && localStats.pressureLevel !== 'critical';
    const localEligible = localCanRun && localStorage.eligible && localResource.eligible;
    const localScore = localEligible
      ? localHeadroom * 15 +
        (localStats.pressureLevel === 'normal' ? 30 : -20) -
        effectiveLocalQueued * 5 +
        10 +
        localStorage.scoreAdjustment +
        localResource.scoreAdjustment +
        localModelWorkerBonus(localStats.workerHealth, localRoleReadiness.selectedWorker) +
        workerVerificationBonus(localStats.workerHealth, localRoleReadiness.selectedWorker, isTool)
      : -1000;

    const probes = await this.probeAllNodes({ enabledOnly: true });
    let bestTarget: 'local' | string | null = localEligible ? 'local' : null;
    let bestScore = localScore;
    let bestSelectedWorker = localEligible ? localRoleReadiness.selectedWorker : undefined;
    let bestReason = localEligible
      ? `local (pressure=${localStats.pressureLevel}, headroom=${localHeadroom}, worker=${localRoleReadiness.selectedWorker?.workerRef ?? 'legacy'}, ${localStorage.reason}, ${localResource.reason})`
      : `local ineligible: ${localStorage.reason}; ${localResource.reason}`;
    let bestReasonCode = localEligible ? 'selected_local' : 'no_eligible_node';
    let bestKey = this.localNodeId;
    const localReasonCodes = localEligible
      ? ['eligible']
      : [
          localRoleReadiness.reasonCode,
          ...(localWorkerEvidenceStale ? ['health_telemetry_stale'] : []),
          ...(localStats.pressureLevel === 'critical' ? ['node_pressure_critical'] : []),
          ...(!localStorage.eligible ? ['storage_ineligible'] : []),
          ...(!localResource.eligible ? ['resource_ineligible'] : []),
        ];
    candidateEvidence.push({
      nodeId: this.localNodeId,
      eligible: localEligible,
      reasonCodes: [...new Set(localReasonCodes)],
      ...(localRoleReadiness.selectedWorker ? { selectedWorker: localRoleReadiness.selectedWorker } : {}),
      ...(localEligible ? { score: localScore } : {}),
      evidenceState: localEvidenceState,
      observedAt: localStats.workerHealth?.sampled_at ?? null,
    });

    const excludedNodes = params.excludeNodeIds
      ? new Set(params.excludeNodeIds)
      : null;

    for (const p of probes) {
      const observedAt = p.info?.worker_health?.sampled_at ?? p.checkedAt;
      let selectedWorker: SelectedRoleWorker | undefined;
      const reject = (reasonCode: string, evidenceState?: NodeWorkerRouteCandidateEvidence['evidenceState']) => {
        candidateEvidence.push({
          nodeId: p.node.id,
          eligible: false,
          reasonCodes: [reasonCode],
          ...(selectedWorker ? { selectedWorker } : {}),
          evidenceState: evidenceState ?? routeEvidenceState(p.info?.worker_health?.sampled_at),
          observedAt,
        });
      };
      if (excludedNodes?.has(p.node.id)) {
        reject('node_excluded_failover');
        continue;
      }
      const qualityEval = this.qualityLedger?.evaluate(p.node.id, role.id) ?? null;
      if (qualityEval && !qualityEval.eligible) {
        reject(qualityEval.reasonCode);
        continue;
      }
      if (!p.online || !p.info) {
        reject('node_offline', 'missing');
        continue;
      }
      try {
        this.assertRoleAllowedOnNode(role, p.node);
      } catch {
        reject('role_not_allowed');
        continue;
      }

      const info = p.info;
      if (info.pressure_level === 'critical') {
        reject('node_pressure_critical');
        continue;
      }

      const rolePool = p.node.readonly_only ? info.readonly_roles : info.enabled_roles;
      const supportsRole = rolePool.includes(role.id) || rolePool.includes(role.name);
      if (!supportsRole) {
        reject('role_not_enabled');
        continue;
      }

      if (p.healthTelemetryInvalid) {
        reject('health_telemetry_invalid', 'invalid');
        continue;
      }
      if (info.worker_health) {
        if (!p.health || p.health.state === 'stale' || p.health.state === 'unknown' || p.health.state === 'offline') {
          const healthState = p.health?.state ?? 'unknown';
          reject(
            healthState === 'stale' ? 'health_telemetry_stale' : healthState === 'offline' ? 'node_offline' : 'health_telemetry_unknown',
            healthState === 'stale' ? 'stale' : 'missing',
          );
          continue;
        }
        if (routeEvidenceState(info.worker_health.sampled_at) === 'stale') {
          reject('health_telemetry_stale', 'stale');
          continue;
        }
        if (isTool && info.worker_health.readiness_layers?.tool.state === 'unavailable') {
          reject(info.worker_health.readiness_layers.tool.reason_code);
          continue;
        }
        const roleReadiness = evaluateRoleWorkerReadiness(
          info.worker_health,
          role,
          params.workerPreference,
          info.backends_ok,
          params.minWorkerVerification,
        );
        if (roleReadiness.state === 'not_ready') {
          selectedWorker = roleReadiness.selectedWorker;
          reject(roleReadiness.reasonCode);
          continue;
        }
        if (roleReadiness.state === 'unknown' && !isTool && !info.backends_ok) {
          reject(roleReadiness.reasonCode);
          continue;
        }
        selectedWorker = roleReadiness.selectedWorker;
      } else if (!isTool && !info.backends_ok) {
        // Backward compatibility for peers that predate worker_health telemetry.
        reject('backend_unavailable', 'missing');
        continue;
      }

      const storage = evaluateStorageCapacityEligibility(
        info.storage_capacity,
        requiredAvailableBytes,
      );
      if (!storage.eligible) {
        reject('storage_ineligible');
        continue;
      }
      const resource = evaluateResourceProfileEligibility(
        info.resource_profile,
        resourceRequirements,
      );
      if (!resource.eligible) {
        reject('resource_ineligible');
        continue;
      }

      const peerVirtual = params.virtualLoadByNode?.get(p.node.id);
      const effectivePeerActiveModel = info.active_model_workers + (peerVirtual?.activeModel ?? 0);
      const effectivePeerActiveTool = info.active_tool_workers + (peerVirtual?.activeTool ?? 0);
      const effectivePeerQueued = info.queued_jobs + (peerVirtual?.queued ?? 0);
      const headroom = isTool
        ? info.max_tool_workers - effectivePeerActiveTool
        : info.effective_model_limit - effectivePeerActiveModel;
      const score =
        headroom * 15 +
        (info.pressure_level === 'normal' ? 30 : -20) -
        effectivePeerQueued * 5 +
        p.node.priority * 2 +
        storage.scoreAdjustment +
        resource.scoreAdjustment +
        localModelWorkerBonus(info.worker_health, selectedWorker) +
        workerVerificationBonus(info.worker_health, selectedWorker, isTool) +
        (qualityEval?.scoreAdjustment ?? 0);
      candidateEvidence.push({
        nodeId: p.node.id,
        eligible: true,
        reasonCodes: ['eligible'],
        ...(selectedWorker ? { selectedWorker } : {}),
        score,
        evidenceState: routeEvidenceState(info.worker_health?.sampled_at),
        observedAt,
      });
      const candidateWinsTie = score === bestScore && p.node.id.localeCompare(bestKey) < 0;

      if (bestTarget === null || score > bestScore || candidateWinsTie) {
        bestScore = score;
        bestTarget = p.node.id;
        bestKey = p.node.id;
        bestSelectedWorker = selectedWorker;
        bestReasonCode = 'selected_node';
        bestReason = `node:${p.node.id} (pressure=${info.pressure_level}, headroom=${headroom}, priority=${p.node.priority}, worker=${selectedWorker?.workerRef ?? 'legacy'}, ${storage.reason}, ${resource.reason})`;
      }
    }

    const boundedCandidates = [...candidateEvidence]
      .sort((left, right) => {
        if (left.nodeId === bestTarget && right.nodeId !== bestTarget) return -1;
        if (right.nodeId === bestTarget && left.nodeId !== bestTarget) return 1;
        return left.nodeId.localeCompare(right.nodeId);
      })
      .slice(0, 100);

    if (bestTarget === null) {
      const storageRequired = requiredAvailableBytes !== null;
      const resourcesRequired = resourceRequirements !== null
        && Object.keys(resourceRequirements).length > 0;
      return {
        target: null,
        reasonCode: storageRequired && resourcesRequired
          ? 'no_eligible_node_for_storage_and_resources'
          : storageRequired ? 'no_eligible_node_for_storage'
            : resourcesRequired ? 'no_eligible_node_for_resources' : 'no_eligible_node',
        reason: `${bestReason}; no node satisfies the requested storage/resource requirements and existing role, backend, health, and trust-zone constraints`,
        requirements,
        candidates: boundedCandidates,
      };
    }
    return {
      target: bestTarget,
      reason: bestReason,
      reasonCode: bestReasonCode,
      requirements,
      candidates: boundedCandidates,
      ...(bestSelectedWorker ? { selectedWorker: bestSelectedWorker } : {}),
    };
  }
}
