import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AgentBudgetTracker,
  assertAgentRunTransition,
  canTransitionAgentRunState,
  canTransitionAgentToolCallState,
  canTransitionAgentTurnState,
  createAgentExecutionEvent,
  evaluateToolCallReplay,
  TERMINAL_AGENT_RUN_STATES,
} from '../../dispatcher/pro/index.js';

test('Agent run, turn, and tool-call state machines enforce valid lifecycle transitions', () => {
  assert.equal(canTransitionAgentRunState('created', 'planning'), true);
  assert.equal(canTransitionAgentRunState('planning', 'running'), true);
  assert.equal(canTransitionAgentRunState('running', 'waiting_tool'), true);
  assert.equal(canTransitionAgentRunState('waiting_tool', 'checkpointed'), true);
  assert.equal(canTransitionAgentRunState('checkpointed', 'running'), true);
  assert.equal(canTransitionAgentRunState('running', 'completed'), true);

  for (const terminal of TERMINAL_AGENT_RUN_STATES) {
    assert.equal(canTransitionAgentRunState(terminal, 'running'), false);
    assert.throws(() => assertAgentRunTransition(terminal, 'planning'), /Illegal AgentRunState transition/);
  }

  assert.equal(canTransitionAgentTurnState('started', 'model_waiting'), true);
  assert.equal(canTransitionAgentTurnState('completed', 'started'), false);
  assert.equal(canTransitionAgentToolCallState('dispatched', 'unknown_outcome'), true);
  assert.equal(canTransitionAgentToolCallState('unknown_outcome', 'dispatched'), false);
});

test('evaluateToolCallReplay blocks automatic replay for unknown side effects and dispatched non-idempotent calls', () => {
  assert.deepEqual(
    evaluateToolCallReplay({
      callId: 'c1',
      toolName: 'fs_read',
      idempotency: 'idempotent',
      state: 'failed',
      attempt: 1,
    }),
    { allowed: true, reasonCode: 'idempotent_retry_allowed' },
  );

  assert.deepEqual(
    evaluateToolCallReplay({
      callId: 'c2',
      toolName: 'shell_exec',
      idempotency: 'non_idempotent',
      state: 'pending',
      attempt: 0,
    }),
    { allowed: true, reasonCode: 'not_dispatched' },
  );

  assert.deepEqual(
    evaluateToolCallReplay({
      callId: 'c3',
      toolName: 'shell_exec',
      idempotency: 'non_idempotent',
      state: 'failed',
      attempt: 1,
    }),
    { allowed: false, reasonCode: 'non_idempotent_dispatched' },
  );

  assert.deepEqual(
    evaluateToolCallReplay({
      callId: 'c4',
      toolName: 'fs_read',
      idempotency: 'idempotent',
      state: 'unknown_outcome',
      attempt: 1,
    }),
    { allowed: false, reasonCode: 'unknown_side_effect_outcome' },
  );
});

test('AgentBudgetTracker enforces turns, tool calls, tokens, output bytes, retries, and wall time', () => {
  const tracker = new AgentBudgetTracker(
    {
      maxTurns: 2,
      maxToolCalls: 2,
      maxWallTimeMs: 5000,
      maxTokens: 1000,
      maxOutputBytes: 4096,
      maxRetries: 1,
    },
    10_000,
  );

  assert.equal(tracker.recordTurn(11_000).withinBudget, true);
  assert.equal(tracker.recordToolCall(11_500).withinBudget, true);
  assert.equal(tracker.recordTokens(800, 12_000).withinBudget, true);
  assert.equal(tracker.recordOutputBytes(2048, 12_500).withinBudget, true);
  assert.equal(tracker.recordRetry(13_000).withinBudget, true);
  assert.equal(tracker.check(14_000).withinBudget, true);

  assert.deepEqual(tracker.check(16_000), {
    withinBudget: false,
    stopReason: 'wall_time_limit_reached',
  });

  const turnTracker = new AgentBudgetTracker({ maxTurns: 1 }, 0);
  assert.equal(turnTracker.recordTurn().withinBudget, true);
  assert.deepEqual(turnTracker.recordTurn(), {
    withinBudget: false,
    stopReason: 'turn_limit_reached',
  });
});

test('createAgentExecutionEvent strips hidden reasoning and secret-like detail keys', () => {
  const evt = createAgentExecutionEvent({
    runId: 'run_123',
    contractId: 'ctr_123',
    eventType: 'turn_state_changed',
    state: 'completed',
    details: {
      turn: 1,
      toolName: 'fs_read',
      hiddenReasoning: 'secret chain of thought',
      chain_of_thought: 'do not leak',
      bearerToken: 'tok_secret',
      api_key: 'sk-123',
      nested: { ignored: true },
    },
  });

  assert.equal(evt.schemaVersion, 1);
  assert.deepEqual(evt.details, { turn: 1, toolName: 'fs_read' });
});
