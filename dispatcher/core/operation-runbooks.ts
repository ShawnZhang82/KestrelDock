import type { DiagnosticBundleV1 } from './diagnostics.js';
import type { KestrelDockDispatcher } from './dispatcher.js';
import { evaluateOperationProposalPolicy, fingerprintOperationProposal } from './operation-proposal-policy.js';
import { buildRoleConcurrencyChangeProposal, isValidOperationRoleKey, ROLE_CONCURRENCY_ROLLBACK_CODE, validateOperationProposalV1, type OperationProposalV1 } from './operation-proposals.js';

export const MAX_OPERATION_RUNBOOK_OUTPUT_BYTES = 128 * 1024;
export const MIN_OPERATION_RUNBOOK_OUTPUT_BYTES = 4 * 1024;

export type ReadOnlyOperationRunbookId =
  | 'collect_local_diagnostics'
  | 'inspect_scheduler_pressure'
  | 'inspect_recent_operations'
  | 'inspect_metrics_window';

export interface ReadOnlyOperationRunbookDefinition {
  id: ReadOnlyOperationRunbookId;
  mode: 'read_only';
  risk: 'read_only';
  requiresApproval: false;
  maximumOutputBytes: number;
  preconditions: readonly string[];
  outputSections: readonly string[];
}

export interface OperationRunbookResultV1 {
  schemaVersion: 1;
  runbookId: ReadOnlyOperationRunbookId;
  mode: 'read_only';
  status: 'completed';
  startedAt: string;
  completedAt: string;
  durationMs: number;
  outputBytes: number;
  preconditions: {
    dispatcherAvailable: true;
    localOnly: true;
    noMutationPerformed: true;
  };
  result: {
    nodeId: string;
    generatedAt: string;
    truncated: boolean;
    sections: Record<string, unknown>;
  };
}

const RUNBOOKS: readonly ReadOnlyOperationRunbookDefinition[] = [
  {
    id: 'collect_local_diagnostics', mode: 'read_only', risk: 'read_only', requiresApproval: false,
    maximumOutputBytes: MAX_OPERATION_RUNBOOK_OUTPUT_BYTES,
    preconditions: ['dispatcher_available', 'local_node_scope'],
    outputSections: ['health', 'scheduler', 'taskCounts', 'backends', 'nodes', 'incidents', 'recentEvents', 'metrics'],
  },
  {
    id: 'inspect_scheduler_pressure', mode: 'read_only', risk: 'read_only', requiresApproval: false,
    maximumOutputBytes: MAX_OPERATION_RUNBOOK_OUTPUT_BYTES,
    preconditions: ['dispatcher_available', 'local_node_scope'],
    outputSections: ['health', 'scheduler', 'taskCounts', 'nodes'],
  },
  {
    id: 'inspect_recent_operations', mode: 'read_only', risk: 'read_only', requiresApproval: false,
    maximumOutputBytes: MAX_OPERATION_RUNBOOK_OUTPUT_BYTES,
    preconditions: ['dispatcher_available', 'local_node_scope'],
    outputSections: ['incidents', 'recentEvents'],
  },
  {
    id: 'inspect_metrics_window', mode: 'read_only', risk: 'read_only', requiresApproval: false,
    maximumOutputBytes: MAX_OPERATION_RUNBOOK_OUTPUT_BYTES,
    preconditions: ['dispatcher_available', 'local_node_scope'],
    outputSections: ['metrics'],
  },
];
const RUNBOOK_BY_ID = new Map(RUNBOOKS.map((runbook) => [runbook.id, runbook]));

export function listReadOnlyOperationRunbooks(): ReadOnlyOperationRunbookDefinition[] {
  return RUNBOOKS.map((runbook) => ({ ...runbook, preconditions: [...runbook.preconditions], outputSections: [...runbook.outputSections] }));
}

export async function executeReadOnlyOperationRunbook(
  dispatcher: Pick<KestrelDockDispatcher, 'getDiagnosticBundle'>,
  runbookId: string,
  options: { maxBytes?: number } = {},
): Promise<OperationRunbookResultV1> {
  const runbook = RUNBOOK_BY_ID.get(runbookId as ReadOnlyOperationRunbookId);
  if (!runbook) throw new RangeError('Unknown read-only operation runbook');
  const maxBytes = options.maxBytes ?? 32 * 1024;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < MIN_OPERATION_RUNBOOK_OUTPUT_BYTES
    || maxBytes > MAX_OPERATION_RUNBOOK_OUTPUT_BYTES) {
    throw new RangeError('Runbook maxBytes must be between 4096 and 131072');
  }

  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const diagnosticMaxBytes = maxBytes - 2048;
  const bundle: DiagnosticBundleV1 = await dispatcher.getDiagnosticBundle({ maxBytes: diagnosticMaxBytes });
  if (bundle.scope !== 'local_node') throw new Error('Read-only runbooks require a local-node diagnostic bundle');
  const sections: Record<string, unknown> = {};
  for (const section of runbook.outputSections) {
    if (Object.prototype.hasOwnProperty.call(bundle.sections, section)) {
      sections[section] = bundle.sections[section as keyof DiagnosticBundleV1['sections']];
    }
  }
  const completedMs = Date.now();
  const resultBase = {
    schemaVersion: 1 as const,
    runbookId: runbook.id,
    mode: 'read_only' as const,
    status: 'completed' as const,
    startedAt,
    completedAt: new Date(completedMs).toISOString(),
    durationMs: Math.max(0, completedMs - startedMs),
    preconditions: {
      dispatcherAvailable: true as const,
      localOnly: true as const,
      noMutationPerformed: true as const,
    },
    result: {
      nodeId: bundle.nodeId,
      generatedAt: bundle.generatedAt,
      truncated: bundle.truncated,
      sections,
    },
  };
  const result: OperationRunbookResultV1 = { ...resultBase, outputBytes: 0 };
  let outputBytes = 0;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    outputBytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    if (result.outputBytes === outputBytes) break;
    result.outputBytes = outputBytes;
  }
  outputBytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
  if (result.outputBytes !== outputBytes) throw new Error('Runbook output size did not converge');
  if (outputBytes > maxBytes) throw new RangeError('Runbook result exceeded its configured output bound');
  return result;
}

export interface RoleConcurrencyChangeExecutionResultV1 {
  schemaVersion: 1;
  runbookId: 'set_role_concurrency_limit';
  status: 'applied';
  proposalId: string;
  fingerprint: string;
  nodeId: string;
  roleKey: string;
  previousLimit: number;
  targetLimit: number;
  previousOverride: number | null;
  appliedAt: string;
  approvedBy: string;
  executedBy: string;
  persistence: 'runtime_only';
  preconditions: {
    localNodeMatched: true;
    resourcePressureNormal: true;
    roleQueueSaturated: true;
    proposalApproved: true;
    exactFingerprintMatched: true;
  };
  rollback: {
    available: true;
    instructionsCode: string;
    restoreOverrideTo: number | null;
  };
}

export async function prepareRoleConcurrencyChangeProposal(
  dispatcher: Pick<KestrelDockDispatcher, 'scheduler' | 'nodeFederation'>,
  input: { requestId: string; roleKey: string; generatedAt: string },
): Promise<OperationProposalV1> {

  if (!isValidOperationRoleKey(input.roleKey)) throw new RangeError('Invalid role key');
  await dispatcher.scheduler.refreshResourcePressure(true);
  const stats = dispatcher.scheduler.getStats();
  if (stats.pressureLevel !== 'normal') throw new Error('Resource pressure must be normal before preparing a concurrency change');
  const roleQueue = stats.roleQueues.find((entry) => entry.roleKey === input.roleKey);
  if (!roleQueue || roleQueue.concurrencyLimit === null || roleQueue.queued < 1 || roleQueue.active < roleQueue.concurrencyLimit) {
    throw new Error('Role queue must be saturated with queued work before preparing a concurrency change');
  }
  const currentOverride = dispatcher.scheduler.getRoleConcurrencyOverride(input.roleKey);
  if (currentOverride !== null && currentOverride !== roleQueue.concurrencyLimit) {
    throw new Error('Current role override does not match the effective concurrency limit');
  }
  return buildRoleConcurrencyChangeProposal({
    requestId: input.requestId,
    nodeId: dispatcher.nodeFederation.localNodeId,
    roleKey: input.roleKey,
    generatedAt: input.generatedAt,
    currentLimit: roleQueue.concurrencyLimit,
    currentOverride,
    active: roleQueue.active,
    queued: roleQueue.queued,
  });
}

export async function executeApprovedRoleConcurrencyChange(
  dispatcher: Pick<KestrelDockDispatcher, 'scheduler' | 'nodeFederation'>,
  input: {
    proposal: unknown;
    fingerprint: string;
    approvalStatus: string;
    approvedBy: string;
    executedBy: string;
    beforeApply?: () => void;
  },
): Promise<RoleConcurrencyChangeExecutionResultV1> {
  const proposal = validateOperationProposalV1(input.proposal);
  if (!proposal || proposal.source.kind !== 'operator_request' || proposal.action.kind !== 'set_role_concurrency_limit') {
    throw new Error('Proposal does not authorize this reversible runbook');
  }
  if (input.approvalStatus !== 'approved') throw new Error('An approved proposal is required');
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.approvedBy)
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.executedBy)) throw new Error('Trusted approver and executor identities are required');
  if (evaluateOperationProposalPolicy(proposal).decision === 'blocked') throw new Error('Proposal policy blocks execution');
  const actualFingerprint = fingerprintOperationProposal(proposal);
  if (!actualFingerprint || actualFingerprint !== input.fingerprint) throw new Error('Proposal fingerprint mismatch');
  const nodeId = dispatcher.nodeFederation.localNodeId;
  if (proposal.action.target.nodeId !== nodeId) throw new Error('Role concurrency runbook is local-node-only');
  const roleKey = proposal.action.target.roleKey;
  const previousLimit = proposal.action.parameters.previousLimit;
  const targetLimit = proposal.action.parameters.targetLimit;
  const previousOverride = proposal.action.parameters.previousOverride;
  if (!roleKey || previousLimit === null || targetLimit === null) throw new Error('Proposal is missing bounded concurrency parameters');

  await dispatcher.scheduler.refreshResourcePressure(true);
  const stats = dispatcher.scheduler.getStats();
  if (stats.pressureLevel !== 'normal') throw new Error('Resource pressure changed; runbook precondition failed');
  const roleQueue = stats.roleQueues.find((entry) => entry.roleKey === roleKey);
  if (!roleQueue || roleQueue.concurrencyLimit !== previousLimit || roleQueue.queued < 1 || roleQueue.active < previousLimit) {
    throw new Error('Role queue state changed; runbook precondition failed');
  }
  if (dispatcher.scheduler.getRoleConcurrencyOverride(roleKey) !== previousOverride) {
    throw new Error('Role concurrency override changed; runbook precondition failed');
  }
  input.beforeApply?.();
  dispatcher.scheduler.setRoleConcurrencyOverride(roleKey, targetLimit);
  return {
    schemaVersion: 1,
    runbookId: 'set_role_concurrency_limit',
    status: 'applied',
    proposalId: proposal.id,
    fingerprint: actualFingerprint,
    nodeId,
    roleKey,
    previousLimit,
    targetLimit,
    previousOverride,
    appliedAt: new Date().toISOString(),
    approvedBy: input.approvedBy,
    executedBy: input.executedBy,
    persistence: 'runtime_only',
    preconditions: {
      localNodeMatched: true,
      resourcePressureNormal: true,
      roleQueueSaturated: true,
      proposalApproved: true,
      exactFingerprintMatched: true,
    },
    rollback: {
      available: true,
      instructionsCode: ROLE_CONCURRENCY_ROLLBACK_CODE,
      restoreOverrideTo: previousOverride,
    },
  };
}


export interface RoleConcurrencyRollbackResultV1 {
  schemaVersion: 1;
  runbookId: 'set_role_concurrency_limit';
  status: 'rolled_back';
  executionId: string;
  proposalId: string;
  nodeId: string;
  roleKey: string;
  previousOverride: number | null;
  restoredOverride: number | null;
  rollbackBy: string;
  rolledBackAt: string;
  idempotent: boolean;
}

export function rollbackRoleConcurrencyRunbook(
  dispatcher: Pick<KestrelDockDispatcher, 'scheduler' | 'nodeFederation'>,
  input: {
    executionId: string;
    proposalId: string;
    nodeId: string;
    roleKey: string;
    previousLimit: number;
    targetLimit: number;
    previousOverride: number | null;
    status: string;
    rollbackBy: string;
  },
): RoleConcurrencyRollbackResultV1 {
  if (input.status !== 'applied') throw new Error('Only an applied runbook execution can be rolled back');
  if (!isValidOperationRoleKey(input.roleKey) || !Number.isSafeInteger(input.previousLimit) || input.previousLimit < 1 || input.previousLimit > 63
    || !Number.isSafeInteger(input.targetLimit) || input.targetLimit !== input.previousLimit + 1 || input.targetLimit > 64
    || (input.previousOverride !== null && input.previousOverride !== input.previousLimit)) throw new Error('Stored rollback parameters are invalid');
  if (input.nodeId !== dispatcher.nodeFederation.localNodeId) throw new Error('Runbook rollback is local-node-only');
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.rollbackBy)) throw new Error('Trusted rollback identity is required');
  const currentOverride = dispatcher.scheduler.getRoleConcurrencyOverride(input.roleKey);
  let idempotent = false;
  if (currentOverride === input.targetLimit) {
    dispatcher.scheduler.setRoleConcurrencyOverride(input.roleKey, input.previousOverride);
  } else if (currentOverride === input.previousOverride) {
    idempotent = true;
  } else if (currentOverride === null && input.previousOverride !== null) {
    dispatcher.scheduler.setRoleConcurrencyOverride(input.roleKey, input.previousOverride);
  } else {
    throw new Error('Current role override differs from both applied and previous values; rollback blocked');
  }
  if (dispatcher.scheduler.getRoleConcurrencyOverride(input.roleKey) !== input.previousOverride) {
    throw new Error('Role concurrency rollback did not restore the recorded previous override');
  }
  return {
    schemaVersion: 1,
    runbookId: 'set_role_concurrency_limit',
    status: 'rolled_back',
    executionId: input.executionId,
    proposalId: input.proposalId,
    nodeId: input.nodeId,
    roleKey: input.roleKey,
    previousOverride: input.previousOverride,
    restoredOverride: input.previousOverride,
    rollbackBy: input.rollbackBy,
    rolledBackAt: new Date().toISOString(),
    idempotent,
  };
}
