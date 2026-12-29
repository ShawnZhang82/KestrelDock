import type { TaskStatus } from './types.js';

export type TaskFailureDecision = 'retry' | 'fail' | 'cancel';

export interface TaskFailureClassificationInput {
  errorCode: string;
  cancelled: boolean;
  timedOut: boolean;
  policyViolation: boolean;
  idempotent: boolean;
  attempt: number;
  maxRetries: number;
  dispatcherClosed: boolean;
}

export interface TaskFailureClassification {
  decision: TaskFailureDecision;
  terminalStatus: TaskStatus;
  retryable: boolean;
  reasonCode: string;
}

export const MAX_RETRY_BACKOFF_MS = 5 * 60 * 1000;

/** Side-effectful ops execution tools whose outcome may be uncertain on timeout — never auto-replay. */
export const NON_REPLAYABLE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'ops_remediate',
  'ops_execute_action',
]);

export function isTaskRetryIdempotent(roleIdempotent: boolean, toolName?: unknown): boolean {
  if (!roleIdempotent) return false;
  if (typeof toolName === 'string' && NON_REPLAYABLE_TOOL_NAMES.has(toolName.trim())) return false;
  return true;
}
const RETRYABLE_ERROR_CODES = new Set(['worker_error', 'execution_timeout']);

export function classifyTaskFailure(
  input: TaskFailureClassificationInput,
): TaskFailureClassification {
  const terminalStatus: TaskStatus = input.cancelled
    ? 'cancelled'
    : input.timedOut ? 'timed_out' : 'failed';

  if (input.cancelled) {
    return { decision: 'cancel', terminalStatus, retryable: false, reasonCode: 'cancelled_by_user' };
  }
  if (input.policyViolation) {
    return { decision: 'fail', terminalStatus, retryable: false, reasonCode: 'policy_violation' };
  }
  if (!RETRYABLE_ERROR_CODES.has(input.errorCode)) {
    return { decision: 'fail', terminalStatus, retryable: false, reasonCode: 'non_retryable_error_code' };
  }
  if (!input.idempotent) {
    return { decision: 'fail', terminalStatus, retryable: false, reasonCode: 'role_not_idempotent' };
  }
  if (!Number.isSafeInteger(input.maxRetries) || input.maxRetries <= 0) {
    return { decision: 'fail', terminalStatus, retryable: false, reasonCode: 'retries_disabled' };
  }
  if (!Number.isSafeInteger(input.attempt) || input.attempt < 1 || input.attempt > input.maxRetries) {
    return { decision: 'fail', terminalStatus, retryable: false, reasonCode: 'retry_budget_exhausted' };
  }
  if (input.dispatcherClosed) {
    return { decision: 'fail', terminalStatus, retryable: false, reasonCode: 'dispatcher_shutting_down' };
  }
  return { decision: 'retry', terminalStatus, retryable: true, reasonCode: 'idempotent_transient_failure' };
}

export function computeRetryBackoffMs(baseDelayMs: number, failedAttempt: number): number {
  if (!Number.isFinite(baseDelayMs) || baseDelayMs < 0) {
    throw new RangeError('baseDelayMs must be a finite non-negative number');
  }
  if (!Number.isSafeInteger(failedAttempt) || failedAttempt < 1) {
    throw new RangeError('failedAttempt must be a positive safe integer');
  }
  const multiplier = 2 ** Math.min(failedAttempt - 1, 30);
  return Math.min(Math.floor(baseDelayMs * multiplier), MAX_RETRY_BACKOFF_MS);
}
