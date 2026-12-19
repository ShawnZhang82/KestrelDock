import type { DiagnosticBundleV1 } from './diagnostics.js';
import type { KestrelDockDispatcher } from './dispatcher.js';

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
