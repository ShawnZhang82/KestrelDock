import type {
  NodeRoleWorkerReadiness,
  NodeWorkerHealthProfile,
  RoleDefinition,
  WorkerNetworkScope,
  WorkerSelectionReason,
} from './types.js';
import type { NodeCapabilityRequirementSetV1 } from './node-capability-requirements.js';

export interface RoleWorkerRoutePreference {
  workerRef?: string;
  selectionReason: WorkerSelectionReason;
  allowAlternative: boolean;
  networkScope: WorkerNetworkScope;
  requiredBackend?: string;
  requiredModelId?: string;
}

export interface SelectedRoleWorker {
  workerRef: string;
  selectionReason: WorkerSelectionReason;
  verificationState?: 'verified' | 'reachable_unverified' | 'degraded' | 'unavailable';
}

export interface NodeWorkerRouteCandidateEvidence {
  nodeId: string;
  eligible: boolean;
  reasonCodes: string[];
  selectedWorker?: SelectedRoleWorker;
  score?: number;
  evidenceState: 'fresh' | 'stale' | 'missing' | 'invalid';
  observedAt: string | null;
}

export function compileRoleWorkerRequirements(
  role: Pick<RoleDefinition, 'id' | 'name'>,
  preference?: RoleWorkerRoutePreference,
): NodeCapabilityRequirementSetV1 {
  const hardRequirements: NodeCapabilityRequirementSetV1['hardRequirements'] = [{
    key: `worker.role.${role.id.trim().toLowerCase().replaceAll('/', '_')}.readiness`,
    operator: 'equals',
    value: 'ready',
    unit: 'none',
    minimumEvidenceState: 'declared',
  }];
  if (preference?.allowAlternative === false && preference.workerRef) {
    const workerRef = preference.workerRef === 'builtin:pi' ? 'builtin:pi_worker' : preference.workerRef;
    if (!workerRef.startsWith('builtin:')) {
      hardRequirements.push({
        key: `worker.external.${workerRef}.available`,
        operator: 'equals',
        value: true,
        unit: 'none',
        minimumEvidenceState: 'declared',
      });
    } else if (workerRef === 'builtin:pi_worker') {
      hardRequirements.push({
        key: 'worker.adapter.pi_worker.available',
        operator: 'equals',
        value: true,
        unit: 'none',
        minimumEvidenceState: 'declared',
      });
    }
  }
  return { schemaVersion: 1, hardRequirements, softPreferences: [] };
}

export interface RoleWorkerCandidateEvaluation {
  state: 'ready' | 'not_ready' | 'unknown';
  selectedWorker?: SelectedRoleWorker;
  reasonCode: string;
}

export function evaluateRoleWorkerCandidate(options: {
  role: Pick<RoleDefinition, 'id' | 'name' | 'adapter' | 'capability' | 'data_policy'>;
  profile: NodeWorkerHealthProfile | null | undefined;
  preference?: RoleWorkerRoutePreference;
  legacyBackendReady?: boolean;
  /** P29.4: Optional strict gate requiring verified inference/execution evidence. */
  minWorkerVerification?: 'verified' | 'any';
}): RoleWorkerCandidateEvaluation {
  const { role, profile, preference } = options;
  const requireVerified = options.minWorkerVerification === 'verified';
  if (!profile) return { state: 'unknown', reasonCode: 'worker_health_missing' };
  const readiness = profile.role_readiness.find((item) =>
    item.role_id === role.id || item.role_id === role.name);
  if (!readiness) return role.capability
    ? { state: 'not_ready', reasonCode: 'role_readiness_missing' }
    : { state: 'unknown', reasonCode: 'role_readiness_missing' };

  const fallbackRef = readiness.default_worker ?? `builtin:${role.adapter}`;
  const preferredRef = preference?.workerRef ?? fallbackRef;
  const selectionReason = preference?.selectionReason
    ?? (readiness.default_worker ? 'role_default' : 'role_legacy');
  const localOnly = role.data_policy === 'local_only' || preference?.networkScope === 'local_only';

  if (!readiness.workers) {
    if (preference?.requiredBackend && readiness.backend !== preference.requiredBackend) {
      return { state: 'not_ready', reasonCode: 'explicit_backend_mismatch' };
    }
    if (preference?.requiredModelId) {
      return { state: 'not_ready', reasonCode: 'explicit_model_mismatch' };
    }
    if (readiness.state !== 'ready') {
      return { state: 'not_ready', reasonCode: readiness.reason_code };
    }
    if (selectionReason !== 'task_constraint' && selectionReason !== 'agent_preference') {
      return { state: 'ready', reasonCode: readiness.reason_code };
    }
    return {
      state: 'ready',
      selectedWorker: { workerRef: preferredRef, selectionReason },
      reasonCode: readiness.reason_code,
    };
  }

  const order = readiness.allowed_workers ?? [];
  const candidates = [...readiness.workers].sort((left, right) => {
    const leftOrder = order.indexOf(left.worker_ref);
    const rightOrder = order.indexOf(right.worker_ref);
    const normalizedLeft = leftOrder < 0 ? order.length : leftOrder;
    const normalizedRight = rightOrder < 0 ? order.length : rightOrder;
    return normalizedLeft - normalizedRight || left.worker_ref.localeCompare(right.worker_ref);
  });
  const byRef = new Map(candidates.map((worker) => [worker.worker_ref, worker]));
  const networkFailure = (worker: NodeRoleWorkerReadiness): string | null =>
    localOnly && worker.effective_network_policy === 'allow_egress'
      ? 'network_scope_forbids_egress'
      : null;
  const verificationFailure = (worker: NodeRoleWorkerReadiness): string | null =>
    requireVerified && worker.verification_state !== 'verified'
      ? 'worker_inference_unverified'
      : null;
  const modelRequirementFailure = (worker: NodeRoleWorkerReadiness): string | null => {
    if (preference?.requiredBackend && worker.backend !== preference.requiredBackend) {
      return 'explicit_backend_mismatch';
    }
    if (preference?.requiredModelId && worker.model_id !== preference.requiredModelId) {
      return 'explicit_model_mismatch';
    }
    return null;
  };
  const readyWorker = (worker: NodeRoleWorkerReadiness | undefined): worker is NodeRoleWorkerReadiness =>
    Boolean(worker && worker.state === 'ready' && !networkFailure(worker) && !verificationFailure(worker) && !modelRequirementFailure(worker));

  const preferred = byRef.get(preferredRef);
  const allowAlternative = preference?.allowAlternative ?? true;
  if (!allowAlternative) {
    if (!preferred) return { state: 'not_ready', reasonCode: 'worker_not_advertised' };
    const networkReason = networkFailure(preferred);
    if (networkReason) return { state: 'not_ready', reasonCode: networkReason };
    const modelReason = modelRequirementFailure(preferred);
    if (modelReason) return { state: 'not_ready', reasonCode: modelReason };
    if (preferred.state !== 'ready') {
      return { state: 'not_ready', reasonCode: preferred.reason_code };
    }
    const verReason = verificationFailure(preferred);
    if (verReason) return { state: 'not_ready', reasonCode: verReason };
    return {
      state: 'ready',
      selectedWorker: {
        workerRef: preferred.worker_ref,
        selectionReason,
        ...(preferred.verification_state ? { verificationState: preferred.verification_state } : {}),
      },
      reasonCode: preferred.reason_code,
    };
  }
  if (preferred?.state === 'ready' && !networkFailure(preferred) && !verificationFailure(preferred) && !modelRequirementFailure(preferred)) {
    return {
      state: 'ready',
      selectedWorker: {
        workerRef: preferred.worker_ref,
        selectionReason,
        ...(preferred.verification_state ? { verificationState: preferred.verification_state } : {}),
      },
      reasonCode: preferred.reason_code,
    };
  }

  const alternate =
    candidates.find((worker) => readyWorker(worker) && worker.verification_state === 'verified') ??
    candidates.find((worker) => readyWorker(worker));
  if (alternate) {
    return {
      state: 'ready',
      selectedWorker: {
        workerRef: alternate.worker_ref,
        selectionReason: alternate.worker_ref === preferredRef ? selectionReason : 'role_available_fallback',
        ...(alternate.verification_state ? { verificationState: alternate.verification_state } : {}),
      },
      reasonCode: alternate.reason_code,
    };
  }
  const preferredNetworkFailure = preferred ? networkFailure(preferred) : null;
  const preferredModelFailure = preferred ? modelRequirementFailure(preferred) : null;
  const preferredVerFailure = preferred && preferred.state === 'ready' ? verificationFailure(preferred) : null;
  return {
    state: 'not_ready',
    reasonCode: preferredNetworkFailure ?? preferredModelFailure ?? preferredVerFailure ?? preferred?.reason_code ?? 'no_eligible_worker',
  };
}
