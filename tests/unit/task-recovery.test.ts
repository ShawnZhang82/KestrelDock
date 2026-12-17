import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyTaskFailure,
  computeRetryBackoffMs,
  MAX_RETRY_BACKOFF_MS,
} from '../../dispatcher/core/task-recovery.js';

const base = {
  errorCode: 'worker_error',
  cancelled: false,
  timedOut: false,
  policyViolation: false,
  idempotent: true,
  attempt: 1,
  maxRetries: 2,
  dispatcherClosed: false,
};

test('retries a transient worker error only for an explicitly idempotent role', () => {
  const result = classifyTaskFailure(base);
  assert.deepEqual(result, {
    decision: 'retry', terminalStatus: 'failed', retryable: true,
    reasonCode: 'idempotent_transient_failure',
  });
});

test('permits bounded retries for execution timeout but preserves timed_out terminal state', () => {
  const result = classifyTaskFailure({ ...base, errorCode: 'execution_timeout', timedOut: true });
  assert.equal(result.decision, 'retry');
  assert.equal(result.terminalStatus, 'timed_out');
});

test('never retries cancellation, policy violations, non-idempotent roles, or unknown error codes', () => {
  assert.equal(classifyTaskFailure({ ...base, cancelled: true }).reasonCode, 'cancelled_by_user');
  assert.equal(classifyTaskFailure({ ...base, policyViolation: true }).reasonCode, 'policy_violation');
  assert.equal(classifyTaskFailure({ ...base, idempotent: false }).reasonCode, 'role_not_idempotent');
  assert.equal(classifyTaskFailure({ ...base, errorCode: 'invalid_request' }).reasonCode, 'non_retryable_error_code');
});

test('stops when retry is disabled, exhausted, or dispatcher is shutting down', () => {
  assert.equal(classifyTaskFailure({ ...base, maxRetries: 0 }).reasonCode, 'retries_disabled');
  assert.equal(classifyTaskFailure({ ...base, attempt: 3, maxRetries: 2 }).reasonCode, 'retry_budget_exhausted');
  assert.equal(classifyTaskFailure({ ...base, dispatcherClosed: true }).reasonCode, 'dispatcher_shutting_down');
});

test('uses exponential backoff with a strict five-minute upper bound', () => {
  assert.equal(computeRetryBackoffMs(1500, 1), 1500);
  assert.equal(computeRetryBackoffMs(1500, 2), 3000);
  assert.equal(computeRetryBackoffMs(1500, 3), 6000);
  assert.equal(computeRetryBackoffMs(60_000, 6), MAX_RETRY_BACKOFF_MS);
  assert.equal(computeRetryBackoffMs(60_000, 50), MAX_RETRY_BACKOFF_MS);
  assert.throws(() => computeRetryBackoffMs(-1, 1), RangeError);
  assert.throws(() => computeRetryBackoffMs(100, 0), RangeError);
});
